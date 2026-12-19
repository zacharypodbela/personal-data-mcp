import format from "pg-format";
import { z } from "zod";

const IDENTIFIER_REGEX = /^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/;
const RESERVED_TABLE_NAMES = new Set([
  "pg_catalog",
  "information_schema",
  "audit",
  "_mcp_auth"
]);

const ALLOWED_BASE_TYPES = new Set([
  "text",
  "varchar",
  "character varying",
  "char",
  "character",
  "integer",
  "int",
  "int4",
  "smallint",
  "int2",
  "bigint",
  "int8",
  "serial",
  "smallserial",
  "bigserial",
  "numeric",
  "decimal",
  "real",
  "float4",
  "double precision",
  "float8",
  "boolean",
  "bool",
  "date",
  "time",
  "time without time zone",
  "time with time zone",
  "timetz",
  "timestamp",
  "timestamp without time zone",
  "timestamp with time zone",
  "timestamptz",
  "interval",
  "uuid",
  "json",
  "jsonb",
  "bytea",
  "inet",
  "cidr"
]);

export function assertSafeIdentifier(name: string, kind: "table" | "column" = "table"): string {
  const trimmed = name.trim();
  if (!IDENTIFIER_REGEX.test(trimmed)) {
    throw new Error(
      `Invalid ${kind} identifier "${name}". Use 1-63 letters, digits, or underscores starting with a letter or underscore (no schema prefix or quotes).`
    );
  }
  if (kind === "table" && (RESERVED_TABLE_NAMES.has(trimmed.toLowerCase()) || trimmed.toLowerCase().startsWith("pg_"))) {
    throw new Error(`Table name "${trimmed}" is reserved.`);
  }
  return trimmed;
}

export function assertNonEmptyComment(comment: string | undefined, label: string): string {
  if (!comment || comment.trim().length === 0) {
    throw new Error(`${label} is required and must be a non-empty string.`);
  }
  return comment.trim();
}

export function assertAllowedColumnType(rawType: string): string {
  const normalized = rawType.trim().toLowerCase().replace(/\s+/g, " ");
  if (!normalized || /[;'"]|--|\/\*|\*\//.test(normalized)) {
    throw new Error(`Unsafe or invalid column type: "${rawType}"`);
  }

  // Strip optional array suffix []
  const isArray = normalized.endsWith("[]");
  const withoutArray = isArray ? normalized.slice(0, -2).trim() : normalized;

  // Match optional precision/length e.g. numeric(10, 2) or varchar(255)
  const match = withoutArray.match(/^([a-z][a-z0-9 ]*?)(?:\((\d+(?:\s*,\s*\d+)?)\))?$/);
  if (!match) {
    throw new Error(`Unsupported column type: "${rawType}"`);
  }
  const baseType = match[1].trim();
  const params = match[2];

  if (!ALLOWED_BASE_TYPES.has(baseType)) {
    throw new Error(`Unsupported column type "${rawType}". Allowed types include text, integer, bigint, numeric, double precision, boolean, date, timestamptz, uuid, jsonb, etc.`);
  }
  if (params && !["varchar", "character varying", "char", "character", "numeric", "decimal", "time", "timetz", "timestamp", "timestamptz", "timestamp with time zone", "timestamp without time zone"].includes(baseType)) {
    throw new Error(`Type parameters are not supported for "${baseType}".`);
  }

  return `${baseType}${params ? `(${params.replace(/\s+/g, "")})` : ""}${isArray ? "[]" : ""}`;
}

const SAFE_DEFAULT_KEYWORDS = new Set([
  "now()",
  "current_timestamp",
  "current_date",
  "current_time",
  "gen_random_uuid()",
  "uuid_generate_v4()",
  "true",
  "false",
  "null",
  "'{}'::jsonb",
  "'[]'::jsonb"
]);

export function assertSafeDefaultExpr(expr: string): string {
  const trimmed = expr.trim();
  if (!trimmed || /;|--|\/\*|\*\//.test(trimmed)) {
    throw new Error(`Unsafe default expression: "${expr}"`);
  }
  const lower = trimmed.toLowerCase();
  if (SAFE_DEFAULT_KEYWORDS.has(lower)) {
    return trimmed;
  }
  // Numeric literal
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
    return trimmed;
  }
  // Single-quoted string literal (properly escaped single quotes only)
  if (/^'([^']|'')*'$/.test(trimmed)) {
    return trimmed;
  }
  throw new Error(
    `Unsupported default expression "${expr}". Allowed defaults: numeric/string literals, true, false, null, now(), CURRENT_TIMESTAMP, CURRENT_DATE, gen_random_uuid(), '{}'::jsonb, '[]'::jsonb.`
  );
}

export const ColumnDefinitionSchema = z.object({
  name: z.string().min(1),
  type: z.string().min(1),
  comment: z.string().trim().min(1, "Per-column comment is required and must be non-empty"),
  nullable: z.boolean().optional().default(true),
  primary_key: z.boolean().optional().default(false),
  unique: z.boolean().optional().default(false),
  default: z.string().optional()
});

export type ColumnDefinition = z.infer<typeof ColumnDefinitionSchema>;

export const CreateTableInputSchema = z.object({
  table: z.string().min(1),
  table_comment: z.string().trim().min(1, "table_comment is required and must be non-empty"),
  columns: z.array(ColumnDefinitionSchema).min(1, "At least one column is required"),
  primary_key_columns: z.array(z.string().min(1)).optional()
});

export type CreateTableInput = z.infer<typeof CreateTableInputSchema>;

export function buildCreateTableStatements(input: CreateTableInput): {
  tableName: string;
  createSql: string;
  commentSqls: string[];
  enableAuditSql: string;
} {
  const parsed = CreateTableInputSchema.parse(input);
  const tableName = assertSafeIdentifier(parsed.table, "table");
  const tableComment = assertNonEmptyComment(parsed.table_comment, "table_comment");

  const seenCols = new Set<string>();
  const inlinePkCols: string[] = [];
  const colDefs: string[] = [];
  const commentSqls: string[] = [
    format("COMMENT ON TABLE public.%I IS %L", tableName, tableComment)
  ];

  for (const col of parsed.columns) {
    const colName = assertSafeIdentifier(col.name, "column");
    const lowerCol = colName.toLowerCase();
    if (seenCols.has(lowerCol)) {
      throw new Error(`Duplicate column name "${colName}"`);
    }
    seenCols.add(lowerCol);

    const colType = assertAllowedColumnType(col.type);
    const colComment = assertNonEmptyComment(col.comment, `comment for column "${colName}"`);

    const parts: string[] = [format("%I", colName), colType];
    if (col.primary_key) {
      inlinePkCols.push(colName);
    }
    if (col.nullable === false || col.primary_key) {
      parts.push("NOT NULL");
    }
    if (col.unique && !col.primary_key) {
      parts.push("UNIQUE");
    }
    if (col.default !== undefined && col.default.trim() !== "") {
      parts.push(`DEFAULT ${assertSafeDefaultExpr(col.default)}`);
    }

    colDefs.push(parts.join(" "));
    commentSqls.push(format("COMMENT ON COLUMN public.%I.%I IS %L", tableName, colName, colComment));
  }

  const pkCols = parsed.primary_key_columns && parsed.primary_key_columns.length > 0
    ? parsed.primary_key_columns.map((c) => {
        const safe = assertSafeIdentifier(c, "column");
        if (!seenCols.has(safe.toLowerCase())) {
          throw new Error(`primary_key_columns references unknown column "${safe}"`);
        }
        return safe;
      })
    : inlinePkCols;

  if (pkCols.length === 0) {
    throw new Error(
      "A primary key is required on every table (for supa_audit row tracking). Set primary_key: true on a column or pass primary_key_columns."
    );
  }

  colDefs.push(`PRIMARY KEY (${pkCols.map((c) => format("%I", c)).join(", ")})`);

  const createSql = format("CREATE TABLE public.%I (%s)", tableName, colDefs.join(", "));
  const enableAuditSql = format("SELECT audit.enable_tracking(%L::regclass)", `public.${tableName}`);

  return { tableName, createSql, commentSqls, enableAuditSql };
}

export const AlterTableOperationSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("add_column"),
    column: z.object({
      name: z.string().min(1),
      type: z.string().min(1),
      comment: z.string().trim().min(1, "comment is required on add_column"),
      nullable: z.boolean().optional().default(true),
      unique: z.boolean().optional().default(false),
      default: z.string().optional()
    })
  }),
  z.object({
    action: z.literal("rename_table"),
    new_name: z.string().min(1),
    table_comment: z.string().trim().min(1).optional()
  }),
  z.object({
    action: z.literal("rename_column"),
    column_name: z.string().min(1),
    new_name: z.string().min(1),
    comment: z.string().trim().min(1).optional()
  }),
  z.object({
    action: z.literal("set_table_comment"),
    table_comment: z.string().trim().min(1, "table_comment must be non-empty")
  }),
  z.object({
    action: z.literal("set_column_comment"),
    column_name: z.string().min(1),
    comment: z.string().trim().min(1, "comment must be non-empty")
  })
]);

export const AlterTableInputSchema = z.object({
  table: z.string().min(1),
  operation: AlterTableOperationSchema
});

export type AlterTableInput = z.infer<typeof AlterTableInputSchema>;

export function buildAlterTableStatements(input: unknown): {
  tableName: string;
  commandTag: string;
  objectIdentity: string;
  sqls: string[];
} {
  // Explicitly give a clear error if someone tries destructive operations
  if (input && typeof input === "object" && "operation" in input) {
    const op = (input as { operation?: { action?: string } }).operation;
    if (op?.action && /drop|truncate|delete/i.test(op.action)) {
      throw new Error(
        `Destructive DDL action "${op.action}" is blocked by alter_table. Only additive/safe operations (add_column, rename_table, rename_column, set_table_comment, set_column_comment) are allowed.`
      );
    }
  }

  const parsed = AlterTableInputSchema.parse(input);
  const tableName = assertSafeIdentifier(parsed.table, "table");
  const op = parsed.operation;

  switch (op.action) {
    case "add_column": {
      const colName = assertSafeIdentifier(op.column.name, "column");
      const colType = assertAllowedColumnType(op.column.type);
      const colComment = assertNonEmptyComment(op.column.comment, "comment");
      const parts: string[] = [format("ALTER TABLE public.%I ADD COLUMN %I", tableName, colName), colType];
      if (op.column.nullable === false) {
        parts.push("NOT NULL");
      }
      if (op.column.unique) {
        parts.push("UNIQUE");
      }
      if (op.column.default !== undefined && op.column.default.trim() !== "") {
        parts.push(`DEFAULT ${assertSafeDefaultExpr(op.column.default)}`);
      }
      return {
        tableName,
        commandTag: "ALTER TABLE",
        objectIdentity: `public.${tableName}`,
        sqls: [
          parts.join(" "),
          format("COMMENT ON COLUMN public.%I.%I IS %L", tableName, colName, colComment)
        ]
      };
    }
    case "rename_table": {
      const newName = assertSafeIdentifier(op.new_name, "table");
      const sqls = [format("ALTER TABLE public.%I RENAME TO %I", tableName, newName)];
      if (op.table_comment) {
        sqls.push(format("COMMENT ON TABLE public.%I IS %L", newName, op.table_comment.trim()));
      }
      return {
        tableName: newName,
        commandTag: "ALTER TABLE",
        objectIdentity: `public.${newName}`,
        sqls
      };
    }
    case "rename_column": {
      const oldCol = assertSafeIdentifier(op.column_name, "column");
      const newCol = assertSafeIdentifier(op.new_name, "column");
      const sqls = [format("ALTER TABLE public.%I RENAME COLUMN %I TO %I", tableName, oldCol, newCol)];
      if (op.comment) {
        sqls.push(format("COMMENT ON COLUMN public.%I.%I IS %L", tableName, newCol, op.comment.trim()));
      }
      return {
        tableName,
        commandTag: "ALTER TABLE",
        objectIdentity: `public.${tableName}`,
        sqls
      };
    }
    case "set_table_comment": {
      const comment = assertNonEmptyComment(op.table_comment, "table_comment");
      return {
        tableName,
        commandTag: "COMMENT",
        objectIdentity: `public.${tableName}`,
        sqls: [format("COMMENT ON TABLE public.%I IS %L", tableName, comment)]
      };
    }
    case "set_column_comment": {
      const colName = assertSafeIdentifier(op.column_name, "column");
      const comment = assertNonEmptyComment(op.comment, "comment");
      return {
        tableName,
        commandTag: "COMMENT",
        objectIdentity: `public.${tableName}.${colName}`,
        sqls: [format("COMMENT ON COLUMN public.%I.%I IS %L", tableName, colName, comment)]
      };
    }
  }
}

export type WhereValue =
  | string
  | number
  | boolean
  | null
  | {
      eq?: string | number | boolean | null;
      neq?: string | number | boolean;
      gt?: string | number;
      gte?: string | number;
      lt?: string | number;
      lte?: string | number;
      like?: string;
      ilike?: string;
      in?: Array<string | number | boolean>;
      is_null?: boolean;
    };

export type WhereFilter = Record<string, WhereValue>;

export function buildWhereClause(
  where: WhereFilter,
  startParamIndex = 1
): { clause: string; params: unknown[]; nextParamIndex: number } {
  const entries = Object.entries(where);
  if (entries.length === 0) {
    throw new Error("A non-empty where filter is required to prevent unfiltered table-wide mutations.");
  }

  const conditions: string[] = [];
  const params: unknown[] = [];
  let idx = startParamIndex;

  for (const [rawCol, val] of entries) {
    const col = format("%I", assertSafeIdentifier(rawCol, "column"));

    if (val === null) {
      conditions.push(`${col} IS NULL`);
    } else if (typeof val === "object" && !Array.isArray(val)) {
      const ops = Object.entries(val);
      if (ops.length === 0) {
        throw new Error(`Empty operator object for column "${rawCol}" in where filter.`);
      }
      for (const [op, opVal] of ops) {
        switch (op) {
          case "eq":
            if (opVal === null) {
              conditions.push(`${col} IS NULL`);
            } else {
              params.push(opVal);
              conditions.push(`${col} = $${idx++}`);
            }
            break;
          case "neq":
            params.push(opVal);
            conditions.push(`${col} <> $${idx++}`);
            break;
          case "gt":
            params.push(opVal);
            conditions.push(`${col} > $${idx++}`);
            break;
          case "gte":
            params.push(opVal);
            conditions.push(`${col} >= $${idx++}`);
            break;
          case "lt":
            params.push(opVal);
            conditions.push(`${col} < $${idx++}`);
            break;
          case "lte":
            params.push(opVal);
            conditions.push(`${col} <= $${idx++}`);
            break;
          case "like":
            params.push(opVal);
            conditions.push(`${col} LIKE $${idx++}`);
            break;
          case "ilike":
            params.push(opVal);
            conditions.push(`${col} ILIKE $${idx++}`);
            break;
          case "in":
            if (!Array.isArray(opVal) || opVal.length === 0) {
              throw new Error(`Operator "in" for column "${rawCol}" requires a non-empty array.`);
            }
            params.push(opVal);
            conditions.push(`${col} = ANY($${idx++})`);
            break;
          case "is_null":
            conditions.push(opVal ? `${col} IS NULL` : `${col} IS NOT NULL`);
            break;
          default:
            throw new Error(`Unsupported where operator "${op}" for column "${rawCol}".`);
        }
      }
    } else {
      params.push(val);
      conditions.push(`${col} = $${idx++}`);
    }
  }

  return {
    clause: conditions.join(" AND "),
    params,
    nextParamIndex: idx
  };
}

export function buildInsertStatement(
  table: string,
  rows: Array<Record<string, unknown>>
): { sql: string; params: unknown[] } {
  const tableName = assertSafeIdentifier(table, "table");
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new Error("rows must be a non-empty array of objects.");
  }

  const colSet = new Set<string>();
  for (const row of rows) {
    const keys = Object.keys(row);
    if (keys.length === 0) {
      throw new Error("Each row in insert_rows must have at least one column.");
    }
    for (const k of keys) {
      colSet.add(assertSafeIdentifier(k, "column"));
    }
  }

  const columns = Array.from(colSet);
  const params: unknown[] = [];
  let idx = 1;
  const valueTuples: string[] = [];

  for (const row of rows) {
    const placeholders: string[] = [];
    for (const col of columns) {
      if (Object.prototype.hasOwnProperty.call(row, col) && row[col] !== undefined) {
        params.push(row[col]);
        placeholders.push(`$${idx++}`);
      } else {
        placeholders.push("DEFAULT");
      }
    }
    valueTuples.push(`(${placeholders.join(", ")})`);
  }

  const colList = columns.map((c) => format("%I", c)).join(", ");
  const sql = format("INSERT INTO public.%I (%s) VALUES %s RETURNING *", tableName, colList, valueTuples.join(", "));
  return { sql, params };
}

export function buildUpdateStatement(
  table: string,
  set: Record<string, unknown>,
  where: WhereFilter
): { sql: string; params: unknown[] } {
  const tableName = assertSafeIdentifier(table, "table");
  const setEntries = Object.entries(set);
  if (setEntries.length === 0) {
    throw new Error("set must contain at least one column to update.");
  }

  const params: unknown[] = [];
  const assignments: string[] = [];
  let idx = 1;

  for (const [rawCol, val] of setEntries) {
    const col = format("%I", assertSafeIdentifier(rawCol, "column"));
    params.push(val);
    assignments.push(`${col} = $${idx++}`);
  }

  const { clause, params: whereParams } = buildWhereClause(where, idx);
  params.push(...whereParams);

  const sql = format(
    "UPDATE public.%I SET %s WHERE %s RETURNING *",
    tableName,
    assignments.join(", "),
    clause
  );
  return { sql, params };
}

export function buildDeleteStatement(
  table: string,
  where: WhereFilter
): { sql: string; params: unknown[] } {
  const tableName = assertSafeIdentifier(table, "table");
  const { clause, params } = buildWhereClause(where, 1);
  const sql = format("DELETE FROM public.%I WHERE %s RETURNING *", tableName, clause);
  return { sql, params };
}
