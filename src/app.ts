import express, { type Express, type Request, type Response } from "express";
import { McpServer, createMcpHandler, getOAuthProtectedResourceMetadataUrl } from "@modelcontextprotocol/server";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { mcpAuthRouter, requireBearerAuth } from "@modelcontextprotocol/server-legacy/auth";
import type { AppConfig } from "./config.js";
import type { DatabasePools } from "./db.js";
import type { GitHubOAuthServerProvider } from "./auth/provider.js";
import { registerPersonalDataTools } from "./tools/registerTools.js";
import { createSkillsExtension } from "./skills/extension.js";
import { registerSkillTools } from "./skills/registerSkillTools.js";
import { PostgresSkillStore, type SkillStore } from "./skills/store.js";

export interface CreateAppOptions {
  config: AppConfig;
  db: DatabasePools;
  authProvider: GitHubOAuthServerProvider;
  skillStore?: SkillStore;
}

export function createMcpServerInstance(
  config: AppConfig,
  db: DatabasePools,
  skillStore: SkillStore
): McpServer {
  const extensions = config.enableSkills ? [createSkillsExtension(skillStore)] : undefined;
  const server = new McpServer(
    {
      name: "personal-data-mcp",
      version: "0.2.0"
    },
    extensions ? { extensions } : undefined
  );

  registerPersonalDataTools(server, db, {
    statementTimeoutMs: config.queryStatementTimeoutMs,
    defaultRowLimit: config.queryDefaultRowLimit,
    maxRowLimit: config.queryMaxRowLimit
  });

  if (config.enableSkills) {
    registerSkillTools(server, skillStore);
  }

  return server;
}

export function createApp({ config, db, authProvider, skillStore }: CreateAppOptions): Express {
  const app = express();
  app.set("trust proxy", 1);

  const resolvedSkillStore = skillStore ?? new PostgresSkillStore(db);
  const issuerUrl = new URL(config.publicBaseUrl);
  const resourceServerUrl = new URL("/mcp", issuerUrl);
  const resourceMetadataUrl = getOAuthProtectedResourceMetadataUrl(resourceServerUrl);

  // Health check (unauthenticated, checks Postgres connectivity)
  app.get("/health", async (_req: Request, res: Response) => {
    try {
      await db.checkHealth();
      res.status(200).json({
        status: "ok",
        database: "ok",
        skills_enabled: config.enableSkills,
        oauth_github_configured: Boolean(
          config.githubClientId && config.githubClientSecret && config.allowedGithubUserId
        )
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : "Database health check failed";
      res.status(503).json({ status: "error", database: "error", error: message });
    }
  });

  // Mount root /.well-known/oauth-protected-resource in addition to the path-suffixed
  // /.well-known/oauth-protected-resource/mcp mounted by mcpAuthRouter.
  app.get("/.well-known/oauth-protected-resource", (_req: Request, res: Response) => {
    res.status(200).json({
      resource: resourceServerUrl.href,
      authorization_servers: [issuerUrl.href],
      bearer_methods_supported: ["header"],
      resource_name: "Personal Data MCP"
    });
  });

  // OAuth 2.1 Authorization Server + Protected Resource Metadata + DCR + Revoke
  app.use(
    mcpAuthRouter({
      provider: authProvider,
      issuerUrl,
      baseUrl: issuerUrl,
      resourceServerUrl,
      resourceName: "Personal Data MCP"
    })
  );

  // GitHub OAuth callback endpoint
  app.get("/auth/github/callback", (req: Request, res: Response) => {
    void authProvider.handleGitHubCallback(req, res);
  });

  const bearerAuth = requireBearerAuth({
    verifier: authProvider,
    resourceMetadataUrl
  });

  // Streamable HTTP MCP endpoint. createMcpHandler serves MCP revision
  // 2026-07-28 (per-request, including server/discover, which Claude needs to
  // find the Skills extension) and falls back to stateless 2025-era serving
  // (initialize handshake) for older clients. Both eras share one factory.
  const mcpHandler = createMcpHandler(() =>
    createMcpServerInstance(config, db, resolvedSkillStore)
  );
  const nodeMcpHandler = toNodeHandler(mcpHandler);

  app.post("/mcp", bearerAuth, express.json({ limit: "2mb" }), async (req: Request, res: Response) => {
    try {
      await nodeMcpHandler(req, res, req.body);
    } catch (err) {
      if (!res.headersSent) {
        const message = err instanceof Error ? err.message : "Internal MCP server error";
        res.status(500).json({
          jsonrpc: "2.0",
          error: { code: -32603, message },
          id: null
        });
      }
    }
  });

  app.get("/mcp", bearerAuth, (_req: Request, res: Response) => {
    res.status(405).json({
      jsonrpc: "2.0",
      error: { code: -32000, message: "Method not allowed in stateless mode." },
      id: null
    });
  });

  app.delete("/mcp", bearerAuth, (_req: Request, res: Response) => {
    res.status(405).json({
      jsonrpc: "2.0",
      error: { code: -32000, message: "Method not allowed in stateless mode." },
      id: null
    });
  });

  return app;
}
