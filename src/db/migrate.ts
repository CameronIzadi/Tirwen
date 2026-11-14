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
let failure: string | undefined;
try {
  await database.migrate();
} catch (error: unknown) {
  // One line, with the error's class and Postgres's five-character code when it has one
  // (42501 is "permission denied"). Never its words or its stack: they can hold the
  // connection address or a statement's values.
  const kind = error instanceof Error ? error.constructor.name : typeof error;
  let code: unknown;
  for (let at: unknown = error; at instanceof Error && code === undefined; at = at.cause) {
    code = (at as { code?: unknown }).code;
  }
  const shown = typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? `, code ${code}` : "";
  failure = `Migrations failed (${/^\w{1,60}$/.test(kind) ? kind : "Error"}${shown}).`;
}
// Closing is best effort after a failure, and its own error must not be printed either.
await database.close().catch(() => {});
if (failure) {
  console.error(failure);
  process.exit(1);
}
console.log("Migrations applied.");
