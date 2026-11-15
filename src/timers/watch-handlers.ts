// What the two timers of a watch do, in her scope. A found time is asked for once more,
// stored as an offer and shown in a numbered text code wrote, exactly as a look she asked
// for is (rule 10). No model is asked. See docs/timers.md.

import { and, eq, gt, isNotNull, isNull } from "drizzle-orm";
import { z } from "zod";
import type { Outbox } from "../actions/outbox.js";
import { cleanLabel } from "../booking/clean.js";
import type { BookingDesk } from "../booking/desk.js";
import { type ListEntry, writeOptionsList } from "../booking/lists.js";
import type { OpenSlot } from "../booking/types.js";
import { lengthMinutes, whenText } from "../booking/wording.js";
import type { Clock } from "../core/clock.js";
import { idempotencyKey } from "../core/ids.js";
import { ensureCustomerConversation, lockCustomer } from "../db/queries.js";
import { actions, connectedBusinesses, offers, type TimerKind, watches } from "../db/schema.js";
import { dispatchTimerText, type KindHandler, sendTimerText } from "./handlers.js";
import { TIMER_LIMITS } from "./settings.js";
import { bookable, keyService, keyStart, slotKey } from "./watch.js";
import { bookedSince } from "./watch-queries.js";
import { watchEndedText, watchFoundText } from "./wording.js";

export interface WatchHandlersDeps {
  outbox: Outbox;
  clock: Clock;
  /** Asks the business once more, at the moment of telling her. */
  booking: BookingDesk;
}

/** The keys a poll fixed on the timer when it wrote it. */
const FoundKeys = z.object({
  keys: z.array(z.string().min(1).max(600)).min(1).max(TIMER_LIMITS.watchTimesPerText),
});

/** The handlers for the two kinds of timer a watch raises, to register with TimerHandlers. */
export function watchHandlers(deps: WatchHandlersDeps): Partial<Record<TimerKind, KindHandler>> {
  const found: KindHandler = async (scope, timer) => {
    const watchId = timer.watchId;
    const loadWatch = () =>
      scope.run(async (tx) => {
        const [row] = watchId
          ? await tx.select().from(watches).where(eq(watches.id, watchId)).limit(1)
          : [];
        return row;
      });
    const key = idempotencyKey("timer", timer.id);
    // A second try at this event. The list was written down the first time, and its offers
    // with it, so the business is not asked again: that text is sent, or reported on. This
    // comes before every other check, because housekeeping would send that text in any
    // case, and the outcome must say what really became of it.
    const before = await scope.run((tx) => deps.outbox.findByKey(tx, key));
    if (before) {
      return dispatchTimerText(deps, scope, before.id);
    }
    const watch = await loadWatch();
    if (!watch || watch.endedAt !== null) {
      return "skipped: the watch has ended";
    }
    const data = FoundKeys.safeParse(timer.data);
    if (!data.success) {
      return "skipped: the timer names no times";
    }
    const business = await scope.run(async (tx) => {
      const [row] = await tx
        .select()
        .from(connectedBusinesses)
        .where(eq(connectedBusinesses.id, watch.connectedBusinessId))
        .limit(1);
      return row;
    });
    // The directory is our own, but a name is cleaned again wherever it is about to be
    // stored and shown.
    const businessName = business ? cleanLabel(business.name) : "";
    if (!business || business.disconnectedAt !== null || businessName === "") {
      return "skipped: the business is no longer connected";
    }

    // The stretch each service is asked about: from its earliest found time to its latest.
    const stretches = new Map<string, { from: number; to: number }>();
    for (const one of data.data.keys) {
      const serviceId = keyService(one);
      const start = keyStart(one)?.getTime();
      if (serviceId === undefined || start === undefined) {
        continue;
      }
      const stretch = stretches.get(serviceId);
      stretches.set(serviceId, {
        from: Math.min(stretch?.from ?? start, start),
        to: Math.max(stretch?.to ?? start + 1, start + 1),
      });
    }
    // Asked outside any transaction: a slow calendar must not hold one open. An error is
    // left to throw, so that the event fails and is tried again.
    const wanted = new Set(data.data.keys);
    const open: OpenSlot[] = [];
    for (const [serviceId, stretch] of stretches) {
      const slots = await deps.booking.openTimes(business, {
        serviceId,
        from: new Date(stretch.from),
        to: new Date(stretch.to),
      });
      for (const slot of slots) {
        const itsKey = slotKey(slot);
        if (wanted.has(itsKey) && bookable(slot)) {
          // A platform that lists one time twice still gives her one line for it.
          wanted.delete(itsKey);
          open.push(slot);
        }
      }
    }
    // The clock is read after the business has answered, not before: a time can start
    // while a slow calendar is being asked, and it is then no longer one to show her.
    const now = deps.clock.now();
    const still = open.filter((slot) => slot.startsAt.getTime() > now.getTime());
    if (still.length === 0) {
      return "skipped: the times had gone";
    }
    still.sort(
      (a, b) =>
        a.startsAt.getTime() - b.startsAt.getTime() ||
        a.staffName.localeCompare(b.staffName, "en") ||
        a.staffId.localeCompare(b.staffId, "en") ||
        a.serviceId.localeCompare(b.serviceId, "en"),
    );
    // Two times that would read the same to her in every word are never both shown, as in
    // find_open_times: a business can list one service twice. The first is kept.
    const reads = new Set<string>();
    const distinct = still.filter((slot) => {
      const words = [
        business.id,
        slot.staffName,
        slot.serviceName,
        whenText(slot.startsAt, business.timezone),
        slot.priceCents,
        slot.terms.depositCents,
        slot.terms.cancellationFeeCents,
        lengthMinutes(slot),
      ].join("|");
      if (reads.has(words)) {
        return false;
      }
      reads.add(words);
      return true;
    });
    const entries: ListEntry[] = distinct.map((slot) => ({
      connectedBusinessId: business.id,
      businessName,
      businessAlsoCalled: business.alsoCalled ? cleanLabel(business.alsoCalled) || null : null,
      timezone: business.timezone,
      slot,
    }));

    const written = await scope.run(async (tx) => {
      await lockCustomer(tx, scope.customerId);
      // She may have stopped the watch, or it may have ended, while the business was asked.
      const [again] = await tx.select().from(watches).where(eq(watches.id, watch.id)).limit(1);
      if (!again || again.endedAt !== null) {
        return "ended" as const;
      }
      // She may have booked there while this timer waited its turn. She has what she was
      // waiting for, so the watch ends here, as it would at its next poll.
      if (await bookedSince(tx, again)) {
        await tx
          .update(watches)
          .set({ endedAt: now, endReason: "booked" })
          .where(and(eq(watches.id, again.id), isNull(watches.endedAt)));
        return "booked" as const;
      }
      // A time that is already on a list she is holding is not told to her again: two of
      // her watches can find the same time.
      const holding = await tx
        .select({
          serviceId: offers.serviceId,
          staffId: offers.staffId,
          startsAt: offers.startsAt,
        })
        .from(offers)
        .innerJoin(actions, eq(offers.textActionId, actions.id))
        .where(
          and(
            eq(offers.connectedBusinessId, business.id),
            isNotNull(offers.shownSeq),
            isNull(offers.retiredAt),
            gt(offers.expiresAt, now),
            // A text the provider later reported as not delivered did not show her anything.
            isNull(actions.undeliveredAt),
          ),
        );
      const held = new Set(holding.map(slotKey));
      const unseen = entries.filter((entry) => !held.has(slotKey(entry.slot)));
      if (unseen.length === 0) {
        return "held" as const;
      }
      return writeOptionsList(tx, {
        outbox: deps.outbox,
        customerId: scope.customerId,
        conversationId: await ensureCustomerConversation(tx, scope.customerId),
        key,
        now,
        entries: unseen,
        text: watchFoundText(businessName),
        reason: `times a watch found, from timer ${timer.id}`,
      });
    });
    if (written === "ended") {
      return "skipped: the watch has ended";
    }
    if (written === "booked") {
      return "skipped: she has booked there";
    }
    if (written === "held") {
      return "skipped: she already has these times";
    }
    if (written === "another_list_on_its_way") {
      // A newer list could overtake the one that is going out, and she would get the older
      // list last. The event fails here and is tried again once that text has settled.
      throw new Error("another list is on its way");
    }
    // The offers are marked as shown by the outbox when the text is recorded as sent.
    return dispatchTimerText(deps, scope, written.action.id);
  };

  const ended: KindHandler = (scope, timer) =>
    sendTimerText(deps, scope, timer, async (tx) => {
      const [watch] = timer.watchId
        ? await tx.select().from(watches).where(eq(watches.id, timer.watchId)).limit(1)
        : [];
      if (!watch) {
        return { skip: "the watch is gone" };
      }
      // The one ending she is told about. Every other ending is silent.
      if (watch.endReason !== "disconnected") {
        return { skip: "the watch did not end because the business was disconnected" };
      }
      const businessName = cleanLabel(watch.businessName);
      if (businessName === "") {
        return { skip: "the watch has no usable business name" };
      }
      return { body: watchEndedText(businessName) };
    });

  return { watch_found: found, watch_ended: ended };
}
