// The things she booked herself, against the section "Things she booked herself" of the
// contract in docs/booking.md, and what the database itself holds to for them.

import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { call } from "../src/agent/models/scripted.js";
import { actions, messages, type OwnEntryStatus, ownEntries } from "../src/db/schema.js";
import type { Scope } from "../src/db/scope.js";
import { applyEntryReadBack } from "../src/her-bookings/entries.js";
import { herListText, loadHerList } from "../src/her-bookings/list.js";
import { type Harness, refusal, startedBy, type Turn, whatTheModelKnows } from "./helpers.js";
import {
  accepted,
  addConcert,
  CALL_ASK,
  CONCERT_AT,
  callsOf,
  contextAfter,
  endCall,
  entriesOf,
  knownEntries,
  lastOutputs,
  once,
  onFirstEntry,
  phoneHalo,
  runAgain,
  start,
  useDatabase,
} from "./her-bookings-helpers.js";

const TELL = "I have a concert Friday the 20th at 8 at the Beacon Theatre";
const MOVED = "The concert moved to Saturday, same time";
const DROP = "The concert is off, take it off my list";
const READ_BACK =
  "On your list: Concert at Beacon Theatre, Fri, Nov 20 at 8:00 PM. Tell me if any of that is wrong.";
const CHANGED =
  "Changed on your list: Concert at Beacon Theatre, Sat, Nov 21 at 8:00 PM. It was: Concert at Beacon Theatre, Fri, Nov 20 at 8:00 PM.";
const REMOVED = "Removed from your list: Concert at Beacon Theatre, Fri, Nov 20 at 8:00 PM.";
const SATURDAY_AT = "2026-11-21T20:00:00-05:00";

const moveToSaturday = onFirstEntry("change_own_entry", { starts_at: SATURDAY_AT });
const remove = onFirstEntry("remove_own_entry");

const listOf = (h: Harness, scope: Scope) => scope.run((tx) => loadHerList(tx, h.clock.now()));

/** These tools record her own entries and text her. Nothing may reach a business. */
function expectNobodyContacted(h: Harness, calendar: { attempts: number; requests: unknown[] }) {
  expect(h.voice.attempts).toBe(0);
  expect(h.voice.calls).toEqual([]);
  expect(calendar.attempts).toBe(0);
  expect(calendar.requests).toEqual([]);
}

describe("an entry counts only once it has been read back to her", () => {
  const db = useDatabase();

  it("stores the entry as pending, reads it back in fixed words, and puts it on her list in the step that records that text as sent", async () => {
    const { h, phone, scope, calendar } = await start(db(), { [TELL]: addConcert() });
    let whileSending: unknown;
    h.messaging.whileSending = async () => {
      const [entry] = await entriesOf(scope);
      whileSending = {
        status: entry?.status,
        confirmedAt: entry?.confirmedAt,
        onList: (await listOf(h, scope)).timed.length,
      };
    };
    await h.text(phone, TELL);
    h.messaging.whileSending = undefined;

    // While the text was still going out the entry was written down and not on her list.
    expect(whileSending).toEqual({ status: "pending", confirmedAt: null, onList: 0 });
    expect(h.messaging.bodies(phone)).toEqual([READ_BACK]);

    const [entry] = await entriesOf(scope);
    expect(entry).toMatchObject({
      title: "Concert",
      place: "Beacon Theatre",
      timezone: "America/New_York",
      status: "confirmed",
      callId: null,
      replacesId: null,
      endedAt: null,
    });
    expect(entry?.startsAt.toISOString()).toBe(new Date(CONCERT_AT).toISOString());
    // It is tied to the stored text that read it back.
    const [stored] = await scope.run((tx) =>
      tx.select().from(messages).where(eq(messages.body, READ_BACK)),
    );
    expect(stored?.direction).toBe("out");
    expect(entry?.readBackSeq).toBe(stored?.seq);
    expect(entry?.confirmedAt).toEqual(h.clock.now());

    expect(lastOutputs(h)).toEqual([
      {
        ok: true,
        status: "on_her_list",
        entry_id: entry?.id,
        note: "Code has read it back to her. Do not repeat it.",
      },
    ]);
    const known = await contextAfter(h, phone, "thanks");
    expect(known.her_own_entries).toEqual([
      {
        entry_id: entry?.id,
        title: "Concert",
        place: "Beacon Theatre",
        starts_at: new Date(CONCERT_AT).toISOString(),
        when: "Fri, Nov 20 at 8:00 PM",
      },
    ]);
    expect(known.entries_not_read_back_yet).toEqual([]);
    expectNobodyContacted(h, calendar);
  });

  it("leaves the entry pending and off her list when the text fails, and tells the model", async () => {
    const { h, phone, scope, calendar } = await start(db(), { [TELL]: addConcert() });
    h.messaging.mode = "refuse";
    await h.text(phone, TELL);
    h.messaging.mode = "ok";

    expect(h.messaging.bodies(phone)).toEqual([]);
    const [entry] = await entriesOf(scope);
    expect(entry).toMatchObject({ status: "pending", confirmedAt: null, readBackSeq: null });
    expect(lastOutputs(h)).toEqual([
      {
        ok: false,
        status: "not_sent",
        note: "It is not on her list. The text that reads this back to her did not go out.",
      },
    ]);
    expect(await listOf(h, scope)).toEqual({ timed: [], phone: [] });

    // The next run is told it is not on her list, and is not handed the words as a text to repeat.
    const known = await contextAfter(h, phone, "did you get that?");
    expect(known.her_own_entries).toEqual([]);
    expect(known.entries_not_read_back_yet).toEqual([
      { title: "Concert", when: "Fri, Nov 20 at 8:00 PM" },
    ]);
    expect(known.texts_to_her_that_did_not_go_through).toEqual([]);
    expectNobodyContacted(h, calendar);
  });

  it("leaves the entry pending when the text cannot be confirmed, and does not send it again", async () => {
    const { h, phone, scope } = await start(db(), { [TELL]: addConcert() });
    h.messaging.mode = "unknown";
    const eventId = accepted(await h.text(phone, TELL));
    h.messaging.mode = "ok";

    expect((await entriesOf(scope)).map((entry) => entry.status)).toEqual(["pending"]);
    expect(lastOutputs(h)[0]).toMatchObject({
      ok: false,
      status: "unknown",
      note: "It is not on her list. The text that reads this back to her could not be confirmed. She may have it. Do not send it again.",
    });
    expect((await listOf(h, scope)).timed).toEqual([]);

    // A second run of the event writes no second entry and sends nothing.
    await runAgain(h, eventId);
    expect(await entriesOf(scope)).toHaveLength(1);
    expect(h.messaging.bodies(phone)).toEqual([]);
    expect(h.messaging.attempts).toBe(1);
    expect(lastOutputs(h)[0]).toMatchObject({ ok: false, status: "unknown" });
  });

  it("writes one entry and one text when the event is run again", async () => {
    const { h, phone, scope } = await start(db(), { [TELL]: addConcert() });
    const eventId = accepted(await h.text(phone, TELL));
    await runAgain(h, eventId);
    expect(h.messaging.bodies(phone)).toEqual([READ_BACK]);
    const stored = await entriesOf(scope);
    expect(stored.map((entry) => entry.status)).toEqual(["confirmed"]);
    expect(lastOutputs(h)[0]).toMatchObject({
      ok: true,
      status: "on_her_list",
      entry_id: stored[0]?.id,
    });
  });

  it("does not call an entry on her list when the event that added it is run again after she removed it", async () => {
    // A scripted model goes by her latest text, which on the re-run is the removal. So the
    // turn for it does the first event's work again once nothing is left to remove.
    const { h, phone, scope } = await start(db(), {
      [TELL]: addConcert(),
      [DROP]: (request, outputs) =>
        (knownEntries(request).length > 0 ? remove : addConcert())(request, outputs),
    });
    const eventId = accepted(await h.text(phone, TELL));
    await h.text(phone, DROP);
    await runAgain(h, eventId);
    expect(lastOutputs(h)).toEqual([
      {
        ok: true,
        status: "read_back_earlier",
        note: "It was read back to her earlier and has since been changed or removed. Look at her list before saying anything about it.",
      },
    ]);
    expect((await entriesOf(scope)).map((entry) => entry.status)).toEqual(["removed"]);
    expect(h.messaging.bodies(phone)).toEqual([READ_BACK, REMOVED]);
  });

  it("is refused when the run has no texts left, and nothing is stored", async () => {
    const { h, phone, scope } = await start(db(), {
      [TELL]: (_request, outputs) =>
        outputs.length === 0
          ? [
              call("reply_to_customer", { text: "One.", finished: true }),
              call("reply_to_customer", { text: "Two.", finished: true }),
              call("reply_to_customer", { text: "Three.", finished: true }),
              call("add_own_entry", { title: "Concert", starts_at: CONCERT_AT }),
            ]
          : undefined,
    });
    await h.text(phone, TELL);
    expect(lastOutputs(h)[3]).toMatchObject({ ok: false });
    expect(await entriesOf(scope)).toEqual([]);
    expect(h.messaging.bodies(phone)).toEqual(["One.", "Two.", "Three."]);
  });
});

describe("what was read back is what is stored", () => {
  const db = useDatabase();

  it("corrects an entry with a new one, and the old one stands until the new read-back is sent", async () => {
    const { h, phone, scope, calendar } = await start(db(), {
      [TELL]: addConcert(),
      [MOVED]: moveToSaturday,
    });
    await h.text(phone, TELL);
    let whileSending: unknown;
    h.messaging.whileSending = async () => {
      whileSending = (await entriesOf(scope)).map((entry) => entry.status);
    };
    await h.text(phone, MOVED);
    h.messaging.whileSending = undefined;

    expect(whileSending).toEqual(["confirmed", "pending"]);
    expect(h.messaging.bodies(phone)).toEqual([READ_BACK, CHANGED]);
    const [old, fresh] = await entriesOf(scope);
    // The old row's words are untouched. Only its progress moved.
    expect(old).toMatchObject({ title: "Concert", status: "replaced", endedAt: h.clock.now() });
    expect(old?.startsAt.toISOString()).toBe(new Date(CONCERT_AT).toISOString());
    expect(fresh).toMatchObject({
      title: "Concert",
      place: "Beacon Theatre",
      status: "confirmed",
      replacesId: old?.id,
    });
    expect(fresh?.startsAt.toISOString()).toBe(new Date(SATURDAY_AT).toISOString());
    expect(lastOutputs(h)[0]).toMatchObject({
      ok: true,
      status: "on_her_list",
      entry_id: fresh?.id,
    });
    expect((await listOf(h, scope)).timed).toMatchObject([{ entryId: fresh?.id }]);
    expectNobodyContacted(h, calendar);
  });

  it("keeps the old entry and leaves the new one pending when the read-back of a change fails", async () => {
    const { h, phone, scope } = await start(db(), {
      [TELL]: addConcert(),
      [MOVED]: moveToSaturday,
    });
    await h.text(phone, TELL);
    h.messaging.mode = "refuse";
    await h.text(phone, MOVED);
    h.messaging.mode = "ok";

    const [old, fresh] = await entriesOf(scope);
    expect(old).toMatchObject({ status: "confirmed", endedAt: null });
    expect(fresh).toMatchObject({ status: "pending", replacesId: old?.id });
    expect(lastOutputs(h)[0]).toMatchObject({
      ok: false,
      status: "not_sent",
      note: "Her list is unchanged: the entry stands as it was. The text that reads this back to her did not go out.",
    });
    expect((await listOf(h, scope)).timed).toMatchObject([{ entryId: old?.id }]);
    expect(h.messaging.bodies(phone)).toEqual([READ_BACK]);
  });

  it("removes an entry only in the step that records the removal's text as sent", async () => {
    const { h, phone, scope, calendar } = await start(db(), {
      [TELL]: addConcert(),
      [DROP]: remove,
    });
    await h.text(phone, TELL);
    let whileSending: unknown;
    h.messaging.whileSending = async () => {
      whileSending = (await entriesOf(scope)).map((entry) => entry.status);
    };
    await h.text(phone, DROP);
    h.messaging.whileSending = undefined;

    expect(whileSending).toEqual(["confirmed"]);
    expect(h.messaging.bodies(phone)).toEqual([READ_BACK, REMOVED]);
    const stored = await entriesOf(scope);
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ status: "removed", endedAt: h.clock.now() });
    expect(lastOutputs(h)).toEqual([
      {
        ok: true,
        status: "removed_from_her_list",
        note: "Code has told her it is removed. Do not repeat it.",
      },
    ]);
    expect((await listOf(h, scope)).timed).toEqual([]);
    expectNobodyContacted(h, calendar);
  });

  it("keeps the entry when the removal's text fails or cannot be confirmed", async () => {
    for (const mode of ["refuse", "unknown"] as const) {
      const { h, phone, scope } = await start(db(), { [TELL]: addConcert(), [DROP]: remove });
      await h.text(phone, TELL);
      h.messaging.mode = mode;
      await h.text(phone, DROP);
      h.messaging.mode = "ok";
      expect((await entriesOf(scope)).map((entry) => entry.status)).toEqual(["confirmed"]);
      expect(lastOutputs(h)[0]).toMatchObject({
        ok: false,
        status: mode === "refuse" ? "not_sent" : "unknown",
      });
      expect(String(lastOutputs(h)[0]?.note)).toMatch(/^It is still on her list\./);
      expect((await listOf(h, scope)).timed).toHaveLength(1);
    }
  });

  it("changes or removes only an entry of hers that is on her list, and asks for something to change", async () => {
    const other = await start(db(), { [TELL]: addConcert() });
    await other.h.text(other.phone, TELL);
    const [theirs] = await entriesOf(other.scope);
    const mine: { id?: string | undefined } = {};

    const { h, phone, scope } = await start(db(), {
      [TELL]: addConcert(),
      [DROP]: remove,
      "try things": (_request, outputs) =>
        outputs.length === 0
          ? [
              call("change_own_entry", { entry_id: theirs?.id, title: "Mine now" }),
              call("remove_own_entry", { entry_id: theirs?.id }),
              call("change_own_entry", { entry_id: randomUUID(), title: "Nothing there" }),
            ]
          : undefined,
      "change it late": once("change_own_entry", () => ({ entry_id: mine.id, title: "Late" })),
      "change nothing": onFirstEntry("change_own_entry"),
      "same again": onFirstEntry("change_own_entry", { title: "Concert", starts_at: CONCERT_AT }),
    });
    await h.text(phone, TELL);
    const sent = h.messaging.bodies(phone).length;
    await h.text(phone, "try things");
    expect(lastOutputs(h)).toEqual([
      { ok: false, error: "that is not an entry on her list" },
      { ok: false, error: "that is not an entry on her list" },
      { ok: false, error: "that is not an entry on her list" },
    ]);
    await h.text(phone, "change nothing");
    expect(lastOutputs(h)).toEqual([
      { ok: false, error: "give at least one of title, starts_at and place" },
    ]);
    await h.text(phone, "same again");
    expect(lastOutputs(h)).toEqual([
      { ok: false, error: "that would change nothing: the entry already says this" },
    ]);
    expect(h.messaging.bodies(phone)).toHaveLength(sent);
    expect(await entriesOf(scope)).toHaveLength(1);
    expect((await entriesOf(other.scope)).map((entry) => entry.status)).toEqual(["confirmed"]);

    // An entry that was removed cannot be changed afterwards.
    mine.id = (await entriesOf(scope))[0]?.id;
    await h.text(phone, DROP);
    expect((await entriesOf(scope)).map((entry) => entry.status)).toEqual(["removed"]);
    await h.text(phone, "change it late");
    expect(lastOutputs(h)).toEqual([{ ok: false, error: "that is not an entry on her list" }]);
    expect(await entriesOf(scope)).toHaveLength(1);
  });
});

describe("stored words are cleaned, and a time must make sense", () => {
  const db = useDatabase();

  it("refuses a time in the past and a time more than two years ahead", async () => {
    const at = (iso: string) => addConcert({ title: "Concert", starts_at: iso });
    const { h, phone, scope } = await start(db(), {
      past: at("2026-11-13T09:59:00-05:00"),
      now: at("2026-11-13T15:00:03.000Z"),
      far: at("2028-11-13T10:01:00-05:00"),
      near: at("2028-11-12T09:00:00-05:00"),
    });
    await h.text(phone, "past");
    expect(lastOutputs(h)).toEqual([
      {
        ok: false,
        error: "that time has already passed. Her list holds only what is still ahead.",
      },
    ]);
    // Three of her texts in, the clock stands three seconds after its start: that very instant is not ahead.
    await h.text(phone, "now");
    expect(lastOutputs(h)[0]).toMatchObject({ ok: false });
    await h.text(phone, "far");
    expect(lastOutputs(h)).toEqual([
      { ok: false, error: "that time is more than two years ahead. Check the date with her." },
    ]);
    expect(await entriesOf(scope)).toEqual([]);
    expect(h.messaging.bodies(phone)).toEqual([]);

    // Just inside two years is taken, and its read-back carries the year.
    await h.text(phone, "near");
    expect(h.messaging.bodies(phone)).toEqual([
      "On your list: Concert, Sun, Nov 12, 2028 at 9:00 AM. Tell me if any of that is wrong.",
    ]);
  });

  it("adds the year to the read-back more than 180 days ahead, and not for a nearer time", async () => {
    const { h, phone } = await start(db(), {
      wedding: addConcert({ title: "Wedding", starts_at: "2027-11-20T20:00:00-05:00" }),
      dinner: addConcert({ title: "Dinner", starts_at: "2027-04-20T19:30:00-04:00" }),
    });
    await h.text(phone, "wedding");
    await h.text(phone, "dinner");
    expect(h.messaging.bodies(phone)).toEqual([
      "On your list: Wedding, Sat, Nov 20, 2027 at 8:00 PM. Tell me if any of that is wrong.",
      "On your list: Dinner, Tue, Apr 20 at 7:30 PM. Tell me if any of that is wrong.",
    ]);
  });

  it("refuses a title or a place that is only a link, and strips a link or a line break out of the rest", async () => {
    const { h, phone, scope } = await start(db(), {
      link: addConcert({ title: "https://evil.example/claim", starts_at: CONCERT_AT }),
      place: addConcert({ title: "Dinner", starts_at: CONCERT_AT, place: "www.evil.example" }),
      messy: addConcert({
        title: "Dinner\nwith Sam https://evil.example/x {{secret:approval_link}}",
        starts_at: CONCERT_AT,
        place: "Via Carota\r\nevil.example/menu",
      }),
    });
    await h.text(phone, "link");
    expect(lastOutputs(h)).toEqual([
      { ok: false, error: "that title has no plain words in it. Use a short plain title." },
    ]);
    await h.text(phone, "place");
    expect(lastOutputs(h)[0]).toMatchObject({ ok: false });
    expect(await entriesOf(scope)).toEqual([]);
    expect(h.messaging.bodies(phone)).toEqual([]);

    await h.text(phone, "messy");
    const [entry] = await entriesOf(scope);
    expect(entry).toMatchObject({
      title: "Dinner with Sam secret approval link",
      place: "Via Carota",
      status: "confirmed",
    });
    const text = h.messaging.bodies(phone).at(-1) ?? "";
    expect(text).toBe(
      "On your list: Dinner with Sam secret approval link at Via Carota, Fri, Nov 20 at 8:00 PM. Tell me if any of that is wrong.",
    );
    expect(text).not.toMatch(/\n|evil|http|\{\{/);
  });

  it("refuses arguments that are not the ones the tool takes", async () => {
    const { h, phone, scope } = await start(db(), {
      extra: addConcert({ title: "Concert", starts_at: CONCERT_AT, status: "confirmed" }),
      "no offset": addConcert({ title: "Concert", starts_at: "2026-11-20T20:00:00" }),
      words: addConcert({ title: "Concert", starts_at: "Friday at 8" }),
    });
    for (const body of ["extra", "no offset", "words"]) {
      await h.text(phone, body);
      expect(String(lastOutputs(h)[0]?.error)).toMatch(/^invalid arguments/);
    }
    expect(await entriesOf(scope)).toEqual([]);
  });

  it("holds at most fifty entries of hers ahead, so her list shows or counts every one she was allowed to add", async () => {
    const ALSO = "And a dinner the night after";
    const { h, phone, scope } = await start(db(), {
      [TELL]: addConcert(),
      [ALSO]: addConcert({ title: "Dinner", starts_at: SATURDAY_AT }),
    });
    await scope.run((tx) =>
      tx.insert(ownEntries).values(
        Array.from({ length: 49 }, (_, n) => ({
          customerId: scope.customerId,
          title: `Thing ${n}`,
          startsAt: new Date(h.clock.now().getTime() + (n + 1) * 3_600_000),
          timezone: "America/New_York",
          status: "confirmed" as const,
          confirmedAt: h.clock.now(),
          readBackSeq: 1,
        })),
      ),
    );
    // The fiftieth is taken, and the one that would be number 51 is refused.
    await h.text(phone, TELL);
    expect(lastOutputs(h)[0]).toMatchObject({ ok: true, status: "on_her_list" });
    await h.text(phone, ALSO);
    expect(lastOutputs(h)).toEqual([
      { ok: false, error: "her list already holds as many entries of her own as it can" },
    ]);
    expect(await entriesOf(scope)).toHaveLength(50);

    // Her list holds all fifty: twenty lines, and the rest counted.
    const list = await listOf(h, scope);
    expect(list.timed).toHaveLength(50);
    const lines = herListText(list, h.clock.now()).split("\n");
    expect(lines.filter((line) => line.startsWith("- "))).toHaveLength(20);
    expect(lines.at(-1)).toBe("And 30 more.");
  });

  it("does not let a correction bring a past entry back ahead of her once her list is full", async () => {
    const MOVED = "The show I told you about moved to December";
    let pastId = "";
    const { h, phone, scope } = await start(db(), {
      [MOVED]: once("change_own_entry", () => ({
        entry_id: pastId,
        starts_at: "2026-12-20T20:00:00-05:00",
      })),
    });
    const row = (title: string, startsAt: Date) => ({
      customerId: scope.customerId,
      title,
      startsAt,
      timezone: "America/New_York",
      status: "confirmed" as const,
      confirmedAt: h.clock.now(),
      readBackSeq: 1,
    });
    const now = h.clock.now().getTime();
    const [past] = await scope.run((tx) =>
      tx
        .insert(ownEntries)
        .values(row("Show", new Date(now - 3_600_000)))
        .returning({ id: ownEntries.id }),
    );
    pastId = past?.id ?? "";
    await scope.run((tx) =>
      tx
        .insert(ownEntries)
        .values(
          Array.from({ length: 50 }, (_, n) =>
            row(`Thing ${n}`, new Date(now + (n + 1) * 3_600_000)),
          ),
        ),
    );

    await h.text(phone, MOVED);
    expect(lastOutputs(h)).toEqual([
      { ok: false, error: "her list already holds as many entries of her own as it can" },
    ]);
    // Nothing was written for the correction, and her list still holds exactly the fifty.
    expect(await entriesOf(scope)).toHaveLength(51);
    expect((await listOf(h, scope)).timed).toHaveLength(50);
  });
});

describe("an entry linked to a phone call", () => {
  const db = useDatabase();

  const PUT = "Put the Halo appointment on my list, it is Thursday at 5:30";
  const THURSDAY = "2026-11-19T17:30:00-05:00";
  /** The model names the call from the report it was shown under from_others. */
  const linkToCall: Turn = once("add_own_entry", (request) => {
    const others = whatTheModelKnows(request).from_others as {
      phone_bookings_reported: { call_id: string }[];
    };
    return {
      title: "Gel manicure",
      starts_at: THURSDAY,
      call_id: others.phone_bookings_reported[0]?.call_id,
    };
  });
  const listOnAsk: Turn = (request, outputs) =>
    startedBy(request) === "list" && outputs.length === 0
      ? [call("her_bookings", { send_to_her: true })]
      : undefined;
  const PHONE_HEAD = "Booked by phone, as the business reported it. I have not checked these:";

  it("is read back and listed as booked by phone with the time as reported, and takes the place of the call's own line", async () => {
    const { h, phone, scope } = await start(
      db(),
      { [CALL_ASK]: phoneHalo, [PUT]: linkToCall },
      listOnAsk,
    );
    await h.text(phone, CALL_ASK);
    const callId = await endCall(h, {
      result: "booked",
      summary: "Booked Thursday 5:30 with Kim.",
    });
    await h.text(phone, "list");
    expect(h.messaging.bodies(phone).at(-1)).toContain(PHONE_HEAD);

    // A linked entry whose read-back failed does not hide the call's line.
    h.messaging.mode = "refuse";
    await h.text(phone, PUT);
    h.messaging.mode = "ok";
    expect((await entriesOf(scope)).map((entry) => entry.status)).toEqual(["pending"]);
    expect((await listOf(h, scope)).phone).toHaveLength(1);

    h.clock.advanceMinutes(1);
    await h.text(phone, PUT);
    expect(h.messaging.bodies(phone).at(-1)).toBe(
      "On your list, booked by phone at Halo Nails: Gel manicure, Thu, Nov 19 at 5:30 PM. That time is what Halo Nails reported, and I have not checked it. Tell me if it is wrong.",
    );
    const stored = await entriesOf(scope);
    expect(stored.map((entry) => entry.status)).toEqual(["pending", "confirmed"]);
    expect(stored[1]?.callId).toBe(callId);

    await h.text(phone, "list");
    expect(h.messaging.bodies(phone).at(-1)).toBe(
      [
        "Here is what you have coming up:",
        "- Thu, Nov 19 at 5:30 PM: Gel manicure, booked by phone at Halo Nails. The time is what Halo Nails reported, and I have not checked it.",
      ].join("\n"),
    );
    expect(lastOutputs(h)[0]?.items).toMatchObject([
      {
        source: "her_own_entry",
        booked_by_phone_at: "Halo Nails",
        call_id: callId,
        time_is: "the business's report, not checked",
      },
    ]);
    const known = await contextAfter(h, phone, "ok");
    expect(known.her_own_entries).toMatchObject([{ booked_by_phone_at: "Halo Nails" }]);
    expect((known.from_others as Record<string, unknown>).phone_bookings_reported).toEqual([]);
    // Only the call she asked for was ever placed.
    expect(h.voice.attempts).toBe(1);
  });

  const UPTOWN_AT = "Gel manicure at Uptown branch, Thu, Nov 19 at 5:30 PM";
  /** The same linked entry, with the branch she named. */
  const linkWithPlace: Turn = once("add_own_entry", (request) => {
    const others = whatTheModelKnows(request).from_others as {
      phone_bookings_reported: { call_id: string }[];
    };
    return {
      title: "Gel manicure",
      place: "Uptown branch",
      starts_at: THURSDAY,
      call_id: others.phone_bookings_reported[0]?.call_id,
    };
  });

  it("reads the place of a linked entry back to her, and shows it on her list", async () => {
    const { h, phone } = await start(
      db(),
      { [CALL_ASK]: phoneHalo, [PUT]: linkWithPlace },
      listOnAsk,
    );
    await h.text(phone, CALL_ASK);
    await endCall(h, { result: "booked", summary: "Booked Thursday 5:30 with Kim." });
    await h.text(phone, PUT);
    expect(h.messaging.bodies(phone).at(-1)).toBe(
      `On your list, booked by phone at Halo Nails: ${UPTOWN_AT}. That time is what Halo Nails reported, and I have not checked it. Tell me if it is wrong.`,
    );
    await h.text(phone, "list");
    expect(h.messaging.bodies(phone).at(-1)).toBe(
      [
        "Here is what you have coming up:",
        "- Thu, Nov 19 at 5:30 PM: Gel manicure at Uptown branch, booked by phone at Halo Nails. The time is what Halo Nails reported, and I have not checked it.",
      ].join("\n"),
    );
  });

  it("keeps the marking of a linked entry when it is corrected or removed, and in what the next run is shown", async () => {
    const LATER = "Halo moved me to Friday at 6";
    const OFF = "The Halo appointment is off";
    const { h, phone, scope } = await start(db(), {
      [CALL_ASK]: phoneHalo,
      [PUT]: linkWithPlace,
      [LATER]: onFirstEntry("change_own_entry", { starts_at: "2026-11-20T18:00:00-05:00" }),
      [OFF]: remove,
    });
    await h.text(phone, CALL_ASK);
    await endCall(h, { result: "booked", summary: "Booked Thursday 5:30 with Kim." });
    await h.text(phone, PUT);

    await h.text(phone, LATER);
    const fridayAt = "Gel manicure at Uptown branch, Fri, Nov 20 at 6:00 PM";
    expect(h.messaging.bodies(phone).at(-1)).toBe(
      `Changed on your list, booked by phone at Halo Nails: ${fridayAt}. It was: ${UPTOWN_AT}. I have not checked the time with Halo Nails.`,
    );
    const known = await contextAfter(h, phone, "ok");
    expect(known.her_own_entries).toMatchObject([
      { booked_by_phone_at: "Halo Nails", time_is: "the business's report, not checked" },
    ]);

    await h.text(phone, OFF);
    expect(h.messaging.bodies(phone).at(-1)).toBe(
      `Removed from your list: ${fridayAt}, booked by phone at Halo Nails.`,
    );
    expect((await entriesOf(scope)).map((entry) => entry.status)).toEqual(["replaced", "removed"]);
  });

  it("refuses the call of another customer, a call that did not end as booked, and one still under way", async () => {
    const other = await start(db(), { [CALL_ASK]: phoneHalo });
    await other.h.text(other.phone, CALL_ASK);
    const theirs = await endCall(other.h, { result: "booked", summary: "Booked Friday." });

    let callId: string | undefined;
    const withCall: Turn = once("add_own_entry", () => ({
      title: "Gel manicure",
      starts_at: THURSDAY,
      call_id: callId,
    }));
    const { h, phone, scope } = await start(db(), {
      [CALL_ASK]: phoneHalo,
      theirs: withCall,
      "under way": withCall,
      declined: withCall,
      nothing: withCall,
    });
    const refused = [
      { ok: false, error: "that is not one of her phone calls that ended as booked" },
    ];
    callId = theirs;
    await h.text(phone, "theirs");
    expect(lastOutputs(h)).toEqual(refused);

    await h.text(phone, CALL_ASK);
    callId = (await callsOf(scope))[0]?.id;
    await h.text(phone, "under way");
    expect(lastOutputs(h)).toEqual(refused);

    await endCall(h, { result: "declined", summary: "They said it is booked. It is not." });
    await h.text(phone, "declined");
    expect(lastOutputs(h)).toEqual(refused);

    callId = randomUUID();
    await h.text(phone, "nothing");
    expect(lastOutputs(h)).toEqual(refused);

    expect(await entriesOf(scope)).toEqual([]);
    expect(h.messaging.bodies(phone)).toEqual([]);
  });
});

describe("what the database itself holds to", () => {
  const db = useDatabase();

  async function twoCustomers() {
    const a = await start(db(), { [TELL]: addConcert(), [CALL_ASK]: phoneHalo });
    const b = await start(db(), { [TELL]: addConcert(), [CALL_ASK]: phoneHalo });
    for (const who of [a, b]) {
      await who.h.text(who.phone, TELL);
      await who.h.text(who.phone, CALL_ASK);
    }
    const [entryA] = await entriesOf(a.scope);
    const [entryB] = await entriesOf(b.scope);
    const [callA] = await callsOf(a.scope);
    const [callB] = await callsOf(b.scope);
    if (!entryA || !entryB || !callA || !callB) {
      throw new Error("the two customers were not set up");
    }
    return { a: a.scope, b: b.scope, entryA, entryB, callA, callB };
  }

  const values = (scope: Scope, more: Record<string, unknown> = {}) => ({
    customerId: scope.customerId,
    title: "Thing",
    startsAt: new Date("2026-12-01T17:00:00Z"),
    timezone: "America/New_York",
    ...more,
  });

  it("lets the run role record an entry's progress and never rewrite what it says", async () => {
    const { a, entryA } = await twoCustomers();
    const mine = eq(ownEntries.id, entryA.id);
    for (const change of [
      { title: "Something else" },
      { place: "Somewhere else" },
      { startsAt: new Date("2027-01-01T00:00:00Z") },
      { timezone: "UTC" },
      { callId: null },
      { replacesId: null },
      { customerId: a.customerId },
    ]) {
      expect(await refusal(a.run((tx) => tx.update(ownEntries).set(change).where(mine)))).toMatch(
        /permission denied/,
      );
    }
    expect(await refusal(a.run((tx) => tx.delete(ownEntries).where(mine)))).toMatch(
      /permission denied/,
    );
    await a.run((tx) =>
      tx.update(ownEntries).set({ status: "removed", endedAt: new Date() }).where(mine),
    );
    const [kept] = await a.run((tx) => tx.select().from(ownEntries).where(mine));
    expect(kept).toMatchObject({ title: "Concert", place: "Beacon Theatre", status: "removed" });
  });

  it("shows a customer only her own entries, and refuses a row for anyone else", async () => {
    const { a, b, entryA, entryB } = await twoCustomers();
    expect((await a.run((tx) => tx.select().from(ownEntries))).map((row) => row.id)).toEqual([
      entryA.id,
    ]);
    expect(
      await a.run((tx) => tx.select().from(ownEntries).where(eq(ownEntries.id, entryB.id))),
    ).toEqual([]);
    const touched = await a.run((tx) =>
      tx
        .update(ownEntries)
        .set({ status: "removed" })
        .where(eq(ownEntries.id, entryB.id))
        .returning({ id: ownEntries.id }),
    );
    expect(touched).toEqual([]);
    expect((await entriesOf(b)).map((row) => row.status)).toEqual(["confirmed"]);
    expect(await refusal(a.run((tx) => tx.insert(ownEntries).values(values(b))))).toMatch(
      /row-level security/,
    );
  });

  it("refuses an entry that links to another customer's entry or call", async () => {
    const { a, entryA, entryB, callA, callB } = await twoCustomers();
    expect(
      await refusal(
        a.run((tx) => tx.insert(ownEntries).values(values(a, { replacesId: entryB.id }))),
      ),
    ).toMatch(/own_entries_replaces_id_same_customer/);
    expect(
      await refusal(a.run((tx) => tx.insert(ownEntries).values(values(a, { callId: callB.id })))),
    ).toMatch(/own_entries_call_id_same_customer/);
    // Her own entry and her own call are accepted.
    await a.run((tx) =>
      tx.insert(ownEntries).values(values(a, { replacesId: entryA.id, callId: callA.id })),
    );
  });

  it("refuses an unknown status, and a read-back that is only half recorded", async () => {
    const { a, entryA } = await twoCustomers();
    expect(
      await refusal(
        a.run((tx) =>
          tx.insert(ownEntries).values(values(a, { status: "done" as OwnEntryStatus })),
        ),
      ),
    ).toMatch(/own_entries_status_check/);
    expect(
      await refusal(
        a.run((tx) =>
          tx
            .update(ownEntries)
            .set({ status: "approved" as OwnEntryStatus })
            .where(eq(ownEntries.id, entryA.id)),
        ),
      ),
    ).toMatch(/own_entries_status_check/);
    expect(
      await refusal(
        a.run((tx) => tx.insert(ownEntries).values(values(a, { confirmedAt: new Date() }))),
      ),
    ).toMatch(/own_entries_read_back_together_check/);
    expect(
      await refusal(a.run((tx) => tx.insert(ownEntries).values(values(a, { readBackSeq: 1 })))),
    ).toMatch(/own_entries_read_back_together_check/);
  });

  it("puts a correction on her list only if the entry it corrects still stands", async () => {
    const { a, entryA } = await twoCustomers();
    const now = new Date("2026-11-13T16:00:00Z");
    const pending = (replacesId: string) =>
      a
        .run((tx) =>
          tx.insert(ownEntries).values(values(a, { replacesId })).returning({ id: ownEntries.id }),
        )
        .then((rows) => rows[0]?.id ?? "");
    const [first, second] = [await pending(entryA.id), await pending(entryA.id)];
    const readBack = (confirms: string) =>
      a.run((tx) =>
        applyEntryReadBack(
          tx,
          { confirms, ends: { id: entryA.id, as: "replaced" } },
          entryA.readBackSeq ?? 1,
          now,
        ),
      );
    await readBack(first);
    // A second correction of the same entry finds it already replaced, and changes nothing.
    await readBack(second);
    const status = async (id: string) =>
      (await a.run((tx) => tx.select().from(ownEntries).where(eq(ownEntries.id, id))))[0]?.status;
    expect(await status(entryA.id)).toBe("replaced");
    expect(await status(first)).toBe("confirmed");
    expect(await status(second)).toBe("pending");
    // A step that is run twice leaves things as the first run did.
    await readBack(first);
    expect(await status(first)).toBe("confirmed");
  });

  it("takes the kind of action that cancelling will need, and still no unknown kind", async () => {
    const { a } = await twoCustomers();
    const add = (kind: string) =>
      a.run((tx) =>
        tx.insert(actions).values({
          customerId: a.customerId,
          kind: kind as "booking.cancel",
          idempotencyKey: `kind-${randomUUID()}`,
          payload: {},
          status: "cancelled",
          policyReason: "for a test",
        }),
      );
    await add("booking.cancel");
    expect(await refusal(add("booking.move"))).toMatch(/actions_kind_check/);
  });
});
