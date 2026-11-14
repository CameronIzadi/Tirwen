// Applies the SQL migrations in ./drizzle to the configured database.
// Usage: npm run db:migrate

import { loadConfig, loadEnvFile } from "../config.js";
import { createDatabase } from "./client.js";

loadEnvFile();
const config = loadConfig();
const database = createDatabase({
  url: config.DATABASE_URL,
  pgliteDataDir: config.PGLITE_DATA_DIR,
});
await database.migrate();
await database.close();
console.log("Migrations applied.");
