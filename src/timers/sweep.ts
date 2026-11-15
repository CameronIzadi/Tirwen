// The timer pass of housekeeping: it writes the timers that are owed and hands the due ones
// to the router. It works across customers, as the owner role, because finding what is due
// cannot start from one customer. It sends nothing itself and reads none of her words. See
// docs/timers.md.

import {
  and,
  asc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  like,
  lte,
  not,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import type { BookingDesk } from "../booking/desk.js";
import type { Clock } from "../core/clock.js";
import type { Db, Tx } from "../db/client.js";
import {
  appointments,
  connectedBusinesses,
  customers,
  type TimerKind,
  timers,
  upkeepItems,
  watches,
} from "../db/schema.js";
import { systemRun } from "../db/scope.js";
import type { IngestResult } from "../events/router.js";
import type { InboundEvent } from "../events/types.js";
import { mustWait, TIMER_LIMITS, type TimerSettings } from "./settings.js";
import { bookable, FULL_ANSWER, newKeys, slotKey } from "./watch.js";

const DAY_MS = 86_400_000;

export interface TimerSweepDeps {
  db: Db;
  clock: Clock;
  settings: TimerSettings;
  /** The router's ingest. A raised timer reaches the queue through it, like any event. */
  ingest: (event: InboundEvent) => Promise<IngestResult>;
  /** Asks a watched business what is open. The poll reaches booking platforms only through it. */
  booking: BookingDesk;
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
    const polled = await this.pollWatches();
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
   * How many timers were raised for each of these customers in the last 24 hours and sent
   * her a text, or may have, or have not been handled yet: the count the daily cap is
   * checked against, when raising and when deciding whether to poll. A timer whose run
   * found nothing to say (a moved appointment, a deleted item) is left out, so that it
   * does not use up a place a real text could have had.
   */
  private async raisedLately(
    tx: Tx,
    customerIds: readonly string[],
    now: Date,
  ): Promise<Map<string, number>> {
    const who = [...new Set(customerIds)];
    if (who.length === 0) {
      return new Map();
    }
    const recent = await tx
      .select({ customerId: timers.customerId, count: sql<number>`count(*)::int` })
      .from(timers)
      .where(
        and(
          inArray(timers.customerId, who),
          gt(timers.raisedAt, new Date(now.getTime() - DAY_MS)),
          or(isNull(timers.outcome), not(like(timers.outcome, "skipped:%"))),
        ),
      )
      .groupBy(timers.customerId);
    return new Map(recent.map((row) => [row.customerId, row.count]));
  }

  /** Ends a watch that has not ended yet. Says whether this call ended it. */
  private async endWatch(
    tx: Tx,
    watchId: string,
    reason: "expired" | "booked" | "disconnected",
    now: Date,
  ): Promise<boolean> {
    const ended = await tx
      .update(watches)
      .set({ endedAt: now, endReason: reason })
      .where(and(eq(watches.id, watchId), isNull(watches.endedAt)))
      .returning({ id: watches.id });
    return ended.length > 0;
  }

  /**
   * Polls the watches that are due: asks each business what is open, compares the answer
   * with the last snapshot in code, and writes one timer only when a time is new. A watch
   * whose answer did not change writes nothing, so no event, run or text follows from it.
   * Returns how many businesses were asked.
   */
  async pollWatches(): Promise<number> {
    const now = this.deps.clock.now();
    const pollMs = this.deps.settings.watchPollMinutes * 60_000;
    const nextPoll = new Date(now.getTime() + pollMs);
    // Read in one short transaction that is closed before any business is asked: a slow
    // calendar must never hold a transaction open.
    const { due, counts } = await systemRun(this.deps.db, async (tx) => {
      const rows = await tx
        .select({
          watch: watches,
          business: connectedBusinesses,
          timezone: customers.timezone,
        })
        .from(watches)
        .innerJoin(connectedBusinesses, eq(watches.connectedBusinessId, connectedBusinesses.id))
        .innerJoin(customers, eq(watches.customerId, customers.id))
        .where(and(isNull(watches.endedAt), lte(watches.nextPollAt, now)))
        .orderBy(asc(watches.nextPollAt), asc(watches.id))
        .limit(TIMER_LIMITS.watchPollsPerPass);
      const who = rows.map((row) => row.watch.customerId);
      return { due: rows, counts: await this.raisedLately(tx, who, now) };
    });

    let asked = 0;
    for (const { watch, business, timezone } of due) {
      // The end of its stretch of time. Nobody is told.
      if (now.getTime() >= watch.windowTo.getTime()) {
        await systemRun(this.deps.db, (tx) => this.endWatch(tx, watch.id, "expired", now));
        continue;
      }
      // The one ending she is told about: she would otherwise go on waiting.
      if (business.disconnectedAt !== null) {
        await systemRun(this.deps.db, async (tx) => {
          if (!(await this.endWatch(tx, watch.id, "disconnected", now))) {
            return;
          }
          await tx
            .insert(timers)
            .values({
              customerId: watch.customerId,
              kind: "watch_ended",
              dueAt: now,
              dedupeKey: `watch:${watch.id}:ended`,
              watchId: watch.id,
              createdAt: now,
            })
            .onConflictDoNothing({ target: timers.dedupeKey });
        });
        continue;
      }
      // She booked there, for one of these services, after she asked. She has what she
      // was waiting for.
      const booked = await systemRun(this.deps.db, async (tx) => {
        const [hers] = await tx
          .select({ id: appointments.id })
          .from(appointments)
          .where(
            and(
              eq(appointments.customerId, watch.customerId),
              eq(appointments.connectedBusinessId, watch.connectedBusinessId),
              eq(appointments.status, "booked"),
              inArray(appointments.serviceId, watch.serviceIds),
              gt(appointments.createdAt, watch.createdAt),
            ),
          )
          .limit(1);
        if (!hers) {
          return false;
        }
        await this.endWatch(tx, watch.id, "booked", now);
        return true;
      });
      if (booked) {
        continue;
      }
      // In her quiet hours or at her cap there would be nobody to tell, so the business
      // is not asked. The watch comes round again at its next turn.
      if (
        mustWait(now, timezone, this.deps.settings) ||
        (counts.get(watch.customerId) ?? 0) >= this.deps.settings.unaskedPerDay
      ) {
        await systemRun(this.deps.db, (tx) =>
          tx
            .update(watches)
            .set({ nextPollAt: nextPoll })
            .where(
              and(
                eq(watches.id, watch.id),
                eq(watches.pollCount, watch.pollCount),
                isNull(watches.endedAt),
              ),
            ),
        );
        continue;
      }
      // The poll is claimed before the business is asked, by moving the counter on from
      // the value that was read. A second worker finds no row and leaves the watch alone.
      const claimed = watch.pollCount + 1;
      const mine = await systemRun(this.deps.db, (tx) =>
        tx
          .update(watches)
          .set({ pollCount: claimed, nextPollAt: nextPoll })
          .where(
            and(
              eq(watches.id, watch.id),
              eq(watches.pollCount, watch.pollCount),
              isNull(watches.endedAt),
            ),
          )
          .returning({ id: watches.id }),
      );
      if (mine.length === 0) {
        continue;
      }
      asked += 1;
      const from = new Date(Math.max(watch.windowFrom.getTime(), now.getTime()));
      const current: string[] = [];
      let comparable = true;
      try {
        for (const serviceId of watch.serviceIds) {
          const slots = await this.deps.booking.openTimes(business, {
            serviceId,
            from,
            to: watch.windowTo,
          });
          // As many as the desk ever returns: more may be open than it shows, so a time
          // that seems to be missing may not be, and one that seems new may not be.
          if (slots.length >= FULL_ANSWER) {
            comparable = false;
            break;
          }
          current.push(...slots.filter(bookable).map(slotKey));
        }
      } catch {
        // A poll that fails changes nothing. The snapshot stays, and the next turn asks again.
        comparable = false;
      }
      if (!comparable) {
        continue;
      }
      const fresh = newKeys(current, watch.snapshot);
      // One step: the new snapshot and, when something is new, the one timer that tells her.
      await systemRun(this.deps.db, async (tx) => {
        const saved = await tx
          .update(watches)
          .set({
            snapshot: current,
            lastPolledAt: now,
            ...(fresh.length > 0
              ? {
                  lastFoundAt: now,
                  // After a report the watch is left alone for a while.
                  nextPollAt: new Date(
                    now.getTime() + TIMER_LIMITS.watchRestAfterReportMinutes * 60_000,
                  ),
                }
              : {}),
          })
          .where(
            and(eq(watches.id, watch.id), eq(watches.pollCount, claimed), isNull(watches.endedAt)),
          )
          .returning({ id: watches.id });
        if (saved.length === 0 || fresh.length === 0) {
          return;
        }
        await tx
          .insert(timers)
          .values({
            // Copied from the watch's own row, never from anything a platform said.
            customerId: watch.customerId,
            kind: "watch_found",
            dueAt: now,
            dedupeKey: `watch:${watch.id}:found:${claimed}`,
            watchId: watch.id,
            data: { keys: fresh.slice(0, TIMER_LIMITS.watchTimesPerText) },
            createdAt: now,
          })
          .onConflictDoNothing({ target: timers.dedupeKey });
      });
    }
    return asked;
  }

  /**
   * Hands each due timer to the router as one event, inside the limits on texting her, and
   * marks it as raised. Returns how many were handed over.
   */
  async raise(): Promise<number> {
    const now = this.deps.clock.now();
    const cap = this.deps.settings.unaskedPerDay;
    // Read in one short transaction that is closed before anything is handed over: with
    // the in-process queue the run happens inside ingest, and it needs the connection.
    const { due, counts } = await systemRun(this.deps.db, async (tx) => {
      // Who may be texted now is decided for each customer first, and only then are
      // timers read. Read the other way round, the timers of customers who are asleep or
      // at their cap would fill the pass and keep everyone behind them waiting.
      const waiting = await tx
        .select({ customerId: timers.customerId, timezone: customers.timezone })
        .from(timers)
        .innerJoin(customers, eq(timers.customerId, customers.id))
        .where(and(isNull(timers.raisedAt), lte(timers.dueAt, now)))
        .groupBy(timers.customerId, customers.timezone)
        .orderBy(sql`min(${timers.dueAt})`, asc(timers.customerId))
        .limit(TIMER_LIMITS.customersPerPass);
      // Quiet hours hold everything of hers, a reminder included. It stays due.
      const awake = waiting
        .filter((row) => !mustWait(now, row.timezone, this.deps.settings))
        .map((row) => row.customerId);
      if (awake.length === 0) {
        return { due: [], counts: new Map<string, number>() };
      }
      const lately = await this.raisedLately(tx, awake, now);
      const capped = awake.filter((customerId) => (lately.get(customerId) ?? 0) >= cap);
      const rows = await tx
        .select({ id: timers.id, customerId: timers.customerId, kind: timers.kind })
        .from(timers)
        .where(
          and(
            isNull(timers.raisedAt),
            lte(timers.dueAt, now),
            inArray(timers.customerId, awake),
            // At her cap only a reminder still goes.
            capped.length === 0
              ? undefined
              : or(eq(timers.kind, "appointment_reminder"), notInArray(timers.customerId, capped)),
          ),
        )
        .orderBy(asc(timers.dueAt), asc(timers.createdAt), asc(timers.id))
        // More than are raised: a customer can reach her cap part-way through the pass.
        .limit(TIMER_LIMITS.timersRaisedPerPass * 10);
      return { due: rows, counts: lately };
    });

    let raised = 0;
    for (const timer of due) {
      if (raised >= TIMER_LIMITS.timersRaisedPerPass) {
        break;
      }
      const soFar = counts.get(timer.customerId) ?? 0;
      // A reminder that arrives after the appointment is no reminder, so it is never held
      // back by the cap. It still counts toward it.
      if (timer.kind !== "appointment_reminder" && soFar >= cap) {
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
