import type { Request, Response } from "express";
import type { OAuthRegisteredClientsStore } from "@modelcontextprotocol/sdk/server/auth/clients.js";
import type { AuthorizationParams, OAuthServerProvider } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type {
  OAuthClientInformationFull,
  OAuthTokenRevocationRequest,
  OAuthTokens
} from "@modelcontextprotocol/sdk/shared/auth.js";
import { InvalidGrantError, InvalidTokenError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { hashSecret, randomToken, type OAuthStore } from "./store.js";

export interface GitHubUser {
  id: number;
  login: string;
}

export interface GitHubOAuthClient {
  exchangeCodeForAccessToken(code: string, redirectUri: string): Promise<string>;
  fetchUser(accessToken: string): Promise<GitHubUser>;
}

export interface GitHubOAuthProviderConfig {
  publicBaseUrl: string;
  githubClientId?: string;
  githubClientSecret?: string;
  allowedGithubUserId?: string;
  accessTokenTtlSeconds?: number;
  refreshTokenTtlSeconds?: number;
}

export class DefaultGitHubOAuthClient implements GitHubOAuthClient {
  constructor(
    private readonly clientId: string,
    private readonly clientSecret: string
  ) {}

  async exchangeCodeForAccessToken(code: string, redirectUri: string): Promise<string> {
    const res = await fetch("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "User-Agent": "personal-data-mcp"
      },
      body: JSON.stringify({
        client_id: this.clientId,
        client_secret: this.clientSecret,
        code,
        redirect_uri: redirectUri
      })
    });

    if (!res.ok) {
      throw new Error(`GitHub token exchange failed with HTTP ${res.status}`);
    }

    const body = (await res.json()) as { access_token?: string; error?: string; error_description?: string };
    if (!body.access_token) {
      throw new Error(`GitHub token exchange error: ${body.error_description || body.error || "missing access_token"}`);
    }
    return body.access_token;
  }

  async fetchUser(accessToken: string): Promise<GitHubUser> {
    const res = await fetch("https://api.github.com/user", {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/vnd.github+json",
        "User-Agent": "personal-data-mcp"
      }
    });

    if (!res.ok) {
      throw new Error(`GitHub user lookup failed with HTTP ${res.status}`);
    }

    const body = (await res.json()) as { id?: number; login?: string };
    if (typeof body.id !== "number") {
      throw new Error("GitHub user response missing numeric id");
    }
    return { id: body.id, login: body.login || String(body.id) };
  }
}

export class GitHubOAuthServerProvider implements OAuthServerProvider {
  private readonly accessTokenTtlSeconds: number;
  private readonly refreshTokenTtlSeconds: number;
  private readonly githubClient?: GitHubOAuthClient;

  public readonly clientsStore: OAuthRegisteredClientsStore;

  constructor(
    private readonly store: OAuthStore,
    private readonly config: GitHubOAuthProviderConfig,
    githubClientOverride?: GitHubOAuthClient
  ) {
    this.accessTokenTtlSeconds = config.accessTokenTtlSeconds ?? 3600; // 1 hour
    this.refreshTokenTtlSeconds = config.refreshTokenTtlSeconds ?? 30 * 24 * 3600; // 30 days
    if (githubClientOverride) {
      this.githubClient = githubClientOverride;
    } else if (config.githubClientId && config.githubClientSecret) {
      this.githubClient = new DefaultGitHubOAuthClient(config.githubClientId, config.githubClientSecret);
    }

    this.clientsStore = {
      getClient: async (clientId: string) => this.store.getClient(clientId),
      registerClient: async (client: Omit<OAuthClientInformationFull, "client_id" | "client_id_issued_at">) => {
        const full: OAuthClientInformationFull = {
          ...client,
          client_id: randomToken(16),
          client_id_issued_at: Math.floor(Date.now() / 1000)
        } as OAuthClientInformationFull;
        await this.store.saveClient(full);
        return full;
      }
    };
  }

  get callbackUrl(): string {
    return `${this.config.publicBaseUrl}/auth/github/callback`;
  }

  private getMissingGitHubEnvVars(): string[] {
    const missing: string[] = [];
    if (!this.config.githubClientId) missing.push("GITHUB_CLIENT_ID");
    if (!this.config.githubClientSecret) missing.push("GITHUB_CLIENT_SECRET");
    if (!this.config.allowedGithubUserId) missing.push("ALLOWED_GITHUB_USER_ID");
    return missing;
  }

  async authorize(
    client: OAuthClientInformationFull,
    params: AuthorizationParams,
    res: Response
  ): Promise<void> {
    const missing = this.getMissingGitHubEnvVars();
    if (missing.length > 0 || !this.githubClient) {
      res.status(503).json({
        error: "temporarily_unavailable",
        error_description: `GitHub OAuth is not configured yet. Set ${missing.join(", ")} in environment variables / Fly secrets and retry.`
      });
      return;
    }

    const stateId = randomToken(24);
    await this.store.savePendingAuthorization({
      stateId,
      clientId: client.client_id,
      redirectUri: params.redirectUri,
      codeChallenge: params.codeChallenge,
      clientState: params.state,
      scopes: params.scopes ?? [],
      resource: params.resource?.toString(),
      expiresAt: new Date(Date.now() + 10 * 60 * 1000) // 10 minutes
    });

    const ghUrl = new URL("https://github.com/login/oauth/authorize");
    ghUrl.searchParams.set("client_id", this.config.githubClientId!);
    ghUrl.searchParams.set("redirect_uri", this.callbackUrl);
    ghUrl.searchParams.set("state", stateId);
    ghUrl.searchParams.set("scope", "read:user");

    res.redirect(302, ghUrl.toString());
  }

  async handleGitHubCallback(req: Request, res: Response): Promise<void> {
    const missing = this.getMissingGitHubEnvVars();
    if (missing.length > 0 || !this.githubClient) {
      res.status(503).json({
        error: "temporarily_unavailable",
        error_description: `GitHub OAuth is not configured yet. Missing: ${missing.join(", ")}.`
      });
      return;
    }

    const ghError = typeof req.query.error === "string" ? req.query.error : undefined;
    const stateId = typeof req.query.state === "string" ? req.query.state : undefined;
    const ghCode = typeof req.query.code === "string" ? req.query.code : undefined;

    if (!stateId) {
      res.status(400).json({ error: "invalid_request", error_description: "Missing state parameter." });
      return;
    }

    const pending = await this.store.consumePendingAuthorization(stateId);
    if (!pending) {
      res.status(400).json({ error: "invalid_request", error_description: "Invalid or expired authorization state." });
      return;
    }

    if (ghError) {
      const redirect = new URL(pending.redirectUri);
      redirect.searchParams.set("error", "access_denied");
      redirect.searchParams.set("error_description", ghError);
      if (pending.clientState) redirect.searchParams.set("state", pending.clientState);
      res.redirect(302, redirect.toString());
      return;
    }

    if (!ghCode) {
      res.status(400).json({ error: "invalid_request", error_description: "Missing GitHub authorization code." });
      return;
    }

    try {
      const ghAccessToken = await this.githubClient.exchangeCodeForAccessToken(ghCode, this.callbackUrl);
      const ghUser = await this.githubClient.fetchUser(ghAccessToken);

      if (String(ghUser.id) !== this.config.allowedGithubUserId) {
        res.status(403).json({
          error: "access_denied",
          error_description: "This GitHub account is not authorized to access this MCP server."
        });
        return;
      }

      const authCode = randomToken(32);
      await this.store.saveAuthorizationCode({
        codeHash: hashSecret(authCode),
        clientId: pending.clientId,
        redirectUri: pending.redirectUri,
        codeChallenge: pending.codeChallenge,
        scopes: pending.scopes,
        resource: pending.resource,
        subject: `github:${ghUser.id}`,
        expiresAt: new Date(Date.now() + 5 * 60 * 1000) // 5 minutes
      });

      const redirect = new URL(pending.redirectUri);
      redirect.searchParams.set("code", authCode);
      if (pending.clientState) {
        redirect.searchParams.set("state", pending.clientState);
      }
      res.redirect(302, redirect.toString());
    } catch (err) {
      const message = err instanceof Error ? err.message : "GitHub authentication failed";
      res.status(502).json({ error: "server_error", error_description: message });
    }
  }

  async challengeForAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string
  ): Promise<string> {
    const record = await this.store.getAuthorizationCode(hashSecret(authorizationCode));
    if (!record || record.clientId !== client.client_id) {
      throw new InvalidGrantError("Invalid or expired authorization code");
    }
    return record.codeChallenge;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
    _codeVerifier?: string,
    redirectUri?: string,
    resource?: URL
  ): Promise<OAuthTokens> {
    const record = await this.store.consumeAuthorizationCode(hashSecret(authorizationCode));
    if (!record || record.clientId !== client.client_id) {
      throw new InvalidGrantError("Invalid or expired authorization code");
    }
    if (redirectUri && record.redirectUri !== redirectUri) {
      throw new InvalidGrantError("redirect_uri mismatch");
    }

    const tokenResource = resource?.toString() ?? record.resource;
    return this.issueTokens(client.client_id, record.subject, record.scopes, tokenResource);
  }

  async exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string,
    scopes?: string[],
    resource?: URL
  ): Promise<OAuthTokens> {
    const hash = hashSecret(refreshToken);
    const stored = await this.store.getToken(hash, "refresh");
    if (!stored || stored.clientId !== client.client_id) {
      throw new InvalidGrantError("Invalid or expired refresh token");
    }

    await this.store.revokeToken(hash, client.client_id);
    const nextScopes = scopes && scopes.length > 0 ? scopes : stored.scopes;
    const nextResource = resource?.toString() ?? stored.resource;
    return this.issueTokens(client.client_id, stored.subject, nextScopes, nextResource);
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const stored = await this.store.getToken(hashSecret(token), "access");
    if (!stored) {
      throw new InvalidTokenError("Invalid or expired access token");
    }
    return {
      token,
      clientId: stored.clientId,
      scopes: stored.scopes,
      expiresAt: Math.floor(stored.expiresAt.getTime() / 1000),
      resource: stored.resource ? new URL(stored.resource) : undefined,
      extra: { subject: stored.subject }
    };
  }

  async revokeToken(
    client: OAuthClientInformationFull,
    request: OAuthTokenRevocationRequest
  ): Promise<void> {
    await this.store.revokeToken(hashSecret(request.token), client.client_id);
  }

  private async issueTokens(
    clientId: string,
    subject: string,
    scopes: string[],
    resource?: string
  ): Promise<OAuthTokens> {
    const accessToken = randomToken(32);
    const refreshToken = randomToken(32);
    const now = Date.now();

    await Promise.all([
      this.store.saveToken({
        tokenHash: hashSecret(accessToken),
        tokenType: "access",
        clientId,
        subject,
        scopes,
        resource,
        expiresAt: new Date(now + this.accessTokenTtlSeconds * 1000)
      }),
      this.store.saveToken({
        tokenHash: hashSecret(refreshToken),
        tokenType: "refresh",
        clientId,
        subject,
        scopes,
        resource,
        expiresAt: new Date(now + this.refreshTokenTtlSeconds * 1000)
      })
    ]);

    return {
      access_token: accessToken,
      token_type: "bearer",
      expires_in: this.accessTokenTtlSeconds,
      refresh_token: refreshToken,
      scope: scopes.length > 0 ? scopes.join(" ") : undefined
    };
  }
}
