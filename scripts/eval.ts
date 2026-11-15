// Runs the test conversations in scripts/eval-scenarios.json through the whole app, once
// for each profile of model settings, and writes what happened. See the README's section
// on it. A real run calls the OpenAI API and costs money, so it starts only when it is
// told to, with a budget and a cap on calls. A dry run spends nothing.
//
// Usage:
//   npm run eval -- --dry-run
//   EVAL_ALLOW_SPEND=yes npm run eval -- --budget 4 --max-calls 600 --profiles sol-everything,terra-everything,tiered

import { fileURLToPath } from "node:url";
import { runEntryPoint } from "../src/config.js";
import { runEval } from "./eval-lib.js";

await runEntryPoint("The eval", async () => {
  const outcome = await runEval(process.argv.slice(2), {
    env: process.env,
    log: (line) => console.log(line),
    repoRoot: fileURLToPath(new URL("..", import.meta.url)),
    // The same file the server reads. The key is taken from it and never printed.
    envFile: new URL("../.env", import.meta.url),
  });
  process.exitCode = outcome.exitCode;
});
