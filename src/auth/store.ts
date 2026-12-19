import crypto from "node:crypto";
import type pg from "pg";
import type { OAuthClientInformationFull } from "@modelcontextprotocol/sdk/shared/auth.js";

export interface PendingAuthorization {
  stateId: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  clientState?: string;
  scopes: string[];
  resource?: string;
  expiresAt: Date;
}

export interface StoredAuthorizationCode {
  codeHash: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  scopes: string[];
  resource?: string;
  subject: string;
  expiresAt: Date;
  consumedAt?: Date;
}

export interface StoredToken {
  tokenHash: string;
  tokenType: "access" | "refresh";
  clientId: string;
  subject: string;
  scopes: string[];
  resource?: string;
  expiresAt: Date;
  revokedAt?: Date;
}

export interface OAuthStore {
  getClient(clientId: string): Promise<OAuthClientInformationFull | undefined>;
  saveClient(client: OAuthClientInformationFull): Promise<void>;

  savePendingAuthorization(pending: PendingAuthorization): Promise<void>;
  consumePendingAuthorization(stateId: string): Promise<PendingAuthorization | undefined>;

  saveAuthorizationCode(record: StoredAuthorizationCode): Promise<void>;
  getAuthorizationCode(codeHash: string): Promise<StoredAuthorizationCode | undefined>;
  consumeAuthorizationCode(codeHash: string): Promise<StoredAuthorizationCode | undefined>;

  saveToken(token: StoredToken): Promise<void>;
  getToken(tokenHash: string, expectedType?: "access" | "refresh"): Promise<StoredToken | undefined>;
  revokeToken(tokenHash: string, clientId: string): Promise<void>;
}

export function hashSecret(raw: string): string {
  return crypto.createHash("sha256").update(raw, "utf8").digest("hex");
}

export function randomToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString("base64url");
}

export class PostgresOAuthStore implements OAuthStore {
  constructor(private readonly pool: pg.Pool) {}

  async getClient(clientId: string): Promise<OAuthClientInformationFull | undefined> {
    const res = await this.pool.query<{ client_info: OAuthClientInformationFull }>(
      "SELECT client_info FROM _mcp_auth.clients WHERE client_id = $1",
      [clientId]
    );
    return res.rows[0]?.client_info;
  }

  async saveClient(client: OAuthClientInformationFull): Promise<void> {
    await this.pool.query(
      `INSERT INTO _mcp_auth.clients (client_id, client_info)
       VALUES ($1, $2::jsonb)
       ON CONFLICT (client_id) DO UPDATE SET client_info = EXCLUDED.client_info`,
      [client.client_id, JSON.stringify(client)]
    );
  }

  async savePendingAuthorization(pending: PendingAuthorization): Promise<void> {
    // Opportunistically clean expired pending rows
    await this.pool.query("DELETE FROM _mcp_auth.pending_authorizations WHERE expires_at < now()");
    await this.pool.query(
      `INSERT INTO _mcp_auth.pending_authorizations
         (state_id, client_id, redirect_uri, code_challenge, client_state, scopes, resource, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        pending.stateId,
        pending.clientId,
        pending.redirectUri,
        pending.codeChallenge,
        pending.clientState ?? null,
        pending.scopes,
        pending.resource ?? null,
        pending.expiresAt
      ]
    );
  }

  async consumePendingAuthorization(stateId: string): Promise<PendingAuthorization | undefined> {
    const res = await this.pool.query<{
      state_id: string;
      client_id: string;
      redirect_uri: string;
      code_challenge: string;
      client_state: string | null;
      scopes: string[];
      resource: string | null;
      expires_at: Date;
    }>(
      `DELETE FROM _mcp_auth.pending_authorizations
       WHERE state_id = $1 AND expires_at > now()
       RETURNING *`,
      [stateId]
    );
    const row = res.rows[0];
    if (!row) return undefined;
    return {
      stateId: row.state_id,
      clientId: row.client_id,
      redirectUri: row.redirect_uri,
      codeChallenge: row.code_challenge,
      clientState: row.client_state ?? undefined,
      scopes: row.scopes ?? [],
      resource: row.resource ?? undefined,
      expiresAt: new Date(row.expires_at)
    };
  }

  async saveAuthorizationCode(record: StoredAuthorizationCode): Promise<void> {
    await this.pool.query("DELETE FROM _mcp_auth.authorization_codes WHERE expires_at < now()");
    await this.pool.query(
      `INSERT INTO _mcp_auth.authorization_codes
         (code_hash, client_id, redirect_uri, code_challenge, scopes, resource, subject, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        record.codeHash,
        record.clientId,
        record.redirectUri,
        record.codeChallenge,
        record.scopes,
        record.resource ?? null,
        record.subject,
        record.expiresAt
      ]
    );
  }

  async getAuthorizationCode(codeHash: string): Promise<StoredAuthorizationCode | undefined> {
    const res = await this.pool.query<{
      code_hash: string;
      client_id: string;
      redirect_uri: string;
      code_challenge: string;
      scopes: string[];
      resource: string | null;
      subject: string;
      expires_at: Date;
      consumed_at: Date | null;
    }>(
      `SELECT * FROM _mcp_auth.authorization_codes
       WHERE code_hash = $1 AND consumed_at IS NULL AND expires_at > now()`,
      [codeHash]
    );
    const row = res.rows[0];
    if (!row) return undefined;
    return {
      codeHash: row.code_hash,
      clientId: row.client_id,
      redirectUri: row.redirect_uri,
      codeChallenge: row.code_challenge,
      scopes: row.scopes ?? [],
      resource: row.resource ?? undefined,
      subject: row.subject,
      expiresAt: new Date(row.expires_at),
      consumedAt: row.consumed_at ? new Date(row.consumed_at) : undefined
    };
  }

  async consumeAuthorizationCode(codeHash: string): Promise<StoredAuthorizationCode | undefined> {
    const res = await this.pool.query<{
      code_hash: string;
      client_id: string;
      redirect_uri: string;
      code_challenge: string;
      scopes: string[];
      resource: string | null;
      subject: string;
      expires_at: Date;
      consumed_at: Date | null;
    }>(
      `UPDATE _mcp_auth.authorization_codes
       SET consumed_at = now()
       WHERE code_hash = $1 AND consumed_at IS NULL AND expires_at > now()
       RETURNING *`,
      [codeHash]
    );
    const row = res.rows[0];
    if (!row) return undefined;
    return {
      codeHash: row.code_hash,
      clientId: row.client_id,
      redirectUri: row.redirect_uri,
      codeChallenge: row.code_challenge,
      scopes: row.scopes ?? [],
      resource: row.resource ?? undefined,
      subject: row.subject,
      expiresAt: new Date(row.expires_at),
      consumedAt: row.consumed_at ? new Date(row.consumed_at) : undefined
    };
  }

  async saveToken(token: StoredToken): Promise<void> {
    await this.pool.query(
      `INSERT INTO _mcp_auth.tokens
         (token_hash, token_type, client_id, subject, scopes, resource, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        token.tokenHash,
        token.tokenType,
        token.clientId,
        token.subject,
        token.scopes,
        token.resource ?? null,
        token.expiresAt
      ]
    );
  }

  async getToken(tokenHash: string, expectedType?: "access" | "refresh"): Promise<StoredToken | undefined> {
    const params: unknown[] = [tokenHash];
    let sql = `SELECT * FROM _mcp_auth.tokens
               WHERE token_hash = $1 AND revoked_at IS NULL AND expires_at > now()`;
    if (expectedType) {
      params.push(expectedType);
      sql += " AND token_type = $2";
    }
    const res = await this.pool.query<{
      token_hash: string;
      token_type: "access" | "refresh";
      client_id: string;
      subject: string;
      scopes: string[];
      resource: string | null;
      expires_at: Date;
      revoked_at: Date | null;
    }>(sql, params);
    const row = res.rows[0];
    if (!row) return undefined;
    return {
      tokenHash: row.token_hash,
      tokenType: row.token_type,
      clientId: row.client_id,
      subject: row.subject,
      scopes: row.scopes ?? [],
      resource: row.resource ?? undefined,
      expiresAt: new Date(row.expires_at),
      revokedAt: row.revoked_at ? new Date(row.revoked_at) : undefined
    };
  }

  async revokeToken(tokenHash: string, clientId: string): Promise<void> {
    await this.pool.query(
      `UPDATE _mcp_auth.tokens
       SET revoked_at = now()
       WHERE token_hash = $1 AND client_id = $2 AND revoked_at IS NULL`,
      [tokenHash, clientId]
    );
  }
}

export class InMemoryOAuthStore implements OAuthStore {
  private readonly clients = new Map<string, OAuthClientInformationFull>();
  private readonly pending = new Map<string, PendingAuthorization>();
  private readonly codes = new Map<string, StoredAuthorizationCode>();
  private readonly tokens = new Map<string, StoredToken>();

  async getClient(clientId: string): Promise<OAuthClientInformationFull | undefined> {
    return this.clients.get(clientId);
  }

  async saveClient(client: OAuthClientInformationFull): Promise<void> {
    this.clients.set(client.client_id, client);
  }

  async savePendingAuthorization(p: PendingAuthorization): Promise<void> {
    this.pending.set(p.stateId, p);
  }

  async consumePendingAuthorization(stateId: string): Promise<PendingAuthorization | undefined> {
    const p = this.pending.get(stateId);
    this.pending.delete(stateId);
    if (!p || p.expiresAt.getTime() <= Date.now()) return undefined;
    return p;
  }

  async saveAuthorizationCode(record: StoredAuthorizationCode): Promise<void> {
    this.codes.set(record.codeHash, record);
  }

  async getAuthorizationCode(codeHash: string): Promise<StoredAuthorizationCode | undefined> {
    const r = this.codes.get(codeHash);
    if (!r || r.consumedAt || r.expiresAt.getTime() <= Date.now()) return undefined;
    return r;
  }

  async consumeAuthorizationCode(codeHash: string): Promise<StoredAuthorizationCode | undefined> {
    const r = this.codes.get(codeHash);
    if (!r || r.consumedAt || r.expiresAt.getTime() <= Date.now()) return undefined;
    r.consumedAt = new Date();
    return r;
  }

  async saveToken(token: StoredToken): Promise<void> {
    this.tokens.set(token.tokenHash, token);
  }

  async getToken(tokenHash: string, expectedType?: "access" | "refresh"): Promise<StoredToken | undefined> {
    const t = this.tokens.get(tokenHash);
    if (!t || t.revokedAt || t.expiresAt.getTime() <= Date.now()) return undefined;
    if (expectedType && t.tokenType !== expectedType) return undefined;
    return t;
  }

  async revokeToken(tokenHash: string, clientId: string): Promise<void> {
    const t = this.tokens.get(tokenHash);
    if (t && t.clientId === clientId && !t.revokedAt) {
      t.revokedAt = new Date();
    }
  }
}
