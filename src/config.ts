import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { z } from "zod";
import { decodeLinqSecret, LINQ_DEFAULT_BASE_URL } from "./channels/linq.js";

const Env = z.object({
  METIS_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().positive().default(3000),
  /** Where approval pages are reached from her phone. */
  PUBLIC_BASE_URL: z.url().default("http://localhost:3000"),
  /** Postgres connection string. Leave unset locally to use the in-process PGlite. */
  DATABASE_URL: z.string().min(1).optional(),
  /** Folder for PGlite's files. Leave unset to keep the local database in memory. */
  PGLITE_DATA_DIR: z.string().min(1).optional(),
  /** 32 random bytes, base64. Seals health details, payment details and approval links. */
  METIS_VAULT_KEY: z.string().min(1).optional(),
  OPENAI_API_KEY: z.string().min(1).optional(),
  OPENAI_BASE_URL: z.url().default("https://api.openai.com/v1"),
  MODEL_MAIN: z.string().default("gpt-6.1-sol"),
  MODEL_ROUTINE: z.string().default("gpt-6.1-terra"),
  APPROVAL_TTL_MINUTES: z.coerce.number().int().positive().default(30),
  /** Set to "inngest" to hand events to Inngest. Otherwise they run in this process. */
  QUEUE: z.enum(["inline", "inngest"]).default("inline"),
  /** Lets this process send events to Inngest's cloud. Needed in production with QUEUE=inngest. */
  INNGEST_EVENT_KEY: z.string().min(1).optional(),
  /** Proves a request to /api/inngest came from Inngest. Needed in production with QUEUE=inngest. */
  INNGEST_SIGNING_KEY: z.string().min(1).optional(),
  /** Linq's API token. Texting goes through Linq only when all three LINQ_ settings below are set. */
  LINQ_API_KEY: z.string().min(1).optional(),
  /** The signing_secret Linq returned when the webhook subscription was created. */
  LINQ_WEBHOOK_SECRET: z.string().min(1).optional(),
  /** Our line's number, E.164. */
  LINQ_FROM_NUMBER: z
    .string()
    .regex(/^\+[1-9]\d{6,14}$/)
    .optional(),
  /** The key travels in a header to this address, so it must be https. */
  LINQ_BASE_URL: z
    .string()
    .refine((value) => value.startsWith("https://") && URL.canParse(value))
    .default(LINQ_DEFAULT_BASE_URL),
});

const LINQ_TOGETHER = ["LINQ_API_KEY", "LINQ_WEBHOOK_SECRET", "LINQ_FROM_NUMBER"] as const;

export type Config = z.infer<typeof Env>;

/**
 * Reads settings from a file into the environment. The default is .env in the repository
 * root, found from this file's own place, which is one folder down both as src/config.ts
 * and as dist/config.js.
 *
 * A setting that is already in the environment wins over the file. A missing file is not
 * an error. Only the server and the migration script call this: tests and the demo build
 * their settings by hand and must not pick up a developer's file.
 */
export function loadEnvFile(
  path: string | URL = new URL("../.env", import.meta.url),
  env: NodeJS.ProcessEnv = process.env,
): "loaded" | "missing" {
  const shown = typeof path === "string" ? path : fileURLToPath(path);
  let values: NodeJS.Dict<string>;
  try {
    values = parseEnv(readFileSync(path, "utf8"));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") {
      return "missing";
    }
    // The path and the system's code only. The file holds keys, so nothing from inside it
    // may reach an error.
    throw new Error(`could not read the settings file ${shown} (${code ?? "no error code"})`);
  }
  for (const [name, value] of Object.entries(values)) {
    if (value !== undefined && env[name] === undefined) {
      env[name] = value;
    }
  }
  return "loaded";
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = Env.safeParse(env);
  if (!parsed.success) {
    // Only the names. The parser's own error can repeat what it was given, and a setting's
    // value may be a key.
    const names = [...new Set(parsed.error.issues.map((issue) => String(issue.path[0])))];
    throw new Error(`these settings are not valid: ${names.join(", ")}`);
  }
  const config = parsed.data;
  const linqMissing = LINQ_TOGETHER.filter((name) => !config[name]);
  if (linqMissing.length > 0 && linqMissing.length < LINQ_TOGETHER.length) {
    // Half a connection is worse than none: texts would go out with no way in, or come in
    // with no way to check who sent them.
    throw new Error(`Linq needs all of its settings together. Missing: ${linqMissing.join(", ")}`);
  }
  if (config.LINQ_WEBHOOK_SECRET) {
    // Found at start. Otherwise every webhook would be turned away later, and Linq does
    // not retry a delivery that was refused for its signature.
    decodeLinqSecret(config.LINQ_WEBHOOK_SECRET);
  }
  if (config.METIS_ENV === "production") {
    const missing = (["DATABASE_URL", "METIS_VAULT_KEY", "OPENAI_API_KEY"] as const).filter(
      (name) => !config[name],
    );
    if (missing.length > 0) {
      throw new Error(`production needs these settings: ${missing.join(", ")}`);
    }
    if (config.QUEUE === "inngest") {
      // Without the event key no event can be sent, and without the signing key the SDK
      // answers every request from Inngest with an error. Either way the server would
      // start, store her texts and never run them, and housekeeping would never run.
      const missingKeys = (["INNGEST_EVENT_KEY", "INNGEST_SIGNING_KEY"] as const).filter(
        (name) => !config[name],
      );
      if (missingKeys.length > 0) {
        throw new Error(
          `production with QUEUE=inngest needs these settings: ${missingKeys.join(", ")}`,
        );
      }
    }
  }
  return config;
}
