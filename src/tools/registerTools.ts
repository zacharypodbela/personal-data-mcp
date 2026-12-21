import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { DatabasePools } from "../db.js";
import {
  AlterTableOperationSchema,
  COLUMN_TYPE_LOOKUP_SQL,
  ColumnDefinitionSchema,
  assertLosslessTypeChange,
  assertSafeIdentifier,
  buildAlterTableStatements,
  buildCreateTableStatements,
  buildDeleteStatement,
  buildInsertStatement,
  buildUpdateStatement,
  type WhereFilter
} from "../sql/validators.js";
import { advanceOwnedSequences, collectExplicitNonNullColumns } from "../sql/sequences.js";
import { errorResult, jsonResult } from "./results.js";

export interface ToolRuntimeOptions {
  statementTimeoutMs: number;
  defaultRowLimit: number;
  maxRowLimit: number;
}

const WhereOperatorSchema = z.object({
  eq: z.union([z.string(), z.number(), z.boolean(), z.null()]).optional(),
  neq: z.union([z.string(), z.number(), z.boolean()]).optional(),
  gt: z.union([z.string(), z.number()]).optional(),
  gte: z.union([z.string(), z.number()]).optional(),
  lt: z.union([z.string(), z.number()]).optional(),
  lte: z.union([z.string(), z.number()]).optional(),
  like: z.string().optional(),
  ilike: z.string().optional(),
  in: z.array(z.union([z.string(), z.number(), z.boolean()])).min(1).optional(),
  is_null: z.boolean().optional()
}).strict();

const WhereFilterSchema = z.record(
  z.string().min(1),
  z.union([z.string(), z.number(), z.boolean(), z.null(), WhereOperatorSchema])
).refine((obj) => Object.keys(obj).length > 0, {
  message: "where filter must be non-empty"
});

/**
 * Output schemas (outputSchema) for the core tools. These describe the exact JSON shape of
 * each successful result's structuredContent, so MCP clients and code mode can generate types.
 * Row values coming from pg are JSON-normalized (timestamps become ISO-8601 strings).
 */

const RowSchema = z
  .record(z.string(), z.unknown())
  .describe("A database row keyed by column name. Values are JSON values: timestamps/dates are ISO-8601 strings, numeric/bigint may be strings, jsonb columns are nested JSON.");

export const ListTablesOutputSchema = z.object({
  tables: z
    .array(
      z.object({
        schema: z.string().describe("Schema name: 'public' or 'audit'"),
        table: z.string().describe("Table name"),
        comment: z.string().nullable().describe("Native Postgres table comment (COMMENT ON TABLE), or null if none"),
        estimated_rows: z
          .union([z.number(), z.string()])
          .describe("Planner's estimated row count (pg_class.reltuples); a bigint, returned as a string by node-postgres")
      })
    )
    .describe("Tables in the public and audit schemas, public first, then alphabetical")
});

export const DescribeTableOutputSchema = z.object({
  schema: z.enum(["public", "audit"]).describe("Schema the table lives in"),
  table: z.string().describe("Table name"),
  table_comment: z.string().nullable().describe("Native Postgres table comment, or null if none"),
  primary_key: z.array(z.string()).describe("Primary key column names (empty if the table has no primary key)"),
  columns: z
    .array(
      z.object({
        name: z.string().describe("Column name"),
        data_type: z.string().describe("Postgres data type as formatted by format_type, e.g. 'integer', 'text', 'timestamp with time zone'"),
        nullable: z.boolean().describe("True if the column accepts NULL"),
        default_value: z.string().nullable().describe("Column default expression, or null if none"),
        is_primary_key: z.boolean().describe("True if the column is part of the primary key"),
        comment: z.string().nullable().describe("Native Postgres column comment, or null if none")
      })
    )
    .describe("Columns in ordinal order"),
  indexes: z
    .array(
      z.object({
        indexname: z.string().describe("Index name"),
        indexdef: z.string().describe("Index definition (CREATE INDEX statement)")
      })
    )
    .describe("Indexes on the table")
});

export const QuerySqlOutputSchema = z.object({
  row_count: z.number().int().describe("Number of rows returned (after applying limit)"),
  truncated: z.boolean().describe("True if the query produced more rows than limit and the result was cut off"),
  columns: z.array(z.string()).describe("Result column names in order"),
  rows: z.array(RowSchema).describe("Result rows")
});

export const CreateTableOutputSchema = z.object({
  created: z.literal(true).describe("Always true on success"),
  schema: z.literal("public").describe("Schema the table was created in"),
  table: z.string().describe("Name of the created table"),
  audit_tracking_enabled: z.literal(true).describe("Always true: supa_audit row tracking is enabled on every created table")
});

export const AlterTableOutputSchema = z.object({
  altered: z.literal(true).describe("Always true on success"),
  schema: z.literal("public").describe("Schema of the altered table"),
  table: z
    .string()
    .describe("Table name after the operation (the new name when action is rename_table)"),
  action: z
    .enum([
      "add_column",
      "rename_table",
      "rename_column",
      "set_table_comment",
      "set_column_comment",
      "drop_not_null",
      "set_not_null",
      "set_default",
      "drop_default",
      "alter_column_type"
    ])
    .describe("The alter operation that was applied"),
  column: z.string().optional().describe("Only present for alter_column_type: the column whose type changed"),
  previous_type: z.string().optional().describe("Only present for alter_column_type: the column's type before the change"),
  new_type: z.string().optional().describe("Only present for alter_column_type: the column's type after the change")
});

export const InsertRowsOutputSchema = z.object({
  inserted_count: z.number().int().describe("Number of rows inserted"),
  rows: z.array(RowSchema).describe("The inserted rows (RETURNING *)")
});

export const UpdateRowsOutputSchema = z.object({
  updated_count: z.number().int().describe("Number of rows updated"),
  rows: z.array(RowSchema).describe("The updated rows (RETURNING *)")
});

export const DeleteRowsOutputSchema = z.object({
  deleted_count: z.number().int().describe("Number of rows deleted"),
  rows: z.array(RowSchema).describe("The deleted rows (RETURNING *), also preserved in audit.record_version")
});

export function registerPersonalDataTools(
  server: McpServer,
  db: DatabasePools,
  options: ToolRuntimeOptions
): void {
  // 1. list_tables
  server.registerTool(
    "list_tables",
    {
      description:
        "List all tables in the public and audit schemas along with their native Postgres table comments (COMMENT ON TABLE). Use this first to discover existing trackers and audit tables.",
      inputSchema: z.object({}),
      outputSchema: ListTablesOutputSchema
    },
    async () => {
      try {
        const res = await db.roPool.query<{
          schema: string;
          table: string;
          comment: string | null;
          estimated_rows: number;
        }>(
          `SELECT
             n.nspname AS schema,
             c.relname AS table,
             obj_description(c.oid, 'pg_class') AS comment,
             GREATEST(c.reltuples::bigint, 0) AS estimated_rows
           FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE c.relkind IN ('r', 'p')
             AND n.nspname IN ('public', 'audit')
           ORDER BY
             CASE WHEN n.nspname = 'public' THEN 0 ELSE 1 END,
             c.relname`
        );
        return jsonResult({ tables: res.rows });
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // 2. describe_table
  server.registerTool(
    "describe_table",
    {
      description:
        "Inspect a table's full schema: table comment, columns (name, data type, nullability, default, primary key, column comment), primary key, and indexes. Allowed schemas: public (default) and audit.",
      inputSchema: z.object({
        table: z.string().min(1).describe("Table name (without schema prefix)"),
        schema: z.enum(["public", "audit"]).optional().default("public").describe("Schema name: 'public' (default) or 'audit'")
      }),
      outputSchema: DescribeTableOutputSchema
    },
    async ({ table, schema }) => {
      try {
        const safeTable = assertSafeIdentifier(table, "table");

        const tableMeta = await db.roPool.query<{ oid: number; comment: string | null }>(
          `SELECT c.oid, obj_description(c.oid, 'pg_class') AS comment
           FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r', 'p')`,
          [schema, safeTable]
        );

        if (tableMeta.rowCount === 0) {
          throw new Error(`Table "${schema}.${safeTable}" not found.`);
        }

        const tableOid = tableMeta.rows[0].oid;

        const [colsRes, idxRes] = await Promise.all([
          db.roPool.query<{
            name: string;
            data_type: string;
            nullable: boolean;
            default_value: string | null;
            is_primary_key: boolean;
            comment: string | null;
          }>(
            `SELECT
               a.attname AS name,
               pg_catalog.format_type(a.atttypid, a.atttypmod) AS data_type,
               NOT a.attnotnull AS nullable,
               pg_catalog.pg_get_expr(ad.adbin, ad.adrelid) AS default_value,
               COALESCE(pk.is_pk, false) AS is_primary_key,
               col_description(a.attrelid, a.attnum) AS comment
             FROM pg_attribute a
             LEFT JOIN pg_attrdef ad
               ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum
             LEFT JOIN (
               SELECT i.indrelid, unnest(i.indkey) AS attnum, true AS is_pk
               FROM pg_index i
               WHERE i.indisprimary AND i.indrelid = $1
             ) pk ON pk.indrelid = a.attrelid AND pk.attnum = a.attnum
             WHERE a.attrelid = $1
               AND a.attnum > 0
               AND NOT a.attisdropped
             ORDER BY a.attnum`,
            [tableOid]
          ),
          db.roPool.query<{
            indexname: string;
            indexdef: string;
          }>(
            `SELECT indexname, indexdef
             FROM pg_indexes
             WHERE schemaname = $1 AND tablename = $2
             ORDER BY indexname`,
            [schema, safeTable]
          )
        ]);

        return jsonResult({
          schema,
          table: safeTable,
          table_comment: tableMeta.rows[0].comment,
          primary_key: colsRes.rows.filter((c) => c.is_primary_key).map((c) => c.name),
          columns: colsRes.rows,
          indexes: idxRes.rows
        });
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // 3. query_sql
  server.registerTool(
    "query_sql",
    {
      description:
        "Run a read-only SQL query against the personal database (public and audit schemas). Enforced at the Postgres layer with a SELECT-only role, BEGIN TRANSACTION READ ONLY, and statement_timeout.",
      inputSchema: z.object({
        sql: z.string().trim().min(1).describe("Read-only PostgreSQL SELECT/WITH query"),
        limit: z
          .number()
          .int()
          .min(1)
          .max(options.maxRowLimit)
          .optional()
          .default(options.defaultRowLimit)
          .describe(`Maximum number of rows to return (default ${options.defaultRowLimit}, max ${options.maxRowLimit})`)
      }),
      outputSchema: QuerySqlOutputSchema
    },
    async ({ sql, limit }) => {
      const client = await db.roPool.connect();
      try {
        await client.query("BEGIN TRANSACTION READ ONLY");
        await client.query(`SET LOCAL statement_timeout = '${options.statementTimeoutMs}ms'`);

        const result = await client.query(sql);
        const allRows = result.rows ?? [];
        const truncated = allRows.length > limit;
        const rows = truncated ? allRows.slice(0, limit) : allRows;

        return jsonResult({
          row_count: rows.length,
          truncated,
          columns: result.fields.map((f) => f.name),
          rows
        });
      } catch (err) {
        return errorResult(err);
      } finally {
        try {
          await client.query("ROLLBACK");
        } catch {
          // ignore rollback error on broken connection
        }
        client.release();
      }
    }
  );

  // 4. create_table
  server.registerTool(
    "create_table",
    {
      description:
        "Create a new table in the public schema with required table_comment and per-column comments (stored as native Postgres COMMENT ON), a required primary key, and automatic supa_audit row tracking.",
      inputSchema: z.object({
        table: z.string().min(1).describe("New table name in snake_case (created in public schema)"),
        table_comment: z.string().trim().min(1).describe("Required description of the table's purpose and conventions"),
        columns: z.array(ColumnDefinitionSchema).min(1).describe("Column definitions; every column requires a non-empty comment"),
        primary_key_columns: z.array(z.string().min(1)).optional().describe("Optional composite primary key column names (otherwise set primary_key: true on a column)")
      }),
      outputSchema: CreateTableOutputSchema
    },
    async (input) => {
      const client = await db.rwPool.connect();
      try {
        const { tableName, createSql, commentSqls, enableAuditSql } = buildCreateTableStatements(input);
        await client.query("BEGIN");
        await client.query(createSql);
        for (const cSql of commentSqls) {
          await client.query(cSql);
        }
        await client.query(enableAuditSql);
        await client.query(
          "SELECT audit.log_ddl($1, $2, $3, $4, $5, $6::jsonb, 'mcp')",
          [
            "CREATE TABLE",
            "table",
            "public",
            `public.${tableName}`,
            createSql,
            JSON.stringify({ table_comment: input.table_comment, column_count: input.columns.length })
          ]
        );
        await client.query("COMMIT");

        return jsonResult({
          created: true,
          schema: "public",
          table: tableName,
          audit_tracking_enabled: true
        });
      } catch (err) {
        try {
          await client.query("ROLLBACK");
        } catch {
          // ignore
        }
        return errorResult(err);
      } finally {
        client.release();
      }
    }
  );

  // 5. alter_table
  server.registerTool(
    "alter_table",
    {
      description:
        "Apply non-destructive schema changes to a public table. Supported operations (operation.action): " +
        "add_column (requires non-empty comment), rename_table, rename_column, set_table_comment, set_column_comment, " +
        "drop_not_null (make a column nullable), set_not_null (fails if any existing row is NULL), " +
        "set_default (default must be a safe literal or now()/CURRENT_TIMESTAMP/CURRENT_DATE/gen_random_uuid()/etc.), drop_default, " +
        "alter_column_type (lossless widenings only, e.g. integer -> bigint/numeric/double precision/text, numeric(p,s) -> wider numeric or unbounded numeric, varchar(n) -> varchar(m>=n)/text, date -> timestamp/timestamptz; narrowing or lossy casts such as numeric -> integer, integer -> real, timestamptz -> date are rejected). " +
        "Destructive operations (DROP TABLE, DROP COLUMN, TRUNCATE) are blocked.",
      inputSchema: z.object({
        table: z.string().min(1).describe("Target table name in public schema"),
        operation: AlterTableOperationSchema.describe("Safe alter operation to perform")
      }),
      outputSchema: AlterTableOutputSchema
    },
    async (input) => {
      const client = await db.rwPool.connect();
      try {
        const { tableName, commandTag, objectIdentity, sqls, typeChange } = buildAlterTableStatements(input);
        await client.query("BEGIN");
        let previousType: string | undefined;
        if (typeChange) {
          const typeRes = await client.query(COLUMN_TYPE_LOOKUP_SQL, [tableName, typeChange.columnName]);
          if (typeRes.rowCount === 0) {
            throw new Error(`Column "${typeChange.columnName}" does not exist on public.${tableName}.`);
          }
          previousType = String(typeRes.rows[0].current_type);
          assertLosslessTypeChange(tableName, typeChange.columnName, previousType, typeChange.newType);
        }
        for (const s of sqls) {
          await client.query(s);
        }
        await client.query(
          "SELECT audit.log_ddl($1, $2, $3, $4, $5, $6::jsonb, 'mcp')",
          [
            commandTag,
            "table",
            "public",
            objectIdentity,
            sqls.join("; "),
            JSON.stringify(input.operation)
          ]
        );
        await client.query("COMMIT");

        return jsonResult({
          altered: true,
          schema: "public",
          table: tableName,
          action: input.operation.action,
          ...(typeChange ? { column: typeChange.columnName, previous_type: previousType, new_type: typeChange.newType } : {})
        });
      } catch (err) {
        try {
          await client.query("ROLLBACK");
        } catch {
          // ignore
        }
        return errorResult(err);
      } finally {
        client.release();
      }
    }
  );

  // 6. insert_rows
  server.registerTool(
    "insert_rows",
    {
      description:
        "Insert one or more rows into a public table using parameterized queries. If rows supply explicit values for a serial/identity column, the column's owned sequence is advanced forward (never backward) in the same transaction so later inserts without explicit IDs don't collide. Returns the inserted rows.",
      inputSchema: z.object({
        table: z.string().min(1).describe("Target table name in public schema"),
        rows: z.array(z.record(z.string(), z.unknown())).min(1).describe("Array of row objects to insert")
      }),
      outputSchema: InsertRowsOutputSchema
    },
    async ({ table, rows }) => {
      try {
        const { sql, params } = buildInsertStatement(table, rows);

        // Fast path: no explicit non-null values, so every serial/identity
        // column uses DEFAULT/nextval and no sequence can fall behind.
        if (collectExplicitNonNullColumns(rows).length === 0) {
          const res = await db.rwPool.query(sql, params);
          return jsonResult({
            inserted_count: res.rowCount ?? res.rows.length,
            rows: res.rows
          });
        }

        const client = await db.rwPool.connect();
        try {
          await client.query("BEGIN");
          const res = await client.query(sql, params);
          await advanceOwnedSequences(client, table, rows);
          await client.query("COMMIT");
          return jsonResult({
            inserted_count: res.rowCount ?? res.rows.length,
            rows: res.rows
          });
        } catch (err) {
          try {
            await client.query("ROLLBACK");
          } catch {
            // ignore
          }
          throw err;
        } finally {
          client.release();
        }
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // 7. update_rows
  server.registerTool(
    "update_rows",
    {
      description:
        "Update rows in a public table matching a required non-empty where filter using parameterized queries. Returns the updated rows.",
      inputSchema: z.object({
        table: z.string().min(1).describe("Target table name in public schema"),
        set: z.record(z.string(), z.unknown()).refine((obj) => Object.keys(obj).length > 0, {
          message: "set must contain at least one column"
        }).describe("Columns and new values to set"),
        where: WhereFilterSchema.describe("Required non-empty filter (column -> value or { eq, neq, gt, gte, lt, lte, like, ilike, in, is_null })")
      }),
      outputSchema: UpdateRowsOutputSchema
    },
    async ({ table, set, where }) => {
      try {
        const { sql, params } = buildUpdateStatement(table, set, where as WhereFilter);
        const res = await db.rwPool.query(sql, params);
        return jsonResult({
          updated_count: res.rowCount ?? res.rows.length,
          rows: res.rows
        });
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // 8. delete_rows
  server.registerTool(
    "delete_rows",
    {
      description:
        "Delete rows from a public table matching a required non-empty where filter using parameterized queries. Deleted rows are captured in audit.record_version. Returns the deleted rows.",
      inputSchema: z.object({
        table: z.string().min(1).describe("Target table name in public schema"),
        where: WhereFilterSchema.describe("Required non-empty filter (column -> value or { eq, neq, gt, gte, lt, lte, like, ilike, in, is_null })")
      }),
      outputSchema: DeleteRowsOutputSchema
    },
    async ({ table, where }) => {
      try {
        const { sql, params } = buildDeleteStatement(table, where as WhereFilter);
        const res = await db.rwPool.query(sql, params);
        return jsonResult({
          deleted_count: res.rowCount ?? res.rows.length,
          rows: res.rows
        });
      } catch (err) {
        return errorResult(err);
      }
    }
  );
}
