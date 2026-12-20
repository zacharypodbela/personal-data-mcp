import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { parseBoolEnv } from "./config.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_MIGRATIONS_DIR = path.resolve(__dirname, "..", "migrations");

export interface QueryRunner {
  query(sql: string): Promise<unknown>;
}

export interface RunMigrationsOptions {
  enableSkills?: boolean;
  migrationsDir?: string;
  logger?: Pick<Console, "log">;
}

function listSqlFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".sql"))
    .map((entry) => entry.name)
    .sort();
}

export async function runMigrations(
  runner: QueryRunner,
  options: RunMigrationsOptions = {}
): Promise<string[]> {
  const migrationsDir = options.migrationsDir ?? DEFAULT_MIGRATIONS_DIR;
  const enableSkills = options.enableSkills ?? false;
  const logger = options.logger ?? console;
  const applied: string[] = [];

  for (const file of listSqlFiles(migrationsDir)) {
    const sql = fs.readFileSync(path.join(migrationsDir, file), "utf8");
    logger.log(`Applying migration ${file}...`);
    await runner.query(sql);
    applied.push(file);
  }

  if (enableSkills) {
    const skillsDir = path.join(migrationsDir, "skills");
    for (const file of listSqlFiles(skillsDir)) {
      const rel = `skills/${file}`;
      const sql = fs.readFileSync(path.join(skillsDir, file), "utf8");
      logger.log(`Applying migration ${rel}...`);
      await runner.query(sql);
      applied.push(rel);
    }
  }

  logger.log(`Migrations complete (${applied.length} files applied, skills=${enableSkills}).`);
  return applied;
}

async function main() {
  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    throw new Error("DATABASE_URL is required to run migrations");
  }
  const enableSkills = parseBoolEnv(process.env.ENABLE_SKILLS, false);

  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();

  try {
    await runMigrations(client, { enableSkills });
  } finally {
    await client.end();
  }
}

const isDirectExecution =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  main().catch((err) => {
    console.error("Migration failed:", err);
    process.exit(1);
  });
}
