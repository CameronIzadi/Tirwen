import { Inngest } from "inngest";
import { serve } from "inngest/hono";
import { SettingsError } from "../config.js";
import type { EventQueue, Job } from "./queue.js";

export const EVENT_RECEIVED = "tirwen/event.received";

export interface WorkflowDeps {
  /** Runs a customer's unfinished events, oldest first. See Runner.processWaiting. */
  processWaiting(customerId: string): Promise<unknown>;
  /** Recovers anything a crash left half done. See Tirwen.housekeeping in app.ts. */
  housekeeping(): Promise<unknown>;
}

export interface WorkflowOptions {
  /**
   * True talks to a local Inngest dev server, which checks no signatures. It is set from
   * our own settings and never left to the SDK, which would otherwise read INNGEST_DEV
   * from the environment: a stray INNGEST_DEV=1 in production would switch signature
   * checks off, and anyone who could reach /api/inngest could then start a run.
   */
  isDev: boolean;
  /** Lets this process send events to Inngest's cloud. */
  eventKey?: string | undefined;
  /** Proves a request to /api/inngest came from Inngest. */
  signingKey?: string | undefined;
  /** For tests, so that nothing reaches the network. */
  fetch?: typeof fetch | undefined;
}

/**
 * Settings the SDK reads from the environment by itself, each of which moves where it sends
 * our events and keys, whatever isDev says: a URL in INNGEST_DEV, and the three base
 * addresses. Production refuses to start with any of them set.
 *
 * The check is made once, when the app is built. The SDK reads the environment again on
 * every request, and nothing here filters what it reads. Nothing in this codebase changes
 * the environment after start, but a process that did set one of these later would not be
 * caught.
 *
 * Left alone on purpose, because they change neither the destination nor the signature
 * check: INNGEST_ENV and the hosting platforms' branch names (a header naming the
 * environment), INNGEST_SIGNING_KEY_FALLBACK (a second key, for rotating), INNGEST_SERVE_ORIGIN,
 * INNGEST_SERVE_HOST and INNGEST_SERVE_PATH (the address we tell Inngest to call us back
 * on), INNGEST_STREAMING and INNGEST_ALLOW_IN_BAND_SYNC. INNGEST_ENABLE_UNAUTHED_SYNC is
 * overruled by the option given to serve() below.
 */
const REDIRECTING_SETTINGS = [
  "INNGEST_DEV",
  "INNGEST_BASE_URL",
  "INNGEST_API_BASE_URL",
  "INNGEST_EVENT_API_BASE_URL",
] as const;

/** What Inngest and the log are told when a run throws. The event's own row has the reason. */
export const RUN_FAILED = "the run failed; the event's stored error says why";
export const HOUSEKEEPING_FAILED = "housekeeping failed";

/**
 * Runs the work and hides why it failed. The SDK copies a thrown error, message and
 * stack, into its answer to Inngest and into the log, and a provider's error can quote a
 * key. So a fresh error with fixed words goes up, with no cause attached.
 */
async function quietly(work: () => Promise<unknown>, said: string): Promise<void> {
  let failed = false;
  try {
    await work();
  } catch {
    failed = true;
  }
  if (failed) {
    throw new Error(said);
  }
}

/**
 * The production queue: Inngest holds the jobs, runs one at a time per customer, and
 * retries a job that failed. A retried run is safe because every action keeps its key.
 * The order of one customer's events is kept by the runner, not by Inngest (see below).
 *
 * Run against the local Inngest dev server (inngest-cli 1.53.0) on 2026-11-14: both
 * functions registered, events ran once each, one at a time per customer, a failing run
 * was retried, and the cron fired each minute. Run there again the same day after the
 * handler moved in here, unsigned sync was switched off and errors were given fixed words:
 * registration, one text, a failing run and the cron. It has not been run against
 * Inngest's cloud, where requests are signed, so the path with real keys is still untried.
 *
 * Since 2026-11-15 a job runs the customer's oldest unfinished event and not the event
 * named in it. That change has run in tests only, not on the dev server.
 */
export function createWorkflows(deps: WorkflowDeps, options: WorkflowOptions) {
  if (!options.isDev) {
    const set = REDIRECTING_SETTINGS.filter((name) => process.env[name]);
    if (set.length > 0) {
      // Names only: a value here may be an address with a key in it.
      throw new SettingsError(
        `production must not have these settings in the environment, because the Inngest SDK reads them and would send events and keys elsewhere: ${set.join(", ")}`,
      );
    }
  }
  const inngest = new Inngest({
    id: "tirwen",
    isDev: options.isDev,
    ...(options.eventKey ? { eventKey: options.eventKey } : {}),
    ...(options.signingKey ? { signingKey: options.signingKey } : {}),
    ...(options.fetch ? { fetch: options.fetch } : {}),
  });

  const processEvent = inngest.createFunction(
    {
      id: "process-event",
      triggers: [{ event: EVENT_RECEIVED }],
      // One run at a time for each customer, so two runs never work on her at once.
      // Inngest does not promise order: on the dev server, events that arrived within the
      // same instant ran in any order, and a run waiting for its retry let a later event
      // go first. So order is not left to Inngest. A job says only that she has work, and
      // the runner takes her oldest unfinished event by the number the database gave it
      // on arrival (Runner.processWaiting). Whichever job runs first handles the oldest.
      concurrency: { key: "event.data.customerId", limit: 1 },
      // Three attempts in all, the same number the runner allows an event (MAX_ATTEMPTS).
      // The two counts are separate: a job's attempt can be spent on an older event of
      // hers, or on finding that event failed too recently to try again (RETRY_TOO_SOON).
      // When a try is an event's last, the runner gives up on it, tells her and goes on to
      // her next event, and the job ends normally unless a later event fails. Events left
      // with no job attempt to run them are found by housekeeping.
      retries: 2,
    },
    async ({ event, step }) => {
      const { eventId, customerId } = event.data as Job;
      await step.run("run", async () => {
        await quietly(() => deps.processWaiting(String(customerId)), RUN_FAILED);
        return { eventId: String(eventId) };
      });
    },
  );

  const housekeeping = inngest.createFunction(
    { id: "housekeeping", triggers: [{ cron: "* * * * *" }] },
    async ({ step }) => {
      await step.run("housekeeping", async () => {
        await quietly(() => deps.housekeeping(), HOUSEKEEPING_FAILED);
        return { ok: true };
      });
    },
  );

  const queue: EventQueue = {
    async enqueue(job: Job): Promise<void> {
      await inngest.send({ name: EVENT_RECEIVED, data: job });
    },
  };

  const functions = [processEvent, housekeeping];
  // Built here so its options sit beside isDev. Without enableUnauthedSync: false the SDK
  // lets anyone who can reach /api/inngest in production send an unsigned PUT, which makes
  // this process register itself with Inngest using its key. The option only matters in
  // production: a local dev server registers with an unsigned PUT either way.
  const handler = serve({ client: inngest, functions, enableUnauthedSync: false });

  return { inngest, functions, queue, handler };
}
