// Moving a direct booking, end to end, against the contract in docs/booking.md ("Moving a
// direct booking"): the new time is booked first and the old one is released after it, and
// one text tells her how the whole move went.

import { eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { call } from "../src/agent/models/scripted.js";
import { decideMove } from "../src/agent/policy.js";
import { toolsFor } from "../src/agent/tools.js";
import { idempotencyKey } from "../src/core/ids.js";
import { actions, appointments, offers } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import { type Harness, startedBy } from "./helpers.js";
import {
  accepted,
  actionsOfKind,
  appointmentsOf,
  bookOption,
  CANCEL,
  CANCELLED_LUNA,
  cancelFirst,
  cancelId,
  knownAppointments,
  LIST,
  LUNA_LINE,
  LUNA_WHEN,
  lastOutputs,
  once,
  runAgain,
  sendList,
  setFee,
  startBooked,
  tap,
  useDatabase,
} from "./her-bookings-helpers.js";

const MOVE = "Can you move my haircut to later on Saturday?";
const SATURDAY_WINDOW = { from: "2026-11-14T00:00:00-05:00", to: "2026-11-15T00:00:00-05:00" };

/** The model looks for times to move her first booking to. */
const lookToMove: ReturnType<typeof once> = once("find_open_times", (request) => ({
  service: "haircut",
  ...SATURDAY_WINDOW,
  moving_appointment_id: knownAppointments(request)[0]?.appointment_id,
}));

// Her first list was numbered 1 to 3 and she booked option 1, so the list for the move
// carries the numbers on with the two times that are left.
const MOVE_OPTIONS = [
  `To move your Haircut at Luna Salon, now ${LUNA_WHEN} with Dana, here is what I found open:`,
  "4. Studio Nine: Sat, Nov 14 at 1:00 PM with Jo. Haircut, $70.",
  "5. Luna Salon: Sat, Nov 14 at 2:30 PM with Priya. Haircut, $65.",
  "Reply with a number to move it there. Your present time is kept until the new one is booked.",
].join("\n");
const OLD = `${LUNA_WHEN} with Dana at Luna Salon`;
const NEW = "Sat, Nov 14 at 2:30 PM with Priya at Luna Salon";
const MOVED = `Moved. Haircut at Luna Salon is now Sat, Nov 14 at 2:30 PM with Priya, $65. Your old time, ${OLD}, is cancelled.`;
const KEPT = ` Your present booking, ${OLD}, has not been cancelled.`;
const NEW_GONE = `That time has gone: Luna Salon, Sat, Nov 14 at 2:30 PM with Priya. Nothing was booked. Ask me to look again and I will.${KEPT}`;
const NEW_UNCONFIRMED = `I tried to book Haircut at Luna Salon for Sat, Nov 14 at 2:30 PM, but I could not confirm it went through. I have not tried again. Please check with Luna Salon before you count on it.${KEPT}`;
const BOTH_STAND = `Your new time is booked: ${NEW}. Haircut, $65. But I could not cancel your old time, ${OLD}. If it still stands you have both, so please cancel it with Luna Salon.`;
const MAY_HAVE_BOTH = `Your new time is booked: ${NEW}. Haircut, $65. But I could not confirm that your old time, ${OLD}, was cancelled. I have not tried again. You may have both, so please check with Luna Salon.`;
const NEW_LINE = "- Sat, Nov 14 at 2:30 PM: Haircut with Priya at Luna Salon. Booked by me.";
const LIST_HEAD = "Here is what you have coming up:";

const MOVE_TURNS = { [MOVE]: lookToMove, "5": bookOption(5), [LIST]: sendList };

/** She has the 11:00 haircut and has been shown the two times she could move it to. */
async function shownTimesToMoveTo(
  database: Parameters<typeof startBooked>[0],
  turns: Parameters<typeof startBooked>[1] = {},
) {
  const started = await startBooked(database, { ...MOVE_TURNS, ...turns });
  await started.h.text(started.phone, MOVE);
  return started;
}

/**
 * A model that names option 5 by an id it was given earlier. Once the booking to be moved
 * no longer stands, the run's context lists none of the move's times, so the id cannot be
 * read from there: these tests are about what code says to a model that names it anyway.
 */
function namesOptionFive() {
  const named = { id: "" };
  const turn: ReturnType<typeof bookOption> = (_request, outputs) =>
    outputs.length === 0 ? [call("book_offer", { offer_id: named.id })] : undefined;
  return { named, turn };
}
async function optionFive(scope: Parameters<typeof appointmentsOf>[0]): Promise<string> {
  const rows = await scope.run((tx) => tx.select().from(offers));
  const five = rows.find((row) => row.optionNumber === 5);
  if (!five) {
    throw new Error("no option 5 was stored");
  }
  return five.id;
}

type Scope = Parameters<typeof appointmentsOf>[0];
const bookedTimes = async (scope: Scope) =>
  (await appointmentsOf(scope)).map((row) => `${row.staffName}: ${row.status}`);
const releasesOf = (scope: Scope) => actionsOfKind(scope, "booking.cancel");
const bookingsOf = (scope: Scope) => actionsOfKind(scope, "booking.make");
const textsSince = (h: Harness, phone: string, before: number) =>
  h.messaging.bodies(phone).slice(before);

describe("moving a booking", () => {
  const db = useDatabase();

  it("books the new time, then releases the old one, and tells her once how the whole move went", async () => {
    const { h, phone, scope, calendar, appointment, bookedRef } = await startBooked(
      db(),
      MOVE_TURNS,
    );
    await h.text(phone, MOVE);
    // Code wrote the list, and it names the booking being moved and its present time.
    expect(h.messaging.bodies(phone).at(-1)).toBe(MOVE_OPTIONS);
    expect(lastOutputs(h)[0]).toMatchObject({ ok: true, status: "shown" });
    expect(JSON.stringify(lastOutputs(h)[0])).toContain("Do not call cancel_booking");
    // The booking to be moved is stored on that text, with its offers.
    const shown = (await scope.run((tx) => tx.select().from(offers))).filter(
      (offer) => offer.optionNumber >= 4,
    );
    expect(shown).toHaveLength(2);
    const [list] = await scope.run((tx) =>
      tx
        .select()
        .from(actions)
        .where(eq(actions.id, shown[0]?.textActionId ?? "")),
    );
    expect(list?.payload.options).toMatchObject({ moves: appointment.id });
    // Nothing has moved yet.
    expect(calendar.bookings).toHaveLength(1);
    expect(calendar.cancelAttempts).toBe(0);

    let order: string[] = [];
    calendar.whileCancelling = async () => {
      // The old time is released only once the new one is on record as booked.
      order = await bookedTimes(scope);
    };
    const before = h.messaging.bodies(phone).length;
    await h.text(phone, "5");

    expect(order).toEqual(["Dana: booked", "Priya: booked"]);
    // At the business: the new slot is taken and the old one is free again.
    expect(calendar.bookings).toHaveLength(2);
    expect(calendar.bookings[1]?.request).toMatchObject({ staffId: "priya", serviceId: "haircut" });
    expect(calendar.cancellations.map((sent) => sent.providerRef)).toEqual([bookedRef]);
    expect(await bookedTimes(scope)).toEqual(["Dana: cancelled", "Priya: booked"]);
    // One text, in code's words, for the whole move.
    expect(textsSince(h, phone, before)).toEqual([MOVED]);
    expect(lastOutputs(h)[0]).toMatchObject({ ok: true, status: "booked" });

    // The stored booking carries the old booking's id and words, copied from the appointment.
    const [, moving] = await bookingsOf(scope);
    expect(moving?.status).toBe("sent");
    expect(moving?.policyReason).toBe("she picked this offer in her own words");
    expect(moving?.payload.moves).toEqual({
      appointmentId: appointment.id,
      connectedBusinessId: appointment.connectedBusinessId,
      businessName: "Luna Salon",
      serviceName: "Haircut",
      staffName: "Dana",
      startsAt: appointment.startsAt.toISOString(),
      endsAt: appointment.endsAt.toISOString(),
      timezone: appointment.timezone,
      priceCents: 6500,
      cancellationFeeCents: 0,
    });
    // The release is an action of its own, recorded with a grant and one key.
    const [release] = await releasesOf(scope);
    expect(release).toMatchObject({
      status: "sent",
      providerRef: bookedRef,
      idempotencyKey: idempotencyKey("release", moving?.id ?? ""),
      policyReason: `the release half of the move she approved with booking ${moving?.id}`,
    });
    expect(release?.payload).toMatchObject({
      appointmentId: appointment.id,
      forMove: { bookingActionId: moving?.id },
    });
    expect(calendar.cancellations[0]?.idempotencyKey).toBe(release?.idempotencyKey);

    await h.text(phone, LIST);
    expect(h.messaging.bodies(phone).at(-1)).toBe([LIST_HEAD, NEW_LINE].join("\n"));
  });

  it("counts the one text about the move as the run's own, so a reply cannot say it again", async () => {
    const { h, phone, scope } = await shownTimesToMoveTo(db(), {
      // The model books, and then tries to tell her the result in the very same words.
      "5": (request, outputs) => {
        if (outputs.length === 0) {
          return bookOption(5)(request, outputs);
        }
        return outputs.length === 1
          ? [call("reply_to_customer", { text: MOVED, finished: true })]
          : undefined;
      },
    });
    await h.text(phone, "5");
    expect(await bookedTimes(scope)).toEqual(["Dana: cancelled", "Priya: booked"]);
    expect(lastOutputs(h)[1]).toMatchObject({ ok: false });
    expect(h.messaging.bodies(phone).filter((body) => body === MOVED)).toHaveLength(1);
  });

  it("does not move twice when the event is run again", async () => {
    const named: { id?: string } = {};
    const { h, phone, scope, calendar } = await shownTimesToMoveTo(db(), {
      // By the id itself: on the second run her context no longer lists the offer.
      "5": once("book_offer", () => ({ offer_id: named.id })),
    });
    named.id = (await scope.run((tx) => tx.select().from(offers))).find(
      (offer) => offer.optionNumber === 5,
    )?.id;
    const eventId = accepted(await h.text(phone, "5"));
    await runAgain(h, eventId);
    expect(lastOutputs(h)[0]).toMatchObject({ ok: true, status: "booked" });
    expect(calendar.attempts).toBe(2);
    expect(calendar.cancelAttempts).toBe(1);
    expect((await releasesOf(scope)).map((row) => row.status)).toEqual(["sent"]);
    expect(h.messaging.bodies(phone).filter((body) => body === MOVED)).toHaveLength(1);
  });

  it("keeps the old booking and says so when the business turns the new time down", async () => {
    const { h, phone, scope, calendar } = await shownTimesToMoveTo(db());
    calendar.mode = "refuse";
    const before = h.messaging.bodies(phone).length;
    await h.text(phone, "5");

    expect(await bookedTimes(scope)).toEqual(["Dana: booked", "Priya: failed"]);
    expect(calendar.cancelAttempts).toBe(0);
    expect(await releasesOf(scope)).toEqual([]);
    expect(textsSince(h, phone, before)).toEqual([NEW_GONE]);

    calendar.mode = "ok";
    await h.text(phone, LIST);
    expect(h.messaging.bodies(phone).at(-1)).toBe([LIST_HEAD, LUNA_LINE].join("\n"));
  });

  it("does not release the old booking when the new one could not be confirmed, and says so", async () => {
    const { h, phone, scope, calendar } = await shownTimesToMoveTo(db());
    calendar.mode = "unknown";
    const before = h.messaging.bodies(phone).length;
    await h.text(phone, "5");

    expect(await bookedTimes(scope)).toEqual(["Dana: booked", "Priya: unknown"]);
    expect(calendar.cancelAttempts).toBe(0);
    expect(await releasesOf(scope)).toEqual([]);
    expect(textsSince(h, phone, before)).toEqual([NEW_UNCONFIRMED]);
    // Housekeeping releases nothing later either.
    h.clock.advanceMinutes(30);
    await h.tirwen.housekeeping();
    expect(calendar.cancelAttempts).toBe(0);
  });

  it("tells her she has both when the new time is booked and the old one could not be released", async () => {
    const { h, phone, scope, calendar } = await shownTimesToMoveTo(db());
    calendar.cancelMode = "refuse";
    const before = h.messaging.bodies(phone).length;
    await h.text(phone, "5");

    expect(calendar.cancelAttempts).toBe(1);
    expect(await bookedTimes(scope)).toEqual(["Dana: booked", "Priya: booked"]);
    expect((await releasesOf(scope)).map((row) => row.status)).toEqual(["failed"]);
    expect(textsSince(h, phone, before)).toEqual([BOTH_STAND]);
    // The model is not left thinking the move was clean, and is not asked to repeat it.
    expect(lastOutputs(h)[0]).toMatchObject({ ok: true, status: "booked" });

    await h.text(phone, LIST);
    expect(h.messaging.bodies(phone).at(-1)).toBe([LIST_HEAD, LUNA_LINE, NEW_LINE].join("\n"));
  });

  it("tells her she may have both when the release could not be confirmed, and does not try it again", async () => {
    const { h, phone, scope, calendar } = await shownTimesToMoveTo(db());
    calendar.cancelMode = "unknown";
    const before = h.messaging.bodies(phone).length;
    await h.text(phone, "5");

    expect(await bookedTimes(scope)).toEqual(["Dana: cancel_unknown", "Priya: booked"]);
    expect((await releasesOf(scope)).map((row) => row.status)).toEqual(["unknown"]);
    expect(textsSince(h, phone, before)).toEqual([MAY_HAVE_BOTH]);
    calendar.cancelMode = "ok";
    h.clock.advanceMinutes(30);
    await h.tirwen.housekeeping();
    expect(calendar.cancelAttempts).toBe(1);
  });

  it("releases the old time in housekeeping, and tells her once, when a crash came between the two halves", async () => {
    const { h, phone, scope, calendar } = await shownTimesToMoveTo(db());
    // The process dies after the new booking is recorded and before the release is sent.
    const real = h.tirwen.outbox.dispatch.bind(h.tirwen.outbox);
    const crash = vi.spyOn(h.tirwen.outbox, "dispatch").mockImplementation(async (within, id) => {
      const [row] = await within.run((tx) =>
        tx.select({ kind: actions.kind }).from(actions).where(eq(actions.id, id)),
      );
      return row?.kind === "booking.cancel" ? { status: "skipped" as const } : real(within, id);
    });
    const before = h.messaging.bodies(phone).length;
    await h.text(phone, "5");
    crash.mockRestore();

    expect(await bookedTimes(scope)).toEqual(["Dana: booked", "Priya: booked"]);
    expect((await releasesOf(scope)).map((row) => row.status)).toEqual(["approved"]);
    expect(calendar.cancelAttempts).toBe(0);
    expect(textsSince(h, phone, before)).toEqual([]);

    h.clock.advanceMinutes(3);
    await h.tirwen.housekeeping();
    expect(await bookedTimes(scope)).toEqual(["Dana: cancelled", "Priya: booked"]);
    expect((await releasesOf(scope)).map((row) => row.status)).toEqual(["sent"]);
    expect(textsSince(h, phone, before)).toEqual([MOVED]);
    await h.tirwen.housekeeping();
    expect(calendar.cancelAttempts).toBe(1);
    expect(textsSince(h, phone, before)).toEqual([MOVED]);
  });

  it("does not release the old time once she has cancelled the new one, and tells her the old one still stands", async () => {
    const LATER = "cancel the later haircut";
    let newId: string | undefined;
    const { h, phone, scope, calendar, bookedRef } = await shownTimesToMoveTo(db(), {
      [LATER]: cancelId(() => newId),
    });
    // The process dies after the new booking is recorded and before the release is sent.
    const real = h.tirwen.outbox.dispatch.bind(h.tirwen.outbox);
    const crash = vi.spyOn(h.tirwen.outbox, "dispatch").mockImplementation(async (within, id) => {
      const [row] = await within.run((tx) =>
        tx.select({ payload: actions.payload }).from(actions).where(eq(actions.id, id)),
      );
      return row?.payload.forMove ? { status: "skipped" as const } : real(within, id);
    });
    await h.text(phone, "5");
    // Before housekeeping gets to the release, she cancels the new time with her tap.
    newId = (await appointmentsOf(scope)).find((row) => row.staffName === "Priya")?.id;
    await h.text(phone, LATER);
    expect((await tap(h, h.lastApprovalToken())).status).toBe(200);
    crash.mockRestore();
    expect(await bookedTimes(scope)).toEqual(["Dana: booked", "Priya: cancelled"]);

    const before = h.messaging.bodies(phone).length;
    h.clock.advanceMinutes(3);
    await h.tirwen.housekeeping();
    // Releasing the old time now would leave her with neither.
    expect(await bookedTimes(scope)).toEqual(["Dana: booked", "Priya: cancelled"]);
    expect(calendar.cancellations).toHaveLength(1);
    expect(calendar.cancellations.map((row) => row.providerRef)).not.toContain(bookedRef);
    expect((await releasesOf(scope)).map((row) => row.status)).toEqual(["failed", "sent"]);
    expect(textsSince(h, phone, before)).toEqual([
      `I could not cancel your Haircut at Luna Salon on ${LUNA_WHEN}. It is still booked as far as I know. To cancel it, contact Luna Salon.`,
    ]);
  });

  it("does not say her present booking stands when it was cancelled before a move she approved was sent", async () => {
    const { h, phone, scope, calendar, appointment } = await startBooked(db(), {
      ...MOVE_TURNS,
      [CANCEL]: cancelFirst,
    });
    // With a fee on the old booking, the move and the cancellation both wait for her tap.
    await setFee(h, appointment.id, 2500);
    await h.text(phone, MOVE);
    await h.text(phone, "5");
    const moveToken = h.lastApprovalToken();
    await h.text(phone, CANCEL);
    const cancelToken = h.lastApprovalToken();
    // She taps for the move, and its send is held up while her cancellation goes through.
    const move = await h.tirwen.approvals.redeem(moveToken);
    if (!move.ok) {
      throw new Error("the move's tap was not taken");
    }
    expect((await tap(h, cancelToken)).status).toBe(200);
    expect(await bookedTimes(scope)).toEqual(["Dana: cancelled"]);

    const before = h.messaging.bodies(phone).length;
    await h.tirwen.outbox.dispatch(scope, move.actionId);
    expect(calendar.bookings).toHaveLength(1);
    expect(await bookedTimes(scope)).toEqual(["Dana: cancelled"]);
    expect(textsSince(h, phone, before)).toEqual([
      "I could not book Haircut at Luna Salon for Sat, Nov 14 at 2:30 PM. Nothing was booked.",
    ]);
  });
});

describe("a move and her tap", () => {
  const db = useDatabase();

  it("needs her tap when the old booking has a cancellation fee, though her words pick the time, and the page names both times and the fee", async () => {
    const { h, phone, scope, calendar, appointment } = await startBooked(db(), MOVE_TURNS);
    await setFee(h, appointment.id, 2500);
    await h.text(phone, MOVE);
    await h.text(phone, "5");

    expect(calendar.bookings).toHaveLength(1);
    expect(calendar.cancelAttempts).toBe(0);
    const [, waiting] = await bookingsOf(scope);
    expect(waiting).toMatchObject({
      status: "awaiting_approval",
      policyReason:
        "the booking being moved has a cancellation fee, so the move needs her approval",
    });
    const page = [
      "Move your Luna Salon booking?",
      `From: ${OLD}.`,
      `To: ${NEW}.`,
      "Haircut.",
      "Price: $65.",
      "Length: 45 minutes.",
      "Luna Salon may charge a $25 fee for cancelling the old time late. Tirwen cannot tell whether it applies now.",
      "Your old time is cancelled only after the new one is booked.",
    ];
    expect(h.messaging.bodies(phone).at(-1)?.split("\n").slice(0, page.length)).toEqual(page);
    const token = h.lastApprovalToken();
    expect((await h.tirwen.approvals.view(token))?.summary).toEqual({
      title: page[0],
      lines: page.slice(1),
    });

    const before = h.messaging.bodies(phone).length;
    expect((await tap(h, token)).status).toBe(200);
    expect(await bookedTimes(scope)).toEqual(["Dana: cancelled", "Priya: booked"]);
    expect(calendar.cancellations).toHaveLength(1);
    expect(textsSince(h, phone, before)).toEqual([MOVED]);
  });

  it("needs her tap when her words do not single out a time, as any booking does", async () => {
    const { h, phone, scope, calendar } = await shownTimesToMoveTo(db(), {
      "the later one I guess": bookOption(5),
    });
    await h.text(phone, "the later one I guess");
    expect(calendar.bookings).toHaveLength(1);
    expect((await bookingsOf(scope))[1]).toMatchObject({ status: "awaiting_approval" });
    expect(h.messaging.bodies(phone).at(-1)).toContain("Move your Luna Salon booking?");
    expect((await tap(h, h.lastApprovalToken())).status).toBe(200);
    expect(await bookedTimes(scope)).toEqual(["Dana: cancelled", "Priya: booked"]);
    expect(h.messaging.bodies(phone).at(-1)).toBe(MOVED);
  });

  it("releases nothing on a tap after the old booking stopped standing", async () => {
    const { h, phone, scope, calendar, appointment } = await shownTimesToMoveTo(db(), {
      "the later one I guess": bookOption(5),
    });
    await h.text(phone, "the later one I guess");
    const token = h.lastApprovalToken();
    await systemRun(h.tirwen.db, (tx) =>
      tx
        .update(appointments)
        .set({ status: "cancelled" })
        .where(eq(appointments.id, appointment.id)),
    );
    expect(await h.tirwen.approvals.redeem(token)).toEqual({
      ok: false,
      reason: "no_longer_waiting",
    });
    expect(calendar.bookings).toHaveLength(1);
    expect(await bookedTimes(scope)).toEqual(["Dana: cancelled"]);
  });
});

describe("only a booking that stands is moved", () => {
  const db = useDatabase();

  it("books nothing when the old booking stopped standing between the list and her pick", async () => {
    const five = namesOptionFive();
    const { h, phone, scope, calendar, appointment } = await shownTimesToMoveTo(db(), {
      "5": five.turn,
    });
    five.named.id = await optionFive(scope);
    // As if the business had cancelled it in the meantime.
    await systemRun(h.tirwen.db, (tx) =>
      tx
        .update(appointments)
        .set({ status: "cancelled" })
        .where(eq(appointments.id, appointment.id)),
    );
    await h.text(phone, "5");

    expect(lastOutputs(h)).toEqual([
      {
        ok: false,
        reason:
          "the booking that was to be moved no longer stands. Look for open times again, without moving",
      },
    ]);
    expect(calendar.bookings).toHaveLength(1);
    expect((await bookingsOf(scope)).map((row) => row.status)).toEqual(["sent"]);
    expect(await releasesOf(scope)).toEqual([]);
  });

  it("books nothing when a cancellation of the old booking could not be confirmed in the meantime", async () => {
    const five = namesOptionFive();
    const { h, phone, scope, calendar } = await shownTimesToMoveTo(db(), {
      [CANCEL]: cancelFirst,
      "5": five.turn,
    });
    five.named.id = await optionFive(scope);
    calendar.cancelMode = "unknown";
    await h.text(phone, CANCEL);
    calendar.cancelMode = "ok";
    expect(await bookedTimes(scope)).toEqual(["Dana: cancel_unknown"]);
    // Her cancellation was a newer message, so the list is answered by a later one still.
    await h.text(phone, "5");
    expect(lastOutputs(h)[0]).toMatchObject({ ok: false });
    expect(calendar.bookings).toHaveLength(1);
    expect(await bookingsOf(scope)).toHaveLength(1);
  });

  it("refuses in the send step when the old booking stopped standing after the move was approved", async () => {
    const { h, phone, scope, calendar, appointment } = await shownTimesToMoveTo(db(), {
      "the later one I guess": bookOption(5),
    });
    await h.text(phone, "the later one I guess");
    expect((await h.tirwen.approvals.redeem(h.lastApprovalToken())).ok).toBe(true);
    // The tap is recorded, and the old booking goes before the booking is sent.
    await systemRun(h.tirwen.db, (tx) =>
      tx
        .update(appointments)
        .set({ status: "cancelled" })
        .where(eq(appointments.id, appointment.id)),
    );
    h.clock.advanceMinutes(3);
    await h.tirwen.housekeeping();
    expect(calendar.bookings).toHaveLength(1);
    expect((await bookingsOf(scope))[1]).toMatchObject({
      status: "failed",
      error: "the booking that was to be moved no longer stands",
    });
    expect(await releasesOf(scope)).toEqual([]);
  });

  it("does not look for times to move a booking that does not stand, and asks no business", async () => {
    const named: { id?: string } = {};
    const { h, phone, calendar, appointment } = await startBooked(db(), {
      [CANCEL]: cancelFirst,
      [MOVE]: once("find_open_times", () => ({
        service: "haircut",
        ...SATURDAY_WINDOW,
        moving_appointment_id: named.id,
      })),
      "move theirs": once("find_open_times", () => ({
        service: "haircut",
        ...SATURDAY_WINDOW,
        moving_appointment_id: "6f1d2c9e-58a4-4c0b-9d0e-2b7a51c3e8f4",
      })),
    });
    named.id = appointment.id;
    await h.text(phone, CANCEL);
    expect(h.messaging.bodies(phone).at(-1)).toBe(CANCELLED_LUNA);

    const asked = vi.spyOn(calendar, "listServices");
    const texts = h.messaging.bodies(phone).length;
    await h.text(phone, MOVE);
    expect(lastOutputs(h)[0]).toMatchObject({ ok: false });
    expect(JSON.stringify(lastOutputs(h)[0])).toContain("that booking cannot be moved");
    // An id that is nobody's, or somebody else's, is refused the same way.
    await h.text(phone, "move theirs");
    expect(JSON.stringify(lastOutputs(h)[0])).toContain("that booking cannot be moved");
    expect(asked).not.toHaveBeenCalled();
    expect(h.messaging.bodies(phone)).toHaveLength(texts);
    asked.mockRestore();
  });

  it("is not something a run from outside can start: the tools it needs are not offered", async () => {
    const { h, phone, scope, calendar, appointment } = await startBooked(
      db(),
      {},
      (request, outputs) =>
        outputs.length === 0 && startedBy(request).startsWith("[")
          ? [
              call("find_open_times", {
                service: "haircut",
                ...SATURDAY_WINDOW,
                moving_appointment_id: knownAppointments(request)[0]?.appointment_id,
              }),
            ]
          : undefined,
    );
    const runsBefore = h.model.requests.length;
    const timer = await h.tirwen.router.ingest({
      type: "timer.fired",
      source: "schedule",
      externalId: `timer-${phone}`,
      customerId: scope.customerId,
      kind: "upkeep_due",
      data: { label: "haircut" },
    });
    expect(timer.status).toBe("accepted");
    // A timer starts no model run at all (docs/timers.md), so it is offered no tool. For a
    // run that someone else's words start, the tool list says the same.
    expect(h.model.requests.length).toBe(runsBefore);
    expect(toolsFor("system").map((tool) => tool.name)).not.toContain("find_open_times");
    expect(toolsFor("third_party").map((tool) => tool.name)).not.toContain("find_open_times");
    expect(calendar.cancelAttempts).toBe(0);
    expect((await appointmentsOf(scope)).map((row) => row.id)).toEqual([appointment.id]);
  });
});

describe("decideMove", () => {
  const now = new Date("2026-11-13T15:00:00Z");
  const old = {
    id: "old",
    status: "booked",
    startsAt: new Date("2026-11-14T16:00:00Z"),
    hasProviderRef: true,
    cancellationFeeCents: 0,
  };
  const needsTap = { decision: "needs_approval" as const, reason: "a reason of the booking's own" };
  const denied = { decision: "deny" as const, reason: "that offer has expired" };
  const asked = { booking: needsTap, old, now, earlierCancel: "none" as const };

  it("hands back what was decided about the new time when the old booking stands and has no fee", () => {
    expect(decideMove(asked)).toBe(needsTap);
    expect(decideMove({ ...asked, booking: denied })).toBe(denied);
  });

  it("denies when the old booking does not stand, or what stands cannot be read", () => {
    const broken: unknown[] = [
      { ...asked, old: undefined },
      { ...asked, old: { ...old, status: "cancelled" } },
      { ...asked, old: { ...old, status: "cancel_unknown" } },
      { ...asked, old: { ...old, status: "unknown" } },
      { ...asked, old: { ...old, startsAt: now } },
      { ...asked, old: { ...old, startsAt: new Date("nonsense") } },
      { ...asked, old: { ...old, hasProviderRef: false } },
      { ...asked, old: { ...old, cancellationFeeCents: undefined } },
      { ...asked, old: { ...old, cancellationFeeCents: -5 } },
      { ...asked, now: new Date("nonsense") },
      { ...asked, earlierCancel: "in_flight" },
      { ...asked, earlierCancel: "unknown" },
      { ...asked, earlierCancel: undefined },
      { ...asked, booking: { decision: "something else", reason: "" } },
    ];
    for (const input of broken) {
      expect(decideMove(input as never).decision, JSON.stringify(input)).toBe("deny");
    }
  });

  it("asks for her tap when the old booking has a fee, and never turns a denial into one", () => {
    const withFee = { ...asked, old: { ...old, cancellationFeeCents: 2500 } };
    expect(decideMove(withFee)).toEqual({
      decision: "needs_approval",
      reason: "the booking being moved has a cancellation fee, so the move needs her approval",
    });
    expect(decideMove({ ...withFee, booking: denied })).toBe(denied);
  });
});
