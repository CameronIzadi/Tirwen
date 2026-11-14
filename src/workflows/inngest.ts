import { Inngest } from "inngest";
import type { EventQueue, Job } from "./queue.js";

export const EVENT_RECEIVED = "metis/event.received";

export interface WorkflowDeps {
  processEvent(eventId: string): Promise<unknown>;
  /** Recovers anything a crash left half done. See Metis.housekeeping in app.ts. */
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
 * The production queue: Inngest holds the events, runs one at a time per customer, and
 * retries a run that crashed. A retried run is safe because every action keeps its key.
 *
 * Run against the local Inngest dev server (inngest-cli 1.53.0) on 2026-11-14: both
 * functions registered, events ran once each, one at a time per customer, a failing run
 * was retried, and the cron fired each minute. It has not been run against Inngest's
 * cloud, where requests are signed, so the path with real keys is still untried.
 */
export function createWorkflows(deps: WorkflowDeps, options: WorkflowOptions) {
  const inngest = new Inngest({
    id: "metis",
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
      // This does not promise order: on the dev server, events that arrived within the
      // same instant ran in any order, and a run waiting for its retry lets a later
      // event go first.
      concurrency: { key: "event.data.customerId", limit: 1 },
      // Three attempts in all, the same number the runner allows (MAX_ATTEMPTS). On the
      // third the runner gives up and tells her, so Inngest has nothing left to retry.
      retries: 2,
    },
    async ({ event, step }) => {
      const eventId = String((event.data as Job).eventId);
      await step.run("run", async () => {
        await deps.processEvent(eventId);
        return { eventId };
      });
    },
  );

  const housekeeping = inngest.createFunction(
    { id: "housekeeping", triggers: [{ cron: "* * * * *" }] },
    async ({ step }) => {
      await step.run("housekeeping", async () => {
        await deps.housekeeping();
        return { ok: true };
      });
    },
  );

  const queue: EventQueue = {
    async enqueue(job: Job): Promise<void> {
      await inngest.send({ name: EVENT_RECEIVED, data: job });
    },
  };

  return { inngest, functions: [processEvent, housekeeping], queue };
}
