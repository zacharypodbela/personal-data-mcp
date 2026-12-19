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
