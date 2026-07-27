import { loadConfig } from "../config.js";
import { runMigrations } from "../db/migrate.js";
import { createPool } from "../db/pool.js";

const config = loadConfig();
const pool = createPool(config.databaseUrl);

try {
  await runMigrations(pool);
  process.stdout.write("Database migrations applied.\n");
} finally {
  await pool.end();
}
