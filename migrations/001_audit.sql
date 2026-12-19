-- 001_audit.sql
-- Installs supabase/supa_audit in the audit schema plus DDL audit logging.
-- Pure SQL, idempotent, safe on both managed Postgres (non-superuser) and self-hosted Postgres (superuser).

CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS "pgcrypto";

CREATE SCHEMA IF NOT EXISTS audit;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_type t
    JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = 'audit' AND t.typname = 'operation'
  ) THEN
    CREATE TYPE audit.operation AS ENUM ('INSERT', 'UPDATE', 'DELETE', 'TRUNCATE');
  END IF;
END
$$;

CREATE TABLE IF NOT EXISTS audit.record_version (
  id             bigserial PRIMARY KEY,
  record_id      uuid,
  old_record_id  uuid,
  op             audit.operation NOT NULL,
  ts             timestamptz NOT NULL DEFAULT now(),
  table_oid      oid NOT NULL,
  table_schema   name NOT NULL,
  table_name     name NOT NULL,
  record         jsonb,
  old_record     jsonb,
  CHECK (coalesce(record_id, old_record_id) IS NOT NULL OR op = 'TRUNCATE'),
  CHECK (op IN ('INSERT', 'UPDATE') = (record IS NOT NULL)),
  CHECK (op IN ('UPDATE', 'DELETE') = (old_record IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS record_version_ts_idx
  ON audit.record_version USING brin (ts);

CREATE INDEX IF NOT EXISTS record_version_table_oid_idx
  ON audit.record_version USING btree (table_oid);

CREATE INDEX IF NOT EXISTS record_version_record_id_idx
  ON audit.record_version USING btree (record_id)
  WHERE record_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS record_version_old_record_id_idx
  ON audit.record_version USING btree (old_record_id)
  WHERE old_record_id IS NOT NULL;

CREATE OR REPLACE FUNCTION audit.primary_key_columns(entity_oid oid)
  RETURNS text[]
  STABLE
  SECURITY DEFINER
  SET search_path = ''
  LANGUAGE sql
AS $$
  SELECT
    coalesce(
      array_agg(pa.attname::text ORDER BY pa.attnum),
      ARRAY[]::text[]
    ) AS column_names
  FROM pg_index pi
  JOIN pg_attribute pa
    ON pi.indrelid = pa.attrelid
   AND pa.attnum = ANY(pi.indkey)
  WHERE pi.indrelid = $1
    AND pi.indisprimary;
$$;

CREATE OR REPLACE FUNCTION audit.to_record_id(entity_oid oid, pkey_cols text[], rec jsonb)
  RETURNS uuid
  STABLE
  LANGUAGE sql
AS $$
  SELECT
    CASE
      WHEN rec IS NULL THEN NULL
      WHEN pkey_cols = ARRAY[]::text[] THEN public.uuid_generate_v4()
      ELSE (
        SELECT public.uuid_generate_v5(
          'fd62bc3d-8d6e-43c2-919c-802ba3762271'::uuid,
          (
            jsonb_build_array(to_jsonb($1))
            || jsonb_agg($3 ->> key_)
          )::text
        )
        FROM unnest($2) x(key_)
      )
    END;
$$;

CREATE OR REPLACE FUNCTION audit.insert_update_delete_trigger()
  RETURNS trigger
  SECURITY DEFINER
  SET search_path = ''
  LANGUAGE plpgsql
AS $$
DECLARE
  pkey_cols text[] = audit.primary_key_columns(TG_RELID);
  record_jsonb jsonb = to_jsonb(new);
  record_id uuid = audit.to_record_id(TG_RELID, pkey_cols, record_jsonb);
  old_record_jsonb jsonb = to_jsonb(old);
  old_record_id uuid = audit.to_record_id(TG_RELID, pkey_cols, old_record_jsonb);
BEGIN
  INSERT INTO audit.record_version(
    record_id,
    old_record_id,
    op,
    table_oid,
    table_schema,
    table_name,
    record,
    old_record
  )
  VALUES (
    record_id,
    old_record_id,
    TG_OP::audit.operation,
    TG_RELID,
    TG_TABLE_SCHEMA,
    TG_TABLE_NAME,
    record_jsonb,
    old_record_jsonb
  );
  RETURN coalesce(new, old);
END;
$$;

CREATE OR REPLACE FUNCTION audit.truncate_trigger()
  RETURNS trigger
  SECURITY DEFINER
  SET search_path = ''
  LANGUAGE plpgsql
AS $$
BEGIN
  INSERT INTO audit.record_version(
    op,
    table_oid,
    table_schema,
    table_name
  )
  VALUES (
    TG_OP::audit.operation,
    TG_RELID,
    TG_TABLE_SCHEMA,
    TG_TABLE_NAME
  );
  RETURN coalesce(old, new);
END;
$$;

CREATE OR REPLACE FUNCTION audit.enable_tracking(regclass)
  RETURNS void
  VOLATILE
  SECURITY DEFINER
  SET search_path = ''
  LANGUAGE plpgsql
AS $$
DECLARE
  statement_row text = format(
    'CREATE TRIGGER audit_i_u_d AFTER INSERT OR UPDATE OR DELETE ON %s FOR EACH ROW EXECUTE PROCEDURE audit.insert_update_delete_trigger();',
    $1
  );
  statement_stmt text = format(
    'CREATE TRIGGER audit_t AFTER TRUNCATE ON %s FOR EACH STATEMENT EXECUTE PROCEDURE audit.truncate_trigger();',
    $1
  );
  pkey_cols text[] = audit.primary_key_columns($1);
BEGIN
  IF pkey_cols = ARRAY[]::text[] THEN
    RAISE EXCEPTION 'Table % can not be audited because it has no primary key', $1;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger WHERE tgrelid = $1 AND tgname = 'audit_i_u_d'
  ) THEN
    EXECUTE statement_row;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger WHERE tgrelid = $1 AND tgname = 'audit_t'
  ) THEN
    EXECUTE statement_stmt;
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION audit.disable_tracking(regclass)
  RETURNS void
  VOLATILE
  SECURITY DEFINER
  SET search_path = ''
  LANGUAGE plpgsql
AS $$
DECLARE
  statement_row text = format('DROP TRIGGER IF EXISTS audit_i_u_d ON %s;', $1);
  statement_stmt text = format('DROP TRIGGER IF EXISTS audit_t ON %s;', $1);
BEGIN
  EXECUTE statement_row;
  EXECUTE statement_stmt;
END;
$$;

-- DDL audit log table
CREATE TABLE IF NOT EXISTS audit.ddl_log (
  id              bigserial PRIMARY KEY,
  ts              timestamptz NOT NULL DEFAULT now(),
  command_tag     text NOT NULL,
  object_type     text,
  schema_name     text,
  object_identity text,
  sql_text        text,
  details         jsonb NOT NULL DEFAULT '{}'::jsonb,
  executed_by     name NOT NULL DEFAULT current_user,
  source          text NOT NULL DEFAULT 'mcp'
);

CREATE INDEX IF NOT EXISTS ddl_log_ts_idx
  ON audit.ddl_log USING brin (ts);

CREATE INDEX IF NOT EXISTS ddl_log_object_identity_idx
  ON audit.ddl_log USING btree (object_identity);

CREATE OR REPLACE FUNCTION audit.log_ddl(
  p_command_tag text,
  p_object_type text,
  p_schema_name text,
  p_object_identity text,
  p_sql_text text,
  p_details jsonb DEFAULT '{}'::jsonb,
  p_source text DEFAULT 'mcp'
)
  RETURNS void
  VOLATILE
  SECURITY DEFINER
  SET search_path = ''
  LANGUAGE plpgsql
AS $$
BEGIN
  -- Avoid duplicate rows when native Postgres event trigger is installed and active
  IF p_source = 'mcp' AND EXISTS (
    SELECT 1 FROM pg_event_trigger WHERE evtname = 'audit_ddl_command_end' AND evtenabled <> 'D'
  ) THEN
    RETURN;
  END IF;

  INSERT INTO audit.ddl_log(
    command_tag,
    object_type,
    schema_name,
    object_identity,
    sql_text,
    details,
    executed_by,
    source
  )
  VALUES (
    p_command_tag,
    p_object_type,
    p_schema_name,
    p_object_identity,
    p_sql_text,
    coalesce(p_details, '{}'::jsonb),
    session_user,
    p_source
  );
END;
$$;

-- Native Postgres DDL event trigger (installed automatically when run as superuser;
-- on managed Postgres without superuser, MCP create_table/alter_table log via audit.log_ddl)
CREATE OR REPLACE FUNCTION audit.ddl_command_end_trigger()
  RETURNS event_trigger
  SECURITY DEFINER
  SET search_path = ''
  LANGUAGE plpgsql
AS $$
DECLARE
  cmd record;
BEGIN
  FOR cmd IN SELECT * FROM pg_event_trigger_ddl_commands() LOOP
    IF cmd.schema_name IS DISTINCT FROM '_mcp_auth' AND cmd.schema_name IS DISTINCT FROM 'audit' THEN
      INSERT INTO audit.ddl_log(
        command_tag,
        object_type,
        schema_name,
        object_identity,
        sql_text,
        executed_by,
        source
      )
      VALUES (
        cmd.command_tag,
        cmd.object_type,
        cmd.schema_name,
        cmd.object_identity,
        current_query(),
        session_user,
        'event_trigger'
      );
    END IF;
  END LOOP;
END;
$$;

DO $$
BEGIN
  IF (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    IF NOT EXISTS (SELECT 1 FROM pg_event_trigger WHERE evtname = 'audit_ddl_command_end') THEN
      CREATE EVENT TRIGGER audit_ddl_command_end
        ON ddl_command_end
        WHEN TAG IN ('CREATE TABLE', 'ALTER TABLE', 'DROP TABLE', 'COMMENT')
        EXECUTE FUNCTION audit.ddl_command_end_trigger();
    END IF;
  ELSE
    RAISE NOTICE 'Skipping native CREATE EVENT TRIGGER (requires superuser); MCP DDL operations will log to audit.ddl_log via audit.log_ddl().';
  END IF;
END
$$;

-- Helpful native Postgres comments surfaced by list_tables and describe_table
COMMENT ON TABLE audit.record_version IS
  'Immutable row-level audit log (supabase/supa_audit) capturing every INSERT, UPDATE, DELETE, and TRUNCATE on tracked public tables as JSONB snapshots. Read-only for agents. Query with query_sql (e.g. SELECT ts, op, old_record, record FROM audit.record_version WHERE table_name = ''your_table'' ORDER BY ts DESC LIMIT 20). To restore a deleted or overwritten row, inspect old_record via query_sql and write it back using normal insert_rows or update_rows (the restore itself is logged).';

COMMENT ON COLUMN audit.record_version.id IS 'Monotonic audit event ID.';
COMMENT ON COLUMN audit.record_version.record_id IS 'Deterministic UUIDv5 of the new row primary key (NULL on DELETE/TRUNCATE).';
COMMENT ON COLUMN audit.record_version.old_record_id IS 'Deterministic UUIDv5 of the previous row primary key (NULL on INSERT/TRUNCATE).';
COMMENT ON COLUMN audit.record_version.op IS 'Operation type: INSERT, UPDATE, DELETE, or TRUNCATE.';
COMMENT ON COLUMN audit.record_version.ts IS 'UTC timestamp when the change was committed.';
COMMENT ON COLUMN audit.record_version.table_oid IS 'Postgres OID of the tracked table.';
COMMENT ON COLUMN audit.record_version.table_schema IS 'Schema name of the tracked table (typically public).';
COMMENT ON COLUMN audit.record_version.table_name IS 'Table name of the tracked table.';
COMMENT ON COLUMN audit.record_version.record IS 'Full JSONB snapshot of the row after INSERT or UPDATE (NULL on DELETE).';
COMMENT ON COLUMN audit.record_version.old_record IS 'Full JSONB snapshot of the row before UPDATE or DELETE (NULL on INSERT). Use this to inspect prior values or restore data via insert_rows/update_rows.';

COMMENT ON TABLE audit.ddl_log IS
  'Immutable schema-change (DDL) audit log recording CREATE TABLE, ALTER TABLE, and COMMENT operations on public tables. Read-only for agents. Query with query_sql (e.g. SELECT ts, command_tag, object_identity, sql_text FROM audit.ddl_log ORDER BY ts DESC LIMIT 20) to inspect schema history.';

COMMENT ON COLUMN audit.ddl_log.id IS 'Monotonic DDL audit event ID.';
COMMENT ON COLUMN audit.ddl_log.ts IS 'UTC timestamp when the DDL statement executed.';
COMMENT ON COLUMN audit.ddl_log.command_tag IS 'SQL command tag (e.g. CREATE TABLE, ALTER TABLE, COMMENT).';
COMMENT ON COLUMN audit.ddl_log.object_type IS 'Postgres object type affected (e.g. table, column).';
COMMENT ON COLUMN audit.ddl_log.schema_name IS 'Schema name of the affected object.';
COMMENT ON COLUMN audit.ddl_log.object_identity IS 'Fully qualified object name (e.g. public.workouts).';
COMMENT ON COLUMN audit.ddl_log.sql_text IS 'Executed DDL SQL text.';
COMMENT ON COLUMN audit.ddl_log.details IS 'Structured JSONB details about the DDL operation.';
COMMENT ON COLUMN audit.ddl_log.executed_by IS 'Postgres session user that executed the DDL.';
COMMENT ON COLUMN audit.ddl_log.source IS 'Origin of the DDL audit entry (event_trigger or mcp).';
