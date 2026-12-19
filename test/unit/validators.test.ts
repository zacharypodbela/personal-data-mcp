import { describe, it, expect } from "vitest";
import {
  assertSafeIdentifier,
  assertAllowedColumnType,
  buildCreateTableStatements,
  buildAlterTableStatements,
  buildInsertStatement,
  buildUpdateStatement,
  buildDeleteStatement
} from "../../src/sql/validators.js";

describe("SQL identifiers and types", () => {
  it("accepts valid snake_case identifiers", () => {
    expect(assertSafeIdentifier("blood_pressure_logs", "table")).toBe("blood_pressure_logs");
    expect(assertSafeIdentifier("systolic_mmhg", "column")).toBe("systolic_mmhg");
  });

  it("rejects unsafe or reserved identifiers", () => {
    expect(() => assertSafeIdentifier("audit.record_version", "table")).toThrow();
    expect(() => assertSafeIdentifier("users; DROP TABLE x", "table")).toThrow();
    expect(() => assertSafeIdentifier("audit", "table")).toThrow();
    expect(() => assertSafeIdentifier("_mcp_auth", "table")).toThrow();
    expect(() => assertSafeIdentifier("pg_tables", "table")).toThrow();
    expect(() => assertSafeIdentifier("123bad", "column")).toThrow();
  });

  it("validates Postgres column types safely", () => {
    expect(assertAllowedColumnType("text")).toBe("text");
    expect(assertAllowedColumnType("NUMERIC(10, 2)")).toBe("numeric(10,2)");
    expect(assertAllowedColumnType("timestamptz")).toBe("timestamptz");
    expect(assertAllowedColumnType("text[]")).toBe("text[]");
    expect(() => assertAllowedColumnType("text; DROP TABLE users")).toThrow();
    expect(() => assertAllowedColumnType("unknown_type")).toThrow();
  });
});

describe("buildCreateTableStatements", () => {
  it("builds CREATE TABLE, comments, and supa_audit tracking", () => {
    const res = buildCreateTableStatements({
      table: "bp_readings",
      table_comment: "Daily blood pressure readings",
      columns: [
        { name: "id", type: "bigserial", comment: "Primary key", primary_key: true, nullable: false, unique: false },
        { name: "systolic", type: "integer", comment: "Systolic pressure in mmHg", nullable: false, primary_key: false, unique: false },
        { name: "measured_at", type: "timestamptz", comment: "Measurement timestamp", nullable: false, primary_key: false, unique: false, default: "now()" }
      ]
    });

    expect(res.tableName).toBe("bp_readings");
    expect(res.createSql).toContain("CREATE TABLE public.bp_readings");
    expect(res.createSql).toContain("PRIMARY KEY (id)");
    expect(res.createSql).toContain("DEFAULT now()");
    expect(res.commentSqls).toHaveLength(4);
    expect(res.commentSqls[0]).toContain("COMMENT ON TABLE public.bp_readings IS 'Daily blood pressure readings'");
    expect(res.enableAuditSql).toBe("SELECT audit.enable_tracking('public.bp_readings'::regclass)");
  });

  it("rejects missing table_comment or column comment", () => {
    expect(() =>
      buildCreateTableStatements({
        table: "bp_readings",
        table_comment: "   ",
        columns: [{ name: "id", type: "bigserial", comment: "PK", primary_key: true, nullable: false, unique: false }]
      })
    ).toThrow();

    expect(() =>
      buildCreateTableStatements({
        table: "bp_readings",
        table_comment: "BP",
        columns: [{ name: "id", type: "bigserial", comment: "", primary_key: true, nullable: false, unique: false }]
      })
    ).toThrow();
  });

  it("rejects tables without a primary key", () => {
    expect(() =>
      buildCreateTableStatements({
        table: "no_pk",
        table_comment: "No primary key table",
        columns: [{ name: "note", type: "text", comment: "A note", primary_key: false, nullable: true, unique: false }]
      })
    ).toThrow(/primary key/i);
  });
});

describe("buildAlterTableStatements", () => {
  it("requires comment on add_column", () => {
    const ok = buildAlterTableStatements({
      table: "bp_readings",
      operation: {
        action: "add_column",
        column: { name: "notes", type: "text", comment: "Optional context notes" }
      }
    });
    expect(ok.sqls).toHaveLength(2);
    expect(ok.sqls[0]).toContain("ALTER TABLE public.bp_readings ADD COLUMN notes text");
    expect(ok.sqls[1]).toContain("COMMENT ON COLUMN public.bp_readings.notes IS 'Optional context notes'");

    expect(() =>
      buildAlterTableStatements({
        table: "bp_readings",
        operation: {
          action: "add_column",
          column: { name: "notes", type: "text", comment: "" }
        }
      })
    ).toThrow();
  });

  it("allows rename_column with optional comment", () => {
    const res = buildAlterTableStatements({
      table: "bp_readings",
      operation: { action: "rename_column", column_name: "notes", new_name: "context_notes" }
    });
    expect(res.sqls).toEqual(["ALTER TABLE public.bp_readings RENAME COLUMN notes TO context_notes"]);
  });

  it("blocks destructive operations like drop_column and drop_table", () => {
    expect(() =>
      buildAlterTableStatements({
        table: "bp_readings",
        operation: { action: "drop_column", column_name: "notes" }
      })
    ).toThrow(/blocked/i);

    expect(() =>
      buildAlterTableStatements({
        table: "bp_readings",
        operation: { action: "drop_table" }
      })
    ).toThrow(/blocked/i);
  });
});

describe("DML builders (insert/update/delete)", () => {
  it("builds parameterized INSERT", () => {
    const { sql, params } = buildInsertStatement("bp_readings", [
      { systolic: 120, diastolic: 80 },
      { systolic: 118 }
    ]);
    expect(sql).toBe("INSERT INTO public.bp_readings (systolic, diastolic) VALUES ($1, $2), ($3, DEFAULT) RETURNING *");
    expect(params).toEqual([120, 80, 118]);
  });

  it("builds parameterized UPDATE and rejects empty where", () => {
    const { sql, params } = buildUpdateStatement(
      "bp_readings",
      { systolic: 122 },
      { id: 5, notes: { is_null: true } }
    );
    expect(sql).toBe("UPDATE public.bp_readings SET systolic = $1 WHERE id = $2 AND notes IS NULL RETURNING *");
    expect(params).toEqual([122, 5]);

    expect(() => buildUpdateStatement("bp_readings", { systolic: 122 }, {})).toThrow(/non-empty where/i);
  });

  it("builds parameterized DELETE with operators and rejects empty where", () => {
    const { sql, params } = buildDeleteStatement("bp_readings", {
      id: { in: [1, 2, 3] },
      systolic: { gte: 100 }
    });
    expect(sql).toBe("DELETE FROM public.bp_readings WHERE id = ANY($1) AND systolic >= $2 RETURNING *");
    expect(params).toEqual([[1, 2, 3], 100]);

    expect(() => buildDeleteStatement("bp_readings", {})).toThrow(/non-empty where/i);
  });
});

import {
  assertSafeDefaultExpr,
  isLosslessTypeWidening
} from "../../src/sql/validators.js";

describe("alter_table nullability and default operations", () => {
  it("builds drop_not_null", () => {
    const res = buildAlterTableStatements({
      table: "bp_readings",
      operation: { action: "drop_not_null", column_name: "metric_val" }
    });
    expect(res.sqls).toEqual(["ALTER TABLE public.bp_readings ALTER COLUMN metric_val DROP NOT NULL"]);
    expect(res.commandTag).toBe("ALTER TABLE");
  });

  it("builds set_not_null", () => {
    const res = buildAlterTableStatements({
      table: "bp_readings",
      operation: { action: "set_not_null", column_name: "metric_val" }
    });
    expect(res.sqls).toEqual(["ALTER TABLE public.bp_readings ALTER COLUMN metric_val SET NOT NULL"]);
  });

  it("builds drop_default", () => {
    const res = buildAlterTableStatements({
      table: "bp_readings",
      operation: { action: "drop_default", column_name: "measured_at" }
    });
    expect(res.sqls).toEqual(["ALTER TABLE public.bp_readings ALTER COLUMN measured_at DROP DEFAULT"]);
  });

  it("builds set_default with safe defaults", () => {
    for (const [d, expected] of [
      ["now()", "now()"],
      ["CURRENT_TIMESTAMP", "CURRENT_TIMESTAMP"],
      ["gen_random_uuid()", "gen_random_uuid()"],
      ["0", "0"],
      ["'pending'", "'pending'"],
      ["'{}'::jsonb", "'{}'::jsonb"]
    ]) {
      const res = buildAlterTableStatements({
        table: "bp_readings",
        operation: { action: "set_default", column_name: "measured_at", default: d }
      });
      expect(res.sqls).toEqual([`ALTER TABLE public.bp_readings ALTER COLUMN measured_at SET DEFAULT ${expected}`]);
    }
  });

  it("rejects unsafe set_default expressions", () => {
    for (const d of [
      "now(); DROP TABLE bp_readings",
      "1 -- comment",
      "(SELECT password FROM users)",
      "random_func()",
      "'unterminated",
      "pg_sleep(10)"
    ]) {
      expect(() =>
        buildAlterTableStatements({
          table: "bp_readings",
          operation: { action: "set_default", column_name: "measured_at", default: d }
        })
      ).toThrow(/default/i);
      expect(() => assertSafeDefaultExpr(d)).toThrow();
    }
  });

  it("rejects unsafe identifiers in new operations", () => {
    for (const action of ["drop_not_null", "set_not_null", "drop_default"]) {
      expect(() =>
        buildAlterTableStatements({ table: "bp_readings", operation: { action, column_name: "x; DROP TABLE y" } })
      ).toThrow(/identifier/i);
    }
    expect(() =>
      buildAlterTableStatements({ table: "audit", operation: { action: "drop_not_null", column_name: "x" } })
    ).toThrow(/reserved/i);
  });

  it("still blocks destructive drop_column / drop_table / truncate", () => {
    for (const action of ["drop_column", "drop_table", "truncate", "drop_constraint"]) {
      expect(() => buildAlterTableStatements({ table: "bp_readings", operation: { action } })).toThrow(/blocked/i);
    }
  });
});

describe("alter_table alter_column_type", () => {
  it("builds the TYPE statement and flags the type change for runtime checking", () => {
    const res = buildAlterTableStatements({
      table: "bp_readings",
      operation: { action: "alter_column_type", column_name: "metric_val", new_type: "BIGINT" }
    });
    expect(res.sqls).toEqual(["ALTER TABLE public.bp_readings ALTER COLUMN metric_val TYPE bigint"]);
    expect(res.typeChange).toEqual({ columnName: "metric_val", newType: "bigint" });
  });

  it("normalizes requested types", () => {
    const res = buildAlterTableStatements({
      table: "bp_readings",
      operation: { action: "alter_column_type", column_name: "amount", new_type: "NUMERIC(12, 4)" }
    });
    expect(res.sqls[0]).toContain("TYPE numeric(12,4)");
  });

  it("rejects unsupported or unsafe target types", () => {
    expect(() =>
      buildAlterTableStatements({
        table: "bp_readings",
        operation: { action: "alter_column_type", column_name: "metric_val", new_type: "text; DROP TABLE x" }
      })
    ).toThrow();
    expect(() =>
      buildAlterTableStatements({
        table: "bp_readings",
        operation: { action: "alter_column_type", column_name: "metric_val", new_type: "xml" }
      })
    ).toThrow(/Unsupported/);
    expect(() =>
      buildAlterTableStatements({
        table: "bp_readings",
        operation: { action: "alter_column_type", column_name: "bad col", new_type: "text" }
      })
    ).toThrow(/identifier/);
  });

  it("does not flag typeChange for other operations", () => {
    const res = buildAlterTableStatements({
      table: "bp_readings",
      operation: { action: "drop_default", column_name: "metric_val" }
    });
    expect(res.typeChange).toBeUndefined();
  });
});

describe("assertLosslessTypeChange", () => {
  it("throws a descriptive error for lossy changes", async () => {
    const { assertLosslessTypeChange } = await import("../../src/sql/validators.js");
    expect(() => assertLosslessTypeChange("t", "c", "numeric", "integer")).toThrow(
      /from "numeric" to "integer" is not a lossless widening/
    );
    expect(() => assertLosslessTypeChange("t", "c", "integer", "bigint")).not.toThrow();
  });
});

describe("isLosslessTypeWidening", () => {
  const allowed: Array<[string, string]> = [
    // same type / aliases
    ["integer", "integer"],
    ["int4", "integer"],
    ["int", "int4"],
    ["varchar(50)", "character varying(50)"],
    ["numeric(8,2)", "decimal(8,2)"],
    ["timestamp without time zone", "timestamp"],
    ["timestamptz", "timestamp with time zone"],
    ["bool", "boolean"],
    // smallint
    ["smallint", "integer"],
    ["int2", "bigint"],
    ["smallint", "numeric"],
    ["smallint", "real"],
    ["smallint", "double precision"],
    ["smallint", "text"],
    // integer
    ["int4", "bigint"],
    ["integer", "numeric"],
    ["integer", "double precision"],
    ["integer", "float8"],
    ["integer", "text"],
    // bigint
    ["bigint", "numeric"],
    ["int8", "text"],
    // floats
    ["real", "double precision"],
    ["float4", "numeric"],
    ["real", "text"],
    ["double precision", "numeric"],
    ["float8", "text"],
    // numeric
    ["numeric(8,2)", "numeric"],
    ["numeric(8,2)", "numeric(12,4)"],
    ["numeric(8,2)", "numeric(8,2)"],
    ["numeric(8,2)", "decimal(10,2)"],
    ["numeric(10)", "numeric(12,2)"],
    ["numeric(8,2)", "text"],
    ["numeric", "text"],
    // varchar
    ["varchar(50)", "varchar(100)"],
    ["varchar(50)", "varchar"],
    ["character varying(50)", "text"],
    ["varchar", "text"],
    // temporal
    ["date", "timestamp"],
    ["date", "timestamptz"],
    ["date", "text"],
    ["timestamp", "timestamptz"],
    ["timestamp without time zone", "timestamp with time zone"],
    ["timestamp", "text"],
    ["timestamptz", "text"],
    ["time", "text"],
    // misc
    ["boolean", "text"],
    ["uuid", "text"],
    ["json", "jsonb"],
    ["json", "text"],
    ["jsonb", "text"],
    // arrays
    ["integer[]", "bigint[]"],
    ["varchar(10)[]", "text[]"]
  ];

  it.each(allowed)("allows %s -> %s", (from, to) => {
    expect(isLosslessTypeWidening(from, to)).toBe(true);
  });

  const rejected: Array<[string, string]> = [
    ["numeric", "integer"],
    ["numeric(8,2)", "integer"],
    ["double precision", "integer"],
    ["real", "integer"],
    ["timestamptz", "date"],
    ["timestamp", "date"],
    ["integer", "real"],
    ["bigint", "double precision"],
    ["bigint", "real"],
    ["bigint", "integer"],
    ["integer", "smallint"],
    ["varchar(50)", "varchar(20)"],
    ["varchar", "varchar(20)"],
    ["text", "integer"],
    ["text", "varchar(10)"],
    ["text", "varchar"],
    ["numeric", "numeric(8,2)"],
    ["numeric(8,2)", "numeric(8,1)"],
    ["numeric(8,2)", "numeric(9,4)"],
    ["double precision", "real"],
    ["integer", "numeric(8,2)"],
    ["bigint", "numeric(10,0)"],
    ["real", "numeric(10,2)"],
    ["jsonb", "json"],
    ["text", "jsonb"],
    ["integer[]", "integer"],
    ["bigint[]", "integer[]"],
    ["integer", "integer[]"]
  ];

  it.each(rejected)("rejects %s -> %s", (from, to) => {
    expect(isLosslessTypeWidening(from, to)).toBe(false);
  });
});
