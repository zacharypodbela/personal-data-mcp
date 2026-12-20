export interface AppConfig {
  port: number;
  databaseUrl: string;
  databaseReadonlyUrl: string;
  publicBaseUrl: string;
  githubClientId?: string;
  githubClientSecret?: string;
  allowedGithubUserId?: string;
  oauthSigningSecret: string;
  pgPoolMaxRw: number;
  pgPoolMaxRo: number;
  queryStatementTimeoutMs: number;
  queryDefaultRowLimit: number;
  queryMaxRowLimit: number;
  enableSkills: boolean;
}

function parseIntEnv(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (!raw || raw.trim() === "") return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
    throw new Error(`Invalid integer for ${name}: ${raw} (expected ${min}..${max})`);
  }
  return parsed;
}

export function parseBoolEnv(raw: string | undefined, fallback = false): boolean {
  if (!raw || raw.trim() === "") return fallback;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "true" || normalized === "1") return true;
  if (normalized === "false" || normalized === "0") return false;
  throw new Error(`Invalid boolean value: ${raw} (expected true/false or 1/0)`);
}

export function loadConfig(): AppConfig {
  const databaseUrl = process.env.DATABASE_URL?.trim();
  const databaseReadonlyUrl = process.env.DATABASE_READONLY_URL?.trim();
  const publicBaseUrl = (process.env.PUBLIC_BASE_URL?.trim() || "http://localhost:8080").replace(/\/+$/, "");
  const oauthSigningSecret = process.env.OAUTH_SIGNING_SECRET?.trim() || "dev-insecure-signing-secret-change-me";

  if (!databaseUrl) {
    throw new Error("DATABASE_URL environment variable is required");
  }
  if (!databaseReadonlyUrl) {
    throw new Error("DATABASE_READONLY_URL environment variable is required");
  }

  // Validate PUBLIC_BASE_URL is a valid URL
  new URL(publicBaseUrl);

  return {
    port: parseIntEnv("PORT", 8080, 1, 65535),
    databaseUrl,
    databaseReadonlyUrl,
    publicBaseUrl,
    githubClientId: process.env.GITHUB_CLIENT_ID?.trim() || undefined,
    githubClientSecret: process.env.GITHUB_CLIENT_SECRET?.trim() || undefined,
    allowedGithubUserId: process.env.ALLOWED_GITHUB_USER_ID?.trim() || undefined,
    oauthSigningSecret,
    pgPoolMaxRw: parseIntEnv("PG_POOL_MAX_RW", 4, 1, 50),
    pgPoolMaxRo: parseIntEnv("PG_POOL_MAX_RO", 3, 1, 50),
    queryStatementTimeoutMs: parseIntEnv("QUERY_STATEMENT_TIMEOUT_MS", 10000, 500, 60000),
    queryDefaultRowLimit: parseIntEnv("QUERY_DEFAULT_ROW_LIMIT", 500, 1, 5000),
    queryMaxRowLimit: parseIntEnv("QUERY_MAX_ROW_LIMIT", 5000, 1, 10000),
    enableSkills: parseBoolEnv(process.env.ENABLE_SKILLS, false)
  };
}
