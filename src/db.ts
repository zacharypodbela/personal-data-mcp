import pg from "pg";
import type { AppConfig } from "./config.js";

const { Pool } = pg;

export interface DatabasePools {
  rwPool: pg.Pool;
  roPool: pg.Pool;
  checkHealth(): Promise<void>;
  close(): Promise<void>;
}

export function createDatabasePools(config: AppConfig): DatabasePools {
  const rwPool = new Pool({
    connectionString: config.databaseUrl,
    max: config.pgPoolMaxRw,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000
  });

  const roPool = new Pool({
    connectionString: config.databaseReadonlyUrl,
    max: config.pgPoolMaxRo,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000
  });

  return {
    rwPool,
    roPool,
    async checkHealth(): Promise<void> {
      await Promise.all([
        rwPool.query("SELECT 1"),
        roPool.query("SELECT 1")
      ]);
    },
    async close(): Promise<void> {
      await Promise.all([rwPool.end(), roPool.end()]);
    }
  };
}
