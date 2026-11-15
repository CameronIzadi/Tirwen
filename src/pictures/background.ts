// Work that goes on after the run that asked for it has ended: making her pictures takes
// minutes, and her next texts are answered meanwhile. docs/pictures.md, "It runs in the
// background".
//
// Nothing here is needed for the work to finish. If the process stops, housekeeping finds
// the action: one still approved is sent after two minutes, and one stuck mid-send is
// settled after ten.

/** The class of an error and nothing else: its words can quote what it was handling. */
function errorClass(error: unknown): string {
  try {
    const name = error instanceof Error ? error.constructor.name : typeof error;
    return /^\w{1,60}$/.test(name) ? name : "Error";
  } catch {
    return "Error";
  }
}

export class BackgroundWork {
  private readonly running = new Set<Promise<void>>();
  private readonly held: (() => Promise<unknown>)[] = [];

  constructor(
    /** "manual" holds the work until drain() is called. For tests. */
    private readonly mode: "immediate" | "manual" = "immediate",
  ) {}

  /** Starts the work and does not wait for it. Its error is logged by class and dropped. */
  start(work: () => Promise<unknown>): void {
    if (this.mode === "manual") {
      this.held.push(work);
      return;
    }
    this.run(work);
  }

  private run(work: () => Promise<unknown>): void {
    const going = (async () => {
      try {
        await work();
      } catch (error) {
        console.warn(`background: work failed (${errorClass(error)}). Housekeeping finishes it.`);
      }
    })();
    this.running.add(going);
    void going.finally(() => this.running.delete(going));
  }

  /** How much work is being held in manual mode. For tests. */
  get waiting(): number {
    return this.held.length;
  }

  /** Resolves when nothing is running. */
  async idle(): Promise<void> {
    while (this.running.size > 0) {
      await Promise.all([...this.running]);
    }
  }

  /** In manual mode: starts everything that was held, and waits for it. */
  async drain(): Promise<void> {
    for (const work of this.held.splice(0)) {
      this.run(work);
    }
    await this.idle();
  }
}
