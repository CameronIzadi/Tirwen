import { serve } from "@hono/node-server";
import { createMetis } from "./app.js";
import { loadConfig } from "./config.js";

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
}

if (config.QUEUE === "inline") {
  // With Inngest, housekeeping is a scheduled function. Without it, a plain timer does the job.
  setInterval(() => {
    metis.housekeeping().catch((error) => console.error("housekeeping failed:", error));
  }, 60_000).unref();
}

// Outside production the server has endpoints that can pose as any customer, so it
// listens on this machine only.
const hostname = production ? "0.0.0.0" : "127.0.0.1";
serve({ fetch: metis.http.fetch, port: config.PORT, hostname }, (info) => {
  console.log(`Metis is listening on http://${hostname}:${info.port} (${config.METIS_ENV})`);
});
