import type { Clock } from "../core/clock.js";
import { type RunStepKind, runSteps } from "../db/schema.js";
import { ClaimLost, type Scope } from "../db/scope.js";

/**
 * The most characters of JSON one step may hold. A step over this is replaced whole by a
 * marker that says how long it was. It is never cut: a cut-off piece could be read as the
 * whole of what the model saw or said.
 */
export const MAX_STEP_CHARS = 20_000;

/**
 * The same limit for the one step that holds what the model was given. It is the step a
 * reader needs most, and thirty messages with her card, her businesses and her open
 * times run well past the limit for an ordinary step, so it has a larger one of its own.
 */
export const MAX_CONTEXT_CHARS = 200_000;

/** What stands in for a step that was too long to keep. */
export const TOO_LONG_MARKER = "[not kept: this step was too long to store]";

const NUL = String.fromCharCode(0);
const REPLACEMENT = String.fromCharCode(0xfffd);

function storableText(text: string): string {
  // toWellFormed is in Node 20 and newer than this project's TypeScript library setting.
  const whole = (text as string & { toWellFormed(): string }).toWellFormed();
  return whole.replaceAll(NUL, REPLACEMENT);
}

function storable(value: unknown): unknown {
  if (typeof value === "string") {
    return storableText(value);
  }
  if (Array.isArray(value)) {
    return value.map(storable);
  }
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([key, inner]) => [storableText(key), storable(inner)]),
    );
  }
  return value;
}

/**
 * A step's content in a form the database can hold. Postgres jsonb refuses a NUL and half
 * of a surrogate pair, so each becomes U+FFFD, as readLinqEvent does for an incoming
 * text. Content over the cap becomes the fixed marker and its length.
 */
export function fitToStore(
  content: Record<string, unknown>,
  maxChars: number = MAX_STEP_CHARS,
): Record<string, unknown> {
  // Through JSON first, so that what is measured and stored is what JSON can carry: a
  // value JSON leaves out (undefined, a function) is gone before the walk.
  const plain = storable(JSON.parse(JSON.stringify(content))) as Record<string, unknown>;
  const length = JSON.stringify(plain).length;
  return length > maxChars ? { omitted: TOO_LONG_MARKER, length } : plain;
}

/**
 * Writes down how one run got to its reply, a row per step in run_steps.
 *
 * It records what the model was given and what it said, and nothing else: it never opens
 * the vault and is handed only values that were already on their way to or from the model.
 *
 * Steps go through the run's own scope, so a run that was replaced cannot write them.
 * Any other failure to write a step is swallowed: the trace is a record for people to
 * read, and losing it must not change what the run does or says to her. After one such
 * failure no more steps are tried in this run, and `failed` says so for the run's record.
 */
export class Trace {
  private step = 0;
  private on: boolean;
  failed = false;

  constructor(
    private readonly scope: Scope,
    private readonly runId: string,
    private readonly clock: Clock,
    /** False when she has the use of her conversations switched off. */
    enabled: boolean,
  ) {
    this.on = enabled;
  }

  /**
   * `marks` are a few short facts code sets about the step, such as which model answered.
   * They are added after the content is fitted, so a step too long to keep still says
   * who gave it.
   */
  async record(
    kind: RunStepKind,
    content: Record<string, unknown>,
    toolName?: string,
    marks?: Record<string, string>,
  ): Promise<void> {
    if (!this.on) {
      return;
    }
    this.step += 1;
    try {
      const fitted = {
        ...fitToStore(content, kind === "context" ? MAX_CONTEXT_CHARS : MAX_STEP_CHARS),
        ...(marks ? fitToStore(marks) : {}),
      };
      await this.scope.run((tx) =>
        tx.insert(runSteps).values({
          customerId: this.scope.customerId,
          runId: this.runId,
          step: this.step,
          kind,
          toolName: toolName === undefined ? null : storableText(toolName).slice(0, 200),
          content: fitted,
          createdAt: this.clock.now(),
        }),
      );
    } catch (error) {
      if (error instanceof ClaimLost) {
        // Another run owns the event now. This one must stop, as at any other write.
        throw error;
      }
      this.on = false;
      this.failed = true;
    }
  }
}
