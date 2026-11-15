// The timer pass of housekeeping: it writes the timers that are owed and hands the due ones
// to the router. It works across customers, as the owner role, because finding what is due
// cannot start from one customer. It sends nothing itself and reads none of her words. See
// docs/timers.md.

import { and, asc, eq, gt, inArray, isNotNull, isNull, lte, sql } from "drizzle-orm";
import type { Clock } from "../core/clock.js";
import type { Db, Tx } from "../db/client.js";
import { appointments, customers, type TimerKind, timers, upkeepItems } from "../db/schema.js";
import { systemRun } from "../db/scope.js";
import type { IngestResult } from "../events/router.js";
import type { InboundEvent } from "../events/types.js";
import { isQuiet, TIMER_LIMITS, type TimerSettings } from "./settings.js";

const DAY_MS = 86_400_000;

export interface TimerSweepDeps {
  db: Db;
  clock: Clock;
  settings: TimerSettings;
  /** The router's ingest. A raised timer reaches the queue through it, like any event. */
  ingest: (event: InboundEvent) => Promise<IngestResult>;
  /** The watch poll, run between planning and raising. Left out, no watch is polled. */
  pollWatches?: () => Promise<number>;
}

/** One timer that planning owes: a reminder for something with a start time. */
export interface PlannedTimer {
  customerId: string;
  kind: TimerKind;
  dueAt: Date;
  /** Unique for the thing and the time it is about, so planning it twice writes one row. */
  dedupeKey: string;
  appointmentId?: string;
  subjectAt: Date;
}

/**
 * Something that reminders are planned from. It returns the timers that are owed and not
 * yet written, earliest first, at most `limit` of them.
 */
export type ReminderSource = (
  tx: Tx,
  input: { now: Date; leadMs: number; limit: number },
) => Promise<PlannedTimer[]>;

/**
 * Booked appointments whose reminder time is still ahead and that have no timer for the
 * start time they have now. A booking made inside the lead gets none: she has just been
 * told. A moved booking has a new start time, so it is found here again.
 */
export const appointmentReminders: ReminderSource = async (tx, { now, leadMs, limit }) => {
  const rows = await tx
    .select({
      id: appointments.id,
      customerId: appointments.customerId,
      startsAt: appointments.startsAt,
    })
    .from(appointments)
    .where(
      and(
        eq(appointments.status, "booked"),
        gt(appointments.startsAt, new Date(now.getTime() + leadMs)),
        // Written out by name: a column put in here by the query builder loses its table's
        // name in a query with no join, and the two tables' columns could not be told apart.
        sql`not exists (select 1 from timers t where t.kind = 'appointment_reminder' and t.appointment_id = appointments.id and t.subject_at = appointments.starts_at)`,
      ),
    )
    .orderBy(asc(appointments.startsAt))
    .limit(limit);
  return rows.map((row) => ({
    customerId: row.customerId,
    kind: "appointment_reminder" as const,
    dueAt: new Date(row.startsAt.getTime() - leadMs),
    dedupeKey: `appointment:${row.id}:${row.startsAt.getTime()}`,
    appointmentId: row.id,
    subjectAt: row.startsAt,
  }));
};

/** The first time after `now` that is a whole number of cadences, one at least, after `old`. */
export function nextDue(old: Date, cadenceDays: number, now: Date): Date {
  const step = Math.max(1, cadenceDays) * DAY_MS;
  const k = Math.max(1, Math.floor((now.getTime() - old.getTime()) / step) + 1);
  return new Date(old.getTime() + k * step);
}

export class TimerSweep {
  /** A second source of reminders, such as entries she booked herself, is added here. */
  private readonly sources: ReminderSource[] = [appointmentReminders];

  constructor(private readonly deps: TimerSweepDeps) {}

  /** The whole timer pass, in the order docs/timers.md gives. */
  async run(): Promise<{ planned: number; polled: number; raised: number }> {
    const planned = await this.plan();
    const polled = this.deps.pollWatches ? await this.deps.pollWatches() : 0;
    const raised = await this.raise();
    return { planned, polled, raised };
  }

  /** Writes the timers that are owed. Returns how many were written. */
  async plan(): Promise<number> {
    return (await this.planReminders()) + (await this.planUpkeep());
  }

  private async planReminders(): Promise<number> {
    const now = this.deps.clock.now();
    const leadMs = this.deps.settings.reminderLeadMinutes * 60_000;
    return systemRun(this.deps.db, async (tx) => {
      let written = 0;
      for (const source of this.sources) {
        const owed = await source(tx, { now, leadMs, limit: TIMER_LIMITS.plannedPerPass });
        for (const timer of owed) {
          // Two workers can plan the same thing at once. The key lets one of them win.
          const made = await tx
            .insert(timers)
            .values({ ...timer, createdAt: now })
            .onConflictDoNothing({ target: timers.dedupeKey })
            .returning({ id: timers.id });
          written += made.length;
        }
      }
      return written;
    });
  }

  private async planUpkeep(): Promise<number> {
    const now = this.deps.clock.now();
    const due = await systemRun(this.deps.db, (tx) =>
      tx
        .select()
        .from(upkeepItems)
        .where(and(isNotNull(upkeepItems.nextDueAt), lte(upkeepItems.nextDueAt, now)))
        .orderBy(asc(upkeepItems.nextDueAt))
        .limit(TIMER_LIMITS.plannedPerPass),
    );
    let written = 0;
    for (const item of due) {
      const old = item.nextDueAt;
      if (!old) {
        continue;
      }
      // One step: the item moves on and its timer is written. The item is moved only from
      // the due time that was read, so a second worker, or a run that stopped the item a
      // moment ago, finds nothing to move and writes no timer.
      written += await systemRun(this.deps.db, async (tx) => {
        const moved = await tx
          .update(upkeepItems)
          .set({ nextDueAt: nextDue(old, item.cadenceDays, now) })
          .where(and(eq(upkeepItems.id, item.id), eq(upkeepItems.nextDueAt, old)))
          .returning({ id: upkeepItems.id });
        if (moved.length === 0) {
          return 0;
        }
        const made = await tx
          .insert(timers)
          .values({
            customerId: item.customerId,
            kind: "upkeep_due",
            dueAt: old,
            dedupeKey: `upkeep:${item.id}:${old.getTime()}`,
            upkeepItemId: item.id,
            subjectAt: old,
            createdAt: now,
          })
          .onConflictDoNothing({ target: timers.dedupeKey })
          .returning({ id: timers.id });
        return made.length;
      });
    }
    return written;
  }

  /**
   * Hands each due timer to the router as one event, inside the limits on texting her, and
   * marks it as raised. Returns how many were handed over.
   */
  async raise(): Promise<number> {
    const now = this.deps.clock.now();
    const dayAgo = new Date(now.getTime() - DAY_MS);
    // Read in one short transaction that is closed before anything is handed over: with
    // the in-process queue the run happens inside ingest, and it needs the connection.
    const { due, counts } = await systemRun(this.deps.db, async (tx) => {
      const rows = await tx
        .select({
          id: timers.id,
          customerId: timers.customerId,
          kind: timers.kind,
          timezone: customers.timezone,
        })
        .from(timers)
        .innerJoin(customers, eq(timers.customerId, customers.id))
        .where(and(isNull(timers.raisedAt), lte(timers.dueAt, now)))
        .orderBy(asc(timers.dueAt), asc(timers.createdAt), asc(timers.id))
        // More are read than are raised, so that timers held back by quiet hours or the
        // cap do not fill the pass and keep the ones behind them waiting.
        .limit(TIMER_LIMITS.timersRaisedPerPass * 10);
      const who = [...new Set(rows.map((row) => row.customerId))];
      const recent =
        who.length === 0
          ? []
          : await tx
              .select({ customerId: timers.customerId, count: sql<number>`count(*)::int` })
              .from(timers)
              .where(and(inArray(timers.customerId, who), gt(timers.raisedAt, dayAgo)))
              .groupBy(timers.customerId);
      return { due: rows, counts: new Map(recent.map((row) => [row.customerId, row.count])) };
    });

    let raised = 0;
    for (const timer of due) {
      if (raised >= TIMER_LIMITS.timersRaisedPerPass) {
        break;
      }
      // Quiet hours hold everything, a reminder included. It stays due for a later pass.
      if (isQuiet(now, timer.timezone, this.deps.settings)) {
        continue;
      }
      const soFar = counts.get(timer.customerId) ?? 0;
      // A reminder that arrives after the appointment is no reminder, so it is never held
      // back by the cap. It still counts toward it.
      if (timer.kind !== "appointment_reminder" && soFar >= this.deps.settings.unaskedPerDay) {
        continue;
      }
      try {
        // The event's id is the timer's own id, so a second hand-over is dropped as a
        // duplicate by the router. Whatever the router answered, the timer is done with.
        await this.deps.ingest({
          type: "timer.fired",
          source: "schedule",
          externalId: timer.id,
          customerId: timer.customerId,
          kind: timer.kind,
          data: { timerId: timer.id },
        });
      } catch {
        // Left unmarked, so the next pass hands it over again. The others still go.
        continue;
      }
      await systemRun(this.deps.db, (tx) =>
        tx
          .update(timers)
          .set({ raisedAt: now })
          .where(and(eq(timers.id, timer.id), isNull(timers.raisedAt))),
      );
      counts.set(timer.customerId, soFar + 1);
      raised += 1;
    }
    return raised;
  }
}
