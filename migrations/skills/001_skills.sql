-- migrations/skills/001_skills.sql
-- Optional Agent Skills schema (applied only when ENABLE_SKILLS=true).
-- Stores single-file SKILL.md skills in a dedicated skills schema with supa_audit
-- tracking and read-only access for personal_data_ro (query_sql overlap vector).

CREATE SCHEMA IF NOT EXISTS skills;

CREATE TABLE IF NOT EXISTS skills.skills (
  name              text PRIMARY KEY
                    CHECK (name ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND char_length(name) <= 64),
  description       text NOT NULL
                    CHECK (char_length(trim(description)) BETWEEN 1 AND 1024),
  body              text NOT NULL,
  frontmatter_extra jsonb NOT NULL DEFAULT '{}'::jsonb
                    CHECK (jsonb_typeof(frontmatter_extra) = 'object'),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE skills.skills IS
  'Agent Skills served via SEP-2640 (skill://<name>/SKILL.md) and MCP skill tools. Managed via insert_skill / update_skill / delete_skill; version history is in audit.record_version.';

SELECT audit.enable_tracking('skills.skills'::regclass);

DO $$
DECLARE
  r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['personal_data_ro'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      BEGIN
        EXECUTE format('GRANT USAGE ON SCHEMA skills TO %I', r);
        EXECUTE format('GRANT SELECT ON ALL TABLES IN SCHEMA skills TO %I', r);
        EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA skills GRANT SELECT ON TABLES TO %I', r);
      EXCEPTION WHEN OTHERS THEN
        RAISE NOTICE 'Skipped role privilege change for %: %', r, SQLERRM;
      END;
    END IF;
  END LOOP;
END
$$;
