import format from "pg-format";
import { assertSafeIdentifier } from "./validators.js";

/** Minimal query interface satisfied by pg.PoolClient. */
export interface QueryableClient {
  query<T extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: unknown[]
  ): Promise<{ rows: T[]; rowCount: number | null }>;
}

/**
 * Columns for which at least one row supplied an explicit, non-null value.
 * Columns that are omitted or always null/undefined fall back to DEFAULT
 * (which calls nextval for serial/identity columns), so they cannot leave
 * an owned sequence behind.
 */
export function collectExplicitNonNullColumns(rows: Array<Record<string, unknown>>): string[] {
  const cols = new Set<string>();
  for (const row of rows) {
    for (const [key, value] of Object.entries(row ?? {})) {
      if (value === null || value === undefined) continue;
      cols.add(assertSafeIdentifier(key, "column"));
    }
  }
  return Array.from(cols);
}

export const OWNED_SEQUENCE_LOOKUP_SQL = `
  SELECT a.attname AS column_name,
         pg_get_serial_sequence(format('public.%I', c.relname), a.attname) AS sequence_name
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  JOIN pg_attribute a ON a.attrelid = c.oid
  WHERE n.nspname = 'public'
    AND c.relname = $1
    AND c.relkind IN ('r', 'p')
    AND a.attnum > 0
    AND NOT a.attisdropped
    AND a.attname = ANY($2::text[])
    AND pg_get_serial_sequence(format('public.%I', c.relname), a.attname) IS NOT NULL
`;

/**
 * Advance a sequence forward only: new value = GREATEST(current last_value, MAX(column)).
 * pg_sequences.last_value is NULL when the sequence has never been called, so it is
 * coalesced to 0. With is_called = true, the next nextval() returns the new value + 1.
 * Skipped entirely (no row) when the computed value is < 1, which setval would reject.
 * $1 is the sequence name (from pg_get_serial_sequence).
 */
export function buildAdvanceSequenceStatement(table: string, column: string): string {
  const tableName = assertSafeIdentifier(table, "table");
  const columnName = assertSafeIdentifier(column, "column");
  return format(
    `SELECT setval($1::regclass, s.v, true) AS last_value
     FROM (
       SELECT GREATEST(
         COALESCE((
           SELECT ps.last_value
           FROM pg_class sc
           JOIN pg_namespace sn ON sn.oid = sc.relnamespace
           JOIN pg_sequences ps ON ps.schemaname = sn.nspname AND ps.sequencename = sc.relname
           WHERE sc.oid = $1::regclass
         ), 0),
         COALESCE((SELECT MAX(%I) FROM public.%I), 0)
       )::bigint AS v
     ) s
     WHERE s.v >= 1`,
    columnName,
    tableName
  );
}

/**
 * After an INSERT that supplied explicit values, advance any owned sequence of
 * those columns so the next generated value cannot collide with an explicit one.
 * Must be called on the same client/transaction as the INSERT.
 * Returns the sequences that were considered.
 */
export async function advanceOwnedSequences(
  client: QueryableClient,
  table: string,
  rows: Array<Record<string, unknown>>
): Promise<Array<{ column: string; sequence: string }>> {
  const tableName = assertSafeIdentifier(table, "table");
  const explicitCols = collectExplicitNonNullColumns(rows);
  if (explicitCols.length === 0) return [];

  const found = await client.query<{ column_name: string; sequence_name: string }>(
    OWNED_SEQUENCE_LOOKUP_SQL,
    [tableName, explicitCols]
  );

  const advanced: Array<{ column: string; sequence: string }> = [];
  for (const { column_name, sequence_name } of found.rows) {
    // Serialize concurrent advances of the same sequence so a stale read of
    // last_value can never move it backward.
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1)::bigint)", [sequence_name]);
    await client.query(buildAdvanceSequenceStatement(tableName, column_name), [sequence_name]);
    advanced.push({ column: column_name, sequence: sequence_name });
  }
  return advanced;
}
