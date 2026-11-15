// Reminders before an appointment and nudges for upkeep, against docs/timers.md: what is
// planned, the exact words, and the check of the stored rows again when a timer fires.

import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { call } from "../src/agent/models/scripted.js";
import type { Database } from "../src/db/client.js";
import { appointments, upkeepItems } from "../src/db/schema.js";
import { type Scope, systemRun } from "../src/db/scope.js";
import { nextDue } from "../src/timers/sweep.js";
import {
  byHerText,
  freshDatabase,
  type Harness,
  harness,
  setCard,
  shownOffers,
  whatTheModelKnows,
} from "./helpers.js";
import {
  addAppointment,
  addUpkeep,
  advanceTo,
  allTimers,
  DAY,
  HOUR,
  lunaSalon,
  MINUTE,
  newCustomer,
  nudge,
  timerEvents,
} from "./timer-helpers.js";

// The test clock starts on Friday 2026-11-13 at 15:00 UTC, which is 10:00 AM in New York.
const START = new Date("2026-11-13T15:00:00.000Z");
/** Monday at 11:00 AM in New York. Its reminder is due on Sunday at 11:00 AM. */
const MONDAY_11 = new Date("2026-11-16T16:00:00.000Z");
const REMINDER_DUE = new Date(MONDAY_11.getTime() - DAY);
const REMINDER = "Reminder: Haircut with Dana at Luna Salon, Mon, Nov 16 at 11:00 AM.";

let database: Database;
beforeEach(async () => {
  database = await freshDatabase();
});
afterEach(async () => {
  await database.close();
});

const appointmentsOf = (scope: Scope) => scope.run((tx) => tx.select().from(appointments));
const upkeepOf = (scope: Scope) => scope.run((tx) => tx.select().from(upkeepItems));

/** Changes an appointment as the owner role, the way a later cancel or move would. */
const change = (h: Harness, id: string, to: Partial<typeof appointments.$inferInsert>) =>
  systemRun(h.tirwen.db, (tx) => tx.update(appointments).set(to).where(eq(appointments.id, id)));

describe("planning reminders", () => {
  it("writes one timer per booked appointment, and none when planning again", async () => {
    const h = harness(database);
    const first = await newCustomer(h);
    const second = await newCustomer(h);
    const mine = await addAppointment(h, first.scope, { startsAt: MONDAY_11 });
    const tuesday = new Date(MONDAY_11.getTime() + DAY);
    const theirs = await addAppointment(h, second.scope, { startsAt: tuesday, staffName: "Priya" });
    // None of these gets a reminder: not confirmed, failed, of unknown outcome.
    for (const [status, hours] of [
      ["requested", 1],
      ["failed", 2],
      ["unknown", 3],
    ] as const) {
      await addAppointment(h, first.scope, {
        startsAt: new Date(MONDAY_11.getTime() + hours * HOUR),
        status,
      });
    }
    // Nor does a booking made inside the 24 hours: she has just been told.
    await addAppointment(h, first.scope, {
      startsAt: new Date(START.getTime() + DAY - MINUTE),
      staffName: "Jo",
    });
    await addAppointment(h, first.scope, {
      startsAt: new Date(START.getTime() + DAY),
      staffName: "Jo",
    });

    expect(await h.tirwen.timerSweep.plan()).toBe(2);
    const written = await allTimers(h);
    expect(written).toHaveLength(2);
    expect(written[0]).toMatchObject({
      customerId: first.scope.customerId,
      kind: "appointment_reminder",
      appointmentId: mine,
      dedupeKey: `appointment:${mine}:${MONDAY_11.getTime()}`,
      upkeepItemId: null,
      raisedAt: null,
      outcome: null,
    });
    expect(written[0]?.dueAt.getTime()).toBe(REMINDER_DUE.getTime());
    expect(written[0]?.subjectAt?.getTime()).toBe(MONDAY_11.getTime());
    expect(written[0]?.createdAt.getTime()).toBe(START.getTime());
    expect(written[1]).toMatchObject({
      customerId: second.scope.customerId,
      appointmentId: theirs,
    });

    expect(await h.tirwen.timerSweep.plan()).toBe(0);
    expect((await h.tirwen.housekeeping()).timers).toEqual({ planned: 0, polled: 0, raised: 0 });
    expect(await allTimers(h)).toHaveLength(2);
    expect(h.messaging.sent).toEqual([]);
  });
});

describe("a reminder", () => {
  const ASK = "Can you get me a haircut on Monday?";

  it("goes out 24 hours before a booking she made by text, in fixed words", async () => {
    const h = harness(database, {
      script: byHerText({
        [ASK]: (_request, outputs) =>
          outputs.length === 0
            ? [
                call("find_open_times", {
                  service: "haircut",
                  from: "2026-11-16T00:00:00-05:00",
                  to: "2026-11-17T00:00:00-05:00",
                }),
              ]
            : undefined,
        "1": (request, outputs) =>
          outputs.length === 0
            ? [call("book_offer", { offer_id: shownOffers(request)[0]?.offer_id })]
            : undefined,
      }),
    });
    await lunaSalon(h);
    h.tirwen.fakeBooking?.addBusiness("luna-salon", {
      services: [{ serviceId: "haircut", name: "Haircut", durationMinutes: 45, priceCents: 6500 }],
      slots: [{ serviceId: "haircut", staffId: "dana", staffName: "Dana", startsAt: MONDAY_11 }],
    });
    const { phone, scope } = await newCustomer(h);
    await setCard(scope, { name: "Maya" });
    // A second passes before each of her texts, so her answer arrives after the list.
    h.clock.advanceMinutes(1 / 60);
    await h.text(phone, ASK);
    h.clock.advanceMinutes(1 / 60);
    await h.text(phone, "1");
    const booked = "Booked. Mon, Nov 16 at 11:00 AM with Dana at Luna Salon. Haircut, $65.";
    expect(h.messaging.bodies(phone).at(-1)).toBe(booked);
    expect((await appointmentsOf(scope)).map((row) => row.status)).toEqual(["booked"]);
    const asked = h.model.requests.length;

    // The booking made its reminder with no tool at all.
    expect((await h.tirwen.housekeeping()).timers).toEqual({ planned: 1, polled: 0, raised: 0 });
    advanceTo(h, new Date(REMINDER_DUE.getTime() - MINUTE));
    expect((await h.tirwen.housekeeping()).timers.raised).toBe(0);
    expect(h.messaging.bodies(phone).at(-1)).toBe(booked);

    advanceTo(h, REMINDER_DUE);
    expect((await h.tirwen.housekeeping()).timers.raised).toBe(1);
    expect(h.messaging.bodies(phone).slice(-2)).toEqual([booked, REMINDER]);
    expect((await allTimers(h))[0]).toMatchObject({ outcome: "sent" });

    // One reminder per appointment: nothing more on the day, and nothing after it.
    for (const later of [MONDAY_11.getTime() - HOUR, MONDAY_11.getTime() + DAY]) {
      advanceTo(h, new Date(later));
      expect((await h.tirwen.housekeeping()).timers).toEqual({ planned: 0, polled: 0, raised: 0 });
    }
    expect(h.messaging.bodies(phone).filter((body) => body.startsWith("Reminder"))).toEqual([
      REMINDER,
    ]);
    expect(h.model.requests.length).toBe(asked);
    expect(h.tirwen.inlineQueue?.failures).toEqual([]);
  });

  it("is not sent when the appointment is no longer booked", async () => {
    const h = harness(database);
    const { phone, scope } = await newCustomer(h);
    const id = await addAppointment(h, scope, { startsAt: MONDAY_11 });
    await h.tirwen.housekeeping();
    await change(h, id, { status: "failed" });

    advanceTo(h, REMINDER_DUE);
    expect((await h.tirwen.housekeeping()).timers).toEqual({ planned: 0, polled: 0, raised: 1 });
    expect(h.messaging.bodies(phone)).toEqual([]);
    expect((await allTimers(h))[0]).toMatchObject({
      outcome: "skipped: the appointment is not booked",
    });
    expect((await timerEvents(h)).map((event) => event.status)).toEqual(["done"]);
  });

  it("is not sent for the old time when the appointment moved, and is sent for the new one", async () => {
    const h = harness(database);
    const { phone, scope } = await newCustomer(h);
    const id = await addAppointment(h, scope, { startsAt: MONDAY_11 });
    await h.tirwen.housekeeping();
    // Moved two hours later, to 1:00 PM.
    const movedTo = new Date(MONDAY_11.getTime() + 2 * HOUR);
    await change(h, id, { startsAt: movedTo, endsAt: new Date(movedTo.getTime() + 45 * MINUTE) });

    advanceTo(h, REMINDER_DUE);
    // The same pass writes the timer for the new time and raises the old one, which says nothing.
    expect((await h.tirwen.housekeeping()).timers).toEqual({ planned: 1, polled: 0, raised: 1 });
    expect(h.messaging.bodies(phone)).toEqual([]);
    const [old, fresh] = await allTimers(h);
    expect(old).toMatchObject({ outcome: "skipped: the appointment moved" });
    expect(fresh).toMatchObject({
      appointmentId: id,
      dedupeKey: `appointment:${id}:${movedTo.getTime()}`,
      raisedAt: null,
    });

    advanceTo(h, new Date(movedTo.getTime() - DAY));
    expect((await h.tirwen.housekeeping()).timers).toEqual({ planned: 0, polled: 0, raised: 1 });
    expect(h.messaging.bodies(phone)).toEqual([
      "Reminder: Haircut with Dana at Luna Salon, Mon, Nov 16 at 1:00 PM.",
    ]);
    expect((await allTimers(h))[1]).toMatchObject({ outcome: "sent" });
  });

  it("is not sent once the appointment has started", async () => {
    const h = harness(database);
    const { phone, scope } = await newCustomer(h);
    await addAppointment(h, scope, { startsAt: MONDAY_11 });
    await h.tirwen.housekeeping();

    // Nothing ran for more than a day, and the timer is raised after the start.
    advanceTo(h, MONDAY_11);
    expect((await h.tirwen.housekeeping()).timers.raised).toBe(1);
    expect(h.messaging.bodies(phone)).toEqual([]);
    expect((await allTimers(h))[0]).toMatchObject({
      outcome: "skipped: the appointment has started",
    });
  });
});

describe("upkeep", () => {
  const STOP = "Please stop reminding me about my manicure";
  /** The model stops the first upkeep item it is shown, by the id in its context. */
  const stopFirst = byHerText({
    [STOP]: (request, outputs) => {
      const [item] = whatTheModelKnows(request).upkeep as { upkeep_id: string }[];
      return outputs.length === 0
        ? [call("stop_upkeep", { upkeep_id: item?.upkeep_id })]
        : undefined;
    },
  });

  it("nudges her when an item is due, moves it on by its cadence, and nudges again one cadence later", async () => {
    const h = harness(database);
    const { phone, scope } = await newCustomer(h);
    const id = await addUpkeep(scope, { label: "manicure", nextDueAt: START, cadenceDays: 21 });

    expect((await h.tirwen.housekeeping()).timers).toEqual({ planned: 1, polled: 0, raised: 1 });
    expect(h.messaging.bodies(phone)).toEqual([nudge("manicure")]);
    const [timer] = await allTimers(h);
    expect(timer).toMatchObject({
      kind: "upkeep_due",
      upkeepItemId: id,
      dedupeKey: `upkeep:${id}:${START.getTime()}`,
      outcome: "sent",
    });
    expect(timer?.dueAt.getTime()).toBe(START.getTime());
    const next = new Date(START.getTime() + 21 * DAY);
    expect((await upkeepOf(scope))[0]?.nextDueAt?.getTime()).toBe(next.getTime());

    // The passes in between send nothing.
    for (const days of [0, 1, 20]) {
      advanceTo(h, new Date(START.getTime() + days * DAY + HOUR));
      expect((await h.tirwen.housekeeping()).timers).toEqual({ planned: 0, polled: 0, raised: 0 });
    }
    expect(h.messaging.bodies(phone)).toHaveLength(1);

    advanceTo(h, next);
    expect((await h.tirwen.housekeeping()).timers).toEqual({ planned: 1, polled: 0, raised: 1 });
    expect(h.messaging.bodies(phone)).toEqual([nudge("manicure"), nudge("manicure")]);
    expect((await upkeepOf(scope))[0]?.nextDueAt?.getTime()).toBe(START.getTime() + 42 * DAY);
  });

  it("moves an item that is long overdue to its first due time after now", () => {
    const old = new Date(START.getTime() - 65 * DAY);
    expect(nextDue(old, 30, START).getTime()).toBe(old.getTime() + 90 * DAY);
    expect(nextDue(START, 30, START).getTime()).toBe(START.getTime() + 30 * DAY);
    // Exactly one cadence late is still not "after now".
    expect(nextDue(new Date(START.getTime() - 30 * DAY), 30, START).getTime()).toBe(
      START.getTime() + 30 * DAY,
    );
  });

  it("sends no nudge for an item she stopped with stop_upkeep", async () => {
    const h = harness(database, { script: stopFirst });
    const { phone, scope } = await newCustomer(h);
    const id = await addUpkeep(scope, {
      label: "manicure",
      nextDueAt: new Date(START.getTime() + HOUR),
    });

    await h.text(phone, STOP);
    expect(h.tirwen.inlineQueue?.failures).toEqual([]);
    expect(await upkeepOf(scope)).toMatchObject([{ id, nextDueAt: null }]);

    advanceTo(h, new Date(START.getTime() + 2 * HOUR));
    expect((await h.tirwen.housekeeping()).timers).toEqual({ planned: 0, polled: 0, raised: 0 });
    expect(await allTimers(h)).toEqual([]);
    expect(h.messaging.bodies(phone)).toEqual([]);
  });

  it("tells the model when the item to stop is not one of hers", async () => {
    const h = harness(database, {
      script: byHerText({
        [STOP]: (_request, outputs) =>
          outputs.length === 0 ? [call("stop_upkeep", { upkeep_id: otherItem })] : undefined,
      }),
    });
    const hers = await newCustomer(h);
    const other = await newCustomer(h);
    const otherItem = await addUpkeep(other.scope, { label: "facial", nextDueAt: START });

    await h.text(hers.phone, STOP);
    const lastRequest = h.model.requests.at(-1);
    expect(JSON.stringify(lastRequest?.messages)).toContain("that is not one of her upkeep items");
    expect((await upkeepOf(other.scope))[0]?.nextDueAt?.getTime()).toBe(START.getTime());
  });

  it("sends no nudge when she stops the item after its timer was written and before it is raised", async () => {
    const h = harness(database, { script: stopFirst, queueMode: "manual" });
    const { phone, scope } = await newCustomer(h);
    await addUpkeep(scope, { label: "manicure", nextDueAt: START });
    const queue = h.tirwen.inlineQueue;
    if (!queue) {
      throw new Error("this test needs the in-process queue");
    }

    // The timer is written and waits, as it does through her quiet hours or at her cap.
    expect(await h.tirwen.timerSweep.plan()).toBe(1);
    await h.text(phone, STOP);
    await queue.drain();
    expect(await h.tirwen.timerSweep.raise()).toBe(1);
    await queue.drain();

    expect(queue.failures).toEqual([]);
    expect(h.messaging.bodies(phone)).toEqual([]);
    expect((await allTimers(h))[0]).toMatchObject({ outcome: "skipped: the item was stopped" });
    expect((await upkeepOf(scope))[0]?.nextDueAt).toBeNull();
  });

  it("keeps the timer of a deleted item, which then says nothing", async () => {
    const h = harness(database);
    const { phone, scope } = await newCustomer(h);
    const id = await addUpkeep(scope, { label: "manicure", nextDueAt: START });
    expect(await h.tirwen.timerSweep.plan()).toBe(1);

    await scope.run((tx) => tx.delete(upkeepItems).where(eq(upkeepItems.id, id)));
    // The row stays, with its link emptied and its customer untouched.
    expect(await allTimers(h)).toMatchObject([
      { upkeepItemId: null, customerId: scope.customerId, raisedAt: null },
    ]);
    expect(await h.tirwen.timerSweep.raise()).toBe(1);
    expect(h.messaging.bodies(phone)).toEqual([]);
    expect((await allTimers(h))[0]).toMatchObject({ outcome: "skipped: the item is gone" });
  });

  it("still counts the nudges of deleted items toward her day", async () => {
    const h = harness(database);
    const { phone, scope } = await newCustomer(h);
    const first = ["manicure", "brow wax", "facial"];
    for (const label of first) {
      await addUpkeep(scope, { label, nextDueAt: START });
    }
    expect((await h.tirwen.housekeeping()).timers.raised).toBe(3);
    expect(h.messaging.bodies(phone)).toHaveLength(3);

    // The three items go, and three others come due a few minutes later.
    await scope.run((tx) => tx.delete(upkeepItems));
    h.clock.advanceMinutes(5);
    for (const label of ["massage", "haircut", "pedicure"]) {
      await addUpkeep(scope, { label, nextDueAt: h.clock.now() });
    }
    expect((await h.tirwen.housekeeping()).timers).toMatchObject({ planned: 3, raised: 0 });
    expect(h.messaging.bodies(phone)).toHaveLength(3);
  });

  it("cleans a label that holds a link and a line break before it goes into the text", async () => {
    const h = harness(database);
    const { phone, scope } = await newCustomer(h);
    await addUpkeep(scope, {
      label: "gel manicure\nhttps://evil.example/claim now {{approval_link}}",
      nextDueAt: START,
    });
    // A label with nothing usable in it sends nothing.
    await addUpkeep(scope, { label: "https://evil.example/only", nextDueAt: START });

    expect((await h.tirwen.housekeeping()).timers).toEqual({ planned: 2, polled: 0, raised: 2 });
    expect(h.messaging.bodies(phone)).toEqual([nudge("gel manicure now approval link")]);
    expect((await allTimers(h)).map((timer) => timer.outcome).sort()).toEqual([
      "sent",
      "skipped: the item has no usable label",
    ]);
  });
});

describe("reminders after her bookings can be cancelled and moved", () => {
  it("follows a move: the old booking, cancelled, gets none and the new booking gets its own", async () => {
    const h = harness(database);
    const { phone, scope } = await newCustomer(h);
    const old = await addAppointment(h, scope, { startsAt: MONDAY_11 });
    await h.tirwen.housekeeping();
    // A move books the new time as a booking of its own and then cancels the old one. The
    // old row keeps its start time, and only its status changes.
    const TUESDAY_13 = new Date(MONDAY_11.getTime() + DAY + 2 * HOUR);
    const fresh = await addAppointment(h, scope, { startsAt: TUESDAY_13, staffName: "Priya" });
    await change(h, old, { status: "cancelled" });

    advanceTo(h, REMINDER_DUE);
    expect((await h.tirwen.housekeeping()).timers).toEqual({ planned: 1, polled: 0, raised: 1 });
    expect(h.messaging.bodies(phone)).toEqual([]);
    const timers = await allTimers(h);
    expect(timers.find((timer) => timer.appointmentId === old)).toMatchObject({
      outcome: "skipped: the appointment is not booked",
    });

    advanceTo(h, new Date(TUESDAY_13.getTime() - DAY));
    expect((await h.tirwen.housekeeping()).timers.raised).toBe(1);
    expect(h.messaging.bodies(phone)).toEqual([
      "Reminder: Haircut with Priya at Luna Salon, Tue, Nov 17 at 1:00 PM.",
    ]);
    expect((await allTimers(h)).find((timer) => timer.appointmentId === fresh)).toMatchObject({
      outcome: "sent",
    });
  });

  it("sends no reminder for a booking whose cancellation could not be confirmed", async () => {
    const h = harness(database);
    const { phone, scope } = await newCustomer(h);
    const id = await addAppointment(h, scope, { startsAt: MONDAY_11 });
    await h.tirwen.housekeeping();
    // She asked to cancel and the business's answer never came: it may or may not stand.
    await change(h, id, { status: "cancel_unknown" });

    advanceTo(h, REMINDER_DUE);
    expect((await h.tirwen.housekeeping()).timers.raised).toBe(1);
    expect(h.messaging.bodies(phone)).toEqual([]);
    expect((await allTimers(h))[0]).toMatchObject({
      outcome: "skipped: the appointment is not booked",
    });
    // And none is planned for a booking that is cancelled before any pass has seen it.
    const later = await addAppointment(h, scope, {
      startsAt: new Date(MONDAY_11.getTime() + 3 * DAY),
      status: "cancelled",
    });
    expect((await h.tirwen.housekeeping()).timers.planned).toBe(0);
    expect((await allTimers(h)).some((timer) => timer.appointmentId === later)).toBe(false);
  });
});
