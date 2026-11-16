// The eval tool: test conversations run through the whole app on one machine, to compare
// model settings. Everything but the model is a stand-in, as in the demo. The model is the
// real OpenAI API, so this is the one script in the repository that can spend money, and
// most of this file is the guards on that. scripts/eval.ts is only the entry point.
//
// The conversations are made up. Nothing here reads or writes a customer's data.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { asc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import type { ModelClient, ModelRequest, ModelResponse } from "../src/agent/model.js";
import { DemoModel } from "../src/agent/models/demo.js";
import { createTirwen, type Tirwen } from "../src/app.js";
import {
  type Config,
  loadConfig,
  loadEnvFile,
  SETTING_NAMES,
  SettingsError,
} from "../src/config.js";
import type { Clock } from "../src/core/clock.js";
import { actions, events, type RunUsage, runSteps, runs } from "../src/db/schema.js";

/**
 * List prices in dollars per million tokens, as the lead gave them on 2026-11-15. A model
 * that is not here is refused: a call that cannot be priced cannot be held to a budget.
 * Input that is written to the prompt cache costs 1.25 times the input price (OpenAI's
 * caching guide, as the lead read it on 2026-11-16), and that is what cacheWrite holds.
 */
export const PRICES: Readonly<
  Record<string, { input: number; cachedInput: number; cacheWrite: number; output: number }>
> = {
  "gpt-6.1-sol": { input: 2.0, cachedInput: 0.1, cacheWrite: 2.5, output: 10.0 },
  "gpt-6.1-terra": { input: 1.0, cachedInput: 0.05, cacheWrite: 1.25, output: 5.0 },
  "gpt-6-luna": { input: 0.1, cachedInput: 0.01, cacheWrite: 0.125, output: 0.5 },
};

/** The owner's cap on API spending is $10 in total, so no one run may be given more. */
export const MAX_BUDGET_DOLLARS = 10;

/**
 * How many model calls may fail one after another before the whole run stops. A wrong key
 * or an outage would otherwise send one failing request per scenario.
 */
export const MAX_FAILURES_IN_A_ROW = 3;

/**
 * Tokens added to the worst case of every request, for what the API wraps round the
 * messages and tools. A judgment, set well above anything such wrapping should cost.
 */
const OVERHEAD_TOKENS = 1000;

/** A refusal to start or to go on, in fixed words that never hold a key. */
export class EvalRefused extends SettingsError {
  override name = "EvalRefused";
}

// ---------------------------------------------------------------------------------------
// The meter: every request to the model goes through it, and it alone decides whether the
// next one may be sent.
// ---------------------------------------------------------------------------------------

export interface CallRecord {
  profile: string;
  scenario: string;
  /** Which of the scenario's steps the call was made for, from 0. */
  step: number;
  /**
   * True when the request held no tool result: it was the first question of a run, or the
   * same question asked again of the acting model after the first answer was set aside.
   * Read from the request itself, so it is there for a call that failed too.
   */
  firstOfRun: boolean;
  model: string;
  effort: string | null;
  httpStatus: number | null;
  /** Null when the API's answer carried no usable counts. */
  inputTokens: number | null;
  cachedInputTokens: number | null;
  /** Input tokens written to the prompt cache. Like the cached ones, a part of inputTokens. */
  cacheWriteTokens: number | null;
  outputTokens: number | null;
  /** True when the cost is the worst case, because no usable counts came back. */
  costIsWorstCase: boolean;
  costDollars: number;
  worstCaseDollars: number;
  ms: number;
}

export interface MeterOptions {
  budgetDollars: number;
  maxCalls: number;
  /** The one address requests may go to. */
  endpoint: string;
  fetch: typeof fetch;
}

function wholeCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** Why the meter stops when an answer's counts cost more than the request's worst case. */
export const MORE_THAN_IT_COULD_HOLD =
  "a model call reported more tokens than its request could hold";

export class Meter {
  readonly calls: CallRecord[] = [];
  /** Why no more calls are made. Once set, it stays set. */
  stopped: string | undefined;
  private failuresInARow = 0;
  private at = { profile: "", scenario: "", step: 0 };

  constructor(private readonly options: MeterOptions) {}

  /** Says what the calls that follow are for, so each can be found in the results. */
  label(profile: string, scenario: string, step: number): void {
    this.at = { profile, scenario, step };
  }

  get spentDollars(): number {
    return this.calls.reduce((sum, call) => sum + call.costDollars, 0);
  }

  private refuse(reason: string): never {
    this.stopped ??= reason;
    throw new Error("the eval's meter refused this model call");
  }

  /**
   * What the model client sends its requests with. It refuses a request before it leaves
   * when the request cannot be priced, when the call cap is reached, or when the request's
   * worst case would take the spending past the budget.
   */
  readonly fetch: typeof fetch = async (input, init) => {
    if (this.stopped) {
      this.refuse(this.stopped);
    }
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url !== this.options.endpoint) {
      this.refuse("a request was made to an address that is not the model's");
    }
    const sent = typeof init?.body === "string" ? init.body : undefined;
    let body: {
      model?: unknown;
      max_output_tokens?: unknown;
      reasoning?: { effort?: unknown };
      input?: unknown;
    };
    try {
      body = JSON.parse(sent ?? "") as typeof body;
    } catch {
      this.refuse("a request to the model could not be read, so it could not be priced");
    }
    const model = typeof body.model === "string" ? body.model : "";
    const price = Object.hasOwn(PRICES, model) ? PRICES[model] : undefined;
    if (!price) {
      this.refuse("a request named a model that is not in the price table");
    }
    const outputCap = wholeCount(body.max_output_tokens);
    if (outputCap === undefined || outputCap === 0) {
      this.refuse("a request set no limit on output tokens, so it has no worst case");
    }
    // No token is shorter than one byte, so the bytes of the request are more input
    // tokens than it can hold. Far too high on purpose: the real count is near a quarter.
    const worstInput = Buffer.byteLength(sent ?? "", "utf8") + OVERHEAD_TOKENS;
    // Every input token at the dearest input rate, which is a cache write.
    const worst =
      (worstInput * Math.max(price.input, price.cacheWrite) + outputCap * price.output) / 1_000_000;
    if (this.calls.length >= this.options.maxCalls) {
      this.refuse(`the cap of ${this.options.maxCalls} model calls was reached`);
    }
    if (this.spentDollars + worst > this.options.budgetDollars) {
      this.refuse(
        `the next model call could cost up to ${dollars(worst)}, which would pass the budget of ${dollars(this.options.budgetDollars)}`,
      );
    }

    // Written down before the request leaves, at its worst case, so that a call which
    // never answers is still counted.
    const record: CallRecord = {
      ...this.at,
      firstOfRun: !(
        Array.isArray(body.input) &&
        body.input.some(
          (item) => (item as { type?: unknown } | null)?.type === "function_call_output",
        )
      ),
      model,
      effort: typeof body.reasoning?.effort === "string" ? body.reasoning.effort : null,
      httpStatus: null,
      inputTokens: null,
      cachedInputTokens: null,
      cacheWriteTokens: null,
      outputTokens: null,
      costIsWorstCase: true,
      costDollars: worst,
      worstCaseDollars: worst,
      ms: 0,
    };
    this.calls.push(record);
    const started = performance.now();
    let response: Response;
    try {
      response = await this.options.fetch(input, init);
    } catch (error) {
      record.ms = Math.round(performance.now() - started);
      this.failed();
      throw error;
    }
    record.ms = Math.round(performance.now() - started);
    record.httpStatus = response.status;
    // A copy is read, so the model client still gets the whole answer.
    const answer: unknown = await response
      .clone()
      .json()
      .catch(() => undefined);
    const usage =
      typeof answer === "object" && answer !== null
        ? (answer as { usage?: Record<string, unknown> }).usage
        : undefined;
    const inputTokens = wholeCount(usage?.input_tokens);
    const outputTokens = wholeCount(usage?.output_tokens);
    const details = usage?.input_tokens_details as
      | { cached_tokens?: unknown; cache_write_tokens?: unknown }
      | undefined;
    const cached = details?.cached_tokens === undefined ? 0 : wholeCount(details.cached_tokens);
    const written =
      details?.cache_write_tokens === undefined ? 0 : wholeCount(details.cache_write_tokens);
    // Cached and written tokens are both parts of the input. Counts that do not add up are
    // not priced: the call stays at its worst case.
    if (
      inputTokens !== undefined &&
      outputTokens !== undefined &&
      cached !== undefined &&
      written !== undefined &&
      cached + written <= inputTokens
    ) {
      record.inputTokens = inputTokens;
      record.cachedInputTokens = cached;
      record.cacheWriteTokens = written;
      record.outputTokens = outputTokens;
      record.costIsWorstCase = false;
      const counted =
        ((inputTokens - cached - written) * price.input +
          cached * price.cachedInput +
          written * price.cacheWrite +
          outputTokens * price.output) /
        1_000_000;
      // The worst case is every byte of the request as a token at the dearest rate. Counts
      // that come to more than that are not counts of this request, so they cannot be
      // trusted to bound spending: the call is recorded at what they come to, which is
      // the higher of the two figures, and no further call is made.
      record.costDollars = counted;
      if (counted > worst) {
        this.stopped ??= MORE_THAN_IT_COULD_HOLD;
      }
    }
    const completed =
      response.ok && (answer as { status?: unknown } | undefined)?.status === "completed";
    if (completed) {
      this.failuresInARow = 0;
    } else {
      this.failed();
    }
    return response;
  };

  private failed(): void {
    this.failuresInARow += 1;
    if (this.failuresInARow >= MAX_FAILURES_IN_A_ROW) {
      this.stopped ??= `${MAX_FAILURES_IN_A_ROW} model calls failed one after another`;
    }
  }
}

export function dollars(amount: number): string {
  return `$${amount.toFixed(4)}`;
}

// ---------------------------------------------------------------------------------------
// The command line, the profiles and the scenarios.
// ---------------------------------------------------------------------------------------

export interface EvalOptions {
  dryRun: boolean;
  budgetDollars: number | undefined;
  maxCalls: number | undefined;
  profiles: string[] | undefined;
  scenarios: string[] | undefined;
  out: string | undefined;
  profilesFile: string | undefined;
  scenariosFile: string | undefined;
  envFile: string | undefined;
}

function list(value: string | undefined): string[] | undefined {
  const names = value
    ?.split(",")
    .map((name) => name.trim())
    .filter((name) => name !== "");
  return names && names.length > 0 ? names : undefined;
}

export function parseEvalArgs(argv: readonly string[]): EvalOptions {
  let values: Record<string, string | boolean | undefined>;
  try {
    values = parseArgs({
      args: [...argv],
      strict: true,
      allowPositionals: false,
      options: {
        "dry-run": { type: "boolean" },
        budget: { type: "string" },
        "max-calls": { type: "string" },
        profiles: { type: "string" },
        scenarios: { type: "string" },
        out: { type: "string" },
        "profiles-file": { type: "string" },
        "scenarios-file": { type: "string" },
        "env-file": { type: "string" },
      },
    }).values;
  } catch {
    // The parser's own error repeats what was typed, and anything can be typed by mistake.
    throw new EvalRefused(
      "the options were not understood. Known options: --dry-run, --budget, --max-calls, --profiles, --scenarios, --out, --profiles-file, --scenarios-file, --env-file",
    );
  }
  const text = (name: string) => (typeof values[name] === "string" ? values[name] : undefined);
  let budgetDollars: number | undefined;
  const budget = text("budget");
  if (budget !== undefined) {
    budgetDollars = /^\d+(\.\d+)?$/.test(budget) ? Number(budget) : Number.NaN;
    if (!(budgetDollars > 0 && budgetDollars <= MAX_BUDGET_DOLLARS)) {
      throw new EvalRefused(
        `--budget must be a number of dollars above 0 and at most ${MAX_BUDGET_DOLLARS}`,
      );
    }
  }
  let maxCalls: number | undefined;
  const calls = text("max-calls");
  if (calls !== undefined) {
    maxCalls = /^\d{1,6}$/.test(calls) ? Number(calls) : Number.NaN;
    if (!(maxCalls > 0)) {
      throw new EvalRefused("--max-calls must be a whole number above 0");
    }
  }
  return {
    dryRun: values["dry-run"] === true,
    budgetDollars,
    maxCalls,
    profiles: list(text("profiles")),
    scenarios: list(text("scenarios")),
    out: text("out"),
    profilesFile: text("profiles-file"),
    scenariosFile: text("scenarios-file"),
    envFile: text("env-file"),
  };
}

export interface Profile {
  name: string;
  settings: Record<string, string>;
}

const NAME = /^[a-z0-9][a-z0-9._-]{0,39}$/;

/**
 * Reads the profiles that were asked for, or all of them. A profile may set only settings
 * this code has, and only the ones about the model: a name the code does not know is
 * refused, because guessing what it meant would compare something other than what was
 * asked for.
 */
export function readProfiles(json: unknown, wanted: readonly string[] | undefined): Profile[] {
  const parsed = z
    .record(z.string().regex(NAME), z.record(z.string(), z.union([z.string(), z.number()])))
    .safeParse(json);
  if (!parsed.success) {
    throw new EvalRefused(
      "the profiles file must be an object of profiles, each an object of settings, with short lower-case names",
    );
  }
  const names = wanted ?? Object.keys(parsed.data);
  if (names.length === 0) {
    throw new EvalRefused("the profiles file holds no profile");
  }
  if (new Set(names).size !== names.length) {
    throw new EvalRefused("a profile was asked for twice");
  }
  return names.map((name) => {
    const settings = NAME.test(name) && Object.hasOwn(parsed.data, name) ? parsed.data[name] : null;
    if (!settings) {
      throw new EvalRefused(
        `a profile that was asked for is not in the profiles file. It holds: ${Object.keys(parsed.data).join(", ")}`,
      );
    }
    for (const setting of Object.keys(settings)) {
      if (!SETTING_NAMES.includes(setting) || !setting.startsWith("MODEL_")) {
        throw new EvalRefused(
          `profile ${name} sets something that is not a model setting of this code. The model settings are: ${SETTING_NAMES.filter((known) => known.startsWith("MODEL_")).join(", ")}`,
        );
      }
    }
    return {
      name,
      settings: Object.fromEntries(
        Object.entries(settings).map(([key, value]) => [key, String(value)]),
      ),
    };
  });
}

/** The settings of one profile's app. Nothing comes from the environment but the key. */
export function profileConfig(profile: Profile, apiKey: string | undefined): Config {
  const config = loadConfig({
    TIRWEN_ENV: "development",
    // One customer per scenario, made by her first text, as the test helpers do it. With
    // sign-up required, the app's default, that first text would be turned away.
    SIGNUP_REQUIRED: "off",
    ...profile.settings,
    ...(apiKey === undefined ? {} : { OPENAI_API_KEY: apiKey }),
  } as NodeJS.ProcessEnv);
  for (const model of [config.MODEL_TALK, config.MODEL_ACT, config.MODEL_OUTSIDE]) {
    if (!Object.hasOwn(PRICES, model)) {
      throw new EvalRefused(
        `profile ${profile.name} names a model that is not in the price table. It holds: ${Object.keys(PRICES).join(", ")}`,
      );
    }
  }
  return config;
}

/** An instant written with its offset, so a time in the file means one moment everywhere. */
const instant = z.iso.datetime({ offset: true });

const Step = z.union([
  z.strictObject({
    she: z.string().min(1).max(2000),
    /** How long after the step before. Left out, a minute. */
    gap_seconds: z.number().int().min(1).max(86_400).optional(),
  }),
  z.strictObject({
    call_ends: z.strictObject({
      result: z.enum(["booked", "no_answer", "declined", "needs_card", "other"]),
      summary: z.string().max(4000),
    }),
  }),
  z.strictObject({ wait_minutes: z.number().int().min(1).max(20_160) }),
  z.strictObject({
    slot_opens: z.strictObject({
      salon: z.string(),
      service: z.string(),
      staff: z.string(),
      at: instant,
    }),
  }),
]);
export type Step = z.infer<typeof Step>;

const ScenarioFile = z.strictObject({
  about: z.string().optional(),
  /** When every scenario starts, unless it names a time of its own. */
  clock: instant,
  her_number: z.string().regex(/^\+[1-9]\d{6,14}$/),
  salons: z.array(
    z.strictObject({
      ref: z.string().regex(NAME),
      name: z.string(),
      also_called: z.string().optional(),
      phone: z.string().optional(),
      services: z.array(
        z.strictObject({
          id: z.string(),
          name: z.string(),
          minutes: z.number().int().positive(),
          price_cents: z.number().int().nonnegative().nullable(),
        }),
      ),
      slots: z.array(z.strictObject({ service: z.string(), staff: z.string(), at: instant })),
    }),
  ),
  places: z.array(
    z.strictObject({ ref: z.string(), name: z.string(), address: z.string(), phone: z.string() }),
  ),
  scenarios: z
    .array(
      z.strictObject({
        id: z.string().regex(NAME),
        purpose: z.string().min(1),
        good: z.string().min(1),
        clock: instant.optional(),
        steps: z.array(Step).min(1).max(12),
      }),
    )
    .min(1),
});
export type ScenarioFile = z.infer<typeof ScenarioFile>;
export type Scenario = ScenarioFile["scenarios"][number];

export function readScenarios(json: unknown, wanted: readonly string[] | undefined): ScenarioFile {
  const parsed = ScenarioFile.safeParse(json);
  if (!parsed.success) {
    const where = parsed.error.issues[0]?.path.join(".") ?? "";
    throw new EvalRefused(`the scenarios file is not in the expected shape (first at: ${where})`);
  }
  const file = parsed.data;
  const ids = file.scenarios.map((scenario) => scenario.id);
  if (new Set(ids).size !== ids.length) {
    throw new EvalRefused("two scenarios share an id");
  }
  for (const salon of file.salons) {
    const offered = new Set(salon.services.map((service) => service.id));
    if (salon.slots.some((slot) => !offered.has(slot.service))) {
      throw new EvalRefused(`salon ${salon.ref} has an open time for a service it does not offer`);
    }
  }
  if (!wanted) {
    return file;
  }
  const missing = wanted.filter((id) => !ids.includes(id));
  if (missing.length > 0) {
    throw new EvalRefused("a scenario that was asked for is not in the scenarios file");
  }
  return { ...file, scenarios: file.scenarios.filter((scenario) => wanted.includes(scenario.id)) };
}

// ---------------------------------------------------------------------------------------
// Running one scenario against one profile.
// ---------------------------------------------------------------------------------------

/**
 * The scenario's clock: its fixed start, plus what the steps moved it by, plus the real
 * time since the scenario began. The last part is seconds, and is there because code
 * orders things by time: a clock that stood still through a run would make two lists in
 * one run share a timestamp, which a live server's never do.
 */
class EvalClock implements Clock {
  private movedMs = 0;
  private readonly began = Date.now();

  constructor(private readonly start: Date) {}

  now(): Date {
    return new Date(this.start.getTime() + this.movedMs + (Date.now() - this.began));
  }

  advanceSeconds(seconds: number): void {
    this.movedMs += seconds * 1000;
  }
}

export interface StepRecord {
  /**
   * "model_set_aside" is an answer of the first model that asked for a tool that acts.
   * None of it was carried out: the step was asked again of the acting model.
   */
  kind: "model" | "model_set_aside" | "tool_result";
  /** The model that gave this answer. Null on a tool result. */
  model: string | null;
  text?: string | null;
  toolCalls?: { name: string; arguments: string }[];
  toolName?: string | null;
  output?: unknown;
}

export interface RunRecord {
  eventType: string;
  model: string;
  trust: string;
  outcome: string | null;
  modelCalls: number;
  usage: RunUsage | null;
  steps: StepRecord[];
}

export interface TurnRecord {
  step: Step;
  /** A step that could not be carried out, and why: a call report with no call to end. */
  skipped?: string;
  note?: string;
  /** Real time from sending the step in until its runs had finished. */
  wallMs: number;
  texts: { by: "model" | "code"; body: string }[];
  runs: RunRecord[];
  /** Events and actions this step left unfinished, failed or waiting. */
  leftOpen: { what: "event" | "action"; type: string; status: string; error: string | null }[];
  calls: CallRecord[];
}

export interface ScenarioResult {
  id: string;
  purpose: string;
  good: string;
  clock: string;
  /** "finished", or why it ended early. */
  ended: string;
  turns: TurnRecord[];
}

/** Counts what the stand-in model was asked, so a dry run can say how large prompts are. */
class CountingModel implements ModelClient {
  requests = 0;
  characters = 0;
  constructor(private readonly inner: ModelClient) {}
  async respond(request: ModelRequest): Promise<ModelResponse> {
    this.requests += 1;
    this.characters += JSON.stringify(request).length;
    return this.inner.respond(request);
  }
}

function seed(tirwen: Tirwen, file: ScenarioFile): Promise<unknown> {
  const calendar = tirwen.fakeBooking;
  const places = tirwen.fakePlaces;
  if (!calendar || !places) {
    throw new Error("the eval expects the stand-in calendar and place search");
  }
  places.places.push(...file.places.map((place) => ({ ...place })));
  for (const salon of file.salons) {
    calendar.addBusiness(salon.ref, {
      services: salon.services.map((service) => ({
        serviceId: service.id,
        name: service.name,
        durationMinutes: service.minutes,
        priceCents: service.price_cents,
      })),
      slots: salon.slots.map((slot) => ({
        serviceId: slot.service,
        staffId: slot.staff.toLowerCase(),
        staffName: slot.staff,
        startsAt: new Date(slot.at),
      })),
    });
  }
  return Promise.all(
    file.salons.map((salon) =>
      tirwen.directory.connect({
        platform: calendar.platform,
        externalRef: salon.ref,
        name: salon.name,
        ...(salon.also_called ? { alsoCalled: salon.also_called } : {}),
        ...(salon.phone ? { phone: salon.phone } : {}),
      }),
    ),
  );
}

/** The texts the model wrote in these runs: its replies and any closing plain text. */
function modelTexts(runRecords: readonly RunRecord[]): string[] {
  const texts: string[] = [];
  for (const run of runRecords) {
    for (const step of run.steps) {
      if (step.kind !== "model") {
        continue;
      }
      for (const call of step.toolCalls ?? []) {
        if (call.name === "reply_to_customer") {
          try {
            const text = (JSON.parse(call.arguments) as { text?: unknown }).text;
            if (typeof text === "string") {
              texts.push(text);
            }
          } catch {
            // Arguments that are not JSON sent nothing.
          }
        }
      }
      if (typeof step.text === "string" && (step.toolCalls ?? []).length === 0) {
        texts.push(step.text);
      }
    }
  }
  return texts;
}

const squeeze = (text: string) => text.replace(/\s+/g, " ").trim();

/**
 * Whether the model wrote a text she was sent. Code may take a repeated booking result out
 * of a reply before it goes (reply_to_customer), so a text also counts as the model's when
 * all of it is found, in order, inside one of the model's replies.
 */
function writtenByModel(body: string, written: readonly string[]): boolean {
  const sent = squeeze(body);
  return written.some((text) => {
    const whole = squeeze(text);
    if (whole === sent || whole.slice(0, 1200) === sent) {
      return true;
    }
    let at = 0;
    for (const word of sent.split(" ")) {
      at = whole.indexOf(word, at);
      if (at < 0) {
        return false;
      }
      at += word.length;
    }
    return sent.length >= 20;
  });
}

export async function runScenario(input: {
  file: ScenarioFile;
  scenario: Scenario;
  profile: Profile;
  config: Config;
  /** Undefined in a dry run. */
  meter: Meter | undefined;
  /** The dry run's model. */
  standIn: ModelClient | undefined;
}): Promise<ScenarioResult> {
  const { file, scenario, profile, meter } = input;
  const start = new Date(scenario.clock ?? file.clock);
  const clock = new EvalClock(start);
  const tirwen = createTirwen(input.config, {
    clock,
    ...(input.standIn ? { model: input.standIn } : {}),
    ...(meter ? { fetch: meter.fetch } : {}),
  });
  const result: ScenarioResult = {
    id: scenario.id,
    purpose: scenario.purpose,
    good: scenario.good,
    clock: start.toISOString(),
    ended: "finished",
    turns: [],
  };
  try {
    await tirwen.migrate();
    if (!tirwen.fakes) {
      throw new Error("the eval expects the stand-in texting and voice providers");
    }
    await seed(tirwen, file);
    const { messaging, voice } = tirwen.fakes;
    const seenEvents = new Set<string>();
    const seenActions = new Set<string>();
    const endedCalls = new Set<string>();
    let customerId: string | undefined;

    for (const [index, step] of scenario.steps.entries()) {
      clock.advanceSeconds("she" in step ? (step.gap_seconds ?? 60) : 60);
      meter?.label(profile.name, scenario.id, index);
      const textsBefore = messaging.sent.length;
      const callsBefore = meter?.calls.length ?? 0;
      const turn: TurnRecord = { step, wallMs: 0, texts: [], runs: [], leftOpen: [], calls: [] };
      const began = performance.now();

      if ("she" in step) {
        const taken = await tirwen.router.ingestExternal({
          type: "message.received",
          source: "eval",
          externalId: `${scenario.id}-${index}`,
          channel: "imessage",
          from: file.her_number,
          body: step.she,
        });
        if (taken.status === "accepted") {
          customerId = taken.customerId;
        } else {
          turn.skipped = `her text was not taken in (${taken.status})`;
        }
      } else if ("call_ends" in step) {
        const placed = [...voice.calls]
          .reverse()
          .find((call) => !endedCalls.has(call.brief.callId));
        if (!placed) {
          turn.skipped = "no call had been placed, so there was no call to end";
        } else {
          endedCalls.add(placed.brief.callId);
          turn.note = `the call to ${placed.brief.businessName} (${placed.brief.toNumber}) ended`;
          await tirwen.router.ingestExternal({
            type: "call.ended",
            source: "eval",
            externalId: `${scenario.id}-${index}`,
            callId: placed.brief.callId,
            outcome: step.call_ends,
          });
        }
      } else if ("slot_opens" in step) {
        const opened = tirwen.fakeBooking?.addSlot(step.slot_opens.salon, {
          serviceId: step.slot_opens.service,
          staffId: step.slot_opens.staff.toLowerCase(),
          staffName: step.slot_opens.staff,
          startsAt: new Date(step.slot_opens.at),
        });
        if (!opened) {
          turn.skipped = "the stand-in calendar has no such salon";
        }
      } else {
        // The minute spent above is part of the wait.
        clock.advanceSeconds(step.wait_minutes * 60 - 60);
        const swept = await tirwen.housekeeping();
        turn.note = `housekeeping ran: ${swept.timers.planned} timers written, ${swept.timers.polled} watches polled, ${swept.timers.raised} timers raised`;
      }
      turn.wallMs = Math.round(performance.now() - began);

      if (customerId) {
        const rows = await tirwen.db
          .select()
          .from(events)
          .where(eq(events.customerId, customerId))
          .orderBy(asc(events.arrival));
        const fresh = rows.filter((row) => !seenEvents.has(row.id));
        for (const row of fresh) {
          seenEvents.add(row.id);
          if (row.status !== "done") {
            turn.leftOpen.push({
              what: "event",
              type: row.type,
              status: row.status,
              error: row.error,
            });
          }
        }
        const made =
          fresh.length === 0
            ? []
            : await tirwen.db
                .select()
                .from(runs)
                .where(
                  inArray(
                    runs.eventId,
                    fresh.map((row) => row.id),
                  ),
                )
                .orderBy(asc(runs.startedAt));
        const calls = meter ? meter.calls.slice(callsBefore) : [];
        let answered = 0;
        for (const run of made) {
          const steps = await tirwen.db
            .select()
            .from(runSteps)
            .where(eq(runSteps.runId, run.id))
            .orderBy(asc(runSteps.step));
          const kept: StepRecord[] = [];
          for (const row of steps) {
            const content = row.content as Record<string, unknown>;
            if (row.kind === "model" || row.kind === "model_set_aside") {
              // The request that got this answer names the model that really gave it. The
              // run's own record names one model for the whole run, which a setup that
              // changes model part-way would not fit.
              const call = calls[answered];
              answered += 1;
              kept.push({
                kind: row.kind,
                model:
                  typeof content.model === "string" ? content.model : (call?.model ?? run.model),
                text: typeof content.text === "string" ? content.text : null,
                toolCalls: Array.isArray(content.toolCalls)
                  ? (content.toolCalls as { name: string; arguments: string }[]).map((call) => ({
                      name: call.name,
                      arguments: call.arguments,
                    }))
                  : [],
              });
            } else if (row.kind === "tool_result") {
              kept.push({
                kind: "tool_result",
                model: null,
                toolName: row.toolName,
                output: content.output ?? content,
              });
            }
          }
          turn.runs.push({
            eventType: fresh.find((row) => row.id === run.eventId)?.type ?? "",
            model: run.model,
            trust: run.trust,
            outcome: run.outcome,
            modelCalls: kept.filter((step) => step.kind !== "tool_result").length,
            usage: run.usage,
            steps: kept,
          });
        }
        turn.calls = calls;
        const acted = await tirwen.db
          .select()
          .from(actions)
          .where(eq(actions.customerId, customerId))
          .orderBy(asc(actions.createdAt));
        for (const action of acted) {
          if (!seenActions.has(action.id)) {
            seenActions.add(action.id);
            if (action.status !== "sent") {
              turn.leftOpen.push({
                what: "action",
                type: action.kind,
                status: action.status,
                error: action.error,
              });
            }
          }
        }
      }
      const written = modelTexts(turn.runs);
      turn.texts = messaging.sent.slice(textsBefore).map((entry) => ({
        by: writtenByModel(entry.message.body, written) ? "model" : "code",
        body: entry.message.body,
      }));
      result.turns.push(turn);

      if (meter?.stopped) {
        result.ended = `stopped: ${meter.stopped}`;
        break;
      }
      // The app would try a failed event again when its next job comes. The eval does
      // not: a later text answered after a failed one is not the conversation that was
      // written, and every retry is another paid call.
      if (turn.leftOpen.some((open) => open.what === "event" && open.status !== "received")) {
        result.ended = "ended early: a run failed, and the eval does not try it again";
        break;
      }
    }
  } finally {
    await tirwen.close();
  }
  return result;
}

// ---------------------------------------------------------------------------------------
// The results and the report.
// ---------------------------------------------------------------------------------------

export interface ProfileResult {
  profile: string;
  settings: Record<string, string>;
  /** The models and efforts the settings came to, with defaults filled in. */
  resolved: Record<string, string | number>;
  dryRun: boolean;
  scenarios: ScenarioResult[];
}

export interface Totals {
  runs: number;
  modelCalls: number;
  inputTokens: number;
  cachedInputTokens: number | null;
  cacheWriteTokens: number | null;
  outputTokens: number;
  costDollars: number;
  worstCaseCalls: number;
  medianRunMs: number | null;
  slowestRunMs: number | null;
  /** Answers of the first model that were set aside, each for one move to the acting model. */
  switches: number;
  /** Model calls whose answer held no tool call and no text: calls that only ended a run. */
  emptyAnswers: number;
  /**
   * For each model that answered: tokens as the app stored them under usage.byModel, and
   * calls and cost from the meter, which prices each request by the model it named. A dry
   * run has no meter, so its calls are counted from the steps and cost nothing. Cached
   * input and cache writes are the meter's too, from the API's own answers.
   */
  byModel: Record<
    string,
    {
      calls: number;
      inputTokens: number;
      cachedInputTokens: number;
      cacheWriteTokens: number;
      outputTokens: number;
      costDollars: number;
    }
  >;
}

export function totalsOf(result: ProfileResult): Totals {
  const turns = result.scenarios.flatMap((scenario) => scenario.turns);
  const allRuns = turns.flatMap((turn) => turn.runs);
  const calls = turns.flatMap((turn) => turn.calls);
  const times = turns
    .filter((turn) => turn.runs.some((run) => run.modelCalls > 0))
    .map((turn) => turn.wallMs)
    .sort((a, b) => a - b);
  const middle = Math.floor(times.length / 2);
  const median =
    times.length === 0
      ? null
      : times.length % 2 === 1
        ? (times[middle] ?? 0)
        : Math.round(((times[middle - 1] ?? 0) + (times[middle] ?? 0)) / 2);
  const steps = allRuns.flatMap((run) => run.steps);
  const byModel: Totals["byModel"] = Object.create(null) as Totals["byModel"];
  const of = (model: string) => {
    byModel[model] ??= {
      calls: 0,
      inputTokens: 0,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      costDollars: 0,
    };
    return byModel[model];
  };
  for (const run of allRuns) {
    for (const [model, counts] of Object.entries(run.usage?.byModel ?? {})) {
      of(model).inputTokens += counts.inputTokens;
      of(model).outputTokens += counts.outputTokens;
    }
  }
  if (result.dryRun) {
    for (const step of steps) {
      if (step.kind !== "tool_result" && step.model) {
        of(step.model).calls += 1;
      }
    }
  } else {
    for (const call of calls) {
      of(call.model).calls += 1;
      of(call.model).costDollars += call.costDollars;
      of(call.model).cachedInputTokens += call.cachedInputTokens ?? 0;
      of(call.model).cacheWriteTokens += call.cacheWriteTokens ?? 0;
    }
  }
  return {
    switches: steps.filter((step) => step.kind === "model_set_aside").length,
    emptyAnswers: steps.filter(
      (step) => step.kind === "model" && (step.toolCalls ?? []).length === 0 && !step.text?.trim(),
    ).length,
    byModel,
    runs: allRuns.length,
    // A call that failed left no step behind, so in a real run the meter's count is the
    // true one. A dry run has no meter.
    modelCalls: result.dryRun
      ? allRuns.reduce((sum, run) => sum + run.modelCalls, 0)
      : calls.length,
    inputTokens: allRuns.reduce((sum, run) => sum + (run.usage?.inputTokens ?? 0), 0),
    cachedInputTokens: result.dryRun
      ? null
      : calls.reduce((sum, call) => sum + (call.cachedInputTokens ?? 0), 0),
    cacheWriteTokens: result.dryRun
      ? null
      : calls.reduce((sum, call) => sum + (call.cacheWriteTokens ?? 0), 0),
    outputTokens: allRuns.reduce((sum, run) => sum + (run.usage?.outputTokens ?? 0), 0),
    costDollars: calls.reduce((sum, call) => sum + call.costDollars, 0),
    worstCaseCalls: calls.filter((call) => call.costIsWorstCase).length,
    medianRunMs: median,
    slowestRunMs: times.at(-1) ?? null,
  };
}

function clip(text: string, most: number): string {
  return text.length > most ? `${text.slice(0, most)} [... ${text.length} characters]` : text;
}

/** A text as a Markdown quote, so its own line breaks and marks stay inside it. */
function quoted(text: string): string {
  return text
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
}

function code(text: string): string {
  return `\`${text.replaceAll("`", "'")}\``;
}

function seconds(ms: number | null): string {
  return ms === null ? "n/a" : `${(ms / 1000).toFixed(1)} s`;
}

function stepWords(step: Step): string {
  if ("she" in step) {
    return `**Her:**\n\n${quoted(step.she)}`;
  }
  if ("call_ends" in step) {
    return `**[The call ends: ${step.call_ends.result}]** The report's words:\n\n${quoted(step.call_ends.summary)}`;
  }
  if ("slot_opens" in step) {
    return `**[A time opens]** ${step.slot_opens.salon}, ${step.slot_opens.service} with ${step.slot_opens.staff} at ${step.slot_opens.at}`;
  }
  return `**[${step.wait_minutes} minutes pass, then housekeeping runs]**`;
}

export function renderReport(results: readonly ProfileResult[], heading: string[]): string {
  const lines: string[] = ["# Eval report", "", ...heading, ""];
  lines.push(
    "These are made-up conversations sent through the app with stand-in texting, voice, booking and place search. Nothing here is a customer's. Sign-up is switched off for the eval's app (SIGNUP_REQUIRED=off, where the app's default is on), so that each scenario's customer is made by her first text.",
    "",
    "## Profiles",
    "",
  );
  for (const result of results) {
    lines.push(
      `- **${result.profile}**: ${Object.entries(result.resolved)
        .map(([name, value]) => `${name}=${value}`)
        .join(", ")}`,
    );
  }
  lines.push("", "## Totals", "");
  lines.push(
    "| Profile | Runs | Model calls | Calls that only ended a run | Switches | Input tokens | Cached input | Cache writes | Output tokens | Cost at list | Median run | Slowest run |",
    "|---|---|---|---|---|---|---|---|---|---|---|---|",
  );
  for (const result of results) {
    const totals = totalsOf(result);
    lines.push(
      `| ${result.profile} | ${totals.runs} | ${totals.modelCalls} | ${totals.emptyAnswers} | ${totals.switches} | ${totals.inputTokens} | ${totals.cachedInputTokens ?? "n/a"} | ${totals.cacheWriteTokens ?? "n/a"} | ${totals.outputTokens} | ${dollars(totals.costDollars)}${totals.worstCaseCalls > 0 ? ` (${totals.worstCaseCalls} calls counted at their worst case)` : ""} | ${seconds(totals.medianRunMs)} | ${seconds(totals.slowestRunMs)} |`,
    );
  }
  lines.push(
    "",
    "Run times are real time for one step of a conversation, from sending it in until its runs finished, for steps that asked the model. Token counts are the ones the app stored on each run. Cached input and cache writes are from the API's own answers, and both are parts of the input tokens: cached input is priced at the cached rate, and input written to the cache at 1.25 times the input rate. A call that only ended a run is one whose answer held no tool call and no text: a run ends without one when its last answer was a reply marked finished, so the count is of runs that ended another way. A switch is an answer of the first model that asked for a tool that acts: it was set aside, not carried out, and the step was asked again of the acting model.",
    "",
    "### By model",
    "",
    "| Profile | Model | Model calls | Input tokens | Cached input | Cache writes | Output tokens | Cost at list |",
    "|---|---|---|---|---|---|---|---|",
  );
  for (const result of results) {
    for (const [model, counts] of Object.entries(totalsOf(result).byModel)) {
      lines.push(
        `| ${result.profile} | ${model} | ${counts.calls} | ${counts.inputTokens} | ${result.dryRun ? "n/a" : counts.cachedInputTokens} | ${result.dryRun ? "n/a" : counts.cacheWriteTokens} | ${counts.outputTokens} | ${result.dryRun ? "n/a" : dollars(counts.costDollars)} |`,
      );
    }
  }
  lines.push(
    "",
    "Tokens by model are the app's own counts (usage.byModel on each run). Calls, cached input, cache writes and cost by model are the meter's, which prices each request by the model that request named.",
    "",
    "## Conversations",
  );
  const ids = [
    ...new Set(results.flatMap((result) => result.scenarios.map((scenario) => scenario.id))),
  ];
  for (const id of ids) {
    const first = results
      .flatMap((result) => result.scenarios)
      .find((scenario) => scenario.id === id);
    lines.push(
      "",
      `### ${id}`,
      "",
      `${first?.purpose ?? ""}`,
      "",
      `*What good looks like:* ${first?.good ?? ""}`,
    );
    for (const result of results) {
      const scenario = result.scenarios.find((candidate) => candidate.id === id);
      lines.push("", `#### ${id} / ${result.profile}`, "");
      if (!scenario) {
        lines.push("Not run.");
        continue;
      }
      for (const turn of scenario.turns) {
        lines.push(stepWords(turn.step), "");
        if (turn.skipped) {
          lines.push(`*Skipped: ${turn.skipped}.*`, "");
        }
        if (turn.note) {
          lines.push(`*${turn.note}.*`, "");
        }
        const before = lines.length;
        for (const run of turn.runs) {
          for (const step of run.steps) {
            if (step.kind === "model_set_aside") {
              const asked = (step.toolCalls ?? [])
                .map((call) => `${code(call.name)} ${code(clip(call.arguments, 500))}`)
                .join(", ");
              lines.push(
                `- ${step.model}, SET ASIDE and not carried out: asked for ${asked || "nothing"}${step.text ? `, and wrote ${code(clip(step.text, 300))}` : ""}. The step was asked again of the acting model.`,
              );
            } else if (step.kind === "model") {
              const asked = step.toolCalls ?? [];
              for (const call of asked) {
                lines.push(
                  call.name === "reply_to_customer"
                    ? `- ${step.model}: writes a reply`
                    : `- ${step.model}: calls ${code(call.name)} ${code(clip(call.arguments, 500))}`,
                );
              }
              if (asked.length === 0) {
                lines.push(
                  step.text?.trim()
                    ? `- ${step.model}: answers in plain text`
                    : `- ${step.model}: ends the run (no tool call, no text)`,
                );
              }
            } else if (step.toolName !== "reply_to_customer") {
              lines.push(
                `  - ${code(step.toolName ?? "tool")} answered ${code(clip(JSON.stringify(step.output), 700))}`,
              );
            } else if ((step.output as { ok?: unknown } | null)?.ok !== true) {
              lines.push(
                `  - a reply was not sent: ${code(clip(JSON.stringify(step.output), 300))}`,
              );
            }
          }
        }
        if (lines.length > before) {
          lines.push("");
        }
        for (const text of turn.texts) {
          lines.push(
            `**Tirwen (${text.by === "model" ? "the model wrote" : "code wrote"}):**`,
            "",
            quoted(text.body),
            "",
          );
        }
        if (turn.runs.length > 0) {
          const input = turn.runs.reduce((sum, run) => sum + (run.usage?.inputTokens ?? 0), 0);
          const output = turn.runs.reduce((sum, run) => sum + (run.usage?.outputTokens ?? 0), 0);
          const asked = turn.runs.reduce((sum, run) => sum + run.modelCalls, 0);
          const cost = turn.calls.reduce((sum, call) => sum + call.costDollars, 0);
          lines.push(
            `*${turn.runs.map((run) => `${run.model}: ${run.outcome ?? "did not finish"}`).join("; ")}. ${asked} model calls, ${input} in and ${output} out tokens, ${seconds(turn.wallMs)}${result.dryRun ? "" : `, ${dollars(cost)}`}.*`,
            "",
          );
        }
        for (const open of turn.leftOpen) {
          lines.push(
            `*Left open: ${open.what} ${code(open.type)} is ${code(open.status)}${open.error ? `, ${code(clip(open.error, 300))}` : ""}.*`,
            "",
          );
        }
      }
      if (scenario.ended !== "finished") {
        lines.push(`**${scenario.ended}.**`);
      }
    }
  }
  return `${lines.join("\n")}\n`;
}

// ---------------------------------------------------------------------------------------
// The whole tool.
// ---------------------------------------------------------------------------------------

export interface EvalDeps {
  /** Read and never changed. */
  env: NodeJS.ProcessEnv;
  log: (line: string) => void;
  /** The repository's own folder. Results may not be written inside it. */
  repoRoot: string;
  /** The settings file to read the key from. Null reads none: tests pass null. */
  envFile: string | URL | null;
  /** What model requests are sent with. Tests pass their own, so nothing reaches the network. */
  fetch?: typeof fetch;
  /** The dry run's model. Left out, the scripted demo model. */
  standIn?: ModelClient;
}

export interface EvalOutcome {
  /** 0 finished, 2 refused to start, 3 stopped part-way with what it had written. */
  exitCode: 0 | 2 | 3;
  outDir?: string;
  spentDollars?: number;
  stopped?: string;
}

function readJson(path: string, what: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new EvalRefused(`${what} could not be read as JSON`);
  }
}

export async function runEval(argv: readonly string[], deps: EvalDeps): Promise<EvalOutcome> {
  try {
    return await evaluate(argv, deps);
  } catch (error) {
    if (error instanceof SettingsError) {
      deps.log(`The eval did not start: ${error.message}`);
      return { exitCode: 2 };
    }
    throw error;
  }
}

async function evaluate(argv: readonly string[], deps: EvalDeps): Promise<EvalOutcome> {
  const options = parseEvalArgs(argv);
  let apiKey: string | undefined;
  let meter: Meter | undefined;

  if (!options.dryRun) {
    // Every one of these is checked before any file is read or any app is built.
    if (deps.env.EVAL_ALLOW_SPEND !== "yes") {
      throw new EvalRefused(
        "a real run spends money on the OpenAI API. Set EVAL_ALLOW_SPEND=yes for this one command, or pass --dry-run to spend nothing",
      );
    }
    if (options.budgetDollars === undefined) {
      throw new EvalRefused("a real run needs --budget, in dollars. There is no default");
    }
    if (options.maxCalls === undefined) {
      throw new EvalRefused("a real run needs --max-calls. There is no default");
    }
    // The file is read into a copy, so that nothing else in it reaches this process: only
    // the key is taken, and the app's other settings are built by hand.
    const settings: NodeJS.ProcessEnv = { ...deps.env };
    const from = options.envFile ?? deps.envFile;
    if (from !== null) {
      loadEnvFile(from, settings);
    }
    apiKey = settings.OPENAI_API_KEY;
    if (!apiKey) {
      throw new EvalRefused("a real run needs OPENAI_API_KEY, in the environment or in .env");
    }
  }

  const profiles = readProfiles(
    readJson(
      options.profilesFile ?? join(deps.repoRoot, "scripts", "eval-profiles.json"),
      "the profiles file",
    ),
    options.profiles,
  );
  const file = readScenarios(
    readJson(
      options.scenariosFile ?? join(deps.repoRoot, "scripts", "eval-scenarios.json"),
      "the scenarios file",
    ),
    options.scenarios,
  );
  // Every profile's settings are checked before the first call, so a mistake in the last
  // profile is not found after the first has been paid for.
  const configs = new Map(
    profiles.map((profile) => [profile.name, profileConfig(profile, apiKey)]),
  );
  const endpoints = new Set([...configs.values()].map((config) => config.OPENAI_BASE_URL));
  const [baseUrl] = endpoints;
  if (endpoints.size !== 1 || !baseUrl) {
    throw new EvalRefused("the profiles do not share one address for the model");
  }

  const outRoot = resolve(options.out ?? join(deps.repoRoot, "..", "eval-results"));
  const inside = relative(resolve(deps.repoRoot), outRoot);
  if (inside === "" || (!inside.startsWith("..") && !isAbsolute(inside))) {
    throw new EvalRefused("--out must be a folder outside the repository");
  }
  const stamp = new Date()
    .toISOString()
    .replace(/\.\d+Z$/, "Z")
    .replaceAll(":", "-");
  const outDir = join(outRoot, `${stamp}${options.dryRun ? "-dry-run" : ""}`);
  mkdirSync(outDir, { recursive: true });

  if (!options.dryRun) {
    meter = new Meter({
      budgetDollars: options.budgetDollars as number,
      maxCalls: options.maxCalls as number,
      endpoint: `${baseUrl.replace(/\/$/, "")}/responses`,
      fetch: deps.fetch ?? globalThis.fetch,
    });
  }
  const counting = options.dryRun ? new CountingModel(deps.standIn ?? new DemoModel()) : undefined;

  const results: ProfileResult[] = profiles.map((profile) => {
    const config = configs.get(profile.name) as Config;
    return {
      profile: profile.name,
      settings: profile.settings,
      resolved: Object.fromEntries(
        Object.entries(config).filter(
          (entry): entry is [string, string | number] =>
            entry[0].startsWith("MODEL_") &&
            (typeof entry[1] === "string" || typeof entry[1] === "number"),
        ),
      ),
      dryRun: options.dryRun,
      scenarios: [],
    };
  });
  const heading = [
    options.dryRun
      ? "**A dry run.** The model was the scripted stand-in, which follows a few fixed patterns. This shows that the tool works. It says nothing about how a real model handles these conversations."
      : `A real run on the OpenAI API, with a budget of ${dollars(options.budgetDollars as number)} and a cap of ${options.maxCalls} model calls.`,
    "",
    `Started ${stamp}. Scenario clock: ${file.clock}.`,
  ];
  const write = (closing: string[]) => {
    for (const result of results) {
      writeFileSync(join(outDir, `${result.profile}.json`), `${JSON.stringify(result, null, 2)}\n`);
    }
    writeFileSync(join(outDir, "report.md"), renderReport(results, [...heading, ...closing]));
  };

  deps.log(
    `${options.dryRun ? "Dry run" : "Real run"}: ${file.scenarios.length} scenarios, profiles ${profiles.map((profile) => profile.name).join(", ")}. Results go to ${outDir}`,
  );
  // Scenario by scenario, so that a run the budget stops still has every profile's answer
  // to the scenarios it reached.
  run: for (const scenario of file.scenarios) {
    for (const [at, profile] of profiles.entries()) {
      const result = await runScenario({
        file,
        scenario,
        profile,
        config: configs.get(profile.name) as Config,
        meter,
        standIn: counting,
      });
      results[at]?.scenarios.push(result);
      // Written after every scenario, so a crash loses one scenario at most.
      write([]);
      const texts = result.turns.reduce((sum, turn) => sum + turn.texts.length, 0);
      deps.log(
        `${scenario.id} / ${profile.name}: ${result.ended}, ${texts} texts to her. ${
          meter
            ? `Spent so far: ${dollars(meter.spentDollars)} of ${dollars(options.budgetDollars as number)}, ${meter.calls.length} of ${options.maxCalls} calls.`
            : `Spent: $0 (dry run), ${counting?.requests ?? 0} stand-in calls so far.`
        }`,
      );
      if (meter?.stopped) {
        break run;
      }
    }
  }

  const closing: string[] = [];
  if (meter?.stopped) {
    closing.push("", `**The run stopped early: ${meter.stopped}.** What follows is what it had.`);
  }
  if (counting && counting.requests > 0) {
    const average = Math.round(counting.characters / counting.requests);
    closing.push(
      "",
      `The stand-in model was asked ${counting.requests} times. A request averaged ${average} characters with the tools' descriptions, which is roughly ${Math.round(average / 4)} input tokens. A real model will make a different number of calls.`,
    );
  }
  write(closing);
  for (const line of closing.filter((entry) => entry !== "")) {
    deps.log(line.replaceAll("**", ""));
  }
  deps.log(
    meter
      ? `Done. Spent ${dollars(meter.spentDollars)} in ${meter.calls.length} model calls. Report: ${join(outDir, "report.md")}`
      : `Done. Nothing was spent. Report: ${join(outDir, "report.md")}`,
  );
  return {
    exitCode: meter?.stopped ? 3 : 0,
    outDir,
    spentDollars: meter?.spentDollars ?? 0,
    ...(meter?.stopped ? { stopped: meter.stopped } : {}),
  };
}
