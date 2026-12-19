-- 003_roles_and_privileges.sql
-- Locks down _mcp_auth from read-only roles (using both privilege revocation and
-- Row Level Security so even roles inheriting pg_read_all_data cannot read auth rows)
-- and ensures personal_data_ro has SELECT-only access on public and audit schemas.

REVOKE ALL ON SCHEMA _mcp_auth FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA _mcp_auth FROM PUBLIC;

-- Enable Row Level Security on all _mcp_auth tables with no permissive policies.
-- Table owner (app role / schema_admin) bypasses RLS automatically; non-owner roles
-- (including roles inheriting pg_read_all_data on managed Postgres) see 0 rows.
ALTER TABLE _mcp_auth.clients ENABLE ROW LEVEL SECURITY;
ALTER TABLE _mcp_auth.pending_authorizations ENABLE ROW LEVEL SECURITY;
ALTER TABLE _mcp_auth.authorization_codes ENABLE ROW LEVEL SECURITY;
ALTER TABLE _mcp_auth.tokens ENABLE ROW LEVEL SECURITY;

-- Protect audit tables from direct writes by PUBLIC
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON audit.record_version FROM PUBLIC;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON audit.ddl_log FROM PUBLIC;

DO $$
DECLARE
  r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['personal_data_ro'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      BEGIN
        EXECUTE format('REVOKE ALL ON SCHEMA _mcp_auth FROM %I', r);
        EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA _mcp_auth FROM %I', r);
        EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA _mcp_auth FROM %I', r);

        EXECUTE format('GRANT USAGE ON SCHEMA public, audit TO %I', r);
        EXECUTE format('GRANT SELECT ON ALL TABLES IN SCHEMA public TO %I', r);
        EXECUTE format('GRANT SELECT ON ALL TABLES IN SCHEMA audit TO %I', r);
        EXECUTE format('REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON audit.record_version FROM %I', r);
        EXECUTE format('REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON audit.ddl_log FROM %I', r);

        EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO %I', r);
        EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA audit GRANT SELECT ON TABLES TO %I', r);
      EXCEPTION WHEN OTHERS THEN
        RAISE NOTICE 'Skipped role privilege change for %: %', r, SQLERRM;
      END;
    END IF;
  END LOOP;
END
$$;
