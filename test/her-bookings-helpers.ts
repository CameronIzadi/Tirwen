// What test/her-list.test.ts and test/own-entries.test.ts share: a customer with the demo
// salons connected, and scripted turns for the things a model does around her list.

import { asc, eq } from "drizzle-orm";
import { afterAll, beforeAll } from "vitest";
import type { ModelRequest } from "../src/agent/model.js";
import { call } from "../src/agent/models/scripted.js";
import type { FakeBooking } from "../src/booking/fake.js";
import type { Database } from "../src/db/client.js";
import { calls, events, ownEntries } from "../src/db/schema.js";
import { type Scope, systemRun } from "../src/db/scope.js";
import type { IngestResult } from "../src/events/router.js";
import {
  byHerText,
  freshDatabase,
  type Harness,
  harness,
  newPhone,
  setCard,
  shownOffers,
  startedBy,
  type Turn,
  toolOutputs,
  whatTheModelKnows,
} from "./helpers.js";

/** One database per describe block: the directory of connected businesses is shared inside one. */
export function useDatabase(): () => Database {
  let database: Database | undefined;
  beforeAll(async () => {
    database = await freshDatabase();
  });
  afterAll(async () => {
    await database?.close();
  });
  return () => {
    if (!database) {
      throw new Error("the database is not ready");
    }
    return database;
  };
}

// The test clock starts on Friday 2026-11-13 at 15:00 UTC, which is 10:00 AM in New York.
export const SATURDAY = new Date("2026-11-14T17:00:00Z");
export const ASK_HAIRCUT = "Can you get me a haircut this Saturday?";
export const LIST = "What do I have coming up?";
export const CALL_ASK = "Book a gel mani at Halo Nails this week. Their number is +1 555 010 0199";
/** The concert she tells Metis about: Friday 20 November 2026 at 8 PM in New York. */
export const CONCERT_AT = "2026-11-20T20:00:00-05:00";
export const LUNA_LINE =
  "- Sat, Nov 14 at 11:00 AM: Haircut with Dana at Luna Salon. Booked by me.";

export function calendarOf(h: Harness): FakeBooking {
  const calendar = h.metis.fakeBooking;
  if (!calendar) {
    throw new Error("this harness has no stand-in calendar");
  }
  return calendar;
}

/**
 * A harness with the demo salons connected and one customer, Maya, who has texted "hi".
 * `outside` is what the model does in a run that her own text did not start, and in a run
 * started by a text of hers that `turns` does not list.
 */
export async function start(database: Database, turns: Record<string, Turn>, otherwise?: Turn) {
  const h = harness(database, { script: byHerText(turns, otherwise) });
  // A second passes before each of her texts, so that an answer never arrives in the very
  // instant the text it answers was sent.
  const text = h.text;
  h.text = (from, body, textOptions) => {
    h.clock.advanceMinutes(1 / 60);
    return text(from, body, textOptions);
  };
  await h.metis.directory.connect({
    platform: "fake",
    externalRef: "luna-salon",
    name: "Luna Salon",
    alsoCalled: "Luna",
  });
  await h.metis.directory.connect({
    platform: "fake",
    externalRef: "studio-nine",
    name: "Studio Nine",
  });
  calendarOf(h).seedDemoSalons(SATURDAY);
  const phone = newPhone();
  await h.text(phone, "hi");
  const scope = await h.scopeFor(phone);
  await setCard(scope, { name: "Maya" });
  return { h, phone, scope, calendar: calendarOf(h) };
}

/** The model does one thing, once, and then stops. */
export const once =
  (name: string, args: (request: ModelRequest) => Record<string, unknown>): Turn =>
  (request, outputs) =>
    outputs.length === 0 ? [call(name, args(request))] : undefined;

/** The model asks code to text her the list. */
export const sendList: Turn = once("her_bookings", () => ({ send_to_her: true }));

/** The model looks for a haircut on the demo Saturday. */
export const lookForHaircut: Turn = once("find_open_times", () => ({
  service: "haircut",
  from: "2026-11-14T00:00:00-05:00",
  to: "2026-11-15T00:00:00-05:00",
}));

/** The model books the first time she was shown. */
export const bookFirst: Turn = (request, outputs) => {
  if (outputs.length > 0) {
    return undefined;
  }
  const offer = shownOffers(request).find((candidate) => candidate.option === 1);
  if (!offer) {
    throw new Error("the run's context shows no option 1");
  }
  return [call("book_offer", { offer_id: offer.offer_id })];
};

/** The model adds the salon she named and phones it. */
export const phoneHalo: Turn = (_request, outputs) => {
  if (outputs.length === 0) {
    return [call("add_business", { name: "Halo Nails", kind: "salon", phone: "+15550100199" })];
  }
  if (outputs.length === 1) {
    return [
      call("book_by_phone", {
        business_id: outputs[0]?.business_id,
        service: "gel manicure",
        when: "this week, after 5 pm",
      }),
    ];
  }
  return undefined;
};

/** The model tells Metis about the concert, in whatever words the test gives it. */
export const addConcert = (
  args: Record<string, unknown> = {
    title: "Concert",
    starts_at: CONCERT_AT,
    place: "Beacon Theatre",
  },
): Turn => once("add_own_entry", () => args);

/** Her own entries as a run's context lists them. */
export function knownEntries(request: ModelRequest): { entry_id: string; title: string }[] {
  return (whatTheModelKnows(request).her_own_entries ?? []) as {
    entry_id: string;
    title: string;
  }[];
}

/** The model acts on the first of her own entries in its context. */
export const onFirstEntry = (name: string, args: Record<string, unknown> = {}): Turn =>
  once(name, (request) => {
    const entry = knownEntries(request)[0];
    if (!entry) {
      throw new Error("the run's context shows no entry of hers");
    }
    return { entry_id: entry.entry_id, ...args };
  });

/** Delivers the report of the latest phone call, as the voice provider would. */
export async function endCall(
  h: Harness,
  outcome: { result: "booked" | "declined" | "no_answer" | "other"; summary: string },
): Promise<string> {
  const callId = h.voice.calls.at(-1)?.brief.callId;
  if (!callId) {
    throw new Error("no call has been placed");
  }
  const report = await h.metis.router.ingestExternal({
    type: "call.ended",
    source: "test",
    externalId: `ended-${callId}`,
    callId,
    outcome,
  });
  accepted(report);
  return callId;
}

export function accepted(result: IngestResult): string {
  if (result.status !== "accepted") {
    throw new Error("expected the event to be accepted");
  }
  return result.eventId;
}

/** Runs an event a second time, as the queue would after a crash before it was marked done. */
export async function runAgain(h: Harness, eventId: string): Promise<void> {
  await systemRun(h.metis.db, (tx) =>
    tx.update(events).set({ status: "received" }).where(eq(events.id, eventId)),
  );
  await h.metis.runner.processEvent(eventId);
}

/** What the tools told the model in the most recent run. */
export function lastOutputs(h: Harness): Record<string, unknown>[] {
  const request = h.model.requests.at(-1);
  return request ? toolOutputs(request) : [];
}

/** What a new run of hers is told it knows. The text is one no script answers. */
export async function contextAfter(
  h: Harness,
  phone: string,
  body: string,
): Promise<Record<string, unknown>> {
  await h.text(phone, body);
  const request = h.model.requests.at(-1);
  if (!request || startedBy(request) !== body) {
    throw new Error("the last run was not started by that text");
  }
  return whatTheModelKnows(request);
}

export const entriesOf = (scope: Scope) =>
  scope.run((tx) => tx.select().from(ownEntries).orderBy(asc(ownEntries.createdAt)));
export const callsOf = (scope: Scope) => scope.run((tx) => tx.select().from(calls));
