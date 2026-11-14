/** One event waiting for its run. */
export interface Job {
  eventId: string;
  customerId: string;
}

/** Hands an accepted event to whatever runs it: Inngest in production, a plain loop locally. */
export interface EventQueue {
  enqueue(job: Job): Promise<void>;
}

/**
 * Runs jobs in this process, one at a time and in order. For tests and local development.
 * In "manual" mode nothing runs until drain() is called, so a test can look in between.
 */
export class InlineQueue implements EventQueue {
  readonly pending: Job[] = [];
  readonly failures: { job: Job; error: unknown }[] = [];
  private handler: ((job: Job) => Promise<unknown>) | undefined;
  private draining = false;

  constructor(private readonly mode: "immediate" | "manual" = "immediate") {}

  /** Set after construction, because the runner and the queue need each other. */
  setHandler(handler: (job: Job) => Promise<unknown>): void {
    this.handler = handler;
  }

  async enqueue(job: Job): Promise<void> {
    this.pending.push(job);
    if (this.mode === "immediate") {
      await this.drain();
    }
  }

  async drain(): Promise<void> {
    if (this.draining || !this.handler) {
      return;
    }
    this.draining = true;
    try {
      for (let job = this.pending.shift(); job; job = this.pending.shift()) {
        try {
          await this.handler(job);
        } catch (error) {
          this.failures.push({ job, error });
        }
      }
    } finally {
      this.draining = false;
    }
  }
}
