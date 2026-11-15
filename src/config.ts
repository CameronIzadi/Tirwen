import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { z } from "zod";
import type { ReasoningEffort } from "./agent/model.js";
import { decodeLinqSecret, LINQ_DEFAULT_BASE_URL } from "./channels/linq.js";

/** Every effort the Responses API reference lists. A given model accepts only some. */
const REASONING_EFFORTS = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const satisfies readonly ReasoningEffort[];

/**
 * The efforts each model accepts, as OpenAI's model pages listed them on 2026-11-14.
 * Checked at start, because what the API does with an effort a model does not accept is
 * not documented for these two: it may refuse every request, or quietly use another.
 *
 * A model that is not here cannot be checked, so any of the seven efforts is let through
 * for it and the API has the last word.
 */
export const MODEL_EFFORTS: Readonly<Record<string, readonly ReasoningEffort[]>> = {
  // https://developers.openai.com/api/docs/models/gpt-6.1-sol
  // The reasoning guide adds that it "does not support `none` or `minimal`".
  "gpt-6.1-sol": ["low", "medium", "high", "xhigh", "max"],
  // https://developers.openai.com/api/docs/models/gpt-6.1-terra
  // The page's list leaves `minimal` out. No page says in words that it is refused.
  "gpt-6.1-terra": ["none", "low", "medium", "high", "xhigh", "max"],
};

const MODEL_EFFORT_PAIRS = [
  ["MODEL_TALK", "MODEL_TALK_EFFORT"],
  ["MODEL_ACT", "MODEL_ACT_EFFORT"],
  ["MODEL_OUTSIDE", "MODEL_OUTSIDE_EFFORT"],
] as const;

/**
 * Names these settings had before 2026-11-15, when one model per kind of run became a
 * model per kind of work. One left in a settings file would be ignored in silence, and
 * the server would run on models nobody chose, so each is refused at start by name.
 */
const RETIRED_MODEL_SETTINGS: Readonly<Record<string, string>> = {
  MODEL_MAIN: "MODEL_TALK and MODEL_ACT",
  MODEL_MAIN_EFFORT: "MODEL_TALK_EFFORT and MODEL_ACT_EFFORT",
  MODEL_ROUTINE: "MODEL_OUTSIDE",
  MODEL_ROUTINE_EFFORT: "MODEL_OUTSIDE_EFFORT",
};

/**
 * The names two settings had before 2026-11-15, when the product was called Tirwen. These
 * two old names are fixed values kept so that they can be refused: a server started with
 * an old settings file would otherwise ignore both in silence, run as "development" and
 * seal everything with a fresh vault key that is gone at the next restart.
 */
const RETIRED_PRODUCT_SETTINGS: Readonly<Record<string, string>> = {
  METIS_ENV: "TIRWEN_ENV",
  METIS_VAULT_KEY: "TIRWEN_VAULT_KEY",
};

/**
 * A key travels in a header. A stray newline, space or other odd character in one makes
 * the request fail with an error that quotes the whole header, key included. So a key must
 * be visible ASCII with nothing else, and a bad one is refused at start, by name.
 */
const headerSafeKey = () => z.string().regex(/^[!-~]+$/);

export const PICTURE_MAKERS = ["stand-in", "openai", "off"] as const;
export type PictureMakerSetting = (typeof PICTURE_MAKERS)[number];

/**
 * A model's name is stored on every run, sent to the provider and shown in errors about
 * efforts. A NUL in one passed start and then failed the first text, because the database
 * cannot hold it. So a name is visible ASCII with no spaces, like a key.
 */
const modelName = () => z.string().regex(/^[!-~]+$/);

const Env = z.object({
  TIRWEN_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().positive().default(3000),
  /**
   * Where approval pages and the website are reached from her phone. Only http and https
   * are taken, and in production only https: the session cookie is marked Secure exactly
   * when this is https.
   */
  PUBLIC_BASE_URL: z
    .url()
    .refine((value) => /^https?:\/\//i.test(value))
    .default("http://localhost:3000"),
  /**
   * The request header that carries the visitor's network address, when the server sits
   * behind a proxy that sets one, such as x-forwarded-for. The last address in it is used:
   * the one the nearest proxy wrote, which a visitor cannot forge. Leave unset when
   * nothing stands in front of the server. It is used only to limit sign-ups.
   */
  CLIENT_ADDRESS_HEADER: z
    .string()
    .regex(/^[a-z][a-z0-9-]{0,63}$/)
    .optional(),
  /**
   * Whether Tirwen talks only with people who have signed up on its website. On unless it
   * is set to "off", and production refuses to start with it off. With it off, a first
   * text from any number makes a customer, as it did before the website existed: that is
   * for development and for tests.
   */
  SIGNUP_REQUIRED: z.enum(["on", "off"]).default("on"),
  /**
   * Set to "on" once a contact card has been set up for the line with the texting
   * provider, which is done once, outside this code. Only then is the card shared into a
   * new customer's chat after her first text is answered.
   */
  CONTACT_CARD: z.enum(["on", "off"]).default("off"),
  /** Postgres connection string. Leave unset locally to use the in-process PGlite. */
  DATABASE_URL: z.string().min(1).optional(),
  /** Folder for PGlite's files. Leave unset to keep the local database in memory. */
  PGLITE_DATA_DIR: z.string().min(1).optional(),
  /** 32 random bytes, base64. Seals health details, payment details and approval links. */
  TIRWEN_VAULT_KEY: z.string().min(1).optional(),
  OPENAI_API_KEY: headerSafeKey().optional(),
  OPENAI_BASE_URL: z.url().default("https://api.openai.com/v1"),
  /**
   * The model a run started by her own text begins on: talking, searching, listing and
   * remembering. The cheaper model, because most of her texts need nothing more.
   */
  MODEL_TALK: modelName().default("gpt-6.1-terra"),
  MODEL_TALK_EFFORT: z.enum(REASONING_EFFORTS).default("medium"),
  /**
   * The model that decides anything that acts: a booking, a cancellation, a call, a
   * payment. A run moves to it when the first model asks for a tool that acts (see
   * runModel in src/agent/runner.ts). Set to the same model as MODEL_TALK, a run never
   * moves, and MODEL_ACT_EFFORT is then not used.
   */
  MODEL_ACT: modelName().default("gpt-6.1-sol"),
  MODEL_ACT_EFFORT: z.enum(REASONING_EFFORTS).default("medium"),
  /**
   * The model that reads a business's words: today, a call's report. The stronger model on
   * purpose. OpenAI's safety card for gpt-6.1-terra reports that it acted on a message
   * from an outside agent, without authorisation, in 13.75% of samples, against 1.25% for
   * gpt-6.1-sol, and a call report is exactly such a message.
   */
  MODEL_OUTSIDE: modelName().default("gpt-6.1-sol"),
  MODEL_OUTSIDE_EFFORT: z.enum(REASONING_EFFORTS).default("medium"),
  /**
   * The most tokens one model call may produce. OpenAI counts the model's reasoning tokens
   * against this cap as well as what it writes. A short tool-calling turn writes a few
   * hundred tokens, and at the default efforts the reasoning should fit well inside 8,000.
   *
   * The cap bounds the cost of one call: at $10 per million output tokens for gpt-6.1-sol,
   * 8,000 tokens is at most 8 cents, and a run makes at most 6 calls. OpenAI's guide
   * suggests reserving 25,000 "when you start experimenting". This default is lower on
   * purpose, because the owner has capped spending. The figure is a judgment, not a
   * measured one: raise it if runs come back cut off.
   *
   * 16 is the least the API accepts, and 128,000 the most either default model can write.
   */
  MODEL_MAX_OUTPUT_TOKENS: z.coerce.number().int().min(16).max(128_000).default(8000),
  APPROVAL_TTL_MINUTES: z.coerce.number().int().positive().default(30),
  /** How many hours before an appointment she is reminded of it. See docs/timers.md. */
  APPOINTMENT_REMINDER_HOURS: z.coerce.number().int().min(1).max(168).default(24),
  /**
   * The hours, 0 to 23 on her own clock, between which no reminder, nudge or watch text is
   * sent: from the start hour up to the end hour. Equal hours mean no quiet hours.
   */
  QUIET_HOURS_START: z.coerce.number().int().min(0).max(23).default(21),
  QUIET_HOURS_END: z.coerce.number().int().min(0).max(23).default(8),
  /** The most texts a timer may start for one customer in any 24 hours. */
  UNASKED_TEXTS_PER_DAY: z.coerce.number().int().min(1).max(20).default(3),
  /** The most watches for open times one customer may have at once. */
  WATCH_MAX_LIVE: z.coerce.number().int().min(0).max(20).default(3),
  /** The least minutes between two polls of one watch. */
  WATCH_POLL_MINUTES: z.coerce.number().int().min(1).max(1440).default(15),
  /** How many days ahead a watch may run when it is made. */
  WATCH_MAX_DAYS: z.coerce.number().int().min(1).max(60).default(14),
  /** Set to "inngest" to hand events to Inngest. Otherwise they run in this process. */
  QUEUE: z.enum(["inline", "inngest"]).default("inline"),
  /** Lets this process send events to Inngest's cloud. Needed in production with QUEUE=inngest. */
  INNGEST_EVENT_KEY: headerSafeKey().optional(),
  /** Proves a request to /api/inngest came from Inngest. Needed in production with QUEUE=inngest. */
  INNGEST_SIGNING_KEY: headerSafeKey().optional(),
  /** Linq's API token. Texting goes through Linq only when all three LINQ_ settings below are set. */
  LINQ_API_KEY: headerSafeKey().optional(),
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
  /**
   * Turns on place search through Google's Places API. Not for real customers until the
   * terms question at the top of src/places/google.ts has been answered.
   */
  GOOGLE_PLACES_API_KEY: headerSafeKey().optional(),
  /**
   * Folder for the pictures she sends, sealed. Left unset, they are kept in memory outside
   * production, and not kept at all in production unless R2 is set. See docs/pictures.md.
   */
  PICTURES_DIR: z.string().min(1).optional(),
  /** How many days a picture is kept from its arrival. */
  PICTURE_KEEP_DAYS: z.coerce.number().int().min(1).max(90).default(7),
  /** The most bytes one attachment may have. Linq's own limit on a file is 100 MB. */
  PICTURE_MAX_BYTES: z.coerce.number().int().min(1000).max(100_000_000).default(15_000_000),
  /** The most pictures taken from one text. The rest are counted as not kept. */
  PICTURES_PER_TEXT_MAX: z.coerce.number().int().min(0).max(20).default(6),
  /** The most of her recent pictures the model is shown in one run. */
  PICTURES_SHOWN_MAX: z.coerce.number().int().min(0).max(20).default(8),
  /** How many hours back a picture of hers is still shown to the model. */
  PICTURES_SHOWN_HOURS: z.coerce.number().int().min(1).max(2160).default(48),
  /** How closely the model looks at a picture: OpenAI's `detail`. */
  MODEL_PICTURE_DETAIL: z.enum(["low", "high", "auto", "original"]).default("high"),
  /** Whether Linq is asked to delete its own copy of a picture once Tirwen has kept it. */
  LINQ_FORGET_MEDIA: z
    .enum(["true", "false"])
    .default("true")
    .transform((value) => value === "true"),
  /** Cloudflare R2, for the pictures. Set all four or none. Never run: see src/pictures/blobs-r2.ts. */
  R2_ACCOUNT_ID: z
    .string()
    .regex(/^[A-Za-z0-9]{1,64}$/)
    .optional(),
  R2_ACCESS_KEY_ID: headerSafeKey().optional(),
  R2_SECRET_ACCESS_KEY: headerSafeKey().optional(),
  /** The bucket's name: lower-case letters, digits and hyphens, as Cloudflare allows. */
  R2_BUCKET: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/)
    .optional(),
  /** Where the bucket is reached, for one in a jurisdiction. Signed requests go here, so it must be https. */
  R2_ENDPOINT: z
    .string()
    .refine((value) => value.startsWith("https://") && URL.canParse(value))
    .optional(),
  /**
   * Who makes pictures for her: the stand-in, OpenAI's image model, or nobody. Left unset
   * it is the stand-in outside production and nobody in production. Only the word
   * "openai" makes a paid request: a server that holds OPENAI_API_KEY for the language
   * model makes no paid picture unless this says so.
   */
  PICTURE_MAKER: z.enum(PICTURE_MAKERS).optional(),
  /** The image model, when PICTURE_MAKER is openai. */
  PICTURE_MODEL: z
    .string()
    .regex(/^[A-Za-z0-9._-]{1,80}$/)
    .default("gpt-image-2.5-sunburst"),
  PICTURE_QUALITY: z.enum(["low", "medium", "high"]).default("medium"),
  /** Width and height of a made picture. The maker must list it among the sizes it takes. */
  PICTURE_SIZE: z
    .string()
    .regex(/^[0-9]{3,4}x[0-9]{3,4}$/)
    .default("1024x1536"),
  /** The most pictures one request of hers may ask for. One text carries at most ten. */
  PICTURES_PER_REQUEST_MAX: z.coerce.number().int().min(1).max(10).default(7),
  /** The most pictures planned for her in any 24 hours. */
  PICTURES_PER_DAY_MAX: z.coerce.number().int().min(1).max(1000).default(14),
  /** The most pictures planned for her in any 30 days. */
  PICTURES_PER_MONTH_MAX: z.coerce.number().int().min(1).max(10_000).default(60),
  /** How many requests to the maker run at the same moment for one request of hers. */
  PICTURES_AT_ONCE: z.coerce.number().int().min(1).max(10).default(3),
  /** How long the maker may take over one picture before its outcome counts as unknown. */
  PICTURE_MAKE_TIMEOUT_SECONDS: z.coerce.number().int().min(1).max(420).default(180),
});

/**
 * The name of every setting there is. The eval tool checks a profile against it, so that a
 * profile naming a setting this code does not have is refused and not quietly ignored.
 */
export const SETTING_NAMES: readonly string[] = Object.keys(Env.shape);

const LINQ_TOGETHER = ["LINQ_API_KEY", "LINQ_WEBHOOK_SECRET", "LINQ_FROM_NUMBER"] as const;
const R2_TOGETHER = [
  "R2_ACCOUNT_ID",
  "R2_ACCESS_KEY_ID",
  "R2_SECRET_ACCESS_KEY",
  "R2_BUCKET",
] as const;

/** The settings as the rest of the code sees them: PICTURE_MAKER is always decided. */
export type Config = Omit<z.infer<typeof Env>, "PICTURE_MAKER"> & {
  PICTURE_MAKER: PictureMakerSetting;
};

/**
 * A problem with the settings, in words written here that name settings and never hold a
 * value. It is the one kind of error whose message an entry point prints, because the
 * person starting the server has to be able to read it.
 */
export class SettingsError extends Error {
  override name = "SettingsError";
}

/**
 * What may be printed about an error that stopped the server or a script. A settings
 * problem is shown in its own words. Anything else is shown as its class, plus a code when
 * it has one of two fixed kinds: the database's five characters (42501 is "permission
 * denied") or the system's own name for what went wrong (EADDRINUSE, ECONNREFUSED). Never
 * its message, its stack or its cause: a driver's error can quote the whole connection
 * address, and a query's error carries the values it was writing.
 *
 * It never throws. An error is only an object, and reading its class, its code or its
 * cause can run code that throws. Then the answer is the bare word "Error".
 */
export function failureText(error: unknown): string {
  try {
    if (error instanceof SettingsError) {
      return String(error.message);
    }
    const kind = error instanceof Error ? error.constructor.name : typeof error;
    let code: unknown;
    // The first code found, from the error inwards. Bounded, in case causes form a ring.
    let at: unknown = error;
    for (let depth = 0; depth < 10 && at instanceof Error && code === undefined; depth += 1) {
      code = (at as { code?: unknown }).code;
      at = at.cause;
    }
    const known =
      typeof code === "string" && (/^[0-9A-Z]{5}$/.test(code) || /^E[A-Z0-9_]{2,30}$/.test(code));
    return `${/^\w{1,60}$/.test(kind) ? kind : "Error"}${known ? `, code ${code}` : ""}`;
  } catch {
    return "Error";
  }
}

/**
 * Runs everything an entry point does, so that no error can leave the process with its
 * own words. On failure it prints one line and ends the process with a non-zero code.
 */
export async function runEntryPoint(
  what: string,
  work: () => Promise<void>,
  io: { error: (line: string) => void; exit: (code: number) => void } = {
    error: console.error,
    exit: (code: number) => process.exit(code),
  },
): Promise<void> {
  try {
    await work();
  } catch (error: unknown) {
    // The exit must happen whatever the printing does.
    try {
      io.error(`${what} failed: ${failureText(error)}`);
    } finally {
      io.exit(1);
    }
  }
}

/**
 * Reads settings from a file into the environment. The default is .env in the repository
 * root, found from this file's own place, which is one folder down both as src/config.ts
 * and as dist/config.js.
 *
 * A setting that is already in the environment wins over the file. A missing file is not
 * an error. Only the server, the migration script and a real run of the eval call this: tests
 * and the demo build their settings by hand and must not pick up a developer's file. The
 * eval reads the file into a copy of the environment and takes only the OpenAI key from it.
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
    throw new SettingsError(
      `could not read the settings file ${shown} (${code ?? "no error code"})`,
    );
  }
  for (const [name, value] of Object.entries(values)) {
    if (value !== undefined && env[name] === undefined) {
      env[name] = value;
    }
  }
  return "loaded";
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  // Before anything else is read: with an old name set, no other message would be the
  // useful one, and the defaults that would apply are the unsafe ones.
  for (const [retired, replacement] of Object.entries(RETIRED_PRODUCT_SETTINGS)) {
    if (env[retired]) {
      // Names only: both are fixed words from the table above. The value may be a key.
      throw new SettingsError(`${retired}: this setting was renamed. Use ${replacement}`);
    }
  }
  const parsed = Env.safeParse(env);
  if (!parsed.success) {
    // Only the names. The parser's own error can repeat what it was given, and a setting's
    // value may be a key.
    const names = [...new Set(parsed.error.issues.map((issue) => String(issue.path[0])))];
    throw new SettingsError(`these settings are not valid: ${names.join(", ")}`);
  }
  const config: Config = {
    ...parsed.data,
    PICTURE_MAKER:
      parsed.data.PICTURE_MAKER ?? (parsed.data.TIRWEN_ENV === "production" ? "off" : "stand-in"),
  };
  if (config.PICTURE_MAKER === "openai" && !config.OPENAI_API_KEY) {
    throw new SettingsError("PICTURE_MAKER=openai needs OPENAI_API_KEY");
  }
  if (config.PICTURE_MAKER === "stand-in" && config.TIRWEN_ENV === "production") {
    // The stand-in answers every request with the same test picture and charges nothing.
    throw new SettingsError(
      "PICTURE_MAKER=stand-in is not allowed in production. Use openai or off",
    );
  }
  for (const [retired, replacement] of Object.entries(RETIRED_MODEL_SETTINGS)) {
    if (env[retired]) {
      // Names only: both are fixed words from the table above.
      throw new SettingsError(`${retired}: this setting was renamed. Use ${replacement}`);
    }
  }
  for (const [modelSetting, effortSetting] of MODEL_EFFORT_PAIRS) {
    const model = config[modelSetting];
    // Object.hasOwn, so that a model named "constructor" is not found on the prototype.
    const accepted = Object.hasOwn(MODEL_EFFORTS, model) ? MODEL_EFFORTS[model] : undefined;
    if (accepted && !accepted.includes(config[effortSetting])) {
      // The model's name is shown only because it is one of the names in the table above.
      throw new SettingsError(
        `${effortSetting}: ${model} does not accept this effort. It accepts: ${accepted.join(", ")}`,
      );
    }
  }
  const linqMissing = LINQ_TOGETHER.filter((name) => !config[name]);
  if (linqMissing.length > 0 && linqMissing.length < LINQ_TOGETHER.length) {
    // Half a connection is worse than none: texts would go out with no way in, or come in
    // with no way to check who sent them.
    throw new SettingsError(
      `Linq needs all of its settings together. Missing: ${linqMissing.join(", ")}`,
    );
  }
  const r2Missing = R2_TOGETHER.filter((name) => !config[name]);
  if (r2Missing.length > 0 && r2Missing.length < R2_TOGETHER.length) {
    // Half a store would be found out only when her first photo could not be kept.
    throw new SettingsError(
      `Cloudflare R2 needs all of its settings together. Missing: ${r2Missing.join(", ")}`,
    );
  }
  if (config.R2_ENDPOINT && r2Missing.length > 0) {
    throw new SettingsError("R2_ENDPOINT is set without the other R2 settings");
  }
  if (config.LINQ_WEBHOOK_SECRET) {
    // Found at start. Otherwise every webhook would be turned away later, and Linq does
    // not retry a delivery that was refused for its signature.
    try {
      decodeLinqSecret(config.LINQ_WEBHOOK_SECRET);
    } catch {
      throw new SettingsError(
        "LINQ_WEBHOOK_SECRET must be whsec_ followed by base64 of at least 16 bytes, as Linq returned it",
      );
    }
  }
  if (config.TIRWEN_ENV === "production") {
    const missing = (["DATABASE_URL", "TIRWEN_VAULT_KEY", "OPENAI_API_KEY"] as const).filter(
      (name) => !config[name],
    );
    if (missing.length > 0) {
      throw new SettingsError(`production needs these settings: ${missing.join(", ")}`);
    }
    if (config.SIGNUP_REQUIRED !== "on") {
      // Off, a text from any number would make a customer and start a model run.
      throw new SettingsError("production needs SIGNUP_REQUIRED to be on");
    }
    if (!/^https:\/\//i.test(config.PUBLIC_BASE_URL)) {
      // A sign-in link and a session cookie must not travel in the clear.
      throw new SettingsError("production needs PUBLIC_BASE_URL to be an https address");
    }
    if (config.QUEUE === "inngest") {
      // Without the event key no event can be sent, and without the signing key the SDK
      // answers every request from Inngest with an error. Either way the server would
      // start, store her texts and never run them, and housekeeping would never run.
      const missingKeys = (["INNGEST_EVENT_KEY", "INNGEST_SIGNING_KEY"] as const).filter(
        (name) => !config[name],
      );
      if (missingKeys.length > 0) {
        throw new SettingsError(
          `production with QUEUE=inngest needs these settings: ${missingKeys.join(", ")}`,
        );
      }
    }
  }
  return config;
}
