import { describe, it, expect } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  advanceOwnedSequences,
  buildAdvanceSequenceStatement,
  collectExplicitNonNullColumns,
  type QueryableClient
} from "../../src/sql/sequences.js";
import { registerPersonalDataTools } from "../../src/tools/registerTools.js";
import type { DatabasePools } from "../../src/db.js";

interface Call { sql: string; params?: unknown[]; via: "pool" | "client" }

/** Fake DB: records queries; sequence lookup returns owned sequences for listed columns. */
function makeFakeDb(ownedSequences: Record<string, string>) {
  const calls: Call[] = [];
  const respond = (sql: string, params?: unknown[]) => {
    if (sql.includes("pg_get_serial_sequence(format('public.%I', c.relname), a.attname) AS sequence_name")) {
      const cols = (params?.[1] as string[]) ?? [];
      const rows = cols
        .filter((c) => ownedSequences[c])
        .map((c) => ({ column_name: c, sequence_name: ownedSequences[c] }));
      return { rows, rowCount: rows.length };
    }
    if (/^\s*INSERT INTO/.test(sql)) {
      return { rows: [{ id: 1 }], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  };
  const client = {
    query: async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params, via: "client" });
      return respond(sql, params);
    },
    release: () => {}
  };
  const db = {
    rwPool: {
      query: async (sql: string, params?: unknown[]) => {
        calls.push({ sql, params, via: "pool" });
        return respond(sql, params);
      },
      connect: async () => client
    },
    roPool: {},
    checkHealth: async () => {},
    close: async () => {}
  } as unknown as DatabasePools;
  return { db, calls };
}

async function callInsert(db: DatabasePools, args: Record<string, unknown>) {
  const server = new McpServer({ name: "t", version: "0" });
  registerPersonalDataTools(server, db, { statementTimeoutMs: 1000, defaultRowLimit: 10, maxRowLimit: 100 });
  const client = new Client({ name: "c", version: "0" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  const res = await client.callTool({ name: "insert_rows", arguments: args });
  await client.close();
  await server.close();
  const text = (res.content as Array<{ text: string }>)[0]?.text ?? "{}";
  return { isError: Boolean(res.isError), data: JSON.parse(text) };
}

const setvalCalls = (calls: Call[]) => calls.filter((c) => c.sql.includes("setval("));

describe("sequence sync helpers", () => {
  it("collects only columns with at least one explicit non-null value", () => {
    expect(collectExplicitNonNullColumns([{ a: 1, b: null }, { b: undefined, c: "x" }, { d: 0 }]).sort())
      .toEqual(["a", "c", "d"]);
    expect(collectExplicitNonNullColumns([{ id: null }, { id: undefined }])).toEqual([]);
  });

  it("builds a forward-only setval statement with quoted identifiers", () => {
    const sql = buildAdvanceSequenceStatement("workouts", "id");
    expect(sql).toContain("setval($1::regclass, s.v, true)");
    expect(sql).toContain("GREATEST(");
    expect(sql).toContain("MAX(id) FROM public.workouts");
    expect(sql).toContain("WHERE s.v >= 1");
    expect(() => buildAdvanceSequenceStatement("workouts", 'id"; DROP TABLE x; --')).toThrow(/Invalid column/);
    expect(() => buildAdvanceSequenceStatement("pg_class", "id")).toThrow(/reserved/);
  });

  it("advanceOwnedSequences locks and advances each owned sequence among explicit columns", async () => {
    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    const client: QueryableClient = {
      query: async (sql: string, params?: unknown[]) => {
        calls.push({ sql, params });
        if (sql.includes("AS sequence_name")) {
          return { rows: [{ column_name: "id", sequence_name: "public.workouts_id_seq" }], rowCount: 1 } as never;
        }
        return { rows: [], rowCount: 0 } as never;
      }
    };
    const out = await advanceOwnedSequences(client, "workouts", [{ id: 177, note: "x" }]);
    expect(out).toEqual([{ column: "id", sequence: "public.workouts_id_seq" }]);
    expect(calls[0].params).toEqual(["workouts", ["id", "note"]]);
    expect(calls.some((c) => c.sql.includes("pg_advisory_xact_lock"))).toBe(true);
    const sv = calls.filter((c) => c.sql.includes("setval("));
    expect(sv).toHaveLength(1);
    expect(sv[0].params).toEqual(["public.workouts_id_seq"]);
  });
});

describe("insert_rows sequence advancement", () => {
  it("advances the owned sequence when explicit IDs are inserted, inside one transaction", async () => {
    const { db, calls } = makeFakeDb({ id: "public.workouts_id_seq" });
    const res = await callInsert(db, { table: "workouts", rows: [{ id: 177, title: "a" }] });
    expect(res.isError).toBe(false);
    expect(res.data.inserted_count).toBe(1);

    const sv = setvalCalls(calls);
    expect(sv).toHaveLength(1);
    expect(sv[0].params).toEqual(["public.workouts_id_seq"]);
    expect(sv[0].sql).toContain("GREATEST(");

    const order = calls.filter((c) => c.via === "client").map((c) => c.sql.trim().split(/\s+/)[0] + (c.sql.includes("setval(") ? ":setval" : ""));
    expect(order[0]).toBe("BEGIN");
    expect(order[1]).toBe("INSERT");
    expect(order[order.length - 1]).toBe("COMMIT");
    expect(calls.some((c) => c.via === "pool")).toBe(false);
  });

  it("skips sequence advancement when explicit columns are not sequence-backed", async () => {
    const { db, calls } = makeFakeDb({ id: "public.workouts_id_seq" });
    const res = await callInsert(db, { table: "workouts", rows: [{ title: "a" }, { title: "b" }] });
    expect(res.isError).toBe(false);
    expect(res.data.inserted_count).toBe(1);
    const lookup = calls.find((c) => c.sql.includes("AS sequence_name"));
    expect(lookup?.params).toEqual(["workouts", ["title"]]);
    expect(setvalCalls(calls)).toHaveLength(0);
    expect(calls.some((c) => c.sql.includes("pg_advisory_xact_lock"))).toBe(false);
  });

  it("uses the plain single-statement insert when no explicit non-null values are supplied", async () => {
    const { db, calls } = makeFakeDb({ id: "public.workouts_id_seq" });
    const res = await callInsert(db, { table: "workouts", rows: [{ title: null }] });
    expect(res.isError).toBe(false);
    expect(calls).toHaveLength(1);
    expect(calls[0].via).toBe("pool");
    expect(calls[0].sql).toContain("INSERT INTO public.workouts");
  });

  it("does not call setval for explicit values on non-sequence columns", async () => {
    const { db, calls } = makeFakeDb({ id: "public.workouts_id_seq" });
    const res = await callInsert(db, { table: "workouts", rows: [{ title: "a", duration: 30 }] });
    expect(res.isError).toBe(false);
    expect(calls.some((c) => c.sql.includes("AS sequence_name"))).toBe(true);
    expect(setvalCalls(calls)).toHaveLength(0);
    expect(calls.some((c) => c.sql.trim() === "COMMIT")).toBe(true);
  });

  it("does not call setval when the sequence column is only given explicit nulls", async () => {
    const { db, calls } = makeFakeDb({ id: "public.workouts_id_seq" });
    const res = await callInsert(db, { table: "workouts", rows: [{ id: null, title: "a" }] });
    expect(res.isError).toBe(false);
    expect(setvalCalls(calls)).toHaveLength(0);
    const lookup = calls.find((c) => c.sql.includes("AS sequence_name"));
    expect(lookup?.params).toEqual(["workouts", ["title"]]);
  });

  it("rolls back and reports the error if the insert fails", async () => {
    const { db, calls } = makeFakeDb({ id: "public.workouts_id_seq" });
    const orig = db.rwPool.connect.bind(db.rwPool);
    (db.rwPool as unknown as { connect: () => Promise<unknown> }).connect = async () => {
      const c = (await orig()) as { query: (s: string, p?: unknown[]) => Promise<unknown>; release: () => void };
      const q = c.query.bind(c);
      c.query = async (s: string, p?: unknown[]) => {
        if (/^\s*INSERT INTO/.test(s)) {
          calls.push({ sql: s, params: p, via: "client" });
          throw new Error("duplicate key value violates unique constraint");
        }
        return q(s, p);
      };
      return c;
    };
    const res = await callInsert(db, { table: "workouts", rows: [{ id: 5 }] });
    expect(res.isError).toBe(true);
    expect(res.data.error).toMatch(/duplicate key/);
    expect(calls.some((c) => c.sql.trim() === "ROLLBACK")).toBe(true);
    expect(calls.some((c) => c.sql.trim() === "COMMIT")).toBe(false);
    expect(setvalCalls(calls)).toHaveLength(0);
  });
});
