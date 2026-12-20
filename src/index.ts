import { loadConfig } from "./config.js";
import { createDatabasePools } from "./db.js";
import { runMigrations } from "./migrate.js";
import { PostgresOAuthStore } from "./auth/store.js";
import { GitHubOAuthServerProvider } from "./auth/provider.js";
import { createApp } from "./app.js";

async function main() {
  const config = loadConfig();
  const db = createDatabasePools(config);

  await runMigrations(db.rwPool, { enableSkills: config.enableSkills });

  const authStore = new PostgresOAuthStore(db.rwPool);
  const authProvider = new GitHubOAuthServerProvider(authStore, {
    publicBaseUrl: config.publicBaseUrl,
    githubClientId: config.githubClientId,
    githubClientSecret: config.githubClientSecret,
    allowedGithubUserId: config.allowedGithubUserId
  });

  const app = createApp({ config, db, authProvider });

  const server = app.listen(config.port, "0.0.0.0", () => {
    console.log(
      `personal-data-mcp listening on http://0.0.0.0:${config.port} (public: ${config.publicBaseUrl}, skills=${config.enableSkills})`
    );
  });

  async function shutdown(signal: string) {
    console.log(`Received ${signal}, shutting down...`);
    server.close(async () => {
      await db.close();
      process.exit(0);
    });
  }

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((err) => {
  console.error("Failed to start personal-data-mcp:", err);
  process.exit(1);
});
