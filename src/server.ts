import { serve } from "@hono/node-server";
import { createTirwen } from "./app.js";
import { failureText, loadConfig, loadEnvFile, runEntryPoint } from "./config.js";

// Everything the server does at start is inside this one call, so that no error leaves
// the process with its own words: a driver's error can quote the connection address.
await runEntryPoint("Starting the server", async () => {
  // Settings come from .env when there is one. What is already in the environment wins.
  loadEnvFile();
  const config = loadConfig();
  const tirwen = createTirwen(config);
  const production = config.TIRWEN_ENV === "production";

  if (!production) {
    // Locally the database may be brand new, so bring it up to date on start.
    // In production, run `npm run db:migrate` as a deliberate step instead.
    await tirwen.migrate();
    if (!config.OPENAI_API_KEY) {
      console.log("No OPENAI_API_KEY set: using the scripted demo model.");
    }
    if (!config.TIRWEN_VAULT_KEY) {
      console.log("No TIRWEN_VAULT_KEY set: sealed values will not survive a restart.");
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
      tirwen.housekeeping().catch((error: unknown) => {
        // A database error carries the query's values, which can be her text, her number
        // or an approval link's sealed text. So only what failureText allows is printed.
        console.error(`housekeeping failed: ${failureText(error)}`);
      });
    }, 60_000).unref();
  }

  // Outside production the server has endpoints that can pose as any customer, so it
  // listens on this machine only.
  const hostname = production ? "0.0.0.0" : "127.0.0.1";
  const server = serve({ fetch: tirwen.http.fetch, port: config.PORT, hostname }, (info) => {
    console.log(`Tirwen is listening on http://${hostname}:${info.port} (${config.TIRWEN_ENV})`);
  });
  // serve() returns before the port is taken. A port already in use is reported later,
  // as an event, after the call above has finished. With no listener Node would print
  // the raw error.
  server.on("error", (error: unknown) => {
    console.error(`The server failed: ${failureText(error)}`);
    process.exit(1);
  });
});
