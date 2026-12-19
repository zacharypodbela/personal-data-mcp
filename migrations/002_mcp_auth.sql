-- 002_mcp_auth.sql
-- Internal OAuth 2.1 persistence schema for MCP DCR clients, authorization codes,
-- pending GitHub OAuth state, and hashed access/refresh tokens.
-- Not exposed to list_tables, describe_table, or the read-only Postgres role.

CREATE SCHEMA IF NOT EXISTS _mcp_auth;

CREATE TABLE IF NOT EXISTS _mcp_auth.clients (
  client_id    text PRIMARY KEY,
  client_info  jsonb NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS _mcp_auth.pending_authorizations (
  state_id        text PRIMARY KEY,
  client_id       text NOT NULL REFERENCES _mcp_auth.clients(client_id) ON DELETE CASCADE,
  redirect_uri    text NOT NULL,
  code_challenge  text NOT NULL,
  client_state    text,
  scopes          text[] NOT NULL DEFAULT '{}',
  resource        text,
  expires_at      timestamptz NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS pending_authorizations_expires_idx
  ON _mcp_auth.pending_authorizations (expires_at);

CREATE TABLE IF NOT EXISTS _mcp_auth.authorization_codes (
  code_hash       text PRIMARY KEY,
  client_id       text NOT NULL REFERENCES _mcp_auth.clients(client_id) ON DELETE CASCADE,
  redirect_uri    text NOT NULL,
  code_challenge  text NOT NULL,
  scopes          text[] NOT NULL DEFAULT '{}',
  resource        text,
  subject         text NOT NULL,
  expires_at      timestamptz NOT NULL,
  consumed_at     timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS authorization_codes_expires_idx
  ON _mcp_auth.authorization_codes (expires_at);

CREATE TABLE IF NOT EXISTS _mcp_auth.tokens (
  token_hash   text PRIMARY KEY,
  token_type   text NOT NULL CHECK (token_type IN ('access', 'refresh')),
  client_id    text NOT NULL REFERENCES _mcp_auth.clients(client_id) ON DELETE CASCADE,
  subject      text NOT NULL,
  scopes       text[] NOT NULL DEFAULT '{}',
  resource     text,
  expires_at   timestamptz NOT NULL,
  revoked_at   timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS tokens_expires_idx
  ON _mcp_auth.tokens (expires_at);

CREATE INDEX IF NOT EXISTS tokens_client_id_idx
  ON _mcp_auth.tokens (client_id);
