// The timer mechanism and the limits on texting her unasked, against docs/timers.md:
// one timer, one event, one text; quiet hours; the daily cap; and no model run.

import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ScriptedModel } from "../src/agent/models/scripted.js";
import { toolsFor } from "../src/agent/tools.js";
import { createTirwen } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { ManualClock } from "../src/core/clock.js";
import type { Database } from "../src/db/client.js";
import {
  appointments,
  customerIdentities,
  customers,
  events,
  timers,
  upkeepItems,
  watches,
} from "../src/db/schema.js";
import { customerScope, systemRun } from "../src/db/scope.js";
import { TimerHandlers } from "../src/timers/handlers.js";
import { DEFAULT_TIMER_SETTINGS, isQuiet, mustWait } from "../src/timers/settings.js";
import { EVENT_RECEIVED } from "../src/workflows/inngest.js";
import { freshDatabase, harness, newPhone, refusal } from "./helpers.js";
import {
  addAppointment,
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
/** Monday at 11:00 AM in New York. Its reminder is due on Sunday at 11:00 AM. */
const MONDAY_11 = new Date("2026-11-16T16:00:00.000Z");
const REMINDER_DUE = new Date(MONDAY_11.getTime() - DAY);
const REMINDER = "Reminder: Haircut with Dana at Luna Salon, Mon, Nov 16 at 11:00 AM.";

let database: Database;
beforeEach(async () => {
  database = await freshDatabase();
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await database.close();
});

const eventOfTimer = async (h: ReturnType<typeof harness>, timerId: string) => {
  const [row] = await systemRun(h.tirwen.db, (tx) =>
    tx
      .select()
      .from(events)
      .where(eq(events.dedupeKey, `timer.fired:schedule:${timerId}`)),
  );
  return row;
};

describe("one timer, one event, one text", () => {
  it("turns a due timer into exactly one event and one text, however often it is raised", async () => {
    const h = harness(database);
    const { phone, scope } = await newCustomer(h);
    await addAppointment(h, scope, { startsAt: MONDAY_11 });
    expect(await h.tirwen.timerSweep.plan()).toBe(1);

    // Not due yet: nothing is handed over.
    expect(await h.tirwen.timerSweep.raise()).toBe(0);
    expect(await timerEvents(h)).toEqual([]);

    advanceTo(h, REMINDER_DUE);
    expect(await h.tirwen.timerSweep.raise()).toBe(1);
    expect(await h.tirwen.timerSweep.raise()).toBe(0);
    expect(await timerEvents(h)).toHaveLength(1);
    expect(h.messaging.bodies(phone)).toEqual([REMINDER]);
    const [timer] = await allTimers(h);
    expect(timer?.raisedAt?.getTime()).toBe(REMINDER_DUE.getTime());
    expect(timer).toMatchObject({ outcome: "sent" });
    expect(timer?.handledAt).not.toBeNull();
  });

  it("gives one event and one text when housekeeping runs twice", async () => {
    const h = harness(database);
    const { phone, scope } = await newCustomer(h);
    await addUpkeep(scope, { label: "manicure", nextDueAt: h.clock.now() });

    const first = await h.tirwen.housekeeping();
    expect(first.timers).toEqual({ planned: 1, polled: 0, raised: 1 });
    const second = await h.tirwen.housekeeping();
    expect(second.timers).toEqual({ planned: 0, polled: 0, raised: 0 });
    h.clock.advanceMinutes(10);
    await h.tirwen.housekeeping();

    expect(await timerEvents(h)).toHaveLength(1);
    expect(h.messaging.bodies(phone)).toEqual([nudge("manicure")]);
    expect(h.tirwen.inlineQueue?.failures).toEqual([]);
  });

  it("drops the second hand-over after a crash between the hand-over and the mark", async () => {
    const h = harness(database);
    const { phone, scope } = await newCustomer(h);
    await addAppointment(h, scope, { startsAt: MONDAY_11 });
    await h.tirwen.timerSweep.plan();
    advanceTo(h, REMINDER_DUE);
    const [timer] = await allTimers(h);

    // The event was handed over, exactly as raise does it, and the process died before
    // the timer was marked.
    const handed = await h.tirwen.router.ingest({
      type: "timer.fired",
      source: "schedule",
      externalId: timer?.id ?? "",
      customerId: scope.customerId,
      kind: "appointment_reminder",
      data: { timerId: timer?.id },
    });
    expect(handed.status).toBe("accepted");
    expect((await allTimers(h))[0]?.raisedAt).toBeNull();
    expect(h.messaging.bodies(phone)).toEqual([REMINDER]);

    expect(await h.tirwen.timerSweep.raise()).toBe(1);
    expect((await allTimers(h))[0]?.raisedAt).not.toBeNull();
    expect(await timerEvents(h)).toHaveLength(1);
    expect(h.messaging.bodies(phone)).toEqual([REMINDER]);
    expect(await h.tirwen.timerSweep.raise()).toBe(0);
  });

  it("still sends the text after a crash between storing the event and queueing it", async () => {
    const h = harness(database, { queueMode: "manual" });
    const { phone, scope } = await newCustomer(h);
    await addUpkeep(scope, { label: "manicure", nextDueAt: h.clock.now() });
    const queue = h.tirwen.inlineQueue;
    if (!queue) {
      throw new Error("this test needs the in-process queue");
    }

    await h.tirwen.timerSweep.plan();
    expect(await h.tirwen.timerSweep.raise()).toBe(1);
    expect(queue.pending).toHaveLength(1);
    // The job never reached the queue: the event is stored and nothing will run it.
    queue.pending.splice(0);
    await queue.drain();
    expect(h.messaging.bodies(phone)).toEqual([]);

    h.clock.advanceMinutes(6);
    const swept = await h.tirwen.housekeeping();
    expect(swept.requeued).toBe(1);
    expect(swept.timers.raised).toBe(0);
    await queue.drain();
    expect(h.messaging.bodies(phone)).toEqual([nudge("manicure")]);
    expect(await timerEvents(h)).toHaveLength(1);
  });

  it("sends one text when the run dies mid-fire and is run again, and none when a finished event is run again", async () => {
    const h = harness(database);
    const { phone, scope } = await newCustomer(h);
    await addAppointment(h, scope, { startsAt: MONDAY_11 });
    await h.tirwen.timerSweep.plan();
    advanceTo(h, REMINDER_DUE);
    const [timer] = await allTimers(h);

    // The run dies after the text was written down and before it was sent.
    vi.spyOn(h.tirwen.outbox, "dispatch").mockRejectedValueOnce(new Error("the process died"));
    expect(await h.tirwen.timerSweep.raise()).toBe(1);
    const event = await eventOfTimer(h, timer?.id ?? "");
    expect(event?.status).toBe("failed");
    expect(h.tirwen.inlineQueue?.failures).toHaveLength(1);
    expect(h.messaging.bodies(phone)).toEqual([]);
    expect((await allTimers(h))[0]?.handledAt).toBeNull();

    const again = await h.tirwen.runner.processEvent(event?.id ?? "");
    expect(again).toMatchObject({ status: "done", steps: 0, replied: true });
    expect(h.messaging.bodies(phone)).toEqual([REMINDER]);
    expect((await allTimers(h))[0]).toMatchObject({ outcome: "sent" });

    // A finished event is not claimed again.
    expect((await h.tirwen.runner.processEvent(event?.id ?? "")).status).toBe("skipped");
    // And if it were, as after a crash between the outcome and the event's own mark, the
    // stored outcome is all it finds.
    await systemRun(h.tirwen.db, (tx) =>
      tx
        .update(events)
        .set({ status: "received" })
        .where(eq(events.id, event?.id ?? "")),
    );
    expect((await h.tirwen.runner.processEvent(event?.id ?? "")).status).toBe("done");
    expect(h.messaging.bodies(phone)).toEqual([REMINDER]);
    expect(h.messaging.attempts).toBe(1);
  });

  it("goes on with the other timers when one hand-over throws, and hands that one over at the next pass", async () => {
    const h = harness(database);
    const first = await newCustomer(h);
    const second = await newCustomer(h);
    await addUpkeep(first.scope, { label: "manicure", nextDueAt: h.clock.now() });
    await addUpkeep(second.scope, { label: "brow wax", nextDueAt: h.clock.now() });
    await h.tirwen.timerSweep.plan();

    vi.spyOn(h.tirwen.router, "ingest").mockRejectedValueOnce(new Error("the database was away"));
    expect(await h.tirwen.timerSweep.raise()).toBe(1);
    expect((await allTimers(h)).filter((timer) => timer.raisedAt === null)).toHaveLength(1);
    expect(h.messaging.sent).toHaveLength(1);

    expect(await h.tirwen.timerSweep.raise()).toBe(1);
    expect(h.messaging.bodies(first.phone)).toEqual([nudge("manicure")]);
    expect(h.messaging.bodies(second.phone)).toEqual([nudge("brow wax")]);
  });
});

describe("quiet hours", () => {
  it("does not raise a timer due at 2 a.m. on her clock, and raises it at 8 a.m.", async () => {
    const h = harness(database);
    const { phone, scope } = await newCustomer(h);
    // 07:00 UTC on Saturday is 2:00 a.m. in New York.
    const dueAt = new Date("2026-11-14T07:00:00.000Z");
    await addUpkeep(scope, { label: "manicure", nextDueAt: dueAt });

    advanceTo(h, dueAt);
    expect((await h.tirwen.housekeeping()).timers).toEqual({ planned: 1, polled: 0, raised: 0 });
    advanceTo(h, "2026-11-14T12:59:00.000Z");
    expect((await h.tirwen.housekeeping()).timers.raised).toBe(0);
    expect(h.messaging.bodies(phone)).toEqual([]);
    expect((await allTimers(h))[0]?.raisedAt).toBeNull();

    advanceTo(h, "2026-11-14T13:00:00.000Z");
    expect((await h.tirwen.housekeeping()).timers.raised).toBe(1);
    expect(h.messaging.bodies(phone)).toEqual([nudge("manicure")]);
  });

  it("holds an appointment reminder in quiet hours too", async () => {
    const h = harness(database);
    const { phone, scope } = await newCustomer(h);
    // An appointment at 6:00 a.m. New York time on Monday: its reminder is due at 6:00 a.m.
    const startsAt = new Date("2026-11-16T11:00:00.000Z");
    await addAppointment(h, scope, { startsAt });
    await h.tirwen.timerSweep.plan();

    advanceTo(h, new Date(startsAt.getTime() - DAY));
    expect(await h.tirwen.timerSweep.raise()).toBe(0);
    advanceTo(h, "2026-11-15T13:00:00.000Z");
    expect(await h.tirwen.timerSweep.raise()).toBe(1);
    expect(h.messaging.bodies(phone)).toEqual([
      "Reminder: Haircut with Dana at Luna Salon, Mon, Nov 16 at 6:00 AM.",
    ]);
  });

  it("reads each customer's own clock, and New York's when hers cannot be read", async () => {
    const h = harness(database);
    const east = await newCustomer(h);
    const west = await newCustomer(h);
    const unreadable = await newCustomer(h);
    const setZone = (customerId: string, timezone: string) =>
      systemRun(h.tirwen.db, (tx) =>
        tx.update(customers).set({ timezone }).where(eq(customers.id, customerId)),
      );
    await setZone(west.scope.customerId, "America/Los_Angeles");
    await setZone(unreadable.scope.customerId, "Not/A_Zone");
    const dueAt = new Date("2026-11-14T07:00:00.000Z");
    for (const { scope } of [east, west, unreadable]) {
      await addUpkeep(scope, { label: "manicure", nextDueAt: dueAt });
    }

    // 8:00 a.m. in New York is 5:00 a.m. in Los Angeles.
    advanceTo(h, "2026-11-14T13:00:00.000Z");
    expect((await h.tirwen.housekeeping()).timers).toEqual({ planned: 3, polled: 0, raised: 2 });
    expect(h.messaging.bodies(east.phone)).toEqual([nudge("manicure")]);
    expect(h.messaging.bodies(unreadable.phone)).toEqual([nudge("manicure")]);
    expect(h.messaging.bodies(west.phone)).toEqual([]);

    advanceTo(h, "2026-11-14T15:59:00.000Z");
    expect((await h.tirwen.housekeeping()).timers.raised).toBe(0);
    advanceTo(h, "2026-11-14T16:00:00.000Z");
    expect((await h.tirwen.housekeeping()).timers.raised).toBe(1);
    expect(h.messaging.bodies(west.phone)).toEqual([nudge("manicure")]);
  });

  it("is quiet from the start hour up to the end hour, over midnight or not", () => {
    // New York is five hours behind UTC in November.
    const at = (hour: number) => new Date(Date.UTC(2026, 10, 13, hour + 5));
    const zone = "America/New_York";
    expect(isQuiet(at(21), zone, DEFAULT_TIMER_SETTINGS)).toBe(true);
    expect(isQuiet(at(7), zone, DEFAULT_TIMER_SETTINGS)).toBe(true);
    expect(isQuiet(at(8), zone, DEFAULT_TIMER_SETTINGS)).toBe(false);
    expect(isQuiet(at(20), zone, DEFAULT_TIMER_SETTINGS)).toBe(false);

    const none = { ...DEFAULT_TIMER_SETTINGS, quietStartHour: 9, quietEndHour: 9 };
    for (const hour of [0, 9, 21]) {
      expect(isQuiet(at(hour), zone, none)).toBe(false);
    }

    const night = { ...DEFAULT_TIMER_SETTINGS, quietStartHour: 1, quietEndHour: 5 };
    expect(isQuiet(at(0), zone, night)).toBe(false);
    expect(isQuiet(at(1), zone, night)).toBe(true);
    expect(isQuiet(at(4), zone, night)).toBe(true);
    expect(isQuiet(at(5), zone, night)).toBe(false);
    expect(isQuiet(at(22), zone, night)).toBe(false);

    // A timezone that cannot be read is read as New York.
    expect(isQuiet(at(21), "Not/A_Zone", DEFAULT_TIMER_SETTINGS)).toBe(true);
    expect(isQuiet(at(8), "Not/A_Zone", DEFAULT_TIMER_SETTINGS)).toBe(false);
  });
});

describe("the daily cap", () => {
  const LABELS = ["manicure", "brow wax", "facial", "massage"];

  it("sends three of four nudges that are due at once, and the fourth once a day has passed", async () => {
    const h = harness(database);
    const { phone, scope } = await newCustomer(h);
    for (const label of LABELS) {
      await addUpkeep(scope, { label, nextDueAt: h.clock.now() });
    }

    expect((await h.tirwen.housekeeping()).timers).toEqual({ planned: 4, polled: 0, raised: 3 });
    const firstThree = h.messaging.bodies(phone);
    expect(firstThree).toHaveLength(3);
    expect(new Set(firstThree).size).toBe(3);
    for (const body of firstThree) {
      expect(LABELS.map(nudge)).toContain(body);
    }

    expect((await h.tirwen.housekeeping()).timers.raised).toBe(0);
    advanceTo(h, new Date(START.getTime() + DAY - MINUTE));
    expect((await h.tirwen.housekeeping()).timers.raised).toBe(0);
    expect(h.messaging.bodies(phone)).toHaveLength(3);

    advanceTo(h, new Date(START.getTime() + DAY));
    expect((await h.tirwen.housekeeping()).timers.raised).toBe(1);
    expect(h.messaging.bodies(phone).sort()).toEqual(LABELS.map(nudge).sort());
  });

  it("sends an appointment reminder even at the cap, and counts it", async () => {
    const h = harness(database);
    const { phone, scope } = await newCustomer(h);
    for (const label of LABELS.slice(0, 3)) {
      await addUpkeep(scope, { label, nextDueAt: h.clock.now() });
    }
    // An appointment whose reminder comes due an hour from now.
    const startsAt = new Date(START.getTime() + DAY + HOUR);
    await addAppointment(h, scope, { startsAt });
    expect((await h.tirwen.housekeeping()).timers).toEqual({ planned: 4, polled: 0, raised: 3 });
    expect(h.messaging.bodies(phone)).toHaveLength(3);

    // At the cap, the reminder still goes, and a nudge that comes due does not.
    advanceTo(h, new Date(START.getTime() + HOUR));
    await addUpkeep(scope, { label: "massage", nextDueAt: h.clock.now() });
    expect((await h.tirwen.housekeeping()).timers).toEqual({ planned: 1, polled: 0, raised: 1 });
    expect(h.messaging.bodies(phone).at(-1)).toBe(
      "Reminder: Haircut with Dana at Luna Salon, Sat, Nov 14 at 11:00 AM.",
    );
    expect(h.messaging.bodies(phone)).toHaveLength(4);

    // A day after the three nudges, only the reminder is still inside the 24 hours. It
    // counts as one of three, so two of the three nudges now due go out and one waits.
    advanceTo(h, new Date(START.getTime() + DAY));
    await addUpkeep(scope, { label: "lash lift", nextDueAt: h.clock.now() });
    await addUpkeep(scope, { label: "pedicure", nextDueAt: h.clock.now() });
    expect((await h.tirwen.housekeeping()).timers).toEqual({ planned: 2, polled: 0, raised: 2 });
    expect(h.messaging.bodies(phone)).toHaveLength(6);
    // The oldest waiting nudge goes first.
    expect(h.messaging.bodies(phone)[4]).toBe(nudge("massage"));
    expect((await allTimers(h)).filter((timer) => timer.raisedAt === null)).toHaveLength(1);
  });
});

describe("a timer starts no model run", () => {
  it("asks the model nothing for a reminder, a nudge or a timer event made by hand", async () => {
    const h = harness(database);
    const { phone, scope } = await newCustomer(h);
    const asked = h.model.requests.length;
    await addUpkeep(scope, { label: "manicure", nextDueAt: h.clock.now() });
    await addAppointment(h, scope, { startsAt: MONDAY_11 });
    await h.tirwen.housekeeping();
    advanceTo(h, REMINDER_DUE);
    await h.tirwen.housekeeping();
    expect(h.messaging.bodies(phone)).toEqual([nudge("manicure"), REMINDER]);

    // A timer event that names no stored timer says nothing, whatever it carries.
    for (const data of [{ label: "haircut" }, { timerId: "not-an-id" }, { timerId: phone }]) {
      const made = await h.tirwen.router.ingest({
        type: "timer.fired",
        source: "schedule",
        externalId: `by-hand-${JSON.stringify(data)}`,
        customerId: scope.customerId,
        kind: "upkeep_due",
        data,
      });
      expect(made.status).toBe("accepted");
    }
    // Nor does one that names a real timer under another kind.
    const [reminder] = (await allTimers(h)).filter((t) => t.kind === "appointment_reminder");
    await h.tirwen.router.ingest({
      type: "timer.fired",
      source: "schedule",
      externalId: "by-hand-wrong-kind",
      customerId: scope.customerId,
      kind: "watch_found",
      data: { timerId: reminder?.id },
    });

    expect(h.model.requests.length).toBe(asked);
    expect(h.messaging.sent).toHaveLength(2);
    expect(h.tirwen.inlineQueue?.failures).toEqual([]);
    for (const event of await timerEvents(h)) {
      expect(event.status).toBe("done");
    }
  });

  it("writes down that nothing handles a kind with no handler", async () => {
    const h = harness(database);
    const { scope } = await newCustomer(h);
    const [timer] = await systemRun(h.tirwen.db, (tx) =>
      tx
        .insert(timers)
        .values({
          customerId: scope.customerId,
          kind: "watch_ended",
          dueAt: h.clock.now(),
          dedupeKey: "watch-ended:test",
        })
        .returning(),
    );
    // The application registers a handler for every kind, so this one is built without
    // the two a watch adds.
    const bare = new TimerHandlers({ outbox: h.tirwen.outbox, clock: h.clock });
    const outcome = await bare.handle(scope, {
      type: "timer.fired",
      source: "schedule",
      externalId: timer?.id ?? "",
      customerId: scope.customerId,
      kind: "watch_ended",
      data: { timerId: timer?.id },
    });
    expect(outcome).toBe("skipped: nothing handles this kind yet");
    expect((await allTimers(h))[0]).toMatchObject({
      id: timer?.id,
      outcome: "skipped: nothing handles this kind yet",
    });
    expect(h.messaging.sent).toEqual([]);
  });

  it("offers stop_upkeep only to a run her own message started", () => {
    const names = (trust: "customer" | "third_party" | "system") =>
      toolsFor(trust).map((tool) => tool.name);
    expect(names("customer")).toContain("stop_upkeep");
    expect(names("system")).not.toContain("stop_upkeep");
    expect(names("third_party")).not.toContain("stop_upkeep");
  });
});

describe("the run role and timers", () => {
  it("cannot write a timer, move one or raise one, and cannot see another customer's", async () => {
    const h = harness(database);
    const hers = await newCustomer(h);
    const other = await newCustomer(h);
    await addUpkeep(hers.scope, { label: "manicure", nextDueAt: h.clock.now() });
    await addUpkeep(other.scope, { label: "brow wax", nextDueAt: h.clock.now() });
    await h.tirwen.timerSweep.plan();
    const all = await allTimers(h);
    const mine = all.find((timer) => timer.customerId === hers.scope.customerId);
    const theirs = all.find((timer) => timer.customerId === other.scope.customerId);

    expect(
      await refusal(
        hers.scope.run((tx) =>
          tx.insert(timers).values({
            customerId: hers.scope.customerId,
            kind: "upkeep_due",
            dueAt: h.clock.now(),
            dedupeKey: "made-by-a-run",
          }),
        ),
      ),
    ).toContain("permission denied");
    for (const change of [
      { raisedAt: h.clock.now() },
      { dueAt: h.clock.now() },
      { kind: "watch_found" as const },
    ]) {
      expect(
        await refusal(
          hers.scope.run((tx) =>
            tx
              .update(timers)
              .set(change)
              .where(eq(timers.id, mine?.id ?? "")),
          ),
        ),
      ).toContain("permission denied");
    }
    expect(
      await refusal(hers.scope.run((tx) => tx.delete(timers).where(eq(timers.id, mine?.id ?? "")))),
    ).toContain("permission denied");

    const seen = await hers.scope.run((tx) => tx.select({ id: timers.id }).from(timers));
    expect(seen).toEqual([{ id: mine?.id }]);
    // Noting how another customer's timer ended changes nothing.
    const touched = await hers.scope.run((tx) =>
      tx
        .update(timers)
        .set({ outcome: "sent" })
        .where(eq(timers.id, theirs?.id ?? ""))
        .returning({ id: timers.id }),
    );
    expect(touched).toEqual([]);
    expect((await allTimers(h)).every((timer) => timer.outcome === null)).toBe(true);
  });
});

describe("through Inngest's wiring", () => {
  it("runs the timer pass in the housekeeping function and queues a raised timer as one job", async () => {
    const jobs: { eventId: string; customerId: string }[] = [];
    // Stands in for the Inngest server. Nothing here reaches the network.
    const fetchStub = vi.fn<typeof fetch>(async (_input, init) => {
      const sent = JSON.parse(String(init?.body ?? "[]")) as unknown;
      for (const entry of Array.isArray(sent) ? sent : []) {
        const event = entry as { name?: string; data?: { eventId: string; customerId: string } };
        if (event.name === EVENT_RECEIVED && event.data) {
          jobs.push(event.data);
        }
      }
      return new Response(JSON.stringify({ ids: ["01TEST"], status: 200 }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchStub);
    const clock = new ManualClock();
    const model = new ScriptedModel([]);
    const tirwen = createTirwen(
      loadConfig({
        TIRWEN_ENV: "test",
        PUBLIC_BASE_URL: "https://tirwen.test",
        QUEUE: "inngest",
        SIGNUP_REQUIRED: "off",
      } as NodeJS.ProcessEnv),
      // The script says nothing to her "hi", which a real model does not.
      { database, model, clock, nothingSaidLine: false },
    );
    expect(tirwen.inlineQueue).toBeUndefined();
    /** The status the SDK answers with when a step ran and its result is handed back. */
    const STEP_DONE = 206;
    /** What Inngest posts to run one of the two functions. */
    const invoke = (fn: string, data: Record<string, unknown>) =>
      tirwen.http.request(`/api/inngest?fnId=tirwen-${fn}&stepId=step`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          event: { name: EVENT_RECEIVED, data },
          events: [],
          steps: {},
          ctx: { run_id: `run-${jobs.length}-${fn}`, attempt: 0 },
        }),
      });

    const phone = newPhone();
    await tirwen.router.ingestExternal({
      type: "message.received",
      source: "test",
      externalId: "inngest-hi",
      channel: "imessage",
      from: phone,
      body: "hi",
    });
    expect(jobs).toHaveLength(1);
    expect((await invoke("process-event", jobs[0] ?? {})).status).toBe(STEP_DONE);
    const [identity] = await systemRun(tirwen.db, (tx) =>
      tx
        .select({ customerId: customerIdentities.customerId })
        .from(customerIdentities)
        .where(eq(customerIdentities.value, phone)),
    );
    const scope = customerScope(tirwen.db, identity?.customerId ?? "");
    await addUpkeep(scope, { label: "manicure", nextDueAt: clock.now() });

    // The cron's function does the timer pass: the timer is written, handed over and
    // queued as one job, and nothing runs until Inngest runs that job.
    expect((await invoke("housekeeping", {})).status).toBe(STEP_DONE);
    expect(jobs).toHaveLength(2);
    expect(jobs[1]?.customerId).toBe(scope.customerId);
    const [timer] = await systemRun(tirwen.db, (tx) => tx.select().from(timers));
    expect(timer?.raisedAt).not.toBeNull();
    expect(tirwen.fakes?.messaging.sent).toEqual([]);

    expect((await invoke("process-event", jobs[1] ?? {})).status).toBe(STEP_DONE);
    expect(tirwen.fakes?.messaging.bodies(phone)).toEqual([nudge("manicure")]);

    // The next minute's pass queues nothing more.
    clock.advanceMinutes(1);
    expect((await invoke("housekeeping", {})).status).toBe(STEP_DONE);
    expect(jobs).toHaveLength(2);
    expect(tirwen.fakes?.messaging.sent).toHaveLength(1);
    expect(model.requests).toHaveLength(1);
  });
});

describe("what the lead's reading of the first version added", () => {
  it("does not let timers that are held back keep the ones behind them waiting", async () => {
    const h = harness(database);
    const held = await newCustomer(h);
    const free = await newCustomer(h);
    // Three nudges use up the first customer's day.
    for (const label of ["manicure", "brow wax", "facial"]) {
      await addUpkeep(held.scope, { label, nextDueAt: h.clock.now() });
    }
    expect((await h.tirwen.housekeeping()).timers.raised).toBe(3);
    // Sixty more of hers come due, all held by the cap, and all due before the other
    // customer's one. A pass raises fifty at most.
    const item = await addUpkeep(held.scope, { label: "massage", nextDueAt: null });
    h.clock.advanceMinutes(10);
    const now = h.clock.now();
    await systemRun(h.tirwen.db, (tx) =>
      tx.insert(timers).values(
        Array.from({ length: 60 }, (_unused, index) => ({
          customerId: held.scope.customerId,
          kind: "upkeep_due" as const,
          dueAt: new Date(now.getTime() - 5 * MINUTE),
          dedupeKey: `held-${index}`,
          upkeepItemId: item,
          createdAt: now,
        })),
      ),
    );
    await addUpkeep(free.scope, { label: "haircut", nextDueAt: now });

    expect((await h.tirwen.housekeeping()).timers.raised).toBe(1);
    expect(h.messaging.bodies(free.phone)).toEqual([nudge("haircut")]);
    expect(h.messaging.bodies(held.phone)).toHaveLength(3);
  });

  it("sends the text an earlier try wrote down, and says so, though the appointment has changed since", async () => {
    const h = harness(database);
    const { phone, scope } = await newCustomer(h);
    const appointmentId = await addAppointment(h, scope, { startsAt: MONDAY_11 });
    await h.tirwen.timerSweep.plan();
    advanceTo(h, REMINDER_DUE);
    const [timer] = await allTimers(h);

    // The run dies after the reminder was written down and before it was sent.
    vi.spyOn(h.tirwen.outbox, "dispatch").mockRejectedValueOnce(new Error("the process died"));
    await h.tirwen.timerSweep.raise();
    const event = await eventOfTimer(h, timer?.id ?? "");
    expect(event?.status).toBe("failed");
    // The booking stops being booked before the second try.
    await systemRun(h.tirwen.db, (tx) =>
      tx.update(appointments).set({ status: "unknown" }).where(eq(appointments.id, appointmentId)),
    );

    await h.tirwen.runner.processEvent(event?.id ?? "");
    // The text was on record as approved, and housekeeping would have sent it either way.
    // The second try sends that one text and records what happened to it.
    expect(h.messaging.bodies(phone)).toEqual([REMINDER]);
    expect((await allTimers(h))[0]).toMatchObject({ outcome: "sent" });
  });
});

describe("what the first review found", () => {
  it("raises nothing in the last minutes before her quiet hours, so that queue delay cannot carry a text into them", async () => {
    const h = harness(database);
    const { phone, scope } = await newCustomer(h);
    await addUpkeep(scope, { label: "manicure", nextDueAt: h.clock.now() });
    // 8:55 PM on Friday in New York: five minutes before quiet hours start.
    advanceTo(h, "2026-11-14T01:55:00.000Z");
    expect((await h.tirwen.housekeeping()).timers).toMatchObject({ planned: 1, raised: 0 });
    expect(h.messaging.bodies(phone)).toEqual([]);
    expect(
      mustWait(new Date("2026-11-14T01:49:00.000Z"), "America/New_York", DEFAULT_TIMER_SETTINGS),
    ).toBe(false);
    expect(
      mustWait(new Date("2026-11-14T01:50:00.000Z"), "America/New_York", DEFAULT_TIMER_SETTINGS),
    ).toBe(true);

    // 8:00 AM on Saturday.
    advanceTo(h, "2026-11-14T13:00:00.000Z");
    expect((await h.tirwen.housekeeping()).timers.raised).toBe(1);
    expect(h.messaging.bodies(phone)).toEqual([nudge("manicure")]);
  });

  it("is not kept waiting by any number of timers of a customer who is asleep", async () => {
    const h = harness(database);
    const asleep = await newCustomer(h);
    const awake = await newCustomer(h);
    // 10:00 AM in New York is 7:00 AM in Los Angeles: quiet hours there.
    await systemRun(h.tirwen.db, (tx) =>
      tx
        .update(customers)
        .set({ timezone: "America/Los_Angeles" })
        .where(eq(customers.id, asleep.scope.customerId)),
    );
    const item = await addUpkeep(asleep.scope, { label: "massage", nextDueAt: null });
    const now = h.clock.now();
    // Six hundred of hers are due first: more than one pass reads.
    await systemRun(h.tirwen.db, (tx) =>
      tx.insert(timers).values(
        Array.from({ length: 600 }, (_unused, index) => ({
          customerId: asleep.scope.customerId,
          kind: "upkeep_due" as const,
          dueAt: new Date(now.getTime() - HOUR),
          dedupeKey: `asleep-${index}`,
          upkeepItemId: item,
          createdAt: now,
        })),
      ),
    );
    await addUpkeep(awake.scope, { label: "haircut", nextDueAt: now });

    expect((await h.tirwen.housekeeping()).timers.raised).toBe(1);
    expect(h.messaging.bodies(awake.phone)).toEqual([nudge("haircut")]);
    expect(h.messaging.bodies(asleep.phone)).toEqual([]);
  });

  it("will not link a timer or a watch to another customer's rows, whoever writes it", async () => {
    const h = harness(database);
    const mine = await newCustomer(h);
    const theirs = await newCustomer(h);
    const appointmentId = await addAppointment(h, theirs.scope, { startsAt: MONDAY_11 });
    const upkeepItemId = await addUpkeep(theirs.scope, { label: "manicure", nextDueAt: null });
    const [appointment] = await systemRun(h.tirwen.db, (tx) =>
      tx.select().from(appointments).where(eq(appointments.id, appointmentId)),
    );
    const [theirEvent] = await systemRun(h.tirwen.db, (tx) =>
      tx
        .select({ id: events.id })
        .from(events)
        .where(eq(events.customerId, theirs.scope.customerId)),
    );
    const watch = (customerId: string, createdByEventId?: string) => ({
      customerId,
      connectedBusinessId: appointment?.connectedBusinessId ?? "",
      businessName: "Luna Salon",
      serviceIds: ["haircut"],
      windowFrom: h.clock.now(),
      windowTo: new Date(h.clock.now().getTime() + DAY),
      nextPollAt: h.clock.now(),
      ...(createdByEventId ? { createdByEventId } : {}),
    });
    const [theirWatch] = await systemRun(h.tirwen.db, (tx) =>
      tx.insert(watches).values(watch(theirs.scope.customerId)).returning({ id: watches.id }),
    );
    const timer = (link: Record<string, string>, key: string) => ({
      customerId: mine.scope.customerId,
      kind: "upkeep_due" as const,
      dueAt: h.clock.now(),
      dedupeKey: key,
      ...link,
    });
    // As the owner role, which row security does not hold back: only the paired links do.
    const asOwner = (values: ReturnType<typeof timer>) =>
      refusal(systemRun(h.tirwen.db, (tx) => tx.insert(timers).values(values)));
    expect(await asOwner(timer({ appointmentId }, "x1"))).toContain(
      "timers_appointment_id_same_customer",
    );
    expect(await asOwner(timer({ upkeepItemId }, "x2"))).toContain(
      "timers_upkeep_item_id_same_customer",
    );
    expect(await asOwner(timer({ watchId: theirWatch?.id ?? "" }, "x3"))).toContain(
      "timers_watch_id_same_customer",
    );
    expect(
      await refusal(
        systemRun(h.tirwen.db, (tx) =>
          tx.insert(watches).values(watch(mine.scope.customerId, theirEvent?.id)),
        ),
      ),
    ).toContain("watches_created_by_event_id_same_customer");
    expect(await allTimers(h)).toEqual([]);
  });
});

describe("what the second review found", () => {
  it("does not count a timer that had nothing to say toward her day", async () => {
    const h = harness(database);
    const { phone, scope } = await newCustomer(h);
    // Three items are planned and then deleted before their timers are raised.
    for (const label of ["manicure", "brow wax", "facial"]) {
      await addUpkeep(scope, { label, nextDueAt: START });
    }
    expect(await h.tirwen.timerSweep.plan()).toBe(3);
    await systemRun(h.tirwen.db, (tx) => tx.delete(upkeepItems));
    h.clock.advanceMinutes(1);
    const live = ["massage", "haircut", "pedicure"];
    for (const label of live) {
      await addUpkeep(scope, { label, nextDueAt: h.clock.now() });
    }

    // The three left-over timers are raised and say nothing. The next pass sends the
    // three real nudges: the left-over ones did not use up her day.
    await h.tirwen.housekeeping();
    await h.tirwen.housekeeping();
    expect(h.messaging.bodies(phone).sort()).toEqual(live.map(nudge).sort());
    expect(
      (await allTimers(h)).filter((timer) => timer.outcome === "skipped: the item is gone"),
    ).toHaveLength(3);
  });
});
