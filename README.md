# personal-data-mcp

## Overview

An agent-first, harness-agnostic approach to managing your personal data: A single generic Postgres database with schema editing, read, and write tools exposed directly over MCP. Agents can manipulate and leverage this data during voice or text chat. When I need a UI, I have Claude generate MCP-connected Artifacts on the fly.

Since switching to this setup I've deleted all my single-purpose personal tracker apps. Workouts, Health tracking, Movie ratings, Home inventory management, Personal accounting, etc. all live inside my database.

Design principles:

- Generic tools allow for any use case
- Metadata is stored in Postgres-native comments enabling agents to easily understand how to interact with your data without the need for external skills or documentation
- Immutable append-only Audit log of every write allows your agents to delete data and change schema without fear of data loss
- Serverless architecture keeps the cost of the thin MCP server low

## Architecture

- **Runtime:** TypeScript on Node 22
- **MCP SDK & Transport:** `@modelcontextprotocol/server` v2 + `@modelcontextprotocol/node` `NodeStreamableHTTPServerTransport` in stateless mode (`sessionIdGenerator: undefined`) so scale-to-zero never drops sessions.
- **Auth:** `@modelcontextprotocol/server-legacy/auth` `mcpAuthRouter` on Express, backed by a private `_mcp_auth` Postgres schema (protected by Row Level Security from the read-only role) and gated by a GitHub OAuth App allowlisted to a single numeric GitHub user ID (`ALLOWED_GITHUB_USER_ID`).
- **Database:** Real PostgreSQL tables per domain in `public`, native `COMMENT ON TABLE` / `COMMENT ON COLUMN` metadata, and immutable `audit.record_version` + `audit.ddl_log` history. Idempotent migrations run automatically on server startup.

## Core MCP Tools (8 total)

- **Schema:** `list_tables`, `describe_table`, `create_table` (requires non-empty `table_comment`, per-column `comment`, and primary key; auto-enables `supa_audit`), `alter_table` (non-destructive ops only: `add_column` with required `comment`, `rename_table`, `rename_column`, `set_table_comment`, `set_column_comment`, `drop_not_null`, `set_not_null`, `set_default`, `drop_default`, `alter_column_type` restricted to lossless type widenings; blocks `DROP TABLE` / `DROP COLUMN` / `TRUNCATE`)
- **Data:** `query_sql` (read-only role + `BEGIN TRANSACTION READ ONLY` + `statement_timeout` + row cap), `insert_rows`, `update_rows` (requires non-empty `where`), `delete_rows` (requires non-empty `where`)

## Optional Add-On: Agent Skills (`ENABLE_SKILLS`)

Agent Skills support is **disabled by default** (`ENABLE_SKILLS=false` / unset) so self-hosters who only want personal data tables never see extra tools, SEP-2640 capabilities, or a `skills` schema in Postgres.

Set `ENABLE_SKILLS=true` to opt in:
- **Startup migration:** Automatically applies `migrations/skills/001_skills.sql` (creating the dedicated `skills` schema, `skills.skills` table for single-file `SKILL.md` skills, `supa_audit` tracking, and `SELECT` grants for `personal_data_ro`).
- **Native SEP-2640 (`io.modelcontextprotocol/skills`):** Attaches SDK v2's `SkillsExtension` serving `skills/list`, `skills/get`, and `resources/read` (`skill://<name>/SKILL.md`) with verified SHA-256 digests.
- **5 MCP tools (13 total when enabled):** `list_skills` (progressive disclosure), `get_skill`, `insert_skill`, `update_skill`, `delete_skill` (hard delete; deleted rows remain in `audit.record_version` and can be inspected via `query_sql` and restored with `insert_skill`).
- **Schema isolation:** `list_tables`, `describe_table`, and all data write tools only target `public`/`audit`; `query_sql` is the single read-only overlap vector for inspecting `skills.skills` and `audit.record_version`.

## Self-Hosting Setup

1. Copy `.env.example` to `.env` and configure:
   - `DATABASE_URL` (app role owning `public` and `_mcp_auth`)
   - `DATABASE_READONLY_URL` (read-only role with `SELECT` on `public` and `audit`, no access to `_mcp_auth`)
   - `PUBLIC_BASE_URL` (e.g. `https://your-app.fly.dev`)
   - `ALLOWED_GITHUB_USER_ID` (your numeric GitHub ID: `gh api user --jq .id`)
   - `OAUTH_SIGNING_SECRET` (random >=32-byte hex string)
   - `ENABLE_SKILLS` *(optional, default `false`)* — set to `true` to enable the Agent Skills add-on (note: the committed `fly.toml` sets `ENABLE_SKILLS = "true"` for the author's deployment; remove or set to `"false"` if you don't want skills).
2. Create a GitHub OAuth App (**GitHub -> Settings -> Developer settings -> OAuth Apps -> New OAuth App**):
   - **Homepage URL:** `${PUBLIC_BASE_URL}`
   - **Authorization callback URL:** `${PUBLIC_BASE_URL}/auth/github/callback`
   - Set `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET` in your environment / Fly secrets.
3. Build and run tests:
   ```bash
   npm ci
   npm run build
   npm test
   ```
4. Start the server (idempotent migrations run automatically on startup, or run `npm run migrate` manually):
   ```bash
   npm start
   ```
