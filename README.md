# Personal Data MCP

An agent-first, harness-agnostic approach to managing your personal data: A single generic Postgres database with schema editing, read, and write tools exposed directly over MCP. Agents can manipulate and leverage this data during voice or text chat. When I need a UI, I have Claude generate MCP-connected Artifacts on the fly.

Since switching to this setup I've deleted all my single-purpose personal tracker apps. Workouts, Health tracking, Movie ratings, Home inventory management, Personal accounting, etc. all live inside my database.

Design principles:

- Generic tools allow for any use case
- Metadata is stored in Postgres-native comments enabling agents to easily understand how to interact with your data without the need for external skills or documentation
- Immutable append-only Audit log of every write allows your agents to delete data and change schema without fear of data loss
- Serverless architecture keeps the cost of the thin MCP server low

In this repo I use GitHub OAuth for authentication, Fly.io for hosting, and Node for my thin MCP Server, but you can easily have your agent fork this to use different underlying technologies. I've made it public mainly to share the architecture and concept. (The code itself is not really very interesting or hard to generate.)

## Quick Start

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
3. Install and build:
   ```bash
   npm ci
   npm run build
   ```
4. Start the server (migrations run automatically on startup):
   ```bash
   npm start
   ```

## Core MCP Tools (8 total)

- **Schema:** `list_tables`, `describe_table`, `create_table` (requires non-empty `table_comment`, per-column `comment`, and primary key; auto-enables `supa_audit`), `alter_table` (non-destructive ops only: `add_column` with required `comment`, `rename_table`, `rename_column`, `set_table_comment`, `set_column_comment`, `drop_not_null`, `set_not_null`, `set_default`, `drop_default`, `alter_column_type` restricted to lossless type widenings; blocks `DROP TABLE` / `DROP COLUMN` / `TRUNCATE`)
- **Data:** `query_sql` (read-only role + `BEGIN TRANSACTION READ ONLY` + `statement_timeout` + row cap), `insert_rows`, `update_rows` (requires non-empty `where`), `delete_rows` (requires non-empty `where`)

## Optional Add-On: Agent Skills (`ENABLE_SKILLS`)

In addition to wanting my data available across all my agents using different harnesses, I also wanted my skills to be available globally. This is definitely bad separation of concerns as this is an entirely different problem to solve with needs that may evolve in a completely different direction, but when I thought about how I would solve this today, it was also with a Postgres db to hold the skills, an MCP server allowing agents to read and write the db, and an audit log to capture changes if I need to revert them. So I extended the project to include this optional add-on.

Agent Skills support is **disabled by default** (`ENABLE_SKILLS=false` / unset) so self-hosters who only want personal data tables never see extra tools, SEP-2640 capabilities, or a `skills` schema in Postgres.

Set `ENABLE_SKILLS=true` to opt in:
- **Startup migration:** Automatically applies `migrations/skills/001_skills.sql` (creating the dedicated `skills` schema, `skills.skills` table for single-file `SKILL.md` skills, `supa_audit` tracking, and `SELECT` grants for `personal_data_ro`).
- **Native SEP-2640 (`io.modelcontextprotocol/skills`):** Attaches SDK v2's `SkillsExtension` serving `skills/list`, `skills/get`, and `resources/read` (`skill://<name>/SKILL.md`) with verified SHA-256 digests.
- **5 MCP tools (13 total when enabled):** `list_skills` (progressive disclosure), `get_skill`, `insert_skill`, `update_skill`, `delete_skill` (hard delete; deleted rows remain in `audit.record_version` and can be inspected via `query_sql` and restored with `insert_skill`).
- **Schema isolation:** `list_tables`, `describe_table`, and all data write tools only target `public`/`audit`; `query_sql` is the single read-only overlap vector for inspecting `skills.skills` and `audit.record_version`.
