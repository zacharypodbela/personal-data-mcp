import crypto from "node:crypto";
import { describe, it, expect } from "vitest";
import request from "supertest";
import { createApp } from "../../src/app.js";
import { InMemoryOAuthStore } from "../../src/auth/store.js";
import { GitHubOAuthServerProvider, type GitHubOAuthClient } from "../../src/auth/provider.js";
import type { AppConfig } from "../../src/config.js";
import type { DatabasePools } from "../../src/db.js";

function makeBaseConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    port: 8080,
    databaseUrl: "postgres://unused",
    databaseReadonlyUrl: "postgres://unused",
    publicBaseUrl: "https://example.fly.dev",
    githubClientId: "gh-client-id",
    githubClientSecret: "gh-client-secret",
    allowedGithubUserId: "8572738",
    oauthSigningSecret: "test-signing-secret",
    pgPoolMaxRw: 4,
    pgPoolMaxRo: 3,
    queryStatementTimeoutMs: 10000,
    queryDefaultRowLimit: 500,
    queryMaxRowLimit: 5000,
    enableSkills: false,
    ...overrides
  };
}

function makeFakeDb(): DatabasePools {
  return {
    rwPool: {} as DatabasePools["rwPool"],
    roPool: {} as DatabasePools["roPool"],
    async checkHealth() {},
    async close() {}
  };
}

function pkcePair() {
  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

describe("OAuth 2.1 + GitHub single-user flow", () => {
  it("passes /health and returns 503 on /authorize when GitHub secrets are unset", async () => {
    const config = makeBaseConfig({ githubClientId: undefined, githubClientSecret: undefined });
    const store = new InMemoryOAuthStore();
    const provider = new GitHubOAuthServerProvider(store, {
      publicBaseUrl: config.publicBaseUrl,
      allowedGithubUserId: config.allowedGithubUserId
    });
    const app = createApp({ config, db: makeFakeDb(), authProvider: provider });

    const health = await request(app).get("/health");
    expect(health.status).toBe(200);
    expect(health.body).toEqual({
      status: "ok",
      database: "ok",
      skills_enabled: false,
      oauth_github_configured: false
    });

    // Register a DCR client
    const reg = await request(app)
      .post("/register")
      .send({
        client_name: "Test Client",
        redirect_uris: ["https://claude.ai/api/mcp/auth_callback"],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none"
      });
    expect(reg.status).toBe(201);

    const { challenge } = pkcePair();
    const authRes = await request(app).get("/authorize").query({
      response_type: "code",
      client_id: reg.body.client_id,
      redirect_uri: "https://claude.ai/api/mcp/auth_callback",
      code_challenge: challenge,
      code_challenge_method: "S256",
      state: "xyz"
    });
    expect(authRes.status).toBe(503);
    expect(authRes.body.error_description).toContain("GITHUB_CLIENT_ID");
  });

  it("exposes well-known metadata and rejects unauthenticated /mcp with 401 + WWW-Authenticate", async () => {
    const config = makeBaseConfig();
    const store = new InMemoryOAuthStore();
    const provider = new GitHubOAuthServerProvider(store, config);
    const app = createApp({ config, db: makeFakeDb(), authProvider: provider });

    const asMeta = await request(app).get("/.well-known/oauth-authorization-server");
    expect(asMeta.status).toBe(200);
    expect(asMeta.body.issuer).toBe("https://example.fly.dev/");
    expect(asMeta.body.authorization_endpoint).toBe("https://example.fly.dev/authorize");
    expect(asMeta.body.token_endpoint).toBe("https://example.fly.dev/token");
    expect(asMeta.body.registration_endpoint).toBe("https://example.fly.dev/register");

    const prmRoot = await request(app).get("/.well-known/oauth-protected-resource");
    expect(prmRoot.status).toBe(200);
    expect(prmRoot.body.resource).toBe("https://example.fly.dev/mcp");

    const prmMcp = await request(app).get("/.well-known/oauth-protected-resource/mcp");
    expect(prmMcp.status).toBe(200);
    expect(prmMcp.body.resource).toBe("https://example.fly.dev/mcp");

    const unauth = await request(app)
      .post("/mcp")
      .set("Accept", "application/json, text/event-stream")
      .send({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    expect(unauth.status).toBe(401);
    expect(unauth.headers["www-authenticate"]).toMatch(/Bearer/i);
  });

  it("rejects unauthorized GitHub users with 403 and allows the configured owner through full PKCE flow", async () => {
    let returnedUserId = 9999999; // wrong user first
    const fakeGithub: GitHubOAuthClient = {
      async exchangeCodeForAccessToken() {
        return "gho_fake_token";
      },
      async fetchUser() {
        return { id: returnedUserId, login: "someone" };
      }
    };

    const config = makeBaseConfig();
    const store = new InMemoryOAuthStore();
    const provider = new GitHubOAuthServerProvider(store, config, fakeGithub);
    const app = createApp({ config, db: makeFakeDb(), authProvider: provider });

    // 1. Dynamic Client Registration
    const reg = await request(app)
      .post("/register")
      .send({
        client_name: "Claude",
        redirect_uris: ["https://claude.ai/api/mcp/auth_callback"],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none"
      });
    expect(reg.status).toBe(201);
    const clientId = reg.body.client_id as string;

    // 2. Wrong GitHub user gets 403
    const pkce1 = pkcePair();
    const auth1 = await request(app).get("/authorize").query({
      response_type: "code",
      client_id: clientId,
      redirect_uri: "https://claude.ai/api/mcp/auth_callback",
      code_challenge: pkce1.challenge,
      code_challenge_method: "S256",
      state: "st1"
    });
    expect(auth1.status).toBe(302);
    const ghRedirect1 = new URL(auth1.headers.location);
    expect(ghRedirect1.origin).toBe("https://github.com");

    const cbDenied = await request(app).get("/auth/github/callback").query({
      code: "gh_code_1",
      state: ghRedirect1.searchParams.get("state")
    });
    expect(cbDenied.status).toBe(403);

    // 3. Allowed GitHub user succeeds
    returnedUserId = 8572738;
    const pkce2 = pkcePair();
    const auth2 = await request(app).get("/authorize").query({
      response_type: "code",
      client_id: clientId,
      redirect_uri: "https://claude.ai/api/mcp/auth_callback",
      code_challenge: pkce2.challenge,
      code_challenge_method: "S256",
      state: "st2"
    });
    expect(auth2.status).toBe(302);
    const ghRedirect2 = new URL(auth2.headers.location);

    const cbAllowed = await request(app).get("/auth/github/callback").query({
      code: "gh_code_2",
      state: ghRedirect2.searchParams.get("state")
    });
    expect(cbAllowed.status).toBe(302);
    const clientRedirect = new URL(cbAllowed.headers.location);
    expect(clientRedirect.origin).toBe("https://claude.ai");
    expect(clientRedirect.searchParams.get("state")).toBe("st2");
    const mcpCode = clientRedirect.searchParams.get("code")!;
    expect(mcpCode).toBeTruthy();

    // 4. Exchange code for tokens with PKCE verifier
    const tokenRes = await request(app)
      .post("/token")
      .type("form")
      .send({
        grant_type: "authorization_code",
        code: mcpCode,
        redirect_uri: "https://claude.ai/api/mcp/auth_callback",
        client_id: clientId,
        code_verifier: pkce2.verifier
      });
    expect(tokenRes.status).toBe(200);
    const accessToken = tokenRes.body.access_token as string;
    expect(accessToken).toBeTruthy();

    // 5. Call POST /mcp tools/list with Bearer token and verify exact 8 tools
    const mcpRes = await request(app)
      .post("/mcp")
      .set("Authorization", `Bearer ${accessToken}`)
      .set("Accept", "application/json, text/event-stream")
      .send({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/list",
        params: {}
      });
    expect(mcpRes.status).toBe(200);
    const rawBody = mcpRes.text;
    const jsonPayload = rawBody.includes("data: ")
      ? JSON.parse(rawBody.split("data: ").pop()!.trim())
      : mcpRes.body;
    const toolNames = (jsonPayload.result.tools as Array<{ name: string }>).map((t) => t.name).sort();
    expect(toolNames).toEqual([
      "alter_table",
      "create_table",
      "delete_rows",
      "describe_table",
      "insert_rows",
      "list_tables",
      "query_sql",
      "update_rows"
    ]);

    // 6. Revoke token and confirm /mcp now returns 401
    const revokeRes = await request(app)
      .post("/revoke")
      .type("form")
      .send({ token: accessToken, client_id: clientId });
    expect(revokeRes.status).toBe(200);

    const afterRevoke = await request(app)
      .post("/mcp")
      .set("Authorization", `Bearer ${accessToken}`)
      .set("Accept", "application/json, text/event-stream")
      .send({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} });
    expect(afterRevoke.status).toBe(401);
  });
});
