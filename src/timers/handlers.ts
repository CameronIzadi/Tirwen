// What a timer.fired event does. No model is asked: code reads the timer and what it is
// about again, in her scope, and sends one text in fixed words or none. See docs/timers.md.

import { and, eq } from "drizzle-orm";
import { z } from "zod";
import type { Outbox } from "../actions/outbox.js";
import { allowMessageToCustomer } from "../agent/policy.js";
import { cleanLabel } from "../booking/clean.js";
import type { Clock } from "../core/clock.js";
import { idempotencyKey } from "../core/ids.js";
import type { Tx } from "../db/client.js";
import { ensureCustomerConversation, lockCustomer } from "../db/queries.js";
import { actions, appointments, type TimerKind, timers, upkeepItems } from "../db/schema.js";
import type { Scope } from "../db/scope.js";
import type { TimerFired } from "../events/types.js";
import { type ReminderWords, reminderText, upkeepText } from "./wording.js";

export type TimerRow = typeof timers.$inferSelect;

/** Handles one kind of timer, in her scope, and returns how it ended. */
export type KindHandler = (scope: Scope, timer: TimerRow) => Promise<string>;

export interface TimerHandlersDeps {
  outbox: Outbox;
  clock: Clock;
  /** Handlers for further kinds, such as the two a watch raises. They win over the built-in ones. */
  more?: Partial<Record<TimerKind, KindHandler>>;
}

/** What the check of the stored rows decided: the words to send, or why nothing is sent. */
export type TimerVerdict = { body: string } | { skip: string };

/** What a reminder is about, as it stands now. */
export type ReminderSubject =
  | { words: ReminderWords; startsAt: Date }
  /** Why no reminder stands, such as "the appointment is not booked". */
  | { skip: string };

/**
 * Loads what a reminder timer is about. Returns undefined when the timer is not this
 * loader's. A second source of reminders, such as an entry she booked herself, is one more
 * of these.
 */
export type ReminderLoader = (tx: Tx, timer: TimerRow) => Promise<ReminderSubject | undefined>;

const appointmentLoader: ReminderLoader = async (tx, timer) => {
  if (!timer.appointmentId) {
    return undefined;
  }
  const [appointment] = await tx
    .select()
    .from(appointments)
    .where(eq(appointments.id, timer.appointmentId))
    .limit(1);
  if (!appointment) {
    return { skip: "the appointment is gone" };
  }
  // A booking that failed, was never confirmed or was cancelled gets no reminder.
  if (appointment.status !== "booked") {
    return { skip: "the appointment is not booked" };
  }
  return { words: appointment, startsAt: appointment.startsAt };
};

/**
 * Sends the one text a timer may send, or none. The check and the record of the text are
 * one transaction under her lock, so the facts cannot move between them. The text's key is
 * made from the timer's id: a second try finds the first record and sends nothing twice.
 * Exported so that a handler for a further kind sends the same way.
 */
export async function sendTimerText(
  deps: { outbox: Outbox },
  scope: Scope,
  timer: TimerRow,
  check: (tx: Tx) => Promise<TimerVerdict>,
): Promise<string> {
  const recorded = await scope.run(async (tx) => {
    await lockCustomer(tx, scope.customerId);
    // A text an earlier try wrote down stands, whatever the rows say by now: housekeeping
    // would send it in any case, and the outcome must say what really happened to it.
    const before = await deps.outbox.findByKey(tx, idempotencyKey("timer", timer.id));
    if (before) {
      return { actionId: before.id };
    }
    const verdict = await check(tx);
    if ("skip" in verdict) {
      return verdict;
    }
    const { action } = await deps.outbox.record(tx, {
      customerId: scope.customerId,
      kind: "message.send",
      idempotencyKey: idempotencyKey("timer", timer.id),
      payload: {
        conversationId: await ensureCustomerConversation(tx, scope.customerId),
        body: verdict.body,
        // A text of code's own. If it fails, no second text about that is raised.
        notice: true,
      },
      status: "approved",
      grant: allowMessageToCustomer(`a reminder from timer ${timer.id}`),
    });
    return { actionId: action.id };
  });
  if ("skip" in recorded) {
    return `skipped: ${recorded.skip}`;
  }
  return dispatchTimerText(deps, scope, recorded.actionId);
}

/**
 * Sends a text that a timer's run wrote down, and says what became of it. Exported so
 * that a handler whose text is recorded another way, such as a watch's list of times,
 * ends the same way.
 */
export async function dispatchTimerText(
  deps: { outbox: Outbox },
  scope: Scope,
  actionId: string,
): Promise<string> {
  const result = await deps.outbox.dispatch(scope, actionId);
  let status: string = result.status;
  if (result.status === "skipped") {
    // An earlier try already dealt with this text. What became of it is on its record.
    const [action] = await scope.run((tx) =>
      tx.select({ status: actions.status }).from(actions).where(eq(actions.id, actionId)).limit(1),
    );
    status = action?.status ?? "unknown";
  }
  if (status === "sent") {
    return "sent";
  }
  if (status === "failed") {
    return "not sent: the text failed";
  }
  // Unknown, or still marked as being sent by a try that died. Neither is tried again.
  return "not confirmed";
}

export class TimerHandlers {
  private readonly handlers: Partial<Record<TimerKind, KindHandler>>;
  private readonly reminderLoaders: ReminderLoader[] = [appointmentLoader];

  constructor(private readonly deps: TimerHandlersDeps) {
    this.handlers = {
      appointment_reminder: (scope, timer) => this.remind(scope, timer),
      upkeep_due: (scope, timer) => this.nudge(scope, timer),
      ...deps.more,
    };
  }

  /** Handles one timer.fired event in her scope and returns how the timer ended. */
  async handle(scope: Scope, event: z.infer<typeof TimerFired>): Promise<string> {
    const timerId = z.uuid().safeParse(event.data.timerId);
    // A timer event that names no stored timer of hers, of this kind, says nothing. Only
    // the housekeeping pass writes timers, so nothing else can make her a text.
    const timer = timerId.success
      ? await scope.run(async (tx) => {
          const [row] = await tx
            .select()
            .from(timers)
            .where(and(eq(timers.id, timerId.data), eq(timers.kind, event.kind)))
            .limit(1);
          return row;
        })
      : undefined;
    if (!timer) {
      return "skipped: no such timer";
    }
    if (timer.handledAt) {
      // A run that died after writing the outcome. There is nothing left to do.
      return timer.outcome ?? "skipped: already handled";
    }
    const handler = this.handlers[timer.kind];
    const outcome = handler
      ? await handler(scope, timer)
      : "skipped: nothing handles this kind yet";
    await scope.run((tx) =>
      tx
        .update(timers)
        .set({ outcome, handledAt: this.deps.clock.now() })
        .where(eq(timers.id, timer.id)),
    );
    return outcome;
  }

  private remind(scope: Scope, timer: TimerRow): Promise<string> {
    return sendTimerText(this.deps, scope, timer, async (tx) => {
      let subject: ReminderSubject | undefined;
      for (const load of this.reminderLoaders) {
        subject = await load(tx, timer);
        if (subject) {
          break;
        }
      }
      if (!subject) {
        return { skip: "the appointment is gone" };
      }
      if ("skip" in subject) {
        return subject;
      }
      // The timer was made for one start time. A moved booking gets a new timer for its
      // new time at the next planning pass, and this one says nothing.
      if (subject.startsAt.getTime() !== timer.subjectAt?.getTime()) {
        return { skip: "the appointment moved" };
      }
      if (subject.startsAt.getTime() <= this.deps.clock.now().getTime()) {
        return { skip: "the appointment has started" };
      }
      return { body: reminderText(subject.words) };
    });
  }

  private nudge(scope: Scope, timer: TimerRow): Promise<string> {
    return sendTimerText(this.deps, scope, timer, async (tx) => {
      const [item] = timer.upkeepItemId
        ? await tx.select().from(upkeepItems).where(eq(upkeepItems.id, timer.upkeepItemId)).limit(1)
        : [];
      if (!item) {
        return { skip: "the item is gone" };
      }
      if (item.nextDueAt === null) {
        return { skip: "the item was stopped" };
      }
      // The label was written by a run, from her words. It is held to the same rule as a
      // name from a business before it goes into a text code sends unasked.
      const label = cleanLabel(item.label, 60);
      if (label === "") {
        return { skip: "the item has no usable label" };
      }
      return { body: upkeepText(label) };
    });
  }
}
