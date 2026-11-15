// Watches for open times, against docs/timers.md: the tool that makes one, the poll that
// compares snapshots in code, the text that tells her, and rule 10 for the list it sends.
// The poll looks across customers, so each test has a database of its own.

import { asc, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelRequest } from "../src/agent/model.js";
import { call, type Script } from "../src/agent/models/scripted.js";
import { toolsFor } from "../src/agent/tools.js";
import { FakeBooking, type FakeSlot } from "../src/booking/fake.js";
import { writeOptionsList } from "../src/booking/lists.js";
import type {
  BookingAdapter,
  BookingConnection,
  BookingRequest,
  OfferedService,
  OpenTimesQuery,
} from "../src/booking/types.js";
import type { Database } from "../src/db/client.js";
import { ensureCustomerConversation, lockCustomer } from "../src/db/queries.js";
import { appointments, events, offers, timers, watches } from "../src/db/schema.js";
import { type Scope, systemRun } from "../src/db/scope.js";
import {
  bookable,
  FULL_ANSWER,
  keyService,
  keyStart,
  newKeys,
  slotKey,
} from "../src/timers/watch.js";
import { watchEndedText, watchFoundText } from "../src/timers/wording.js";
import {
  freshDatabase,
  type Harness,
  harness,
  refusal,
  setCard,
  shownOffers,
  startedBy,
  toolOutputs,
  whatTheModelKnows,
} from "./helpers.js";
import {
  addUpkeep,
  advanceTo,
  allTimers,
  DAY,
  HOUR,
  MINUTE,
  newCustomer,
  nudge,
  timerEvents,
} from "./timer-helpers.js";

// The test clock starts on Friday 2026-11-13 at 15:00 UTC, which is 10:00 AM in New York.
const START = new Date("2026-11-13T15:00:00.000Z");
/** Saturday in New York, as the stretch of time most of these watches cover. */
const FROM = "2026-11-14T00:00:00-05:00";
const TO = "2026-11-15T00:00:00-05:00";
const SAT_11 = new Date("2026-11-14T16:00:00.000Z");
const SAT_1430 = new Date("2026-11-14T19:30:00.000Z");
const SAT_16 = new Date("2026-11-14T21:00:00.000Z");

const DANA: FakeSlot = {
  serviceId: "haircut",
  staffId: "dana",
  staffName: "Dana",
  startsAt: SAT_11,
};
const PRIYA: FakeSlot = {
  serviceId: "haircut",
  staffId: "priya",
  staffName: "Priya",
  startsAt: SAT_1430,
};
const JO: FakeSlot = { serviceId: "haircut", staffId: "jo", staffName: "Jo", startsAt: SAT_16 };

const DANA_LINE = "Luna Salon: Sat, Nov 14 at 11:00 AM with Dana. Haircut, $65.";
const PRIYA_LINE = "Luna Salon: Sat, Nov 14 at 2:30 PM with Priya. Haircut, $65.";
const JO_LINE = "Luna Salon: Sat, Nov 14 at 4:00 PM with Jo. Haircut, $65.";
/** The whole text a watch sends for these numbered lines. */
const found = (...lines: string[]) =>
  [
    lines.length > 1 ? "Times have opened at Luna Salon:" : "A time has opened at Luna Salon:",
    ...lines,
    "Reply with a number to book one.",
  ].join("\n");
const ENDED = "I can no longer check Luna Salon's calendar, so I have stopped watching it for you.";

/** A booking platform that counts how often it is asked, in front of the stand-in. */
class CountingBooking implements BookingAdapter {
  readonly platform = "fake";
  readonly idempotent = false;
  /** How often open times were asked for. */
  asked = 0;
  /** How often the list of services was asked for. */
  listed = 0;
  /** Runs while open times are being asked for, before the answer comes back. */
  whileAsked: (() => void) | undefined;

  constructor(private readonly inner: FakeBooking) {}

  listServices(connection: BookingConnection) {
    this.listed += 1;
    return this.inner.listServices(connection);
  }

  openTimes(connection: BookingConnection, query: OpenTimesQuery) {
    this.asked += 1;
    this.whileAsked?.();
    return this.inner.openTimes(connection, query);
  }

  book(connection: BookingConnection, request: BookingRequest, idempotencyKey: string) {
    return this.inner.book(connection, request, idempotencyKey);
  }

  cancel(connection: BookingConnection, providerRef: string, idempotencyKey: string) {
    return this.inner.cancel(connection, providerRef, idempotencyKey);
  }
}

interface StepCall {
  name: string;
  args: Record<string, unknown>;
}
/** What the scripted model does when one text of hers starts a run: one tool call, or several at once. */
type Step = (request: ModelRequest) => StepCall | StepCall[];

interface Rig {
  h: Harness;
  fake: FakeBooking;
  counting: CountingBooking;
  /** The id of Luna Salon in the directory. */
  luna: string;
  /**
   * She sends a text, and the model answers it with one tool call. Returns what the tool
   * told the model.
   */
  use(phone: string, text: string, step: Step): Promise<Record<string, unknown>>;
}

let database: Database;
beforeEach(async () => {
  database = await freshDatabase();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await database.close();
});

/** A harness with Luna Salon connected, offering haircuts at the given open times. */
async function rig(
  options: {
    slots?: FakeSlot[];
    services?: OfferedService[];
    queueMode?: "immediate" | "manual";
  } = {},
): Promise<Rig> {
  const steps = new Map<string, Step>();
  const script: Script = (request) => {
    const step = steps.get(startedBy(request));
    if (!step || toolOutputs(request).length > 0) {
      return { toolCalls: [] };
    }
    const made = step(request);
    return {
      toolCalls: (Array.isArray(made) ? made : [made]).map(({ name, args }) => call(name, args)),
    };
  };
  const fake = new FakeBooking();
  const counting = new CountingBooking(fake);
  const h = harness(database, {
    script,
    bookingAdapters: { fake: counting },
    ...(options.queueMode ? { queueMode: options.queueMode } : {}),
  });
  fake.addBusiness("luna-salon", {
    services: options.services ?? [
      { serviceId: "haircut", name: "Haircut", durationMinutes: 45, priceCents: 6500 },
    ],
    slots: options.slots ?? [],
  });
  const luna = await h.metis.directory.connect({
    platform: "fake",
    externalRef: "luna-salon",
    name: "Luna Salon",
    alsoCalled: "Luna",
  });
  return {
    h,
    fake,
    counting,
    luna,
    async use(phone, text, step) {
      steps.set(text, step);
      // A second passes before each of her texts, so it arrives after whatever she was sent.
      h.clock.advanceMinutes(1 / 60);
      await h.text(phone, text);
      await h.metis.inlineQueue?.drain();
      const last = h.model.requests.at(-1);
      return (last ? toolOutputs(last).at(-1) : undefined) ?? {};
    },
  };
}

const WATCH = "Tell me if a haircut opens at Luna on Saturday";
const watchLuna: Step = () => ({
  name: "watch_open_times",
  args: { place: "Luna", service: "haircut", from: FROM, to: TO },
});
const lookForHaircuts: Step = () => ({
  name: "find_open_times",
  args: { service: "haircut", from: FROM, to: TO },
});
/** She answers with a number, and the model names the offer that has it. */
const pick =
  (option: number): Step =>
  (request) => ({
    name: "book_offer",
    args: { offer_id: shownOffers(request).find((offer) => offer.option === option)?.offer_id },
  });

const allWatches = (h: Harness) =>
  systemRun(h.metis.db, (tx) => tx.select().from(watches).orderBy(asc(watches.createdAt)));
const allEvents = (h: Harness) => systemRun(h.metis.db, (tx) => tx.select().from(events));
const offersOf = (scope: Scope) =>
  scope.run((tx) => tx.select().from(offers).orderBy(asc(offers.optionNumber)));
/** Changes a watch as the owner role, the way the poll does. */
const changeWatch = (h: Harness, id: string, to: Partial<typeof watches.$inferInsert>) =>
  systemRun(h.metis.db, (tx) => tx.update(watches).set(to).where(eq(watches.id, id)));
/** Moves the clock on and runs housekeeping once. */
async function pass(h: Harness, minutes: number) {
  h.clock.advanceMinutes(minutes);
  return (await h.metis.housekeeping()).timers;
}

/** A watch written in her own scope, as the tool would, for a service nothing offers. */
async function addWatch(h: Harness, scope: Scope, luna: string, serviceId: string) {
  const now = h.clock.now();
  await scope.run((tx) =>
    tx.insert(watches).values({
      customerId: scope.customerId,
      connectedBusinessId: luna,
      businessName: "Luna Salon",
      serviceIds: [serviceId],
      windowFrom: now,
      windowTo: new Date(now.getTime() + 10 * DAY),
      nextPollAt: new Date(now.getTime() + 9 * DAY),
      createdAt: now,
    }),
  );
}

describe("watch_open_times", () => {
  it("makes a watch from a place and a service, with the first snapshot taken then", async () => {
    const { h, use, luna } = await rig({ slots: [DANA] });
    const { phone, scope } = await newCustomer(h);

    const told = await use(phone, WATCH, watchLuna);
    const [watch, ...more] = await allWatches(h);
    expect(more).toEqual([]);
    expect(watch).toMatchObject({
      customerId: scope.customerId,
      connectedBusinessId: luna,
      businessName: "Luna Salon",
      serviceIds: ["haircut"],
      snapshot: [slotKey(DANA)],
      pollCount: 0,
      endedAt: null,
      endReason: null,
    });
    expect(watch?.createdByEventId).not.toBeNull();
    expect(watch?.windowFrom.toISOString()).toBe("2026-11-14T05:00:00.000Z");
    expect(watch?.windowTo.toISOString()).toBe("2026-11-15T05:00:00.000Z");
    expect(watch?.nextPollAt.getTime()).toBe(h.clock.now().getTime() + 15 * MINUTE);
    expect(told).toMatchObject({
      ok: true,
      status: "watching",
      watch_id: watch?.id,
      place: "Luna Salon",
      until: "2026-11-15T05:00:00.000Z",
      open_now: 1,
    });
    // Making a watch texts her nothing by itself.
    expect(h.messaging.bodies(phone)).toEqual([]);

    // Asked again for the same place and service, the watch she has is returned.
    const again = await use(phone, "And do tell me, please", watchLuna);
    expect(again).toMatchObject({ ok: true, status: "already_watching", watch_id: watch?.id });
    expect(await allWatches(h)).toHaveLength(1);
  });

  it("makes a watch from an offer she was shown, and from no other", async () => {
    const { h, use, luna } = await rig({ slots: [DANA] });
    const { phone } = await newCustomer(h);
    const other = await newCustomer(h);
    await use(phone, "Can you get me a haircut on Saturday?", lookForHaircuts);
    expect(h.messaging.bodies(phone)).toHaveLength(1);
    let offerId: unknown;

    const told = await use(phone, "Tell me if another one like that opens", (request) => {
      offerId = shownOffers(request)[0]?.offer_id;
      return { name: "watch_open_times", args: { offer_id: offerId, from: FROM, to: TO } };
    });
    expect(told).toMatchObject({ ok: true, status: "watching", place: "Luna Salon", open_now: 1 });
    expect(await allWatches(h)).toMatchObject([
      { connectedBusinessId: luna, serviceIds: ["haircut"], snapshot: [slotKey(DANA)] },
    ]);

    // Another customer cannot build a watch on her offer.
    const refused = await use(other.phone, "Watch that one for me", () => ({
      name: "watch_open_times",
      args: { offer_id: offerId, from: FROM, to: TO },
    }));
    expect(refused).toEqual({ ok: false, error: "that is not an open time she was shown" });
    expect(await allWatches(h)).toHaveLength(1);
  });

  it("refuses a name no connected business has, a name two have, and a service the place does not offer", async () => {
    const { h, use } = await rig({ slots: [DANA] });
    const { phone } = await newCustomer(h);
    for (const name of ["Studio Nine", "Studio Ten"]) {
      await h.metis.directory.connect({
        platform: "fake",
        externalRef: name.toLowerCase().replace(" ", "-"),
        name,
        alsoCalled: "Studio",
      });
    }
    const ask = (place: string, service: string) => () => ({
      name: "watch_open_times",
      args: { place, service, from: FROM, to: TO },
    });

    const nobody = await use(phone, "Watch Nowhere Hair", ask("Nowhere Hair", "haircut"));
    expect(nobody).toMatchObject({ ok: false });
    expect(String(nobody.error)).toContain("has that name");
    const two = await use(phone, "Watch Studio", ask("Studio", "haircut"));
    expect(two).toMatchObject({ ok: false });
    expect(String(two.error)).toContain("more than one connected business has that name");
    const short = await use(phone, "Watch Lu", ask("Lu", "haircut"));
    expect(String(short.error)).toContain("at least three characters");
    const massage = await use(phone, "Watch Luna for a massage", ask("Luna", "massage"));
    expect(massage).toEqual({
      ok: false,
      error: "that business does not offer a service of that name",
      services_on_offer: ["Haircut"],
    });
    // Neither a place nor an offer, and a place with no service.
    const neither = await use(phone, "Watch", () => ({
      name: "watch_open_times",
      args: { from: FROM, to: TO },
    }));
    expect(neither).toEqual({ ok: false, error: "give either offer_id or place, and not both" });
    const noService = await use(phone, "Watch Luna", () => ({
      name: "watch_open_times",
      args: { place: "Luna", from: FROM, to: TO },
    }));
    expect(String(noService.error)).toContain("give the service");
    expect(await allWatches(h)).toEqual([]);
  });

  it("refuses a stretch that has passed, one that ends more than 14 days ahead, and a fourth live watch", async () => {
    const { h, use, luna } = await rig({ slots: [DANA] });
    const { phone, scope } = await newCustomer(h);
    const during = (from: string, to: string) => () => ({
      name: "watch_open_times",
      args: { place: "Luna", service: "haircut", from, to },
    });

    const passed = await use(
      phone,
      "Watch last week",
      during("2026-11-06T00:00:00-05:00", "2026-11-07T00:00:00-05:00"),
    );
    expect(String(passed.error)).toContain("already passed");
    const far = await use(phone, "Watch all month", during(FROM, "2026-11-28T00:00:00-05:00"));
    expect(far).toEqual({ ok: false, error: "a watch can end at most 14 days from now" });
    expect(await allWatches(h)).toEqual([]);

    for (const service of ["manicure", "facial", "massage"]) {
      await addWatch(h, scope, luna, service);
    }
    const fourth = await use(phone, WATCH, watchLuna);
    expect(fourth).toMatchObject({ ok: false });
    expect(String(fourth.error)).toContain("she already has 3 watches running");
    expect(String(fourth.error)).toContain("stop_watch");
    expect(await allWatches(h)).toHaveLength(3);

    // With one of them stopped there is room again.
    const [first] = await allWatches(h);
    const stopped = await use(phone, "Stop the manicure one", () => ({
      name: "stop_watch",
      args: { watch_id: first?.id },
    }));
    expect(stopped).toEqual({ ok: true });
    expect(await use(phone, "Now watch Luna for a haircut", watchLuna)).toMatchObject({
      ok: true,
      status: "watching",
    });
  });

  it("writes no watch when the business cannot be reached", async () => {
    const { h, use, fake } = await rig({ slots: [DANA] });
    const { phone } = await newCustomer(h);
    fake.readMode = "fail";

    const told = await use(phone, WATCH, watchLuna);
    expect(told).toEqual({
      ok: false,
      error:
        "that business's calendar could not be reached just now, so no watch was set. Try again later.",
    });
    expect(await allWatches(h)).toEqual([]);

    fake.readMode = "ok";
    expect(await use(phone, "Try that again", watchLuna)).toMatchObject({ ok: true });
    expect(await allWatches(h)).toHaveLength(1);
  });

  it("refuses a stretch with too many open times to compare", async () => {
    const { h, use, fake } = await rig();
    const { phone } = await newCustomer(h);
    for (let i = 0; i < FULL_ANSWER; i += 1) {
      fake.addSlot("luna-salon", {
        ...DANA,
        startsAt: new Date(SAT_11.getTime() + i * 5 * MINUTE),
      });
    }
    const told = await use(phone, WATCH, watchLuna);
    expect(told).toEqual({
      ok: false,
      error:
        "too many times are open in that stretch to watch it; use find_open_times, or watch a shorter stretch",
    });
    expect(await allWatches(h)).toEqual([]);
  });

  it("makes no second watch when the same event is run again", async () => {
    const { h, use } = await rig({ slots: [DANA] });
    const { phone } = await newCustomer(h);
    await use(phone, WATCH, watchLuna);
    const [watch] = await allWatches(h);
    const asked = h.model.requests.length;

    // The run is done again from the start, as after a crash before the event was marked.
    await systemRun(h.metis.db, (tx) =>
      tx
        .update(events)
        .set({ status: "received" })
        .where(eq(events.id, watch?.createdByEventId ?? "")),
    );
    expect((await h.metis.runner.processEvent(watch?.createdByEventId ?? "")).status).toBe("done");
    expect(h.model.requests.length).toBeGreaterThan(asked);
    const last = h.model.requests.at(-1);
    expect(last ? toolOutputs(last).at(-1) : undefined).toMatchObject({
      ok: true,
      status: "watching",
      watch_id: watch?.id,
    });
    expect(await allWatches(h)).toHaveLength(1);
  });

  it("is offered, with stop_watch, only to a run her own message started", () => {
    const names = (trust: "customer" | "third_party" | "system") =>
      toolsFor(trust).map((tool) => tool.name);
    expect(names("customer")).toEqual(expect.arrayContaining(["watch_open_times", "stop_watch"]));
    for (const trust of ["third_party", "system"] as const) {
      expect(names(trust)).not.toContain("watch_open_times");
      expect(names(trust)).not.toContain("stop_watch");
      // Nor can such a run book a time a watch found.
      expect(names(trust)).not.toContain("book_offer");
    }
  });
});

describe("a watch whose snapshot did not change", () => {
  it("starts no run and sends no text, and asks the business once per 15 minutes", async () => {
    const { h, use, counting } = await rig({ slots: [DANA] });
    const { phone } = await newCustomer(h);
    await use(phone, WATCH, watchLuna);
    const before = {
      asked: counting.asked,
      events: (await allEvents(h)).length,
      requests: h.model.requests.length,
      attempts: h.messaging.attempts,
    };
    const [made] = await allWatches(h);

    // Forty housekeeping passes, a minute apart. Two of them fall on a poll.
    let polled = 0;
    for (let i = 0; i < 40; i += 1) {
      const timersPass = await pass(h, 1);
      polled += timersPass.polled;
      expect(timersPass).toMatchObject({ planned: 0, raised: 0 });
    }
    expect(polled).toBe(2);
    expect(counting.asked - before.asked).toBe(2);
    expect(await allTimers(h)).toEqual([]);
    expect(await timerEvents(h)).toEqual([]);
    expect((await allEvents(h)).length).toBe(before.events);
    expect(h.model.requests.length).toBe(before.requests);
    expect(h.messaging.attempts).toBe(before.attempts);
    expect(h.messaging.bodies(phone)).toEqual([]);
    const [watch] = await allWatches(h);
    expect(watch).toMatchObject({ pollCount: 2, snapshot: made?.snapshot, lastFoundAt: null });
    expect(watch?.lastPolledAt).not.toBeNull();
  });

  it("never reports the times that were open when it was made, and says how many there were", async () => {
    const { h, use } = await rig({ slots: [DANA, PRIYA] });
    const { phone } = await newCustomer(h);
    const told = await use(phone, WATCH, watchLuna);
    expect(told).toMatchObject({ ok: true, open_now: 2 });
    expect(String(told.note)).toContain("will not be reported as new");
    expect(String(told.note)).toContain("find_open_times");

    for (const minutes of [15, 15, 120]) {
      expect(await pass(h, minutes)).toMatchObject({ polled: 1, raised: 0 });
    }
    expect(await allTimers(h)).toEqual([]);
    expect(h.messaging.bodies(phone)).toEqual([]);
  });
});

describe("a time opens", () => {
  it("sends one text with the numbered time, stores the offer, and she books it by answering", async () => {
    const { h, use, fake, counting } = await rig({ slots: [DANA] });
    const { phone, scope } = await newCustomer(h);
    await setCard(scope, { name: "Maya" });
    await use(phone, WATCH, watchLuna);
    const asked = h.model.requests.length;

    fake.addSlot("luna-salon", PRIYA);
    expect(await pass(h, 15)).toEqual({ planned: 0, polled: 1, raised: 1 });
    expect(h.messaging.bodies(phone)).toEqual([found(`1. ${PRIYA_LINE}`)]);
    // No model was asked: the words are code's own.
    expect(h.model.requests.length).toBe(asked);
    const [offer, ...more] = await offersOf(scope);
    expect(more).toEqual([]);
    expect(offer).toMatchObject({
      optionNumber: 1,
      businessName: "Luna Salon",
      businessAlsoCalled: "Luna",
      serviceId: "haircut",
      staffId: "priya",
      line: `1. ${PRIYA_LINE}`,
      retiredAt: null,
    });
    expect(offer?.startsAt.getTime()).toBe(SAT_1430.getTime());
    expect(offer?.shownSeq).not.toBeNull();
    const [timer] = await allTimers(h);
    expect(timer).toMatchObject({
      kind: "watch_found",
      customerId: scope.customerId,
      outcome: "sent",
      data: { keys: [slotKey(PRIYA)] },
    });
    const [watch] = await allWatches(h);
    expect(timer?.dedupeKey).toBe(`watch:${watch?.id}:found:1`);
    expect(watch?.snapshot.sort()).toEqual([slotKey(DANA), slotKey(PRIYA)].sort());
    expect(watch?.lastFoundAt).not.toBeNull();

    // Nothing is booked until she answers.
    expect(fake.bookings).toEqual([]);
    const booked = await use(phone, "1", pick(1));
    expect(booked).toMatchObject({ ok: true });
    expect(h.messaging.bodies(phone).at(-1)).toBe(
      "Booked. Sat, Nov 14 at 2:30 PM with Priya at Luna Salon. Haircut, $65.",
    );
    expect(fake.bookings).toHaveLength(1);
    expect(fake.bookings[0]?.request).toMatchObject({ serviceId: "haircut", staffId: "priya" });

    // At its next turn the watch ends, in silence, and the business is not asked.
    const askedBusiness = counting.asked;
    const texts = h.messaging.bodies(phone).length;
    expect((await pass(h, 121)).polled).toBe(0);
    expect((await allWatches(h))[0]).toMatchObject({ endReason: "booked" });
    expect(counting.asked).toBe(askedBusiness);
    // The reminder for the new booking is planned, and nothing else is sent.
    expect(h.messaging.bodies(phone)).toHaveLength(texts);
  });

  it("does not report a time that needs a deposit, and shows the three earliest of five new ones", async () => {
    const { h, use, fake } = await rig({ slots: [DANA] });
    const { phone, scope } = await newCustomer(h);
    await use(phone, WATCH, watchLuna);

    fake.addSlot("luna-salon", { ...PRIYA, terms: { depositCents: 2000 } });
    expect(await pass(h, 15)).toEqual({ planned: 0, polled: 1, raised: 0 });
    expect(await allTimers(h)).toEqual([]);
    expect(h.messaging.bodies(phone)).toEqual([]);

    // Five more, added latest first.
    for (const hour of [5, 4, 3, 2, 1]) {
      fake.addSlot("luna-salon", { ...JO, startsAt: new Date(SAT_11.getTime() + hour * HOUR) });
    }
    expect(await pass(h, 15)).toEqual({ planned: 0, polled: 1, raised: 1 });
    expect(h.messaging.bodies(phone)).toEqual([
      found(
        "1. Luna Salon: Sat, Nov 14 at 12:00 PM with Jo. Haircut, $65.",
        "2. Luna Salon: Sat, Nov 14 at 1:00 PM with Jo. Haircut, $65.",
        "3. Luna Salon: Sat, Nov 14 at 2:00 PM with Jo. Haircut, $65.",
      ),
    ]);
    expect(await offersOf(scope)).toHaveLength(3);
    expect((await allTimers(h))[0]?.data).toEqual({
      keys: [1, 2, 3].map((hour) =>
        slotKey({ ...JO, startsAt: new Date(SAT_11.getTime() + hour * HOUR) }),
      ),
    });
  });

  it("sends nothing when the time has gone again before the run", async () => {
    const { h, use, fake } = await rig({ slots: [DANA], queueMode: "manual" });
    const { phone, scope } = await newCustomer(h);
    await use(phone, WATCH, watchLuna);
    const queue = h.metis.inlineQueue;
    if (!queue) {
      throw new Error("this test needs the in-process queue");
    }

    fake.addSlot("luna-salon", PRIYA);
    h.clock.advanceMinutes(15);
    expect(await h.metis.timerSweep.pollWatches()).toBe(1);
    expect(await h.metis.timerSweep.raise()).toBe(1);
    expect(queue.pending).toHaveLength(1);
    // Someone else takes the time between the poll and the run.
    expect(fake.removeSlot("luna-salon", SAT_1430, "priya")).toBe(true);
    await queue.drain();

    expect(h.messaging.bodies(phone)).toEqual([]);
    expect(await offersOf(scope)).toEqual([]);
    expect((await allTimers(h))[0]).toMatchObject({ outcome: "skipped: the times had gone" });
    expect((await timerEvents(h)).map((event) => event.status)).toEqual(["done"]);
    expect(queue.failures).toEqual([]);
  });

  it("shows the same numbered lines as find_open_times does for the same times", async () => {
    const { h, use, fake } = await rig();
    const looker = await newCustomer(h);
    const watcher = await newCustomer(h);
    await use(watcher.phone, WATCH, watchLuna);
    fake.addSlot("luna-salon", PRIYA);
    fake.addSlot("luna-salon", DANA);

    await use(looker.phone, "Can you get me a haircut on Saturday?", lookForHaircuts);
    expect((await pass(h, 15)).raised).toBe(1);
    const [looked] = h.messaging.bodies(looker.phone);
    const [watched] = h.messaging.bodies(watcher.phone);
    expect(looked).toBe(
      [
        "Here is what I found open:",
        `1. ${DANA_LINE}`,
        `2. ${PRIYA_LINE}`,
        "Reply with a number to book one.",
      ].join("\n"),
    );
    expect(watched).toBe(found(`1. ${DANA_LINE}`, `2. ${PRIYA_LINE}`));
    expect(watched?.split("\n").slice(1)).toEqual(looked?.split("\n").slice(1));
    expect((await offersOf(watcher.scope)).map((offer) => offer.line)).toEqual(
      (await offersOf(looker.scope)).map((offer) => offer.line),
    );
  });
});

describe("crash windows of a watch", () => {
  it("still reports the new time, once, after a poll that was claimed and never finished", async () => {
    const { h, use, fake } = await rig({ slots: [DANA] });
    const { phone } = await newCustomer(h);
    await use(phone, WATCH, watchLuna);
    const [watch] = await allWatches(h);
    fake.addSlot("luna-salon", PRIYA);

    // A worker claimed the poll, asked the business and died before it saved anything.
    h.clock.advanceMinutes(15);
    await changeWatch(h, watch?.id ?? "", {
      pollCount: 1,
      nextPollAt: new Date(h.clock.now().getTime() + 15 * MINUTE),
    });
    expect((await h.metis.housekeeping()).timers.polled).toBe(0);
    expect(h.messaging.bodies(phone)).toEqual([]);

    expect(await pass(h, 15)).toEqual({ planned: 0, polled: 1, raised: 1 });
    expect(h.messaging.bodies(phone)).toEqual([found(`1. ${PRIYA_LINE}`)]);
    expect((await allTimers(h)).map((timer) => timer.dedupeKey)).toEqual([
      `watch:${watch?.id}:found:2`,
    ]);
    for (const minutes of [120, 15]) {
      expect(await pass(h, minutes)).toMatchObject({ polled: 1, raised: 0 });
    }
    expect(h.messaging.bodies(phone)).toHaveLength(1);
  });

  it("gives one text and one set of offers when the event is handed over twice and run twice", async () => {
    const { h, use, fake, counting } = await rig({ slots: [DANA] });
    const { phone, scope } = await newCustomer(h);
    await use(phone, WATCH, watchLuna);
    fake.addSlot("luna-salon", PRIYA);
    h.clock.advanceMinutes(15);
    expect(await h.metis.timerSweep.pollWatches()).toBe(1);
    const [timer] = await allTimers(h);

    // Handed over exactly as raise does it, by a worker that died before marking the timer.
    const handed = await h.metis.router.ingest({
      type: "timer.fired",
      source: "schedule",
      externalId: timer?.id ?? "",
      customerId: scope.customerId,
      kind: "watch_found",
      data: { timerId: timer?.id },
    });
    expect(handed.status).toBe("accepted");
    expect(await h.metis.timerSweep.raise()).toBe(1);
    expect(await timerEvents(h)).toHaveLength(1);
    expect(h.messaging.bodies(phone)).toEqual([found(`1. ${PRIYA_LINE}`)]);
    const offered = (await offersOf(scope)).map((offer) => offer.id);
    expect(offered).toHaveLength(1);

    // The event is run again, with the timer's own note of how it ended lost as well.
    const [event] = await timerEvents(h);
    const asked = counting.asked;
    await systemRun(h.metis.db, async (tx) => {
      await tx
        .update(events)
        .set({ status: "received" })
        .where(eq(events.id, event?.id ?? ""));
      await tx
        .update(timers)
        .set({ outcome: null, handledAt: null })
        .where(eq(timers.id, timer?.id ?? ""));
    });
    expect((await h.metis.runner.processEvent(event?.id ?? "")).status).toBe("done");
    expect(h.messaging.bodies(phone)).toHaveLength(1);
    expect(h.messaging.attempts).toBe(1);
    expect((await offersOf(scope)).map((offer) => offer.id)).toEqual(offered);
    expect((await allTimers(h))[0]).toMatchObject({ outcome: "sent" });
    // The second try did not ask the business again.
    expect(counting.asked).toBe(asked);
  });

  it("sends one text in the end when the run dies after the list was written and before it was sent", async () => {
    const { h, use, fake, counting } = await rig({ slots: [DANA] });
    const { phone, scope } = await newCustomer(h);
    await use(phone, WATCH, watchLuna);
    fake.addSlot("luna-salon", PRIYA);

    vi.spyOn(h.metis.outbox, "dispatch").mockRejectedValueOnce(new Error("the process died"));
    expect(await pass(h, 15)).toEqual({ planned: 0, polled: 1, raised: 1 });
    const [event] = await timerEvents(h);
    expect(event?.status).toBe("failed");
    expect(h.messaging.bodies(phone)).toEqual([]);
    // The list is written down, and nothing on it can be booked yet.
    const written = await offersOf(scope);
    expect(written).toMatchObject([{ optionNumber: 1, shownSeq: null }]);
    const asked = counting.asked;

    expect((await h.metis.runner.processEvent(event?.id ?? "")).status).toBe("done");
    expect(h.messaging.bodies(phone)).toEqual([found(`1. ${PRIYA_LINE}`)]);
    const after = await offersOf(scope);
    expect(after.map((offer) => offer.id)).toEqual(written.map((offer) => offer.id));
    expect(after[0]?.shownSeq).not.toBeNull();
    expect((await allTimers(h))[0]).toMatchObject({ outcome: "sent" });
    expect(counting.asked).toBe(asked);
    await h.metis.housekeeping();
    expect(h.messaging.bodies(phone)).toHaveLength(1);
  });
});

describe("a second try after the watch has ended", () => {
  it("sends the list the first try wrote down, and says so", async () => {
    const { h, use, fake } = await rig({ slots: [DANA] });
    const { phone, scope } = await newCustomer(h);
    await use(phone, WATCH, watchLuna);
    fake.addSlot("luna-salon", PRIYA);

    vi.spyOn(h.metis.outbox, "dispatch").mockRejectedValueOnce(new Error("the process died"));
    await pass(h, 15);
    const [event] = await timerEvents(h);
    expect(event?.status).toBe("failed");
    // The watch ends between the two tries.
    await scope.run((tx) =>
      tx.update(watches).set({ endedAt: h.clock.now(), endReason: "stopped" }),
    );

    await h.metis.runner.processEvent(event?.id ?? "");
    // The text was on record as approved, and housekeeping would have sent it either way.
    expect(h.messaging.bodies(phone)).toEqual([found(`1. ${PRIYA_LINE}`)]);
    expect((await allTimers(h))[0]).toMatchObject({ outcome: "sent" });
  });
});

describe("the limits on texting her, for a watch", () => {
  it("does not ask the business or send anything in her quiet hours", async () => {
    const { h, use, fake, counting } = await rig({ slots: [DANA] });
    const { phone } = await newCustomer(h);
    await use(phone, WATCH, watchLuna);
    fake.addSlot("luna-salon", PRIYA);
    const asked = counting.asked;

    // 2:00 AM on Saturday in New York.
    advanceTo(h, "2026-11-14T07:00:00.000Z");
    expect((await h.metis.housekeeping()).timers).toEqual({ planned: 0, polled: 0, raised: 0 });
    expect(counting.asked).toBe(asked);
    expect(await allTimers(h)).toEqual([]);
    const [held] = await allWatches(h);
    expect(held).toMatchObject({ pollCount: 0, lastPolledAt: null });
    expect(held?.nextPollAt.getTime()).toBe(h.clock.now().getTime() + 15 * MINUTE);

    // 8:00 AM: she can be told again.
    advanceTo(h, "2026-11-14T13:00:00.000Z");
    expect((await h.metis.housekeeping()).timers).toEqual({ planned: 0, polled: 1, raised: 1 });
    expect(h.messaging.bodies(phone)).toEqual([found(`1. ${PRIYA_LINE}`)]);
  });

  it("does not ask the business while she is at her daily cap, and a watch's text counts toward it", async () => {
    const { h, use, fake, counting } = await rig({ slots: [DANA] });
    const { phone, scope } = await newCustomer(h);
    await use(phone, WATCH, watchLuna);
    for (const label of ["manicure", "brow wax", "facial"]) {
      await addUpkeep(scope, { label, nextDueAt: h.clock.now() });
    }
    expect((await h.metis.housekeeping()).timers).toEqual({ planned: 3, polled: 0, raised: 3 });
    fake.addSlot("luna-salon", PRIYA);
    const asked = counting.asked;

    expect(await pass(h, 16)).toEqual({ planned: 0, polled: 0, raised: 0 });
    expect(counting.asked).toBe(asked);
    expect(h.messaging.bodies(phone)).toHaveLength(3);

    // A day after the three nudges she can be told again.
    advanceTo(h, new Date(START.getTime() + DAY + MINUTE));
    expect((await h.metis.housekeeping()).timers).toEqual({ planned: 0, polled: 1, raised: 1 });
    expect(h.messaging.bodies(phone).at(-1)).toBe(found(`1. ${PRIYA_LINE}`));

    // That text is one of her three for the day: of three more nudges, two go out.
    for (const label of ["massage", "lash lift", "pedicure"]) {
      await addUpkeep(scope, { label, nextDueAt: h.clock.now() });
    }
    expect((await h.metis.housekeeping()).timers).toEqual({ planned: 3, polled: 0, raised: 2 });
    const lastTwo = h.messaging.bodies(phone).slice(-2);
    expect(new Set(lastTwo).size).toBe(2);
    for (const body of lastTwo) {
      expect(["massage", "lash lift", "pedicure"].map(nudge)).toContain(body);
    }
    expect(h.messaging.bodies(phone)).toHaveLength(6);
  });

  it("leaves a watch alone for two hours after it reported", async () => {
    const { h, use, fake, counting } = await rig({ slots: [DANA] });
    const { phone } = await newCustomer(h);
    await use(phone, WATCH, watchLuna);
    fake.addSlot("luna-salon", PRIYA);
    expect((await pass(h, 15)).raised).toBe(1);
    fake.addSlot("luna-salon", JO);
    const asked = counting.asked;

    for (const minutes of [15, 45, 59]) {
      expect(await pass(h, minutes)).toEqual({ planned: 0, polled: 0, raised: 0 });
    }
    expect(counting.asked).toBe(asked);
    expect(await pass(h, 1)).toEqual({ planned: 0, polled: 1, raised: 1 });
    expect(h.messaging.bodies(phone)).toEqual([found(`1. ${PRIYA_LINE}`), found(`2. ${JO_LINE}`)]);
  });
});

describe("how a watch ends", () => {
  it("ends at the end of its stretch of time, with no text", async () => {
    const { h, use, counting } = await rig({ slots: [DANA] });
    const { phone } = await newCustomer(h);
    await use(phone, "Watch Luna for the next hour", () => ({
      name: "watch_open_times",
      args: {
        place: "Luna Salon",
        service: "haircut",
        from: START.toISOString(),
        to: new Date(START.getTime() + HOUR).toISOString(),
      },
    }));
    expect(await allWatches(h)).toHaveLength(1);
    const asked = counting.asked;

    expect(await pass(h, 61)).toEqual({ planned: 0, polled: 0, raised: 0 });
    const [watch] = await allWatches(h);
    expect(watch).toMatchObject({ endReason: "expired" });
    expect(watch?.endedAt?.getTime()).toBe(h.clock.now().getTime());
    expect(counting.asked).toBe(asked);
    expect(await allTimers(h)).toEqual([]);
    expect(h.messaging.bodies(phone)).toEqual([]);
    // An ended watch is not looked at again.
    expect(await pass(h, 15)).toEqual({ planned: 0, polled: 0, raised: 0 });
  });

  it("ends when she says so, and the model is told which watches she has", async () => {
    const { h, use, fake, counting } = await rig({ slots: [DANA] });
    const { phone } = await newCustomer(h);
    await use(phone, WATCH, watchLuna);
    const [made] = await allWatches(h);
    let known: unknown;

    const stopped = await use(phone, "Stop watching Luna", (request) => {
      known = whatTheModelKnows(request).her_watches;
      const [first] = known as { watch_id: string }[];
      return { name: "stop_watch", args: { watch_id: first?.watch_id } };
    });
    expect(known).toEqual([
      {
        watch_id: made?.id,
        place: "Luna Salon",
        from: "2026-11-14T05:00:00.000Z",
        to: "2026-11-15T05:00:00.000Z",
      },
    ]);
    expect(stopped).toEqual({ ok: true });
    const [watch] = await allWatches(h);
    expect(watch).toMatchObject({ endReason: "stopped" });
    expect(watch?.endedAt?.getTime()).toBe(h.clock.now().getTime());

    // It is not polled again, and stopping it twice is refused.
    fake.addSlot("luna-salon", PRIYA);
    const asked = counting.asked;
    expect(await pass(h, 15)).toEqual({ planned: 0, polled: 0, raised: 0 });
    expect(counting.asked).toBe(asked);
    expect(h.messaging.bodies(phone)).toEqual([]);
    const again = await use(phone, "Stop it again", () => ({
      name: "stop_watch",
      args: { watch_id: made?.id },
    }));
    expect(again).toEqual({ ok: false, error: "that is not one of her live watches" });
    const last = h.model.requests.at(-1);
    expect(last ? whatTheModelKnows(last).her_watches : undefined).toEqual([]);
  });

  it("sends nothing for a found time when she stopped the watch before the run", async () => {
    const { h, use, fake } = await rig({ slots: [DANA], queueMode: "manual" });
    const { phone, scope } = await newCustomer(h);
    await use(phone, WATCH, watchLuna);
    const [watch] = await allWatches(h);
    fake.addSlot("luna-salon", PRIYA);
    h.clock.advanceMinutes(15);
    expect(await h.metis.timerSweep.pollWatches()).toBe(1);
    expect(await h.metis.timerSweep.raise()).toBe(1);

    // Her text is handled first: the timer's job is held back until it has been.
    const held = h.metis.inlineQueue?.pending.splice(0) ?? [];
    expect(held).toHaveLength(1);
    const stopped = await use(phone, "Never mind, stop watching", () => ({
      name: "stop_watch",
      args: { watch_id: watch?.id },
    }));
    expect(stopped).toEqual({ ok: true });
    h.metis.inlineQueue?.pending.push(...held);
    await h.metis.inlineQueue?.drain();
    expect(h.messaging.bodies(phone)).toEqual([]);
    expect(await offersOf(scope)).toEqual([]);
    expect((await allTimers(h))[0]).toMatchObject({ outcome: "skipped: the watch has ended" });
  });

  it("tells her once, in fixed words, when the business is disconnected", async () => {
    const { h, use, counting, luna } = await rig({ slots: [DANA] });
    const { phone, scope } = await newCustomer(h);
    await use(phone, WATCH, watchLuna);
    const asked = { business: counting.asked, model: h.model.requests.length };

    await h.metis.directory.disconnect(luna);
    expect(await pass(h, 15)).toEqual({ planned: 0, polled: 0, raised: 1 });
    expect(h.messaging.bodies(phone)).toEqual([ENDED]);
    const [watch] = await allWatches(h);
    expect(watch).toMatchObject({ endReason: "disconnected" });
    expect(await allTimers(h)).toMatchObject([
      {
        kind: "watch_ended",
        customerId: scope.customerId,
        watchId: watch?.id,
        dedupeKey: `watch:${watch?.id}:ended`,
        outcome: "sent",
      },
    ]);
    expect(counting.asked).toBe(asked.business);
    expect(h.model.requests.length).toBe(asked.model);

    for (const minutes of [15, 120]) {
      expect(await pass(h, minutes)).toEqual({ planned: 0, polled: 0, raised: 0 });
    }
    expect(h.messaging.bodies(phone)).toEqual([ENDED]);
  });

  it("says nothing from a watch_ended timer for a watch that ended another way", async () => {
    const { h, use } = await rig({ slots: [DANA] });
    const { phone, scope } = await newCustomer(h);
    await use(phone, WATCH, watchLuna);
    const [watch] = await allWatches(h);
    await changeWatch(h, watch?.id ?? "", { endedAt: h.clock.now(), endReason: "stopped" });
    await systemRun(h.metis.db, (tx) =>
      tx.insert(timers).values({
        customerId: scope.customerId,
        kind: "watch_ended",
        dueAt: h.clock.now(),
        dedupeKey: "made-by-hand",
        watchId: watch?.id ?? "",
        createdAt: h.clock.now(),
      }),
    );
    expect((await h.metis.housekeeping()).timers.raised).toBe(1);
    expect(h.messaging.bodies(phone)).toEqual([]);
    expect((await allTimers(h))[0]?.outcome).toBe(
      "skipped: the watch did not end because the business was disconnected",
    );
  });
});

describe("the run role and watches", () => {
  it("cannot bring an ended watch back, and cannot write what a poll writes", async () => {
    const { h, use } = await rig({ slots: [DANA] });
    const { phone, scope } = await newCustomer(h);
    await use(phone, WATCH, watchLuna);
    const [watch] = await allWatches(h);
    const id = watch?.id ?? "";
    const set = (to: Partial<typeof watches.$inferInsert>) =>
      refusal(scope.run((tx) => tx.update(watches).set(to).where(eq(watches.id, id))));

    expect(await set({ snapshot: [] })).toContain("permission denied");
    expect(await set({ nextPollAt: h.clock.now() })).toContain("permission denied");
    expect(await set({ pollCount: 7 })).toContain("permission denied");
    expect(await set({ windowTo: new Date(START.getTime() + 30 * DAY) })).toContain(
      "permission denied",
    );

    // It may end its own watch, and the ending then stands.
    expect(await set({ endedAt: h.clock.now(), endReason: "stopped" })).toBe("nothing was refused");
    expect(await set({ endedAt: null, endReason: null })).toContain(
      "a watch that has ended stays ended",
    );
    expect(await set({ endReason: "booked" })).toContain("a watch that has ended stays ended");
    expect((await allWatches(h))[0]).toMatchObject({ endReason: "stopped", pollCount: 0 });
  });

  it("cannot see or stop another customer's watch, and her watch never texts anyone else", async () => {
    const { h, use, fake } = await rig({ slots: [DANA] });
    const mine = await newCustomer(h);
    const other = await newCustomer(h);
    await use(mine.phone, WATCH, watchLuna);
    const [watch] = await allWatches(h);

    expect(await other.scope.run((tx) => tx.select().from(watches))).toEqual([]);
    const ended = await other.scope.run((tx) =>
      tx
        .update(watches)
        .set({ endedAt: h.clock.now(), endReason: "stopped" })
        .where(eq(watches.id, watch?.id ?? ""))
        .returning({ id: watches.id }),
    );
    expect(ended).toEqual([]);
    let known: unknown;
    const stopped = await use(other.phone, "Stop that watch", (request) => {
      known = whatTheModelKnows(request).her_watches;
      return { name: "stop_watch", args: { watch_id: watch?.id } };
    });
    expect(known).toEqual([]);
    expect(stopped).toEqual({ ok: false, error: "that is not one of her live watches" });
    expect((await allWatches(h))[0]).toMatchObject({ endedAt: null });

    fake.addSlot("luna-salon", PRIYA);
    expect((await pass(h, 15)).raised).toBe(1);
    expect(h.messaging.bodies(mine.phone)).toEqual([found(`1. ${PRIYA_LINE}`)]);
    expect(h.messaging.bodies(other.phone)).toEqual([]);
    expect(await offersOf(other.scope)).toEqual([]);
    expect(await other.scope.run((tx) => tx.select().from(timers))).toEqual([]);
  });
});

describe("one list at a time", () => {
  it("fails the event while another options text of hers is unsent, and succeeds once that text has gone", async () => {
    const { h, use, fake, luna } = await rig({ slots: [DANA] });
    const { phone, scope } = await newCustomer(h);
    await use(phone, WATCH, watchLuna);
    // A list is written down for her and not yet sent.
    const now = h.clock.now();
    const earlier = await scope.run(async (tx) => {
      await lockCustomer(tx, scope.customerId);
      return writeOptionsList(tx, {
        outbox: h.metis.outbox,
        customerId: scope.customerId,
        conversationId: await ensureCustomerConversation(tx, scope.customerId),
        key: "a-list-written-by-a-test",
        now,
        entries: [
          {
            connectedBusinessId: luna,
            businessName: "Luna Salon",
            businessAlsoCalled: "Luna",
            timezone: "America/New_York",
            slot: {
              serviceId: "haircut",
              serviceName: "Haircut",
              staffId: "dana",
              staffName: "Dana",
              startsAt: SAT_11,
              endsAt: new Date(SAT_11.getTime() + 45 * MINUTE),
              priceCents: 6500,
              terms: { depositCents: 0, cancellationFeeCents: 0 },
            },
          },
        ],
        text: (lines) => ["An earlier list:", ...lines].join("\n"),
        reason: "written by a test",
      });
    });
    if (earlier === "another_list_on_its_way") {
      throw new Error("the earlier list could not be written");
    }

    fake.addSlot("luna-salon", PRIYA);
    h.clock.advanceMinutes(15);
    expect(await h.metis.timerSweep.run()).toEqual({ planned: 0, polled: 1, raised: 1 });
    const [event] = await timerEvents(h);
    expect(event?.status).toBe("failed");
    expect(h.metis.inlineQueue?.failures).toHaveLength(1);
    expect(h.messaging.bodies(phone)).toEqual([]);
    expect((await offersOf(scope)).map((offer) => offer.staffId)).toEqual(["dana"]);
    expect((await allTimers(h))[0]).toMatchObject({ outcome: null, handledAt: null });

    // The earlier text goes out, and the event is tried again.
    expect((await h.metis.outbox.dispatch(scope, earlier.action.id)).status).toBe("sent");
    expect((await h.metis.runner.processEvent(event?.id ?? "")).status).toBe("done");
    expect(h.messaging.bodies(phone)).toEqual([
      `An earlier list:\n1. ${DANA_LINE}`,
      found(`2. ${PRIYA_LINE}`),
    ]);
    expect((await allTimers(h))[0]).toMatchObject({ outcome: "sent" });
  });
});

describe("a poll that cannot be compared", () => {
  it("changes nothing when the business cannot be reached, and the next poll works", async () => {
    const { h, use, fake } = await rig({ slots: [DANA] });
    const { phone } = await newCustomer(h);
    await use(phone, WATCH, watchLuna);
    fake.addSlot("luna-salon", PRIYA);

    fake.readMode = "fail";
    expect(await pass(h, 15)).toEqual({ planned: 0, polled: 1, raised: 0 });
    const [failed] = await allWatches(h);
    expect(failed).toMatchObject({
      snapshot: [slotKey(DANA)],
      pollCount: 1,
      lastPolledAt: null,
      lastFoundAt: null,
      endedAt: null,
    });
    expect(failed?.nextPollAt.getTime()).toBe(h.clock.now().getTime() + 15 * MINUTE);
    expect(await allTimers(h)).toEqual([]);
    expect(h.messaging.bodies(phone)).toEqual([]);

    fake.readMode = "ok";
    expect(await pass(h, 15)).toEqual({ planned: 0, polled: 1, raised: 1 });
    expect(h.messaging.bodies(phone)).toEqual([found(`1. ${PRIYA_LINE}`)]);
  });

  it("changes nothing when the answer is as many times as the desk ever returns", async () => {
    const { h, use, fake } = await rig({ slots: [DANA] });
    const { phone } = await newCustomer(h);
    await use(phone, WATCH, watchLuna);
    for (let i = 1; i <= FULL_ANSWER; i += 1) {
      fake.addSlot("luna-salon", { ...JO, startsAt: new Date(SAT_11.getTime() + i * 5 * MINUTE) });
    }

    expect(await pass(h, 15)).toEqual({ planned: 0, polled: 1, raised: 0 });
    expect((await allWatches(h))[0]).toMatchObject({
      snapshot: [slotKey(DANA)],
      pollCount: 1,
      lastPolledAt: null,
    });
    expect(await allTimers(h)).toEqual([]);
    expect(h.messaging.bodies(phone)).toEqual([]);
  });
});

describe("rule 10 for a watch's list", () => {
  it("carries the numbers on, retires the older list only once it is recorded as sent, and books only on her own answer", async () => {
    const { h, use, fake } = await rig({ slots: [DANA] });
    const { phone, scope } = await newCustomer(h);
    await setCard(scope, { name: "Maya" });
    await use(phone, "Can you get me a haircut on Saturday?", lookForHaircuts);
    expect(h.messaging.bodies(phone)).toEqual([
      ["Here is what I found open:", `1. ${DANA_LINE}`, "Reply with a number to book one."].join(
        "\n",
      ),
    ]);
    await use(phone, WATCH, watchLuna);

    // A time opens, and the text that shows it cannot be confirmed.
    fake.addSlot("luna-salon", PRIYA);
    h.messaging.mode = "unknown";
    expect((await pass(h, 15)).raised).toBe(1);
    h.messaging.mode = "ok";
    expect((await allTimers(h))[0]).toMatchObject({ outcome: "not confirmed" });
    const unconfirmed = await offersOf(scope);
    expect(unconfirmed).toMatchObject([
      // The list she did get still stands.
      { optionNumber: 1, staffId: "dana", retiredAt: null },
      // The numbers carried on, and this one cannot be booked: it was never shown.
      { optionNumber: 2, staffId: "priya", shownSeq: null },
    ]);
    expect(unconfirmed[0]?.shownSeq).not.toBeNull();

    // Another time opens, and this text arrives.
    fake.addSlot("luna-salon", JO);
    const texts = h.messaging.bodies(phone).length;
    expect((await pass(h, 120)).raised).toBe(1);
    expect(h.messaging.bodies(phone).slice(texts)).toContain(found(`3. ${JO_LINE}`));
    const shown = await offersOf(scope);
    expect(shown.map((offer) => offer.retiredAt !== null)).toEqual([true, true, false]);
    expect(shown[2]).toMatchObject({ optionNumber: 3, staffId: "jo" });
    expect(shown[2]?.shownSeq).not.toBeNull();

    // Nothing was booked by any of that. Her own answer books it, through book_offer.
    expect(fake.bookings).toEqual([]);
    expect(await scope.run((tx) => tx.select().from(appointments))).toEqual([]);
    let offered: unknown[] = [];
    const booked = await use(phone, "3", (request) => {
      offered = shownOffers(request);
      return pick(3)(request);
    });
    // Only the newest list is on offer to the model.
    expect(offered).toMatchObject([{ option: 3, person: "Jo", offer_id: shown[2]?.id }]);
    expect(booked).toMatchObject({ ok: true });
    expect(h.messaging.bodies(phone).at(-1)).toBe(
      "Booked. Sat, Nov 14 at 4:00 PM with Jo at Luna Salon. Haircut, $65.",
    );
    expect(fake.bookings.map((booking) => booking.request.staffId)).toEqual(["jo"]);
  });
});

describe("the small decisions of a watch", () => {
  const at = (iso: string) => ({ serviceId: "haircut", staffId: "dana", startsAt: new Date(iso) });

  it("names a time by its service, person and start", () => {
    const key = slotKey(at("2026-11-14T16:00:00.000Z"));
    expect(key).toBe("haircut\u001fdana\u001f2026-11-14T16:00:00.000Z");
    expect(keyStart(key)?.toISOString()).toBe("2026-11-14T16:00:00.000Z");
    expect(keyService(key)).toBe("haircut");
    // The same instant written with another offset is the same key.
    expect(slotKey(at("2026-11-14T11:00:00-05:00"))).toBe(key);
    expect(slotKey({ ...at("2026-11-14T16:00:00.000Z"), staffId: "priya" })).not.toBe(key);
    expect(slotKey({ ...at("2026-11-14T16:00:00.000Z"), serviceId: "color" })).not.toBe(key);
  });

  it("reads no start from a key that is not one", () => {
    for (const key of [
      "",
      "haircut",
      "haircut\u001fdana",
      "haircut\u001fdana\u001fnot a time",
      "haircut\u001fdana\u001f2026-11-14",
      "haircut\u001fdana\u001f2026-11-14T16:00:00.000Z\u001fmore",
      "haircut|dana|2026-11-14T16:00:00.000Z",
    ]) {
      expect(keyStart(key), key).toBeUndefined();
      expect(keyService(key), key).toBeUndefined();
    }
  });

  it("counts a time as bookable only when it needs no deposit", () => {
    expect(bookable({ terms: { depositCents: 0, cancellationFeeCents: 2500 } })).toBe(true);
    expect(bookable({ terms: { depositCents: 1, cancellationFeeCents: 0 } })).toBe(false);
  });

  it("finds the keys that are new, earliest first", () => {
    const eleven = slotKey(at("2026-11-14T16:00:00.000Z"));
    const noon = slotKey(at("2026-11-14T17:00:00.000Z"));
    const one = slotKey(at("2026-11-14T18:00:00.000Z"));
    expect(newKeys([one, eleven, noon], [noon])).toEqual([eleven, one]);
    expect(newKeys([eleven, noon], [eleven, noon, one])).toEqual([]);
    expect(newKeys([], [eleven])).toEqual([]);
    // A time that went and came back between two polls is not new to the snapshot that
    // still holds it, and one listed twice is new once.
    expect(newKeys([noon, noon], [])).toEqual([noon]);
    // Two people at one start come out in a fixed order.
    const priya = slotKey({ ...at("2026-11-14T16:00:00.000Z"), staffId: "priya" });
    expect(newKeys([priya, eleven], [])).toEqual([eleven, priya]);
    expect(newKeys(["not a key", eleven], [])).toEqual([eleven]);
  });

  it("writes the two texts in fixed words", () => {
    expect(watchFoundText("Luna Salon")(["1. a"], true)).toBe(
      "A time has opened at Luna Salon:\n1. a\nReply with a number to book one.",
    );
    expect(watchFoundText("Luna Salon")(["1. a", "2. b"], true)).toBe(
      "Times have opened at Luna Salon:\n1. a\n2. b\nReply with a number to book one.",
    );
    expect(watchEndedText("Luna Salon")).toBe(ENDED);
  });
});

describe("what a second model's review of watches found", () => {
  const during = (to: string, from = FROM, service = "haircut"): StepCall => ({
    name: "watch_open_times",
    args: { place: "Luna", service, from, to },
  });
  const SUNDAY_END = "2026-11-16T00:00:00-05:00";
  const TOO_MANY = { ok: false, error: "this run has already set up watches enough. Stop here." };

  it("makes a second watch for another stretch of time, and reports a time that opens in it", async () => {
    const { h, use, fake } = await rig({ slots: [DANA] });
    const { phone } = await newCustomer(h);
    await use(phone, WATCH, watchLuna);

    const sunday = await use(phone, "And on Sunday too", () => during(SUNDAY_END, TO));
    expect(sunday).toMatchObject({
      ok: true,
      status: "watching",
      until: "2026-11-16T05:00:00.000Z",
    });
    expect(await allWatches(h)).toHaveLength(2);

    fake.addSlot("luna-salon", { ...PRIYA, startsAt: new Date(SAT_11.getTime() + DAY) });
    expect((await pass(h, 15)).raised).toBe(1);
    expect(h.messaging.bodies(phone)).toEqual([
      found("1. Luna Salon: Sun, Nov 15 at 11:00 AM with Priya. Haircut, $65."),
    ]);
  });

  it("reports the new times that did not fit in one text at the watch's next poll, and none twice", async () => {
    const { h, use, fake } = await rig({ slots: [DANA] });
    const { phone } = await newCustomer(h);
    await use(phone, WATCH, watchLuna);
    for (const hour of [5, 4, 3, 2, 1]) {
      fake.addSlot("luna-salon", { ...JO, startsAt: new Date(SAT_11.getTime() + hour * HOUR) });
    }
    const line = (option: number, time: string) =>
      `${option}. Luna Salon: Sat, Nov 14 at ${time} with Jo. Haircut, $65.`;

    expect(await pass(h, 15)).toEqual({ planned: 0, polled: 1, raised: 1 });
    expect(h.messaging.bodies(phone)).toEqual([
      found(line(1, "12:00 PM"), line(2, "1:00 PM"), line(3, "2:00 PM")),
    ]);
    // The other two are still new to the watch once it has rested.
    expect(await pass(h, 120)).toEqual({ planned: 0, polled: 1, raised: 1 });
    expect(h.messaging.bodies(phone).slice(1)).toEqual([
      found(line(4, "3:00 PM"), line(5, "4:00 PM")),
    ]);
    expect(await pass(h, 120)).toEqual({ planned: 0, polled: 1, raised: 0 });
    expect(h.messaging.bodies(phone)).toHaveLength(2);
  });

  it("tells her once about a time that two of her watches both found", async () => {
    const { h, use, fake } = await rig({
      services: [
        { serviceId: "haircut", name: "Haircut", durationMinutes: 45, priceCents: 6500 },
        { serviceId: "deluxe", name: "Deluxe Haircut", durationMinutes: 60, priceCents: 9500 },
      ],
    });
    const { phone, scope } = await newCustomer(h);
    // "haircut" takes both services. The second watch is for a longer stretch.
    expect(await use(phone, WATCH, watchLuna)).toMatchObject({ ok: true, status: "watching" });
    expect(
      await use(phone, "And a deluxe one, all weekend", () =>
        during(SUNDAY_END, FROM, "deluxe haircut"),
      ),
    ).toMatchObject({ ok: true, status: "watching" });
    expect((await allWatches(h)).map((watch) => watch.serviceIds)).toEqual([
      ["haircut", "deluxe"],
      ["deluxe"],
    ]);

    fake.addSlot("luna-salon", { ...PRIYA, serviceId: "deluxe" });
    expect(await pass(h, 15)).toEqual({ planned: 0, polled: 2, raised: 2 });
    expect(h.messaging.bodies(phone)).toEqual([
      found("1. Luna Salon: Sat, Nov 14 at 2:30 PM with Priya. Deluxe Haircut, $95."),
    ]);
    expect(await offersOf(scope)).toHaveLength(1);
    expect((await allTimers(h)).map((timer) => timer.outcome).sort()).toEqual([
      "sent",
      "skipped: she already has these times",
    ]);
  });

  it("sends nothing for a found time when she booked there before the run, and ends the watch", async () => {
    const { h, use, fake } = await rig({ slots: [DANA], queueMode: "manual" });
    const { phone, scope } = await newCustomer(h);
    await setCard(scope, { name: "Maya" });
    await use(phone, WATCH, watchLuna);
    await use(phone, "Can you get me a haircut on Saturday?", lookForHaircuts);
    fake.addSlot("luna-salon", PRIYA);
    h.clock.advanceMinutes(15);
    expect(await h.metis.timerSweep.pollWatches()).toBe(1);
    expect(await h.metis.timerSweep.raise()).toBe(1);

    // Her answer is handled first: the timer's job is held back until it has been.
    const held = h.metis.inlineQueue?.pending.splice(0) ?? [];
    expect(held).toHaveLength(1);
    expect(await use(phone, "1", pick(1))).toMatchObject({ ok: true });
    expect(fake.bookings.map((booking) => booking.request.staffId)).toEqual(["dana"]);
    const texts = h.messaging.bodies(phone).length;
    h.metis.inlineQueue?.pending.push(...held);
    await h.metis.inlineQueue?.drain();

    expect(h.messaging.bodies(phone)).toHaveLength(texts);
    expect(h.messaging.bodies(phone).join("\n")).not.toContain("Priya");
    expect((await allTimers(h)).find((timer) => timer.kind === "watch_found")).toMatchObject({
      outcome: "skipped: she has booked there",
    });
    const [watch] = await allWatches(h);
    expect(watch).toMatchObject({ endReason: "booked" });
    expect(watch?.endedAt?.getTime()).toBe(h.clock.now().getTime());
  });

  it("lets one run set up two watches at most, and asks a business nothing about a watch she already has", async () => {
    const { h, use, counting } = await rig({ slots: [DANA] });
    const { phone } = await newCustomer(h);
    const ends = [TO, SUNDAY_END, "2026-11-17T00:00:00-05:00", "2026-11-18T00:00:00-05:00"];

    await use(phone, "Watch Luna every day through Tuesday", () => ends.map((to) => during(to)));
    const last = h.model.requests.at(-1);
    const told = last ? toolOutputs(last) : [];
    expect(told).toMatchObject([
      { ok: true, status: "watching" },
      { ok: true, status: "watching" },
      TOO_MANY,
      TOO_MANY,
    ]);
    expect(counting.listed).toBe(2);
    expect(counting.asked).toBe(2);
    expect(await allWatches(h)).toHaveLength(2);

    // Asked in a later run for a watch she has: its open times are not read again.
    const again = await use(phone, "You are watching Saturday, yes?", watchLuna);
    expect(again).toMatchObject({ ok: true, status: "already_watching" });
    // The business was not asked, so nothing is said about what is open now.
    expect(again).not.toHaveProperty("open_now");
    expect(counting.asked).toBe(2);
    expect(await allWatches(h)).toHaveLength(2);
  });

  it("sends nothing when the time passes while the business is asked again", async () => {
    const { h, use, fake, counting } = await rig({ queueMode: "manual" });
    const { phone, scope } = await newCustomer(h);
    await use(phone, "Watch Luna for the next hour", () =>
      during(new Date(START.getTime() + HOUR).toISOString(), START.toISOString()),
    );
    // It will start two seconds after the poll that finds it.
    fake.addSlot("luna-salon", {
      ...PRIYA,
      startsAt: new Date(h.clock.now().getTime() + 15 * MINUTE + 2000),
    });
    h.clock.advanceMinutes(15);
    expect(await h.metis.timerSweep.pollWatches()).toBe(1);
    expect(await h.metis.timerSweep.raise()).toBe(1);

    // The calendar takes three seconds to answer.
    counting.whileAsked = () => h.clock.advanceMinutes(3 / 60);
    await h.metis.inlineQueue?.drain();
    expect(h.messaging.bodies(phone)).toEqual([]);
    expect(await offersOf(scope)).toEqual([]);
    expect((await allTimers(h))[0]).toMatchObject({ outcome: "skipped: the times had gone" });
  });

  it("shows one line for two times that would read the same in every word", async () => {
    const { h, use, fake } = await rig({
      services: [
        { serviceId: "haircut", name: "Haircut", durationMinutes: 45, priceCents: 6500 },
        { serviceId: "haircut-b", name: "Haircut", durationMinutes: 45, priceCents: 6500 },
      ],
    });
    const { phone, scope } = await newCustomer(h);
    await use(phone, WATCH, watchLuna);
    expect((await allWatches(h))[0]?.serviceIds).toEqual(["haircut", "haircut-b"]);

    fake.addSlot("luna-salon", PRIYA);
    fake.addSlot("luna-salon", { ...PRIYA, serviceId: "haircut-b" });
    expect((await pass(h, 15)).raised).toBe(1);
    expect(h.messaging.bodies(phone)).toEqual([found(`1. ${PRIYA_LINE}`)]);
    expect(await offersOf(scope)).toMatchObject([{ serviceId: "haircut", staffId: "priya" }]);
  });
});

describe("what the last check of the watch fixes found", () => {
  it("does not take a wider watch asked for in the same run for the narrower one it has just made", async () => {
    const { h, use, fake } = await rig({ slots: [] });
    const { phone } = await newCustomer(h);
    const AFTERNOON = "2026-11-14T12:00:00-05:00";
    await use(phone, "Watch Saturday afternoon. No, all of Saturday", () => [
      {
        name: "watch_open_times",
        args: { place: "Luna", service: "haircut", from: AFTERNOON, to: TO },
      },
      { name: "watch_open_times", args: { place: "Luna", service: "haircut", from: FROM, to: TO } },
    ]);
    const made = await allWatches(h);
    expect(made.map((watch) => watch.windowFrom.toISOString())).toEqual([
      "2026-11-14T17:00:00.000Z",
      "2026-11-14T05:00:00.000Z",
    ]);

    // A morning time opens. Only the whole-day watch covers it.
    fake.addSlot("luna-salon", DANA);
    expect((await pass(h, 15)).raised).toBe(1);
    expect(h.messaging.bodies(phone)).toEqual([found(`1. ${DANA_LINE}`)]);
  });

  it("tells her a time again when the text that showed it was reported as not delivered", async () => {
    const { h, use, fake } = await rig({ slots: [] });
    const { phone } = await newCustomer(h);
    await use(phone, WATCH, watchLuna);
    fake.addSlot("luna-salon", DANA);
    expect((await pass(h, 15)).raised).toBe(1);
    expect(h.messaging.bodies(phone)).toEqual([found(`1. ${DANA_LINE}`)]);
    // The provider took that text and then reports that it never reached her.
    const first = h.messaging.sent.at(-1);
    expect(await h.metis.outbox.markUndelivered(h.messaging.name, first?.providerRef ?? "")).toBe(
      true,
    );

    // The time goes and comes back, so it is new to the watch again after its rest.
    fake.removeSlot("luna-salon", DANA.startsAt, DANA.staffId);
    expect((await pass(h, 121)).raised).toBe(0);
    fake.addSlot("luna-salon", DANA);
    expect((await pass(h, 15)).raised).toBe(1);
    // The offer on the undelivered list is not one she is holding, so she is told.
    expect(h.messaging.bodies(phone)).toEqual([found(`1. ${DANA_LINE}`), found(`2. ${DANA_LINE}`)]);
  });
});
