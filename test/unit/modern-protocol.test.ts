import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import { GitHubOAuthServerProvider } from "../../src/auth/provider.js";
import { InMemoryOAuthStore } from "../../src/auth/store.js";
import type { AppConfig } from "../../src/config.js";
import type { DatabasePools } from "../../src/db.js";
import { InMemorySkillStore } from "../../src/skills/store.js";

// Claude's Skills over MCP requires MCP revision 2026-07-28 served over
// Streamable HTTP, the Skills extension declared in server/discover, and
// skills/list, skills/get and resources/read. These tests exercise the real
// HTTP endpoint (auth stubbed) in both protocol eras.

const SKILLS_ID = "io.modelcontextprotocol/skills";
const URI = "skill://book-haircut/SKILL.md";
const MODERN_META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": {}
};

function makeConfig(enableSkills: boolean): AppConfig {
  return {
    port: 0,
    databaseUrl: "postgres://unused",
    databaseReadonlyUrl: "postgres://unused",
    publicBaseUrl: "http://localhost",
    oauthSigningSecret: "test-signing-secret",
    pgPoolMaxRw: 4,
    pgPoolMaxRo: 3,
    queryStatementTimeoutMs: 10000,
    queryDefaultRowLimit: 500,
    queryMaxRowLimit: 5000,
    enableSkills
  };
}

function makeFakeDb(): DatabasePools {
  const pool = {
    query: async () => ({ rows: [], rowCount: 0, fields: [] }),
    connect: async () => ({ query: async () => ({ rows: [], rowCount: 0, fields: [] }), release: () => {} })
  };
  return {
    rwPool: pool as unknown as DatabasePools["rwPool"],
    roPool: pool as unknown as DatabasePools["roPool"],
    checkHealth: async () => {},
    close: async () => {}
  };
}

let running: Server | undefined;
afterEach(async () => {
  if (running) await new Promise<void>((resolve) => running!.close(() => resolve()));
  running = undefined;
});

async function startServer(enableSkills = true) {
  const store = new InMemorySkillStore();
  await store.insertSkill({ name: "book-haircut", description: "Book a haircut", body: "# Haircut" });
  const authProvider = new GitHubOAuthServerProvider(new InMemoryOAuthStore(), {});
  (authProvider as unknown as { verifyAccessToken: unknown }).verifyAccessToken = async (token: string) => {
    if (token !== "test-token") throw new Error("invalid");
    return { token, clientId: "test", scopes: [], expiresAt: Math.floor(Date.now() / 1000) + 3600 };
  };
  const app = createApp({ config: makeConfig(enableSkills), db: makeFakeDb(), authProvider, skillStore: store });
  running = await new Promise<Server>((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  return `http://127.0.0.1:${(running.address() as AddressInfo).port}/mcp`;
}

async function post(url: string, body: unknown, headers: Record<string, string> = {}, auth = true) {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(auth ? { authorization: "Bearer test-token" } : {}),
      ...headers
    },
    body: JSON.stringify(body)
  });
  const text = await res.text();
  let json: any;
  if (text.startsWith("event:")) {
    const line = text.split("\n").find((l) => l.startsWith("data:"));
    json = line ? JSON.parse(line.slice(5)) : undefined;
  } else if (text) {
    try { json = JSON.parse(text); } catch { json = text; }
  }
  return { status: res.status, json };
}

const modernHeaders = (method: string, name?: string) => ({
  "mcp-protocol-version": "2026-07-28",
  "mcp-method": method,
  ...(name ? { "mcp-name": name } : {})
});
const modern = (id: number, method: string, params: Record<string, unknown> = {}) => ({
  jsonrpc: "2.0",
  id,
  method,
  params: { ...params, _meta: MODERN_META }
});
const legacyHeaders = { "mcp-protocol-version": "2025-11-25" };

describe("MCP revision 2026-07-28 over Streamable HTTP (Skills over MCP)", () => {
  it("answers server/discover with supportedVersions 2026-07-28 and the Skills extension", async () => {
    const url = await startServer(true);
    const { status, json } = await post(url, modern(1, "server/discover"), modernHeaders("server/discover"));
    expect(status).toBe(200);
    expect(json.result.supportedVersions).toContain("2026-07-28");
    expect(json.result.capabilities.extensions[SKILLS_ID]).toBeDefined();
    expect(json.result.capabilities.resources).toBeDefined();
    expect(json.result.resultType).toBe("complete");
  });

  it("serves skills/list, skills/get and resources/read on 2026-07-28 with resultType, ttlMs and cacheScope", async () => {
    const url = await startServer(true);

    const list = await post(url, modern(2, "skills/list"), modernHeaders("skills/list"));
    expect(list.status).toBe(200);
    expect(list.json.result.skills.map((s: any) => s.uri)).toEqual([URI]);
    expect(list.json.result.skills[0].frontmatter).toMatchObject({ name: "book-haircut", description: "Book a haircut" });
    expect(list.json.result.skills[0].resources[0].digest).toMatch(/^sha256:[0-9a-f]{64}$/);

    const get = await post(url, modern(3, "skills/get", { uri: URI }), modernHeaders("skills/get", URI));
    expect(get.status).toBe(200);
    expect(get.json.result.skill.uri).toBe(URI);

    const read = await post(url, modern(4, "resources/read", { uri: URI }), modernHeaders("resources/read", URI));
    expect(read.status).toBe(200);
    expect(read.json.result.contents).toHaveLength(1);
    expect(read.json.result.contents[0].uri).toBe(URI);
    expect(read.json.result.contents[0].text).toContain("name: book-haircut");

    for (const r of [list, get, read]) {
      expect(r.json.result.resultType).toBe("complete");
      expect(typeof r.json.result.ttlMs).toBe("number");
      expect(["public", "private"]).toContain(r.json.result.cacheScope);
    }
  });

  it("serves tools/call on 2026-07-28", async () => {
    const url = await startServer(true);
    const { status, json } = await post(
      url,
      modern(5, "tools/call", { name: "list_skills", arguments: {} }),
      modernHeaders("tools/call", "list_skills")
    );
    expect(status).toBe(200);
    expect(json.result.structuredContent.skills.map((s: any) => s.name)).toEqual(["book-haircut"]);
  });

  it("does not declare the Skills extension on server/discover when ENABLE_SKILLS=false", async () => {
    const url = await startServer(false);
    const { status, json } = await post(url, modern(1, "server/discover"), modernHeaders("server/discover"));
    expect(status).toBe(200);
    expect(json.result.capabilities.extensions?.[SKILLS_ID]).toBeUndefined();
  });

  it("still requires a bearer token for 2026-07-28 requests", async () => {
    const url = await startServer(true);
    const { status } = await post(url, modern(1, "server/discover"), modernHeaders("server/discover"), false);
    expect(status).toBe(401);
  });
});

describe("2025-era clients keep working (stateless initialize handshake)", () => {
  it("answers initialize and serves skills methods on 2025-11-25", async () => {
    const url = await startServer(true);
    const init = await post(url, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "1" } }
    });
    expect(init.status).toBe(200);
    expect(init.json.result.protocolVersion).toBe("2025-11-25");
    expect(init.json.result.capabilities.extensions[SKILLS_ID]).toBeDefined();

    const list = await post(url, { jsonrpc: "2.0", id: 2, method: "skills/list", params: {} }, legacyHeaders);
    expect(list.status).toBe(200);
    expect(list.json.result.skills[0].uri).toBe(URI);

    const tools = await post(url, { jsonrpc: "2.0", id: 3, method: "tools/list", params: {} }, legacyHeaders);
    expect(tools.status).toBe(200);
    expect(tools.json.result.tools).toHaveLength(13);
  });
});
