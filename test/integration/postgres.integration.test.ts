import crypto from "node:crypto";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createDatabasePools, type DatabasePools } from "../../src/db.js";
import { registerPersonalDataTools } from "../../src/tools/registerTools.js";
import type { AppConfig } from "../../src/config.js";

const hasDb = Boolean(process.env.DATABASE_URL && process.env.DATABASE_READONLY_URL);

describe.skipIf(!hasDb)("Live Postgres integration", () => {
  let db: DatabasePools;
  let client: Client;
  let server: McpServer;
  const tempTable = `_mcp_int_test_${crypto.randomBytes(4).toString("hex")}`;

  async function callTool(name: string, args: Record<string, unknown> = {}) {
    const res = await client.callTool({ name, arguments: args });
    const text = (res.content as Array<{ type: string; text: string }>)[0]?.text ?? "{}";
    return { isError: Boolean(res.isError), data: JSON.parse(text) };
  }

  beforeAll(async () => {
    const config: AppConfig = {
      port: 8080,
      databaseUrl: process.env.DATABASE_URL!,
      databaseReadonlyUrl: process.env.DATABASE_READONLY_URL!,
      publicBaseUrl: "https://example.fly.dev",
      oauthSigningSecret: "test",
      pgPoolMaxRw: 4,
      pgPoolMaxRo: 3,
      queryStatementTimeoutMs: 10000,
      queryDefaultRowLimit: 500,
      queryMaxRowLimit: 5000
    };
    db = createDatabasePools(config);
    server = new McpServer({ name: "test-server", version: "0.1.0" });
    registerPersonalDataTools(server, db, {
      statementTimeoutMs: 10000,
      defaultRowLimit: 500,
      maxRowLimit: 5000
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: "test-client", version: "0.1.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  });

  afterAll(async () => {
    if (db) {
      await db.rwPool.query(`DROP TABLE IF EXISTS public.${tempTable} CASCADE`);
      await db.rwPool.query("DELETE FROM audit.record_version WHERE table_name = $1", [tempTable]);
      await db.rwPool.query("DELETE FROM audit.ddl_log WHERE object_identity LIKE $1", [`public.${tempTable}%`]);
      await db.close();
    }
    if (client) await client.close();
    if (server) await server.close();
  });

  it("runs full table lifecycle with supa_audit, DDL log, read-only enforcement, and _mcp_auth RLS isolation", async () => {
    // 1. create_table
    const created = await callTool("create_table", {
      table: tempTable,
      table_comment: "Integration test tracker table",
      columns: [
        { name: "id", type: "bigserial", comment: "Primary key", primary_key: true, nullable: false },
        { name: "metric_val", type: "integer", comment: "Measured metric in units", nullable: false },
        { name: "note", type: "text", comment: "Optional note", nullable: true }
      ]
    });
    expect(created.isError).toBe(false);
    expect(created.data.created).toBe(true);
    expect(created.data.audit_tracking_enabled).toBe(true);

    // 2. list_tables shows public + audit, never _mcp_auth
    const listed = await callTool("list_tables");
    expect(listed.isError).toBe(false);
    const tables = listed.data.tables as Array<{ schema: string; table: string; comment: string | null }>;
    expect(tables.some((t) => t.schema === "public" && t.table === tempTable && t.comment === "Integration test tracker table")).toBe(true);
    expect(tables.some((t) => t.schema === "audit" && t.table === "record_version")).toBe(true);
    expect(tables.some((t) => t.schema === "audit" && t.table === "ddl_log")).toBe(true);
    expect(tables.some((t) => t.schema === "_mcp_auth")).toBe(false);

    // 3. describe_table returns comments & PK
    const desc = await callTool("describe_table", { table: tempTable });
    expect(desc.isError).toBe(false);
    expect(desc.data.table_comment).toBe("Integration test tracker table");
    expect(desc.data.primary_key).toEqual(["id"]);
    const metricCol = (desc.data.columns as Array<{ name: string; comment: string }>).find((c) => c.name === "metric_val");
    expect(metricCol?.comment).toBe("Measured metric in units");

    // 4. alter_table add_column
    const altered = await callTool("alter_table", {
      table: tempTable,
      operation: {
        action: "add_column",
        column: { name: "tag", type: "text", comment: "Optional category tag" }
      }
    });
    expect(altered.isError).toBe(false);

    // 5. insert_rows -> update_rows -> delete_rows
    const ins = await callTool("insert_rows", {
      table: tempTable,
      rows: [{ metric_val: 100, note: "initial", tag: "test" }]
    });
    expect(ins.isError).toBe(false);
    expect(ins.data.inserted_count).toBe(1);
    const rowId = Number(ins.data.rows[0].id);

    const upd = await callTool("update_rows", {
      table: tempTable,
      set: { metric_val: 125 },
      where: { id: rowId }
    });
    expect(upd.isError).toBe(false);
    expect(upd.data.updated_count).toBe(1);

    const del = await callTool("delete_rows", {
      table: tempTable,
      where: { id: rowId }
    });
    expect(del.isError).toBe(false);
    expect(del.data.deleted_count).toBe(1);

    // 6. query_sql verifies supa_audit captured INSERT, UPDATE, DELETE and DDL log captured CREATE + ALTER
    const auditRows = await callTool("query_sql", {
      sql: `SELECT op, old_record, record FROM audit.record_version WHERE table_name = '${tempTable}' ORDER BY id ASC`
    });
    expect(auditRows.isError).toBe(false);
    expect(auditRows.data.rows.map((r: { op: string }) => r.op)).toEqual(["INSERT", "UPDATE", "DELETE"]);
    expect(auditRows.data.rows[1].old_record.metric_val).toBe(100);
    expect(auditRows.data.rows[1].record.metric_val).toBe(125);
    expect(auditRows.data.rows[2].old_record.metric_val).toBe(125);

    const ddlRows = await callTool("query_sql", {
      sql: `SELECT command_tag FROM audit.ddl_log WHERE object_identity = 'public.${tempTable}' ORDER BY id ASC`
    });
    expect(ddlRows.isError).toBe(false);
    expect(ddlRows.data.rows.map((r: { command_tag: string }) => r.command_tag)).toEqual(["CREATE TABLE", "ALTER TABLE"]);

    // 7. query_sql enforces read-only at the Postgres layer
    const writeAttempt = await callTool("query_sql", {
      sql: `INSERT INTO public.${tempTable} (metric_val) VALUES (999)`
    });
    expect(writeAttempt.isError).toBe(true);

    // 8. _mcp_auth is hidden from personal_data_ro via RLS
    const testClientId = `_int_rls_${crypto.randomBytes(4).toString("hex")}`;
    await db.rwPool.query("INSERT INTO _mcp_auth.clients (client_id, client_info) VALUES ($1, '{}'::jsonb)", [testClientId]);
    try {
      const authPeek = await callTool("query_sql", {
        sql: `SELECT client_id FROM _mcp_auth.clients WHERE client_id = '${testClientId}'`
      });
      // Either permission denied OR 0 rows due to RLS
      if (!authPeek.isError) {
        expect(authPeek.data.row_count).toBe(0);
      }
    } finally {
      await db.rwPool.query("DELETE FROM _mcp_auth.clients WHERE client_id = $1", [testClientId]);
    }
  });
});
