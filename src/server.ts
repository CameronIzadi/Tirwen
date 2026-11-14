import { serve } from "@hono/node-server";
import { createMetis } from "./app.js";
import { loadConfig, loadEnvFile } from "./config.js";

// Settings come from .env when there is one. What is already in the environment wins.
loadEnvFile();
const config = loadConfig();
const metis = createMetis(config);
const production = config.METIS_ENV === "production";

if (!production) {
  // Locally the database may be brand new, so bring it up to date on start.
  // In production, run `npm run db:migrate` as a deliberate step instead.
  await metis.migrate();
  if (!config.OPENAI_API_KEY) {
    console.log("No OPENAI_API_KEY set: using the scripted demo model.");
  }
  if (!config.METIS_VAULT_KEY) {
    console.log("No METIS_VAULT_KEY set: sealed values will not survive a restart.");
  }
  console.log(
    config.LINQ_API_KEY
      ? "Texting goes through Linq. Voice is a stand-in."
      : "No LINQ_ settings: texting and voice are stand-ins, and nothing is sent.",
  );
}

if (config.QUEUE === "inline") {
  // With Inngest, housekeeping is a scheduled function. Without it, a plain timer does the job.
  setInterval(() => {
    metis.housekeeping().catch((error: unknown) => {
      // The class only. A database error carries the query's values, which can be her
      // text, her number or an approval link's sealed text.
      const kind = error instanceof Error ? error.constructor.name : typeof error;
      console.error(`housekeeping failed (${/^\w{1,60}$/.test(kind) ? kind : "Error"})`);
    });
  }, 60_000).unref();
}

// Outside production the server has endpoints that can pose as any customer, so it
// listens on this machine only.
const hostname = production ? "0.0.0.0" : "127.0.0.1";
serve({ fetch: metis.http.fetch, port: config.PORT, hostname }, (info) => {
  console.log(`Metis is listening on http://${hostname}:${info.port} (${config.METIS_ENV})`);
});
