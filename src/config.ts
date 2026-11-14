import { z } from "zod";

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
});

export type Config = z.infer<typeof Env>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const config = Env.parse(env);
  if (config.METIS_ENV === "production") {
    const missing = (["DATABASE_URL", "METIS_VAULT_KEY", "OPENAI_API_KEY"] as const).filter(
      (name) => !config[name],
    );
    if (missing.length > 0) {
      throw new Error(`production needs these settings: ${missing.join(", ")}`);
    }
  }
  return config;
}
