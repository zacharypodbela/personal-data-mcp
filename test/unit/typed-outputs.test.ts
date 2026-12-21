import { describe, it, expect } from "vitest";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { Client } from "@modelcontextprotocol/client";
import { createMcpServerInstance } from "../../src/app.js";
import type { AppConfig } from "../../src/config.js";
import type { DatabasePools } from "../../src/db.js";
import { InMemorySkillStore } from "../../src/skills/store.js";
import { jsonResult, errorResult } from "../../src/tools/results.js";

const CORE_TOOLS = [
  "alter_table",
  "create_table",
  "delete_rows",
  "describe_table",
  "insert_rows",
  "list_tables",
  "query_sql",
  "update_rows"
];
const SKILL_TOOLS = ["delete_skill", "get_skill", "insert_skill", "list_skills", "update_skill"];

function makeConfig(enableSkills: boolean): AppConfig {
  return {
    port: 8080,
    databaseUrl: "postgres://unused",
    databaseReadonlyUrl: "postgres://unused",
    publicBaseUrl: "https://example.fly.dev",
    oauthSigningSecret: "test-signing-secret",
    pgPoolMaxRw: 4,
    pgPoolMaxRo: 3,
    queryStatementTimeoutMs: 10000,
    queryDefaultRowLimit: 500,
    queryMaxRowLimit: 5000,
    enableSkills
  };
}

type Rows = Record<string, unknown>[];
interface FakeResult {
  rows: Rows;
  rowCount: number;
  fields: Array<{ name: string }>;
}

function result(rows: Rows, fields: string[] = rows[0] ? Object.keys(rows[0]) : []): FakeResult {
  return { rows, rowCount: rows.length, fields: fields.map((name) => ({ name })) };
}

const TS = new Date("2026-12-20T19:16:00.123Z");

/**
 * Fake pg pools that answer each SQL statement the tools issue with realistic
 * node-postgres values, including Date objects for timestamp columns and a
 * string for the bigint estimated_rows.
 */
function makeFakeDb(opts: { tableExists?: boolean } = {}): DatabasePools {
  const tableExists = opts.tableExists ?? true;
  const query = async (sql: string, _params?: unknown[]): Promise<FakeResult> => {
    const s = sql.replace(/\s+/g, " ").trim();
    if (/^(BEGIN|COMMIT|ROLLBACK|SET LOCAL)/i.test(s)) return result([]);
    if (s.includes("FROM pg_class c") && s.includes("estimated_rows")) {
      return result([
        { schema: "public", table: "weights", comment: "Daily weight log", estimated_rows: "42" },
        { schema: "audit", table: "record_version", comment: null, estimated_rows: "0" }
      ]);
    }
    if (s.includes("SELECT c.oid, obj_description")) {
      return tableExists ? result([{ oid: 1234, comment: "Daily weight log" }]) : { ...result([]), rowCount: 0 };
    }
    if (s.includes("FROM pg_attribute a")) {
      return result([
        { name: "id", data_type: "bigint", nullable: false, default_value: null, is_primary_key: true, comment: "Primary key" },
        { name: "note", data_type: "text", nullable: true, default_value: null, is_primary_key: false, comment: null },
        { name: "kg", data_type: "numeric(5,2)", nullable: false, default_value: "0", is_primary_key: false, comment: "Weight" }
      ]);
    }
    if (s.includes("FROM pg_indexes")) {
      return result([{ indexname: "weights_pkey", indexdef: "CREATE UNIQUE INDEX weights_pkey ON public.weights USING btree (id)" }]);
    }
    if (s.includes("pg_get_serial_sequence")) return result([]);
    if (s.includes("current_type")) {
      return result([{ current_type: "integer" }]);
    }
    if (s.startsWith("INSERT INTO public.")) {
      return result([{ id: "1", kg: "80.50", measured_at: TS, note: null, meta: { source: "scale" } }]);
    }
    if (s.startsWith("UPDATE public.")) {
      return result([{ id: "1", kg: "81.00", measured_at: TS, note: undefined as unknown as null }]);
    }
    if (s.startsWith("DELETE FROM public.")) {
      return result([{ id: "1", kg: "81.00", measured_at: TS }]);
    }
    if (/^SELECT/i.test(s)) {
      return result(
        [
          { id: "1", ts: TS, day: new Date("2026-12-20T00:00:00.000Z"), payload: { nested: [1, "a", null] }, raw: Buffer.from("hi") },
          { id: "2", ts: null, day: null, payload: null, raw: null }
        ],
        ["id", "ts", "day", "payload", "raw"]
      );
    }
    // DDL, COMMENT ON, audit.enable_tracking, audit.log_ddl, sequence maintenance
    return result([]);
  };
  const pool = {
    query,
    connect: async () => ({ query, release: () => {} })
  };
  return {
    rwPool: pool as unknown as DatabasePools["rwPool"],
    roPool: pool as unknown as DatabasePools["roPool"],
    checkHealth: async () => {},
    close: async () => {}
  };
}

async function connect(enableSkills: boolean, db = makeFakeDb(), store = new InMemorySkillStore()) {
  const server = createMcpServerInstance(makeConfig(enableSkills), db, store);
  const client = new Client({ name: "typed-output-test", version: "1.0.0" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  return { server, client, store };
}

type ToolRes = {
  isError?: boolean;
  content: Array<{ type: string; text: string }>;
  structuredContent?: unknown;
};

/** Asserts a successful result has structuredContent identical to the parsed text fallback. */
function expectStructured(res: ToolRes): Record<string, unknown> {
  expect(res.isError, JSON.stringify(res)).toBeFalsy();
  expect(res.content[0].type).toBe("text");
  expect(res.structuredContent).toBeDefined();
  const parsed = JSON.parse(res.content[0].text);
  expect(res.structuredContent).toEqual(parsed);
  return res.structuredContent as Record<string, unknown>;
}

describe("jsonResult / errorResult helpers", () => {
  it("normalizes Date, undefined, and Buffer exactly like JSON.stringify", () => {
    const data = { a: TS, b: undefined, c: Buffer.from("hi"), d: [{ e: TS }] };
    const res = jsonResult(data);
    expect(res.structuredContent).toEqual(JSON.parse(res.content[0].text));
    expect(res.structuredContent).toEqual({
      a: "2026-12-20T19:16:00.123Z",
      c: { type: "Buffer", data: [104, 105] },
      d: [{ e: "2026-12-20T19:16:00.123Z" }]
    });
    expect(res.structuredContent.a instanceof Date).toBe(false);
  });

  it("errorResult returns isError without structuredContent", () => {
    const res = errorResult(new Error("boom"));
    expect(res.isError).toBe(true);
    expect(JSON.parse(res.content[0].text)).toEqual({ error: "boom" });
    expect("structuredContent" in res).toBe(false);
  });
});

describe("tools/list advertises outputSchema", () => {
  it("all 8 core tools have an object outputSchema when ENABLE_SKILLS=false", async () => {
    const { client, server } = await connect(false);
    try {
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual(CORE_TOOLS);
      for (const tool of tools) {
        expect(tool.outputSchema, tool.name).toBeDefined();
        expect(tool.outputSchema?.type, tool.name).toBe("object");
        expect(Object.keys(tool.outputSchema?.properties ?? {}).length, tool.name).toBeGreaterThan(0);
      }
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("all 13 tools have an object outputSchema when ENABLE_SKILLS=true", async () => {
    const { client, server } = await connect(true);
    try {
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual([...CORE_TOOLS, ...SKILL_TOOLS].sort());
      for (const tool of tools) {
        expect(tool.outputSchema, tool.name).toBeDefined();
        expect(tool.outputSchema?.type, tool.name).toBe("object");
      }
      const listSkills = tools.find((t) => t.name === "list_skills")!;
      const props = listSkills.outputSchema?.properties as Record<string, { items?: { properties?: Record<string, unknown> } }>;
      expect(Object.keys(props.skills.items?.properties ?? {}).sort()).toEqual(["description", "name", "updated_at", "uri"]);
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe("core tools return validated structuredContent", () => {
  it("list_tables and describe_table (nullable comments/defaults)", async () => {
    const { client, server } = await connect(false);
    try {
      const listed = expectStructured((await client.callTool({ name: "list_tables", arguments: {} })) as ToolRes);
      expect((listed.tables as unknown[]).length).toBe(2);

      const desc = expectStructured(
        (await client.callTool({ name: "describe_table", arguments: { table: "weights" } })) as ToolRes
      );
      expect(desc.primary_key).toEqual(["id"]);
      expect(desc.schema).toBe("public");
      const cols = desc.columns as Array<Record<string, unknown>>;
      expect(cols[1].comment).toBeNull();
      expect(cols[0].default_value).toBeNull();
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("query_sql serializes Date/Buffer values identically in text and structuredContent", async () => {
    const { client, server } = await connect(false);
    try {
      const out = expectStructured(
        (await client.callTool({ name: "query_sql", arguments: { sql: "SELECT * FROM weights" } })) as ToolRes
      );
      expect(out.row_count).toBe(2);
      expect(out.truncated).toBe(false);
      expect(out.columns).toEqual(["id", "ts", "day", "payload", "raw"]);
      const rows = out.rows as Array<Record<string, unknown>>;
      expect(rows[0].ts).toBe("2026-12-20T19:16:00.123Z");
      expect(rows[0].raw).toEqual({ type: "Buffer", data: [104, 105] });
      expect(rows[1].ts).toBeNull();
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("create_table, alter_table (plain and alter_column_type branches)", async () => {
    const { client, server } = await connect(false);
    try {
      const created = expectStructured(
        (await client.callTool({
          name: "create_table",
          arguments: {
            table: "weights",
            table_comment: "Daily weight log",
            columns: [
              { name: "id", type: "bigserial", comment: "Primary key", primary_key: true, nullable: false },
              { name: "kg", type: "integer", comment: "Weight", nullable: false }
            ]
          }
        })) as ToolRes
      );
      expect(created).toEqual({ created: true, schema: "public", table: "weights", audit_tracking_enabled: true });

      const added = expectStructured(
        (await client.callTool({
          name: "alter_table",
          arguments: {
            table: "weights",
            operation: { action: "add_column", column: { name: "note", type: "text", comment: "Note" } }
          }
        })) as ToolRes
      );
      expect(added).toEqual({ altered: true, schema: "public", table: "weights", action: "add_column" });

      const typed = expectStructured(
        (await client.callTool({
          name: "alter_table",
          arguments: {
            table: "weights",
            operation: { action: "alter_column_type", column_name: "kg", new_type: "bigint" }
          }
        })) as ToolRes
      );
      expect(typed.action).toBe("alter_column_type");
      expect(typed.column).toBe("kg");
      expect(typed.previous_type).toBe("integer");
      expect(typed.new_type).toBe("bigint");
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("insert_rows (fast path and explicit-id path), update_rows, delete_rows", async () => {
    const { client, server } = await connect(false);
    try {
      const ins = expectStructured(
        (await client.callTool({
          name: "insert_rows",
          arguments: { table: "weights", rows: [{ kg: 80.5 }] }
        })) as ToolRes
      );
      expect(ins.inserted_count).toBe(1);
      expect((ins.rows as Array<Record<string, unknown>>)[0].measured_at).toBe("2026-12-20T19:16:00.123Z");

      const insExplicit = expectStructured(
        (await client.callTool({
          name: "insert_rows",
          arguments: { table: "weights", rows: [{ id: 1, kg: 80.5 }] }
        })) as ToolRes
      );
      expect(insExplicit.inserted_count).toBe(1);

      const upd = expectStructured(
        (await client.callTool({
          name: "update_rows",
          arguments: { table: "weights", set: { kg: 81 }, where: { id: 1 } }
        })) as ToolRes
      );
      expect(upd.updated_count).toBe(1);

      const del = expectStructured(
        (await client.callTool({
          name: "delete_rows",
          arguments: { table: "weights", where: { id: 1 } }
        })) as ToolRes
      );
      expect(del.deleted_count).toBe(1);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("errors still return isError: true without structuredContent", async () => {
    const { client, server } = await connect(false, makeFakeDb({ tableExists: false }));
    try {
      const missing = (await client.callTool({
        name: "describe_table",
        arguments: { table: "nope" }
      })) as ToolRes;
      expect(missing.isError).toBe(true);
      expect(missing.structuredContent).toBeUndefined();
      expect(JSON.parse(missing.content[0].text).error).toMatch(/not found/);

      const badName = (await client.callTool({
        name: "delete_rows",
        arguments: { table: "bad name;drop", where: { id: 1 } }
      })) as ToolRes;
      expect(badName.isError).toBe(true);
      expect(badName.structuredContent).toBeUndefined();
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe("skill tools return validated structuredContent", () => {
  it("insert/list/get/update/delete skills, with ISO timestamps from Date objects", async () => {
    const { client, server } = await connect(true);
    try {
      const ins = expectStructured(
        (await client.callTool({
          name: "insert_skill",
          arguments: { name: "book-haircut", description: "Book a haircut", body: "# Steps" }
        })) as ToolRes
      );
      expect(typeof ins.created_at).toBe("string");
      expect(ins.created_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      expect(ins.frontmatter_extra).toEqual({});

      const list = expectStructured((await client.callTool({ name: "list_skills", arguments: {} })) as ToolRes);
      const skills = list.skills as Array<Record<string, unknown>>;
      expect(skills).toHaveLength(1);
      expect(typeof skills[0].updated_at).toBe("string");

      const got = expectStructured(
        (await client.callTool({ name: "get_skill", arguments: { name: "book-haircut" } })) as ToolRes
      );
      expect(got.uri).toBe("skill://book-haircut/SKILL.md");

      const upd = expectStructured(
        (await client.callTool({
          name: "update_skill",
          arguments: { name: "book-haircut", description: "Book a haircut today", frontmatter_extra: { license: "MIT" } }
        })) as ToolRes
      );
      expect(upd.frontmatter_extra).toEqual({ license: "MIT" });

      const del = expectStructured(
        (await client.callTool({ name: "delete_skill", arguments: { name: "book-haircut" } })) as ToolRes
      );
      expect(del).toEqual({ deleted: true, name: "book-haircut", uri: "skill://book-haircut/SKILL.md" });

      const missing = (await client.callTool({ name: "get_skill", arguments: { name: "book-haircut" } })) as ToolRes;
      expect(missing.isError).toBe(true);
      expect(missing.structuredContent).toBeUndefined();

      const missingDel = (await client.callTool({ name: "delete_skill", arguments: { name: "nope" } })) as ToolRes;
      expect(missingDel.isError).toBe(true);
      expect(missingDel.structuredContent).toBeUndefined();
    } finally {
      await client.close();
      await server.close();
    }
  });
});
