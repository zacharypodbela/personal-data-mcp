# personal-data-mcp

A thin, domain-agnostic Personal Data MCP server backed by PostgreSQL, with built-in OAuth 2.1 (PKCE + Dynamic Client Registration), single-owner GitHub OAuth login, and automatic row + DDL audit history via `supabase/supa_audit`.

## Architecture

- **Runtime:** TypeScript on Node 22
- **MCP Transport:** `@modelcontextprotocol/sdk` `StreamableHTTPServerTransport` in stateless mode (`sessionIdGenerator: undefined`) so scale-to-zero never drops sessions.
- **Auth:** `@modelcontextprotocol/sdk` `mcpAuthRouter` on Express, backed by a private `_mcp_auth` Postgres schema (protected by Row Level Security from the read-only role) and gated by a GitHub OAuth App allowlisted to a single numeric GitHub user ID (`ALLOWED_GITHUB_USER_ID`).
- **Database:** Real PostgreSQL tables per domain in `public`, native `COMMENT ON TABLE` / `COMMENT ON COLUMN` metadata, and immutable `audit.record_version` + `audit.ddl_log` history.

## MCP Tools (8 total)

- **Schema:** `list_tables`, `describe_table`, `create_table` (requires non-empty `table_comment`, per-column `comment`, and primary key; auto-enables `supa_audit`), `alter_table` (non-destructive ops only: `add_column` with required `comment`, `rename_table`, `rename_column`, `set_table_comment`, `set_column_comment`, `drop_not_null`, `set_not_null`, `set_default`, `drop_default`, `alter_column_type` restricted to lossless type widenings; blocks `DROP TABLE` / `DROP COLUMN` / `TRUNCATE`)
- **Data:** `query_sql` (read-only role + `BEGIN TRANSACTION READ ONLY` + `statement_timeout` + row cap), `insert_rows`, `update_rows` (requires non-empty `where`), `delete_rows` (requires non-empty `where`)

## Self-Hosting Setup

1. Copy `.env.example` to `.env` and configure:
   - `DATABASE_URL` (app role owning `public` and `_mcp_auth`)
   - `DATABASE_READONLY_URL` (read-only role with `SELECT` on `public` and `audit`, no access to `_mcp_auth`)
   - `PUBLIC_BASE_URL` (e.g. `https://your-app.fly.dev`)
   - `ALLOWED_GITHUB_USER_ID` (your numeric GitHub ID: `gh api user --jq .id`)
   - `OAUTH_SIGNING_SECRET` (random >=32-byte hex string)
2. Create a GitHub OAuth App (**GitHub -> Settings -> Developer settings -> OAuth Apps -> New OAuth App**):
   - **Homepage URL:** `${PUBLIC_BASE_URL}`
   - **Authorization callback URL:** `${PUBLIC_BASE_URL}/auth/github/callback`
   - Set `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET` in your environment / Fly secrets.
3. Run migrations:
   ```bash
   npm ci
   npm run migrate
   ```
4. Build and run tests:
   ```bash
   npm run build
   npm test
   ```
