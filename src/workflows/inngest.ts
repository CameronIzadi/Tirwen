import { Inngest } from "inngest";
import type { EventQueue, Job } from "./queue.js";

export const EVENT_RECEIVED = "metis/event.received";

export interface WorkflowDeps {
  processEvent(eventId: string): Promise<unknown>;
  /** Recovers anything a crash left half done. See Metis.housekeeping in app.ts. */
  housekeeping(): Promise<unknown>;
}

/**
 * The production queue: Inngest holds the events, runs one at a time per customer, and
 * retries a run that crashed. A retried run is safe because every action keeps its key.
 *
 * NOT YET RUN AGAINST INNGEST. This file type-checks against the Inngest SDK, and the same
 * runner is tested through the in-process queue. Try it with the Inngest dev server first.
 */
export function createWorkflows(deps: WorkflowDeps) {
  const inngest = new Inngest({ id: "metis" });

  const processEvent = inngest.createFunction(
    {
      id: "process-event",
      triggers: [{ event: EVENT_RECEIVED }],
      // One run at a time for each customer, so her events are handled in order.
      concurrency: { key: "event.data.customerId", limit: 1 },
      // The runner counts attempts itself and gives up cleanly, telling her.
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
