import type { Handler, Hono } from "hono";
import { serve as inngestServe } from "inngest/hono";
import { Outbox } from "./actions/outbox.js";
import type { ModelClient } from "./agent/model.js";
import { DemoModel } from "./agent/models/demo.js";
import { OpenAIModel } from "./agent/models/openai.js";
import { Runner } from "./agent/runner.js";
import { Approvals } from "./approvals/service.js";
import { FakeMessaging, FakeVoice } from "./channels/fake.js";
import type { Adapters } from "./channels/types.js";
import type { Config } from "./config.js";
import { type Clock, systemClock } from "./core/clock.js";
import { createDatabase, type Database, type Db } from "./db/client.js";
import { Router } from "./events/router.js";
import { createHttpApp } from "./http/app.js";
import { Vault } from "./secrets/vault.js";
import { createWorkflows } from "./workflows/inngest.js";
import { type EventQueue, InlineQueue } from "./workflows/queue.js";

/** Parts a test or a script may swap in. Anything left out gets its default. */
export interface Overrides {
  database?: Database;
  model?: ModelClient;
  adapters?: Adapters;
  clock?: Clock;
  vault?: Vault;
  /** "manual" holds events until the test calls queue.drain(). */
  inlineQueueMode?: "immediate" | "manual";
}

export interface Metis {
  config: Config;
  db: Db;
  http: Hono;
  router: Router;
  runner: Runner;
  outbox: Outbox;
  approvals: Approvals;
  vault: Vault;
  /** The in-process queue, when one is in use. */
  inlineQueue: InlineQueue | undefined;
  /** The stand-in providers, when no real ones are connected. */
  fakes: { messaging: FakeMessaging; voice: FakeVoice } | undefined;
  /**
   * Recovers what a crash left half done: actions stuck mid-send, actions approved but
   * never sent, and events that never finished. Safe to run at any time, and often.
   */
  housekeeping(): Promise<{ stuck: number; released: number; requeued: number }>;
  migrate(): Promise<void>;
  close(): Promise<void>;
}

/** Puts the pieces together. This is the only place that knows about all of them. */
export function createMetis(config: Config, overrides: Overrides = {}): Metis {
  const clock = overrides.clock ?? systemClock;
  const database =
    overrides.database ??
    createDatabase({ url: config.DATABASE_URL, pgliteDataDir: config.PGLITE_DATA_DIR });
  const db = database.db;

  const vault =
    overrides.vault ??
    (config.METIS_VAULT_KEY ? Vault.fromBase64(config.METIS_VAULT_KEY) : Vault.ephemeral());

  // No texting or voice provider is connected yet. The stand-ins report success and send
  // nothing, so production must never fall back to them.
  if (!overrides.adapters && config.METIS_ENV === "production") {
    throw new Error("production needs real texting and voice providers, and none is connected yet");
  }
  const fakes = overrides.adapters
    ? undefined
    : { messaging: new FakeMessaging(), voice: new FakeVoice() };
  const adapters: Adapters = overrides.adapters ?? (fakes as Adapters);

  const model: ModelClient =
    overrides.model ??
    (config.OPENAI_API_KEY
      ? new OpenAIModel({ apiKey: config.OPENAI_API_KEY, baseUrl: config.OPENAI_BASE_URL })
      : new DemoModel());

  const outbox = new Outbox({ db, adapters, vault, clock });
  const approvals = new Approvals({
    db,
    clock,
    vault,
    baseUrl: config.PUBLIC_BASE_URL,
    ttlMinutes: config.APPROVAL_TTL_MINUTES,
  });
  const runner = new Runner({
    db,
    model,
    models: { main: config.MODEL_MAIN, routine: config.MODEL_ROUTINE },
    outbox,
    approvals,
    clock,
  });

  // The router is built after the queue, and housekeeping needs the router, hence the late binding.
  let router: Router | undefined;
  const housekeeping = async () => ({
    stuck: await outbox.sweepStuck(),
    released: await outbox.sweepApproved(),
    requeued: router ? await router.requeueStale() : 0,
  });

  let queue: EventQueue;
  let inlineQueue: InlineQueue | undefined;
  let inngestHandler: Handler | undefined;

  if (config.QUEUE === "inngest") {
    const workflows = createWorkflows({
      processEvent: (eventId) => runner.processEvent(eventId),
      housekeeping,
    });
    queue = workflows.queue;
    inngestHandler = inngestServe({ client: workflows.inngest, functions: workflows.functions });
  } else {
    inlineQueue = new InlineQueue(overrides.inlineQueueMode ?? "immediate");
    inlineQueue.setHandler((job) => runner.processEvent(job.eventId));
    queue = inlineQueue;
  }

  router = new Router({ db, queue, clock, vault });

  const http = createHttpApp({
    router,
    approvals,
    dev: config.METIS_ENV !== "production" ? fakes : undefined,
    inngestHandler,
  });

  return {
    config,
    db,
    http,
    router,
    runner,
    outbox,
    approvals,
    vault,
    inlineQueue,
    fakes,
    housekeeping,
    migrate: () => database.migrate(),
    close: () => database.close(),
  };
}
