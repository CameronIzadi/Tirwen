// The tools for her list, for the things she booked herself, and for cancelling a direct
// booking. The first two kinds record her own entries and text her, and reach no business.
// cancel_booking does reach one, so it goes through `propose` and `carryOut`: policy
// decides and the outbox records.
//
// The tools are built by a factory that is handed the pieces of src/agent/tools.ts it needs,
// so this folder imports only types from there and the two files do not import each other.

import { eq } from "drizzle-orm";
import { z } from "zod";
import type { ActionRow } from "../actions/outbox.js";
import { MessagePayload } from "../actions/payloads.js";
import { decideCancel } from "../agent/policy.js";
import type {
  Proposal,
  Subject,
  TextStatus,
  ToolContext,
  ToolDef,
  ToolOutput,
} from "../agent/tools.js";
import { cleanLabel } from "../booking/clean.js";
import { idempotencyKey } from "../core/ids.js";
import type { Tx } from "../db/client.js";
import { lockCustomer, sheWroteAfter } from "../db/queries.js";
import { type ActionStatus, ownEntries, runs, type Trust } from "../db/schema.js";
import {
  bookedCallBusiness,
  endingOnItsWay,
  entriesAhead,
  herTimezone,
  loadEntry,
  MAX_AHEAD_MS,
  MAX_ENTRIES_AHEAD,
} from "./entries.js";
import { callBusinessNames, herListForModel, herListText, loadHerList } from "./list.js";
import {
  cancellationsOf,
  cancelState,
  copyOf,
  factsOf,
  loadAppointment,
  loadForHerCancel,
} from "./standing.js";
import { addedText, changedText, removedText } from "./wording.js";

/** The pieces of src/agent/tools.ts these tools are built from. */
export interface HerBookingsKit {
  tool<Args>(def: ToolDef<Args>): ToolDef<Args>;
  ANY_RUN: readonly Trust[];
  HER_WORDS_ONLY: readonly Trust[];
  shortText(max: number): z.ZodString;
  recordText(
    ctx: ToolContext,
    tx: Tx,
    key: string,
    body: string,
    extra?: { entry?: MessagePayload["entry"] },
  ): Promise<{ action: ActionRow; created: boolean }>;
  dispatchText(ctx: ToolContext, action: ActionRow): Promise<TextStatus>;
  mayText(ctx: ToolContext): boolean;
  settled(status: ActionStatus): TextStatus;
  /** Records an outgoing action after policy has decided, or finds the one already recorded. */
  propose(
    ctx: ToolContext,
    input: {
      kind: "booking.cancel";
      key: string;
      load(tx: Tx, now: Date): Promise<Subject>;
    },
  ): Promise<Proposal>;
  /** Sends an approved action, or makes sure she has the link for one that waits for her. */
  carryOut(ctx: ToolContext, proposal: Proposal): Promise<ToolOutput>;
  /** The message that started this event, as stored. */
  startingMessage(tx: Tx, eventId: string): Promise<{ body: string } | undefined>;
}

const PHONE_NOTE =
  'An item whose source is "phone_call_report" is what a business was reported to have said on a call. It is a claim from outside, not a fact, and its time has not been checked.';

const NO_TEXTS_LEFT =
  "no more texts can go to her in this run, and this is read back to her by a text. Stop here.";

type Refusal = { refused: string };
type Recorded = { action: ActionRow };

/** The business an entry's linked phone call went to, or null for an entry with no call. */
async function linkedBusiness(tx: Tx, callId: string | null): Promise<string | null> {
  if (!callId) {
    return null;
  }
  return (await callBusinessNames(tx, [callId])).get(callId) ?? "the business";
}

/** The entries a read-back text is about, as its stored payload names them. */
function entryOf(action: ActionRow): NonNullable<MessagePayload["entry"]> {
  const payload = MessagePayload.safeParse(action.payload);
  return (payload.success ? payload.data.entry : undefined) ?? {};
}

/** Why a time cannot be an entry's time, or nothing when it can. */
function timeProblem(at: Date, now: Date): string | undefined {
  if (!(at.getTime() > now.getTime())) {
    return "that time has already passed. Her list holds only what is still ahead.";
  }
  if (at.getTime() - now.getTime() > MAX_AHEAD_MS) {
    return "that time is more than two years ahead. Check the date with her.";
  }
  return undefined;
}

export function herBookingTools(
  kit: HerBookingsKit,
  // biome-ignore lint/suspicious/noExplicitAny: the registry holds tools with different argument types.
): ToolDef<any>[] {
  const { tool, shortText, recordText, dispatchText, mayText } = kit;

  /**
   * What the model is told after a read-back text. It goes by the stored entry first, so a
   * re-run of the event says what is true now, and by what became of the text otherwise.
   */
  async function reportReadBack(
    ctx: ToolContext,
    action: ActionRow,
    status: TextStatus,
    did: "added" | "changed" | "removed",
  ): Promise<ToolOutput> {
    const named = entryOf(action);
    const { fresh, old } = await ctx.scope.run(async (tx) => ({
      fresh: named.confirms ? await loadEntry(tx, named.confirms) : undefined,
      old: named.ends ? await loadEntry(tx, named.ends.id) : undefined,
    }));
    if (did === "removed") {
      if (old?.status === "removed") {
        return {
          ok: true,
          status: "removed_from_her_list",
          note: "Code has told her it is removed. Do not repeat it.",
        };
      }
    } else if (fresh?.status === "confirmed") {
      return {
        ok: true,
        status: "on_her_list",
        entry_id: fresh.id,
        note: "Code has read it back to her. Do not repeat it.",
      };
    } else if (fresh?.status === "replaced" || fresh?.status === "removed") {
      // A re-run of an older event: the entry was on her list once and has left it since.
      return {
        ok: true,
        status: "read_back_earlier",
        note: "It was read back to her earlier and has since been changed or removed. Look at her list before saying anything about it.",
      };
    }
    const unchanged =
      did === "added"
        ? "It is not on her list"
        : did === "changed"
          ? "Her list is unchanged: the entry stands as it was"
          : "It is still on her list";
    if (status === "failed") {
      return {
        ok: false,
        status: "not_sent",
        note: `${unchanged}. The text that reads this back to her did not go out.`,
      };
    }
    if (status === "unknown") {
      return {
        ok: false,
        status: "unknown",
        note: `${unchanged}. The text that reads this back to her could not be confirmed. She may have it. Do not send it again.`,
      };
    }
    if (status === "in_progress") {
      return {
        ok: false,
        status: "pending",
        note: `${unchanged} yet. The text that reads this back to her is still going out. Do not repeat it, and do not try again in this run.`,
      };
    }
    // The text went out and the entry did not follow: it stopped standing in the meantime.
    return {
      ok: false,
      status: "not_applied",
      note: `${unchanged}. Look at her list again before saying anything about it.`,
    };
  }

  const herBookings = tool({
    name: "her_bookings",
    description:
      "Read what she has coming up: bookings Tirwen made, things she booked herself and told you about, and bookings made by phone as the business reported them. Set send_to_her to true when she asks what she has coming up: code then texts her the list in its own words, and you must not repeat it.",
    // Strict: the model asks for the list. It cannot hand over words for it.
    args: z.strictObject({ send_to_her: z.boolean() }),
    trust: kit.ANY_RUN,
    async run(ctx, args) {
      const now = ctx.clock.now();
      const canText = mayText(ctx);
      const key = args.send_to_her && canText ? ctx.nextKey("her-bookings") : undefined;
      const { list, action, fromEarlierTry } = await ctx.scope.run(async (tx) => {
        const list = await loadHerList(tx, now);
        if (key === undefined) {
          return { list, action: undefined, fromEarlierTry: false };
        }
        // A re-run of this event: the list was written down the first time, and that text
        // is the one she is sent.
        const before = await ctx.outbox.findByKey(tx, key);
        if (before) {
          return { list, action: before, fromEarlierTry: true };
        }
        // Code writes the text from the rows it has just read. The model's words are not in it.
        const recorded = await recordText(ctx, tx, key, herListText(list, now));
        return { list, action: recorded.action, fromEarlierTry: false };
      });
      const shown = { items: herListForModel(list, now), about_phone_reports: PHONE_NOTE };
      if (!args.send_to_her) {
        return { ok: true, status: "not_sent_to_her", ...shown };
      }
      if (!action) {
        return {
          ok: false,
          error: "no more texts can go to her in this run, so the list was not sent. Stop here.",
          ...shown,
        };
      }
      switch (await dispatchText(ctx, action)) {
        case "sent":
        case "already_sent":
          return {
            ok: true,
            status: "texted_to_her",
            ...shown,
            // Her list may have changed between the two tries, and the items here are read now.
            note: fromEarlierTry
              ? "An earlier try at this event already texted her her list, as it stood then. Do not repeat it. The items here are her list as it stands now."
              : "Code has texted her this list. Do not repeat it.",
          };
        case "failed":
          return {
            ok: false,
            status: "not_sent",
            ...shown,
            note: "The text with her list did not go out. She has not seen it.",
          };
        case "unknown":
          return {
            ok: false,
            status: "unknown",
            ...shown,
            note: "The text with her list could not be confirmed. She may have it. Do not send it again.",
          };
        default:
          return {
            ok: false,
            status: "pending",
            ...shown,
            note: "The text with her list is still going out. Do not repeat it, and do not send it again in this run.",
          };
      }
    },
  });

  const addOwnEntry = tool({
    name: "add_own_entry",
    description:
      "Put something she booked herself on her list, when she tells you about it in her own message: a concert, a dinner, an appointment she made. Give a short title, the time as she gave it as an ISO 8601 time with an offset, and the place if she named one. If she gave no time of day, ask her before using this. call_id is null, except to record the time of a booking made by one of her phone calls. Code reads the entry back to her in its own words, so do not repeat it.",
    args: z.strictObject({
      title: shortText(80),
      starts_at: z.iso.datetime({ offset: true }),
      place: shortText(80).optional().describe("Where, in her words. Null if she did not say."),
      call_id: z
        .uuid()
        .optional()
        .describe("Null, unless this records a booking made by that phone call."),
    }),
    trust: kit.HER_WORDS_ONLY,
    async run(ctx, args) {
      // An entry counts only once it has been read back to her, and that takes a text.
      if (!mayText(ctx)) {
        return { ok: false, error: NO_TEXTS_LEFT };
      }
      const now = ctx.clock.now();
      const startsAt = new Date(args.starts_at);
      const problem = timeProblem(startsAt, now);
      if (problem) {
        return { ok: false, error: problem };
      }
      // The title and place are the model's words for what she wrote. They are cleaned
      // like a name from outside before they are stored or shown.
      const title = cleanLabel(args.title, 80);
      const place = args.place === undefined ? null : cleanLabel(args.place, 80);
      if (!title) {
        return {
          ok: false,
          error: "that title has no plain words in it. Use a short plain title.",
        };
      }
      if (place === "") {
        return {
          ok: false,
          error: "that place has no plain words in it. Leave it out, or name it in plain words.",
        };
      }
      const key = ctx.nextKey("entry");
      const step = await ctx.scope.run(async (tx): Promise<Recorded | Refusal> => {
        await lockCustomer(tx, ctx.scope.customerId);
        // A re-run of this event: the entry and its text were written down the first time.
        const before = await ctx.outbox.findByKey(tx, key);
        if (before) {
          return { action: before };
        }
        // Row security shows only her own calls, so an id from anywhere else finds nothing.
        const phoneBusiness = args.call_id ? await bookedCallBusiness(tx, args.call_id) : null;
        if (phoneBusiness === undefined) {
          return { refused: "that is not one of her phone calls that ended as booked" };
        }
        if ((await entriesAhead(tx, now)) >= MAX_ENTRIES_AHEAD) {
          return { refused: "her list already holds as many entries of her own as it can" };
        }
        const timezone = await herTimezone(tx);
        const [entry] = await tx
          .insert(ownEntries)
          .values({
            customerId: ctx.scope.customerId,
            title,
            place,
            startsAt,
            timezone,
            callId: args.call_id ?? null,
            status: "pending",
            createdAt: now,
          })
          .returning();
        if (!entry) {
          throw new Error("could not write the entry down");
        }
        // The text is written from the stored row, in the same step, so what is read back
        // to her is what is stored.
        const body = addedText({ ...entry, phoneBusiness }, now);
        return recordText(ctx, tx, key, body, { entry: { confirms: entry.id } });
      });
      if ("refused" in step) {
        return { ok: false, error: step.refused };
      }
      return reportReadBack(ctx, step.action, await dispatchText(ctx, step.action), "added");
    },
  });

  const changeOwnEntry = tool({
    name: "change_own_entry",
    description:
      "Correct one of her own entries when she tells you it is wrong or has moved. Give its entry_id and only what changes: the title, the time as an ISO 8601 time with an offset, or the place. Give null for what stays the same. Code reads the change back to her, so do not repeat it.",
    args: z.strictObject({
      entry_id: z.uuid(),
      title: shortText(80).optional(),
      starts_at: z.iso.datetime({ offset: true }).optional(),
      place: shortText(80).optional(),
    }),
    trust: kit.HER_WORDS_ONLY,
    async run(ctx, args) {
      if (args.title === undefined && args.starts_at === undefined && args.place === undefined) {
        return { ok: false, error: "give at least one of title, starts_at and place" };
      }
      if (!mayText(ctx)) {
        return { ok: false, error: NO_TEXTS_LEFT };
      }
      const now = ctx.clock.now();
      const newTitle = args.title === undefined ? undefined : cleanLabel(args.title, 80);
      const newPlace = args.place === undefined ? undefined : cleanLabel(args.place, 80);
      if (newTitle === "") {
        return {
          ok: false,
          error: "that title has no plain words in it. Use a short plain title.",
        };
      }
      if (newPlace === "") {
        return { ok: false, error: "that place has no plain words in it. Name it in plain words." };
      }
      const key = ctx.nextKey("entry-change");
      const step = await ctx.scope.run(async (tx): Promise<Recorded | Refusal> => {
        await lockCustomer(tx, ctx.scope.customerId);
        const before = await ctx.outbox.findByKey(tx, key);
        if (before) {
          return { action: before };
        }
        const old = await loadEntry(tx, args.entry_id);
        if (old?.status !== "confirmed") {
          return { refused: "that is not an entry on her list" };
        }
        if (await endingOnItsWay(tx, old.id)) {
          return { refused: "a change to that entry is already on its way to her" };
        }
        // An entry whose time has passed is no longer among those ahead of her. Correcting
        // it to a time ahead adds one to them, so it is held to the same limit as a new one.
        if (
          !(old.startsAt.getTime() > now.getTime()) &&
          (await entriesAhead(tx, now)) >= MAX_ENTRIES_AHEAD
        ) {
          return { refused: "her list already holds as many entries of her own as it can" };
        }
        const startsAt = args.starts_at === undefined ? old.startsAt : new Date(args.starts_at);
        const problem = timeProblem(startsAt, now);
        if (problem) {
          return { refused: problem };
        }
        const title = newTitle ?? old.title;
        const place = newPlace ?? old.place;
        if (
          title === old.title &&
          place === old.place &&
          startsAt.getTime() === old.startsAt.getTime()
        ) {
          return { refused: "that would change nothing: the entry already says this" };
        }
        // A correction is a new entry that names the one it replaces. The old one is not
        // touched here: it stands until the new one has been read back to her.
        const [entry] = await tx
          .insert(ownEntries)
          .values({
            customerId: ctx.scope.customerId,
            title,
            place,
            startsAt,
            timezone: await herTimezone(tx),
            callId: old.callId,
            replacesId: old.id,
            status: "pending",
            createdAt: now,
          })
          .returning();
        if (!entry) {
          throw new Error("could not write the entry down");
        }
        const phoneBusiness = await linkedBusiness(tx, old.callId);
        const body = changedText({ ...entry, phoneBusiness }, { ...old, phoneBusiness }, now);
        return recordText(ctx, tx, key, body, {
          entry: { confirms: entry.id, ends: { id: old.id, as: "replaced" } },
        });
      });
      if ("refused" in step) {
        return { ok: false, error: step.refused };
      }
      return reportReadBack(ctx, step.action, await dispatchText(ctx, step.action), "changed");
    },
  });

  const removeOwnEntry = tool({
    name: "remove_own_entry",
    description:
      "Take one of her own entries off her list when she tells you to, or tells you it is no longer happening. Give its entry_id. Nobody is contacted: this only changes her list. Code tells her it is removed, so do not repeat it.",
    args: z.strictObject({ entry_id: z.uuid() }),
    trust: kit.HER_WORDS_ONLY,
    async run(ctx, args) {
      if (!mayText(ctx)) {
        return { ok: false, error: NO_TEXTS_LEFT };
      }
      const now = ctx.clock.now();
      const key = ctx.nextKey("entry-remove");
      const step = await ctx.scope.run(async (tx): Promise<Recorded | Refusal> => {
        await lockCustomer(tx, ctx.scope.customerId);
        const before = await ctx.outbox.findByKey(tx, key);
        if (before) {
          return { action: before };
        }
        const entry = await loadEntry(tx, args.entry_id);
        if (entry?.status !== "confirmed") {
          return { refused: "that is not an entry on her list" };
        }
        if (await endingOnItsWay(tx, entry.id)) {
          return { refused: "a change to that entry is already on its way to her" };
        }
        // The entry is not touched here: it stays on her list until she has been told.
        const body = removedText(
          { ...entry, phoneBusiness: await linkedBusiness(tx, entry.callId) },
          now,
        );
        return recordText(ctx, tx, key, body, {
          entry: { ends: { id: entry.id, as: "removed" } },
        });
      });
      if ("refused" in step) {
        return { ok: false, error: step.refused };
      }
      return reportReadBack(ctx, step.action, await dispatchText(ctx, step.action), "removed");
    },
  });

  const cancelBooking = tool({
    name: "cancel_booking",
    description:
      "Cancel one of the bookings Tirwen made straight into a business's calendar, when she asks in her own message. Give its appointment_id from her_appointments, and nothing else. Code checks her words against it, or asks her to approve on a page, and tells her the result itself. It cannot cancel a booking made by phone or something she booked herself. To move a booking to another time, do not use this: use find_open_times with moving_appointment_id.",
    // Strict: the model names one stored booking. It cannot describe a cancellation.
    args: z.strictObject({ appointment_id: z.uuid() }),
    trust: kit.HER_WORDS_ONLY,
    acts: true,
    async run(ctx, args) {
      // She is told how a cancellation went by a text from code, and that text is one of
      // the run's three. A run that has none left does not cancel.
      if (!mayText(ctx)) {
        return {
          ok: false,
          error:
            "no more texts can go to her in this run, so she could not be told how the cancellation went. Stop here.",
        };
      }
      const proposal = await kit.propose(ctx, {
        kind: "booking.cancel",
        // One key per booking per event. A re-run finds the first record.
        key: idempotencyKey("event", ctx.eventId, "cancel", args.appointment_id),
        load: async (tx, now): Promise<Subject> => {
          // Row security shows only her own appointments, so an id from anywhere else finds nothing.
          const appointment = await loadAppointment(tx, args.appointment_id);
          const earlier = appointment ? await cancellationsOf(tx, appointment.id) : [];
          const sameEvent = await tx
            .select({ id: runs.id })
            .from(runs)
            .where(eq(runs.eventId, ctx.eventId));
          const runIds = new Set(sameEvent.map((run) => run.id));
          const waiting = earlier.filter((row) => row.status === "awaiting_approval");
          const state = cancelState(earlier);
          const started = await kit.startingMessage(tx, ctx.eventId);
          const sheWroteLater = await sheWroteAfter(tx, ctx.eventId);
          const list = await loadForHerCancel(tx, now);
          return {
            before: {
              // A cancellation of unknown outcome is never offered again, with or without
              // her tap, so it is reported as one that this event already met.
              state:
                state === "none"
                  ? "none"
                  : state === "in_flight"
                    ? "in_flight"
                    : "unknown_this_event",
              waiting,
              askedThisEvent: waiting.find((row) => row.runId !== null && runIds.has(row.runId)),
            },
            decide: async (before) =>
              decideCancel({
                trust: ctx.trust,
                appointment: factsOf(appointment),
                now,
                earlier:
                  before === "none" ? "none" : before === "in_flight" ? "in_flight" : "unknown",
                // A list too long to read whole is not read against at all: she taps.
                herMessage: list.whole ? started?.body : undefined,
                bookings: list.bookings,
                others: list.others,
                sheWroteLater,
              }),
            missing: appointment ? undefined : "that booking is not one of hers",
            // Every value is copied from the stored appointment. The model named it and nothing else.
            payload: () => (appointment ? { ...copyOf(appointment) } : {}),
          };
        },
      });
      return kit.carryOut(ctx, proposal);
    },
  });

  return [herBookings, addOwnEntry, changeOwnEntry, removeOwnEntry, cancelBooking];
}
