// Applies the SQL migrations in ./drizzle to the configured database.
// Usage: npm run db:migrate

import { loadConfig, loadEnvFile, runEntryPoint } from "../config.js";
import { createDatabase } from "./client.js";

// Everything is inside this one call, so that no error leaves the process with its own
// words: the driver can throw while it reads the address, and quote all of it.
await runEntryPoint("The migration", async () => {
  loadEnvFile();
  const config = loadConfig();
  const database = createDatabase({
    url: config.DATABASE_URL,
    pgliteDataDir: config.PGLITE_DATA_DIR,
  });
  try {
    await database.migrate();
  } catch (error: unknown) {
    // The migration's own failure is the one to report, so a failure to close is dropped.
    await database.close().catch(() => {});
    throw error;
  }
  // Not swallowed: with the in-process database, a close that fails can mean the
  // migration was never written to disk.
  await database.close();
  console.log("Migrations applied.");
});
