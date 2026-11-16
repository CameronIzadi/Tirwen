import { and, asc, desc, eq, gt, inArray, isNull, or, sql } from "drizzle-orm";
import { z } from "zod";
import type { ActionRow, Outbox } from "../actions/outbox.js";
import {
  BookingPayload,
  CallPayload,
  CancelPayload,
  MessagePayload,
  PaymentPayload,
} from "../actions/payloads.js";
import type { ApprovalSummary, Approvals } from "../approvals/service.js";
import { cleanClientName, cleanLabel } from "../booking/clean.js";
import type { BookingDesk } from "../booking/desk.js";
import { chooseSlots, matchesService } from "../booking/search.js";
import type { OpenSlot } from "../booking/types.js";
import {
  bookingSummary,
  lengthMinutes,
  offerForModel,
  offerLine,
  optionsText,
  whenText,
} from "../booking/wording.js";
import type { Clock } from "../core/clock.js";
import { idempotencyKey } from "../core/ids.js";
import type { Tx } from "../db/client.js";
import {
  customerPhone,
  listIsTaken,
  lockCustomer,
  sheWroteAfter,
  untoldBookingResults,
} from "../db/queries.js";
import {
  type ActionStatus,
  actions,
  agreements,
  appointments,
  businesses,
  calls,
  connectedBusinesses,
  customerCards,
  events,
  // Under another name: find_open_times has a local called `places`.
  places as foundPlaces,
  messages,
  observations,
  offers,
  runs,
  type Trust,
  tasks,
  upkeepItems,
} from "../db/schema.js";
import { ClaimLost, type Scope } from "../db/scope.js";
import { MessageReceived } from "../events/types.js";
import {
  type AppointmentRow,
  cancellationsOf,
  cancelState,
  copyOf,
  factsOf,
  loadAppointment,
} from "../her-bookings/standing.js";
import { herBookingTools } from "../her-bookings/tools.js";
import { cancelSummary, moveOptionsText, moveSummary } from "../her-bookings/wording.js";
import type { PictureKeeper } from "../pictures/keeper.js";
import { pictureTools } from "../pictures/tools.js";
import type { PictureMaking } from "../pictures/types.js";
import type { PlaceDesk } from "../places/desk.js";
import { placeTools } from "../places/tools.js";
import type { ProductDesk } from "../products/desk.js";
import { productTools } from "../products/tools.js";
import { safeErrorText } from "../secrets/redact.js";
import { secretPlaceholder } from "../secrets/vault.js";
import type { TimerSettings } from "../timers/settings.js";
import { TIMER_TOOLS } from "../timers/tools.js";
import { readArguments } from "./arguments.js";
import type { ToolSpec } from "./model.js";
import {
  allowMessageToCustomer,
  bookingStands,
  type Decision,
  decideBooking,
  decideCall,
  decideMove,
  decidePayment,
  type Earlier,
  groundInHerWords,
  normaliseName,
  OFFER_LIFE_MS,
} from "./policy.js";

/** What a tool gets. Note what is missing: no tool can name a customer. The scope is fixed by code. */
export interface ToolContext {
  scope: Scope;
  trust: Trust;
  runId: string;
  eventId: string;
  conversationId: string;
  clock: Clock;
  outbox: Outbox;
  approvals: Approvals;
  /** Asks connected businesses what is open. The only way a tool reaches a booking platform. */
  booking: BookingDesk;
  /**
   * Her own recent messages, as stored. Empty unless her message started this run.
   * Code checks claims like "she named this business" against these.
   */
  herWords: string[];
  /** A stable key for the nth use of a tool in this event, so a re-run does not send twice. */
  nextKey(label: string): string;
  /** Set when the customer has been sent a text in this run, or already had it from an earlier run. */
  replied: boolean;
  /** How many replies this run has tried to send her. Capped, so a run cannot flood her. */
  textsTried: number;
  /** Set when a text to her could not be confirmed. No more texts go out for this event. */
  textUnconfirmed: boolean;
  /** How many approval links this run has sent her. Capped too. */
  approvalsAsked: number;
  /** How many times this run has asked businesses what is open. Capped, so their calendars are not hammered. */
  looksTried: number;
  /** Searches for places. The only way a tool reaches a place-search provider. */
  places: PlaceDesk;
  /** How many times this run has searched for places. Capped: each search costs money. */
  searchesTried?: number;
  /** Searches for products. The only way a tool reaches a product catalogue. Left out, none is connected. */
  products?: ProductDesk | undefined;
  /** How many times this run has searched for products. Capped: each search costs money. */
  productSearchesTried?: number;
  /**
   * The booking results code has sent her in this run, or may have: the booking's action
   * and the stored words. Kept apart from "no more texts": the run may still answer her,
   * but not by saying one of these again.
   */
  resultsSent?: Map<string, string>;
  /**
   * Set when a booking result that code sent again at the start of this run could not be
   * confirmed. The run may still answer her, but starts no call, payment or booking: it
   * is the same guard as after any text that could not be confirmed, without the ban on
   * replying.
   */
  resultUnconfirmed?: boolean;
  /**
   * Set when a reply was refused for repeating a booking result, until a reply goes. The
   * model was asked to write its answer again, so a plain answer that follows is sent even
   * though code has already texted her in this run.
   */
  rewriteOwed?: boolean;
  /**
   * What the last reply_to_customer call that reached its handler gave as `finished`. The
   * runner clears it before it carries out an answer and reads it afterwards, to decide
   * whether the model is asked again. It decides nothing else: no tool and no check
   * reads it.
   */
  replyFinished?: boolean | undefined;
  /**
   * The ids of her pictures this run has been handed to look at: the ones shown with the
   * message that started it, and the ones look_at_pictures granted. A picture is handed
   * over once in a run.
   */
  picturesInView?: Set<string> | undefined;
  /** How many pictures look_at_pictures has granted in this run. Capped: each costs tokens on every later call. */
  picturesLooked?: number | undefined;
  /** Tool failures, kept for the run's record. The model is told only that the tool failed. */
  toolErrors: string[];
  /** Set by executeTool for the length of one tool call: whether that tool is marked `acts`. */
  actingTool?: boolean;
  /** The limits on watches, for the tools that make one. Left out, the defaults apply. */
  timerSettings?: TimerSettings | undefined;
  /** Keeps and deletes her pictures. Left out where pictures are not kept. */
  pictureKeeper?: PictureKeeper | undefined;
  /** The limits on making pictures and the way to start the work. Left out, no maker is wired. */
  pictureMaking?: PictureMaking | undefined;
}

/** The most replies one run may try to send the customer. Interrupt rarely. */
export const MAX_TEXTS_PER_RUN = 3;
/** The most approval links one run may send her. */
export const MAX_APPROVALS_PER_RUN = 2;
/** How long a call or payment that could not be confirmed makes a repeat need her tap. */
const UNCONFIRMED_WINDOW_MS = 24 * 60 * 60_000;
/** How long a call with no result yet is taken to be still under way. */
const CALL_UNDER_WAY_MS = 30 * 60_000;
/** The most times one run may ask the connected businesses what is open. */
const MAX_LOOKS_PER_RUN = 2;
/** The most open times one text shows her, and the most from one place. */
const MAX_OFFERS = 6;
const MAX_OFFERS_PER_PLACE = 3;
/** The most connected businesses one look asks, and the most services tried at each. */
const MAX_PLACES = 10;
const MAX_SERVICES_PER_PLACE = 2;
/** Option numbers stay at two digits. Past this they start again at 1. */
const MAX_OPTION_NUMBER = 99;
/** The longest stretch of time one look covers. */
const MAX_WINDOW_MS = 14 * 24 * 60 * 60_000;

export type ToolOutput = Record<string, unknown>;
type BusinessRow = typeof businesses.$inferSelect;
type OfferRow = typeof offers.$inferSelect;

export interface ToolDef<Args> {
  name: string;
  description: string;
  args: z.ZodType<Args>;
  /** Which kinds of run may use this tool. */
  trust: readonly Trust[];
  /**
   * True for a tool that can book, cancel, move, call or pay: one that reaches someone
   * other than her or spends money. In this code that is every tool whose handler goes
   * through `propose`, and the two picture tools that act without it: make_pictures,
   * which records its own action, and delete_my_pictures, which cannot be undone. The
   * runner hands the step to the acting model when the first model
   * asks for one (see runModel in src/agent/runner.ts). `propose` refuses a tool that is
   * not marked, and test/architecture.test.ts fails on one, so the mark is not kept right
   * by memory.
   */
  acts?: true;
  run(ctx: ToolContext, args: Args): Promise<ToolOutput>;
}

function tool<Args>(def: ToolDef<Args>): ToolDef<Args> {
  return def;
}

const ANY_RUN: readonly Trust[] = ["customer", "third_party", "system"];
const HER_WORDS_ONLY: readonly Trust[] = ["customer"];

const shortText = (max: number) => z.string().trim().min(1).max(max);

const SENSITIVE_FIELD = /birth|dob|insur|card|cvv|ssn|social|passw|passcode|pin\b/i;

export type TextStatus = "sent" | "already_sent" | "in_progress" | "failed" | "unknown";

/** What became of a text that an earlier run of this event already recorded. */
function settled(status: ActionStatus): TextStatus {
  switch (status) {
    case "sent":
      return "already_sent";
    case "unknown":
      return "unknown";
    case "failed":
    case "cancelled":
      return "failed";
    default:
      return "in_progress";
  }
}

/** Writes a text to the customer down, ready to send. Call inside her scope. */
function recordText(
  ctx: ToolContext,
  tx: Tx,
  key: string,
  body: string,
  extra: {
    sealed?: Record<string, string>;
    approval?: { id: string; actionId: string; ttlMinutes: number };
    options?: { retires: string[]; moves?: string };
    places?: { retires: string[]; retiresOffers: string[] };
    about?: string[];
    entry?: MessagePayload["entry"];
    pictures?: MessagePayload["pictures"];
    shows?: MessagePayload["shows"];
  } = {},
) {
  return ctx.outbox.record(tx, {
    customerId: ctx.scope.customerId,
    runId: ctx.runId,
    kind: "message.send",
    idempotencyKey: key,
    payload: { conversationId: ctx.conversationId, body, ...extra },
    status: "approved",
    grant: allowMessageToCustomer(),
  });
}

/** Whether this run may still try to send her a text of any kind. */
function mayText(ctx: ToolContext): boolean {
  return !ctx.textUnconfirmed && ctx.textsTried < MAX_TEXTS_PER_RUN;
}

/** Notes on the run what became of a text to her. */
function noteText(ctx: ToolContext, status: TextStatus): TextStatus {
  if (status === "unknown") {
    ctx.textUnconfirmed = true;
  } else if (status !== "failed") {
    ctx.replied = true;
  }
  return status;
}

/**
 * Sends a recorded text. Every send counts against the run's limit on texts, whoever wrote
 * the words: a reply from the model or an approval text from code.
 */
async function dispatchText(ctx: ToolContext, action: ActionRow): Promise<TextStatus> {
  ctx.textsTried += 1;
  const result = await ctx.outbox.dispatch(ctx.scope, action.id);
  // "skipped" means there was nothing left to send: an earlier try got here first.
  return noteText(ctx, result.status === "skipped" ? settled(action.status) : result.status);
}

/**
 * Remembers, for the rest of the run, the words code has just sent her about a booking or
 * may have, so that a reply does not say them a second time.
 */
async function rememberResult(ctx: ToolContext, action: ActionRow): Promise<void> {
  if (action.kind !== "booking.make" && action.kind !== "booking.cancel") {
    return;
  }
  const texts = await ctx.scope.run((tx) =>
    tx
      .select({ payload: actions.payload })
      .from(actions)
      .where(
        and(
          eq(actions.kind, "message.send"),
          inArray(actions.status, ["sent", "unknown"]),
          sql`${actions.payload}->>'about' = ${action.id}`,
        ),
      ),
  );
  for (const { payload } of texts) {
    if (payload.notice === true && typeof payload.body === "string" && payload.body) {
      ctx.resultsSent ??= new Map();
      ctx.resultsSent.set(action.id, payload.body);
    }
  }
}

/** Records a text to the customer and sends it. A re-run of the event finds the first record. */
async function sendToCustomer(ctx: ToolContext, key: string, body: string): Promise<TextStatus> {
  const { action, carried } = await ctx.scope.run(async (tx) => {
    // A reply that carries, word for word, a booking result she has not been told is
    // recorded as a text about that booking. Once it is sent she counts as told, and code
    // does not send her the same result again.
    // One reply can carry several, and counts for every one of them.
    const untold = await untoldBookingResults(tx);
    const telling = untold
      .filter((result) => body.includes(result.body))
      .map((result) => result.bookingActionId);
    const recorded = await recordText(
      ctx,
      tx,
      key,
      body,
      telling.length > 0 ? { about: telling } : {},
    );
    // What she is sent is the text on record. On a second try at an event that is the
    // first try's text, whatever this try proposed in its place.
    const stored = recorded.action.payload.body;
    return {
      ...recorded,
      carried: untold.filter(
        (result) => typeof stored === "string" && stored.includes(result.body),
      ),
    };
  });
  const status = await dispatchText(ctx, action);
  if (status !== "failed") {
    // She has these results now, or may have. The model does not get to say them a
    // second time in this run.
    for (const result of carried) {
      ctx.resultsSent ??= new Map();
      ctx.resultsSent.set(result.bookingActionId, result.body);
    }
  }
  return status;
}

async function loadBusiness(tx: Tx, businessId: string): Promise<BusinessRow | undefined> {
  const [row] = await tx.select().from(businesses).where(eq(businesses.id, businessId)).limit(1);
  return row;
}

export interface EarlierActions {
  state: Earlier;
  /** Requests of this kind to this business that are still waiting for her tap. */
  waiting: ActionRow[];
  /** One of those that this same event asked for. It is pointed at, not replaced. */
  askedThisEvent: ActionRow | undefined;
}

/**
 * What already happened with this kind of action to this business. Code checks this, so
 * "do not try again" is never left to the model.
 */
async function earlierActions(
  tx: Tx,
  kind: "call.place" | "payment.make",
  business: BusinessRow,
  now: Date,
  eventId: string,
): Promise<EarlierActions> {
  // Two entries in her list can be one place: the same number, or the same name with
  // different spacing. An earlier try to any of them counts.
  const name = normaliseName(business.name);
  const listed = await tx
    .select({ id: businesses.id, name: businesses.name, phone: businesses.phone })
    .from(businesses)
    .limit(500);
  const samePlace = listed
    .filter(
      (other) =>
        other.id === business.id ||
        (business.phone !== null && other.phone === business.phone) ||
        normaliseName(other.name) === name,
    )
    .map((other) => other.id);

  const since = new Date(now.getTime() - UNCONFIRMED_WINDOW_MS);
  // Everything of this kind that is still open, however old, and everything whose state
  // last changed inside the window. The window runs from the last change, not from when
  // the action was first recorded, so a send that was delayed does not shorten it.
  const candidates = await tx
    .select()
    .from(actions)
    .where(
      and(
        eq(actions.kind, kind),
        or(
          gt(actions.updatedAt, since),
          inArray(actions.status, ["awaiting_approval", "approved", "sending"]),
        ),
      ),
    );
  // An earlier call counts if it went to this number, whatever is on file for that
  // business today. A number that was changed afterwards does not hide the call.
  const rows = candidates.filter(
    (row) =>
      (row.businessId !== null && samePlace.includes(row.businessId)) ||
      (kind === "call.place" && business.phone !== null && row.payload.toNumber === business.phone),
  );
  const rowIds = new Set(rows.map((row) => row.id));
  const sameEvent = await tx.select({ id: runs.id }).from(runs).where(eq(runs.eventId, eventId));
  const runIds = new Set(sameEvent.map((run) => run.id));
  const fromThisEvent = (row: ActionRow) => row.runId !== null && runIds.has(row.runId);

  const waiting = rows.filter((row) => row.status === "awaiting_approval");
  const askedThisEvent = waiting.find(fromThisEvent);
  const result = (state: Earlier): EarlierActions => ({ state, waiting, askedThisEvent });

  if (rows.some((row) => row.status === "approved" || row.status === "sending")) {
    return result("in_flight");
  }
  // A call that was placed and has not reported back yet.
  const open =
    kind === "call.place"
      ? (
          await tx
            .select({
              createdAt: calls.createdAt,
              businessId: calls.businessId,
              actionId: calls.actionId,
            })
            .from(calls)
            .where(and(eq(calls.status, "in_progress"), gt(calls.createdAt, since)))
        ).filter((call) => samePlace.includes(call.businessId) || rowIds.has(call.actionId))
      : [];
  if (open.some((call) => now.getTime() - call.createdAt.getTime() < CALL_UNDER_WAY_MS)) {
    return result("in_flight");
  }
  const unknown = rows.filter((row) => row.status === "unknown");
  if (unknown.some(fromThisEvent)) {
    return result("unknown_this_event");
  }
  // A call that never reported back counts as unconfirmed too.
  return result(unknown.length > 0 || open.length > 0 ? "unknown_recently" : "none");
}

/** What the model is told about an action that already exists. */
function describeExisting(action: ActionRow): ToolOutput {
  switch (action.status) {
    case "awaiting_approval":
      return {
        ok: true,
        status: "waiting_for_her_approval",
        note: "She has been sent an approval link. Do not ask again.",
      };
    case "approved":
    case "sending":
      return { ok: true, status: "in_progress" };
    case "sent":
      if (action.kind === "booking.make") {
        // A booking has its answer at once, and code tells her itself.
        if (action.payload.moves !== undefined) {
          return {
            ok: true,
            status: "booked",
            note: "The new time is booked. Code releases her old time and tells her how the whole move went. Do not repeat it, and do not call cancel_booking.",
          };
        }
        return {
          ok: true,
          status: "booked",
          note: "It is booked. Code sends her the confirmation. Do not repeat it.",
        };
      }
      if (action.kind === "booking.cancel") {
        return {
          ok: true,
          status: "cancelled",
          note: "It is cancelled. Code sends her the result. Do not repeat it.",
        };
      }
      return {
        ok: true,
        status: action.kind === "call.place" ? "calling" : "sent",
        note: "You will get the result as a later event.",
      };
    case "unknown":
      return {
        ok: false,
        status: "unknown",
        note: "It could not be confirmed. It is not tried again. She has been told.",
      };
    case "cancelled":
      return {
        ok: false,
        status: "withdrawn",
        note: "This request was withdrawn. Nothing is waiting.",
      };
    default:
      return { ok: false, status: action.status, note: "She has been told. Do not try again." };
  }
}

/**
 * The words on the approval page. Built by code from the stored action, never from what
 * the model said this time, so the page always describes the action her tap will release.
 */
function summaryFor(action: ActionRow, business: BusinessRow | undefined): ApprovalSummary {
  if (action.kind === "booking.make") {
    // The place, the service, the person, the time, the price and any fee, all from the
    // stored action. Nothing moves when she taps, so no amount is shown as a charge.
    const payload = BookingPayload.parse(action.payload);
    // A move's page names both times, and the fee on the old one when there is one.
    return payload.moves
      ? moveSummary(payload, payload.moves, payload.repeatAfterUnknown === true)
      : bookingSummary(payload, payload.repeatAfterUnknown === true);
  }
  if (action.kind === "booking.cancel") {
    // The place, the service, the person and the time, from the stored action.
    return cancelSummary(CancelPayload.parse(action.payload));
  }
  const listed = business?.name ?? "this business";
  if (action.kind === "call.place") {
    const payload = CallPayload.parse(action.payload);
    // A place a search found is named as the list named it. Her list may hold that
    // number under another name, and the page must name what she was shown.
    const name = payload.placeName ?? listed;
    const firstHealthShare = payload.shareHealth && !business?.healthSharingApprovedAt;
    // The number is on the page because her tap covers this number and no other. The
    // time and notes are there too, since they are what the call will ask for.
    const lines = [
      `Tirwen will phone ${name} at ${payload.toNumber} to book ${payload.service}.`,
      `Asking for: ${payload.when}.`,
    ];
    if (payload.placeAddress) {
      // A place a search found: the address is how she tells it from another of that name.
      lines.splice(1, 0, `Address: ${payload.placeAddress}.`);
    }
    if (payload.notes) {
      lines.push(`Notes for the call: ${payload.notes}`);
    }
    if (payload.repeatAfterUnknown) {
      lines.push("An earlier call could not be confirmed, so it may have gone through.");
    }
    if (firstHealthShare) {
      lines.push(
        "The office needs your date of birth and insurance details to book.",
        "Approving lets Tirwen give them to this office, for this and later bookings.",
      );
    }
    const title = firstHealthShare
      ? `Share your date of birth and insurance with ${name}?`
      : payload.repeatAfterUnknown
        ? `Call ${name} again?`
        : `Call ${name}?`;
    return { title, lines };
  }
  const name = listed;
  const payload = PaymentPayload.parse(action.payload);
  const lines = [payload.what];
  if (payload.repeatAfterUnknown) {
    lines.push("An earlier payment could not be confirmed, so it may have gone through.");
  }
  return {
    title: payload.repeatAfterUnknown ? `Pay ${name} again?` : `Pay ${name}?`,
    lines,
    amountCents: payload.amountCents,
  };
}

/**
 * Makes sure an action that is waiting for her has one live approval link, and that she
 * has been sent it. Code writes the text that carries the link, and the link is sealed
 * until send time. The model sees neither.
 */
async function ensureApprovalLink(ctx: ToolContext, action: ActionRow): Promise<ToolOutput> {
  if (action.status !== "awaiting_approval") {
    return describeExisting(action);
  }
  const canText = mayText(ctx);
  const step = await ctx.scope.run(async (tx) => {
    const live = await ctx.approvals.liveApproval(tx, action.id);
    if (live) {
      // A link exists already. Find the text that carries it, to see what became of it.
      const text = await ctx.outbox.findByKey(tx, idempotencyKey("approval-link", live.id));
      const sameEvent = await tx
        .select({ id: runs.id })
        .from(runs)
        .where(eq(runs.eventId, ctx.eventId));
      const ours = text?.runId != null && sameEvent.some((run) => run.id === text.runId);
      return { text, fresh: false, ours };
    }
    if (!canText) {
      return "no_texts_left" as const;
    }
    if (ctx.approvalsAsked >= MAX_APPROVALS_PER_RUN) {
      return "out_of_links" as const;
    }
    const business = action.businessId ? await loadBusiness(tx, action.businessId) : undefined;
    const summary = summaryFor(action, business);
    const created = await ctx.approvals.create(tx, { action, summary });
    // The link and the text that carries it are written in one step. A crash cannot
    // leave a live link that no text will ever deliver: housekeeping sends what is recorded.
    const body = [
      summary.title,
      ...summary.lines,
      `Approve here: ${secretPlaceholder("approval_link")}`,
      `The link works once and expires in ${created.ttlMinutes} minutes.`,
    ].join("\n");
    const { action: text } = await recordText(
      ctx,
      tx,
      idempotencyKey("approval-link", created.approvalId),
      body,
      // The outbox starts the link's clock when this text is sent, refuses to send it once
      // the request has stopped waiting, and withdraws the request if the send clearly fails.
      {
        sealed: { approval_link: created.sealedLink },
        approval: { id: created.approvalId, actionId: action.id, ttlMinutes: created.ttlMinutes },
      },
    );
    return { text, fresh: true, ours: true };
  });
  if (step === "no_texts_left") {
    return {
      ok: false,
      error:
        "no more texts can go to her in this run, so she cannot be sent an approval link. Stop here.",
    };
  }
  if (step === "out_of_links") {
    return { ok: false, error: "this run has already asked her to approve enough. Stop here." };
  }
  if (step.fresh) {
    ctx.approvalsAsked += 1;
  }
  if (!step.text) {
    // A live link with no text on record can never be delivered. Withdraw the request.
    await ctx.scope.run(async (tx) => {
      await lockCustomer(tx, ctx.scope.customerId);
      await ctx.outbox.cancelWaiting(tx, action.id, "its approval link had no text to carry it");
      await ctx.approvals.voidFor(tx, action.id);
    });
    return NOT_SENT;
  }
  let status: TextStatus;
  if (step.text.status !== "approved") {
    // The text was dealt with earlier. Report what became of it. Only a text this same
    // event sent counts against this run: an older event's trouble is not this run's.
    status = settled(step.text.status);
    if (step.ours) {
      noteText(ctx, status);
    }
  } else if (canText) {
    status = await dispatchText(ctx, step.text);
  } else {
    // It is written down and housekeeping will send it. This run sends no more texts.
    return {
      ok: true,
      status: "waiting_for_her_approval",
      note: "Her approval link has not gone out yet. It will be sent shortly. Do not ask again.",
    };
  }
  if (status === "failed") {
    // The outbox withdrew the request in the same step that marked the text as failed.
    return NOT_SENT;
  }
  if (status === "unknown") {
    return {
      ok: true,
      status: "waiting_for_her_approval",
      note: "The text with her approval link could not be confirmed. She may not have it. Do not send another.",
    };
  }
  return describeExisting(action);
}

const NOT_SENT: ToolOutput = {
  ok: false,
  status: "not_sent",
  note: "The text with her approval link could not be sent, so nothing is waiting. Do not try again in this run.",
};

export type Proposal = { kind: "denied"; reason: string } | { kind: "action"; action: ActionRow };

/**
 * What one proposal is about, loaded inside the deciding transaction: what happened before
 * at the same place, how policy decides, and what would be written down.
 */
export interface Subject {
  /** The business in her own list that a call or payment is for. A booking has none. */
  businessId?: string | undefined;
  before: EarlierActions;
  decide(earlier: Earlier): Promise<Decision>;
  /** Why nothing can be recorded even where policy would allow it, when there is such a reason. */
  missing?: string | undefined;
  /** The payload to store. "repeat" is true when an earlier try could not be confirmed. */
  payload(repeat: boolean): Record<string, unknown>;
}

const NOTHING_BEFORE: EarlierActions = { state: "none", waiting: [], askedThisEvent: undefined };

/**
 * Records a call, a payment, a booking or a cancellation, or finds the one already recorded. Everything is
 * decided in one transaction: what happened before, what policy says, and what is written
 * down. Transactions for one customer take turns, so two requests that arrive together
 * cannot both find nothing and both go ahead.
 */
export async function propose(
  ctx: ToolContext,
  input: {
    kind: "call.place" | "payment.make" | "booking.make" | "booking.cancel";
    key: string;
    load(tx: Tx, now: Date): Promise<Subject>;
  },
): Promise<Proposal> {
  mustBeActing(ctx);
  const now = ctx.clock.now();
  return ctx.scope.run(async (tx): Promise<Proposal> => {
    await lockCustomer(tx, ctx.scope.customerId);
    // A re-run of this event reaches the same key. Report what already happened.
    const existing = await ctx.outbox.findByKey(tx, input.key);
    if (existing) {
      return { kind: "action", action: existing };
    }
    // Texting is how she is told how a call or payment went. Once a text to her could not
    // be confirmed, this run starts no more of them: it could not tell her the outcome,
    // and each failure would send her another notice.
    if (ctx.textUnconfirmed || ctx.resultUnconfirmed) {
      return {
        kind: "denied",
        reason: "a text to her could not be confirmed, so nothing more is started for this event",
      };
    }
    const subject = await input.load(tx, now);
    const before = subject.before;
    // Asked twice while handling one event: point at the request that is already waiting.
    if (before.askedThisEvent) {
      return { kind: "action", action: before.askedThisEvent };
    }
    const verdict = await subject.decide(before.state);
    if (verdict.decision === "deny") {
      return { kind: "denied", reason: verdict.reason };
    }
    if (subject.missing) {
      return { kind: "denied", reason: subject.missing };
    }
    if (verdict.decision === "needs_approval" && ctx.approvalsAsked >= MAX_APPROVALS_PER_RUN) {
      return { kind: "denied", reason: "this run has already asked her to approve enough" };
    }
    // Asking her takes a text. A run that may send no more texts cannot ask.
    if (verdict.decision === "needs_approval" && !mayText(ctx)) {
      return {
        kind: "denied",
        reason: "this needs her approval, and no more texts can go to her in this run",
      };
    }
    // Her newer request replaces an older one still waiting for her tap, and ends its link.
    // But not while that link may still be on its way to her: a text cannot be called
    // back, and it would arrive carrying a dead link. That covers a text being sent right
    // now, and one whose outcome is unknown while its link is still live.
    const inDoubt = await tx
      .select({ payload: actions.payload, status: actions.status })
      .from(actions)
      .where(
        and(eq(actions.kind, "message.send"), inArray(actions.status, ["sending", "unknown"])),
      );
    for (const old of before.waiting) {
      let linkMayArrive = false;
      for (const text of inDoubt) {
        const carried = MessagePayload.safeParse(text.payload);
        const link = carried.success ? carried.data.approval : undefined;
        if (link?.actionId !== old.id) {
          continue;
        }
        if (text.status === "sending" || (await ctx.approvals.isLive(tx, link.id))) {
          linkMayArrive = true;
        }
      }
      if (linkMayArrive) {
        return { kind: "action", action: old };
      }
      if (!(await ctx.outbox.cancelWaiting(tx, old.id, "replaced by a newer request"))) {
        return {
          kind: "denied",
          reason: "she has just approved an earlier request, and it is going out",
        };
      }
      await ctx.approvals.voidFor(tx, old.id);
    }
    const base = {
      customerId: ctx.scope.customerId,
      runId: ctx.runId,
      kind: input.kind,
      businessId: subject.businessId,
      idempotencyKey: input.key,
      payload: subject.payload(before.state === "unknown_recently"),
    };
    const { action } =
      verdict.decision === "allow"
        ? await ctx.outbox.record(tx, { ...base, status: "approved", grant: verdict.grant })
        : await ctx.outbox.record(tx, {
            ...base,
            status: "awaiting_approval",
            reason: verdict.reason,
          });
    return { kind: "action", action };
  });
}

/** Sends an approved action, or makes sure she has the link for one that waits for her. */
async function carryOut(ctx: ToolContext, proposal: Proposal): Promise<ToolOutput> {
  if (proposal.kind === "denied") {
    return { ok: false, reason: proposal.reason };
  }
  const action = proposal.action;
  if (action.status === "awaiting_approval") {
    return ensureApprovalLink(ctx, action);
  }
  if (action.status !== "approved") {
    return describeExisting(action);
  }
  const result = await ctx.outbox.dispatch(ctx.scope, action.id);
  // A cancellation is told to her the same way a booking is, so everything below that
  // counts and remembers a booking's result does the same for a cancellation's.
  const toldByCode = action.kind === "booking.make" || action.kind === "booking.cancel";
  // The text that tells her how a booking went is code's, in fixed words. If it clearly
  // did not go out, the same stored words are sent once more here, as a recorded text of
  // its own. Whether she is told does not hang on what the model says next, or on whether
  // it has already replied in this run.
  if (toldByCode && result.status !== "skipped" && result.notice === "failed") {
    const again = await ctx.outbox.tellBookingResult(ctx.scope, action.id, `again:${ctx.eventId}`);
    // An earlier try at this event that could not be confirmed is still not confirmed.
    result.notice =
      again === "skipped" ? "failed" : again === "unconfirmed_before" ? "unknown" : again;
  }
  switch (result.status) {
    case "sent":
      // A booking's confirmation is a text from code. It counts as her answer for this
      // run and as one of the run's texts, and if it could not be confirmed the run texts
      // no more, as after any text.
      // A confirmation that clearly did not go out is not counted: the model is told
      // to tell her itself, and must have a text left to do it with.
      if (result.notice === "sent" || result.notice === "unknown") {
        ctx.textsTried += 1;
        await rememberResult(ctx, action);
      }
      if (result.notice === "sent") {
        ctx.replied = true;
      } else if (result.notice === "unknown") {
        ctx.textUnconfirmed = true;
      } else if (result.notice === "failed") {
        return action.kind === "booking.cancel"
          ? {
              ok: true,
              status: "cancelled",
              note: "It is cancelled, but the text telling her did not go out. Tell her it is cancelled.",
            }
          : {
              ok: true,
              status: "booked",
              note:
                action.payload.moves !== undefined
                  ? "The new time is booked, but the text that tells her how the move went did not go out. Code sends it again later. Tell her only that the new time is booked."
                  : "It is booked, but the confirmation text did not go out. Tell her it is booked.",
            };
      }
      return describeExisting({ ...action, status: "sent" });
    case "skipped":
      return { ok: true, status: "in_progress" };
    default:
      // Code sent her a notice. If that could not be confirmed either, this run texts no more.
      if (result.notice === "unknown") {
        ctx.textUnconfirmed = true;
      }
      // For a booking, the notice that it failed or could not be confirmed is one of the
      // run's texts, as its confirmation would have been.
      if (toldByCode && (result.notice === "sent" || result.notice === "unknown")) {
        ctx.textsTried += 1;
        await rememberResult(ctx, action);
        ctx.replied = ctx.replied || result.notice === "sent";
      }
      return {
        ok: false,
        status: result.status,
        note:
          result.notice === "sent"
            ? "She has been told. Do not try again."
            : "Do not try again. The text telling her may not have reached her.",
      };
  }
}

const replyToCustomer = tool({
  name: "reply_to_customer",
  description:
    "Send a text message to the customer. This is the only way to speak to her. A reply with finished true ends the work on this message at once: you are not asked again. If other tools are still needed, call them in the same answer as the reply, or send the reply with finished false and call them next.",
  args: z.object({
    text: shortText(1200),
    finished: z
      .boolean()
      .describe(
        "True when this text is the last thing you do for this message: the work ends at once and you are not asked again. False when you will call another tool after it.",
      ),
  }),
  trust: ANY_RUN,
  async run(ctx, args) {
    // Noted for the runner, before anything can refuse the reply: it is what this call
    // said, whatever becomes of the text. It changes nothing about what is sent.
    ctx.replyFinished = args.finished;
    if (ctx.textUnconfirmed) {
      return {
        ok: false,
        error:
          "a text to her could not be confirmed, so no more are sent for this event. Stop here.",
      };
    }
    if (ctx.textsTried >= MAX_TEXTS_PER_RUN) {
      return { ok: false, error: "this run has already sent her enough texts. Stop here." };
    }
    // A booking result that she was sent earlier in this run is not said again in it, even
    // when nobody could confirm that it arrived. She would get it twice. The stored words
    // are taken out and the rest of the reply goes: what it says about her new message
    // must not be lost with them.
    // They are taken out only where they stand on their own, with space or an end of the
    // text on each side. Inside a sentence ("show them '...' at the desk") taking them
    // out would change what the sentence says, so the model is asked to write it again.
    // Nothing else in the reply is touched, so no tidying can make a repeat of its own.
    const known = [...(ctx.resultsSent?.values() ?? [])]
      .filter((body) => body.length > 0)
      .sort((a, b) => b.length - a.length);
    let text = args.text;
    let tookOut = false;
    for (let again = true; again; ) {
      again = false;
      for (const body of known) {
        for (let at = text.indexOf(body); at !== -1; at = text.indexOf(body)) {
          const head = text.slice(0, at).trimEnd();
          const tail = text.slice(at + body.length).trimStart();
          // On its own means a sentence or a line of its own: nothing before it, or the end
          // of a sentence, or a line break; and after it nothing, or a line break, or a
          // word that starts with a capital. "Show them ... at the desk" is not that, with
          // or without quotation marks, and taking the words out would break it.
          const opens = head === "" || /[.!?]$/.test(head) || /\n[ \t]*$/.test(text.slice(0, at));
          const closes =
            tail === "" || /^\p{Lu}/u.test(tail) || /^[ \t]*\n/.test(text.slice(at + body.length));
          if (!(opens && closes)) {
            ctx.rewriteOwed = true;
            return {
              ok: false,
              error:
                "she has already been sent that booking result in this run, and this reply has it inside a sentence. Write the reply again without those words.",
            };
          }
          text = head && tail ? `${head} ${tail}` : head + tail;
          tookOut = true;
          again = true;
        }
      }
    }
    if (tookOut && !/[\p{L}\p{N}]/u.test(text)) {
      ctx.rewriteOwed = true;
      return {
        ok: false,
        error:
          "she has already been sent that booking result in this run. Do not repeat it. Answer her message without it.",
      };
    }
    const leftOut = tookOut
      ? {
          left_out: "A booking result she was already sent in this run was left out of this reply.",
        }
      : {};
    ctx.rewriteOwed = false;
    // Tries are counted, not successes, so a provider that is failing is not hammered.
    const status = await sendToCustomer(ctx, ctx.nextKey("reply"), text);
    switch (status) {
      case "sent":
      case "in_progress":
        return { ok: true, status: "sent", ...leftOut };
      case "already_sent":
        return {
          ok: true,
          status: "already_sent",
          note: "An earlier run of this event already sent her this reply. Do not repeat it.",
        };
      case "unknown":
        return {
          ok: false,
          status: "unknown",
          note: "It could not be confirmed, and she may have received it. Do not send it again.",
        };
      default:
        return { ok: false, status: "failed", note: "It did not go out." };
    }
  },
});

/** The longest name kept on her card, the same as a sign-up's. */
const NAME_MAX = 40;

const updateCard = tool({
  name: "update_card",
  description:
    "Save a fact she has just told you about herself, such as her name, a size, a shade or a budget. Use only for what she said in her own message. Never for a date of birth, insurance or payment details.",
  args: z.object({ field: shortText(60), value: shortText(500) }),
  trust: HER_WORDS_ONLY,
  async run(ctx, args) {
    if (SENSITIVE_FIELD.test(args.field)) {
      return {
        ok: false,
        error: "health and payment details are not kept in her card. Do not store them here.",
      };
    }
    // What she is called is kept under one key, cleaned and cut like the name a sign-up
    // gives, because it is later shown to the model and given to a business.
    const isName = args.field.trim().toLowerCase() === "name";
    const field = isName ? "name" : args.field;
    const value = isName ? cleanLabel(args.value, NAME_MAX) : args.value;
    if (isName && !value) {
      return { ok: false, error: "that is not a name that can be kept. Ask her what to call her." };
    }
    await ctx.scope.run(async (tx) => {
      const [card] = await tx
        .select()
        .from(customerCards)
        .where(eq(customerCards.customerId, ctx.scope.customerId))
        .limit(1);
      const data = { ...(card?.data ?? {}), [field]: value };
      if (card) {
        await tx
          .update(customerCards)
          .set({ data, updatedAt: ctx.clock.now() })
          .where(eq(customerCards.customerId, ctx.scope.customerId));
      } else {
        await tx.insert(customerCards).values({ customerId: ctx.scope.customerId, data });
      }
    });
    return { ok: true };
  },
});

const addBusiness = tool({
  name: "add_business",
  description:
    "Add or update a salon, office or shop that she has named in her own message. Include the phone number only if she gave it. Code checks both against her messages.",
  args: z.object({
    name: shortText(120),
    kind: z.enum(["salon", "medical", "retail", "other"]),
    phone: z
      .string()
      .regex(/^\+[1-9]\d{6,14}$/, "use the form +15550100199")
      .optional()
      .describe("Only a number she gave. Otherwise null."),
    notes: shortText(300).optional().describe("Null when there is nothing to add."),
  }),
  trust: HER_WORDS_ONLY,
  async run(ctx, args) {
    // The model says she named this business. Code checks her own words before believing it.
    const grounded = groundInHerWords({
      trust: ctx.trust,
      herWords: ctx.herWords,
      name: args.name,
      phone: args.phone,
    });
    const now = ctx.clock.now();
    const wanted = normaliseName(args.name);
    const { row, ownNumber } = await ctx.scope.run(async (tx) => {
      await lockCustomer(tx, ctx.scope.customerId);
      // A business's number is never her own, whatever she wrote next to it.
      const ownNumber = args.phone !== undefined && args.phone === (await customerPhone(tx));
      const phone = grounded.phoneGiven && !ownNumber ? args.phone : undefined;
      const known = await tx.select().from(businesses).limit(500);
      // One row per place: "Halo Nails" and "halo  nails" are the same business.
      const existing = known.find((business) => normaliseName(business.name) === wanted);
      if (existing) {
        const changedNumber = phone !== undefined && phone !== existing.phone;
        const [updated] = await tx
          .update(businesses)
          .set({
            phone: phone ?? existing.phone,
            namedByCustomerAt: existing.namedByCustomerAt ?? (grounded.named ? now : null),
            notes: args.notes ?? existing.notes,
            // Her approval to share health details was for the office at the old number.
            ...(changedNumber ? { healthSharingApprovedAt: null } : {}),
          })
          .where(eq(businesses.id, existing.id))
          .returning();
        return { row: updated, ownNumber };
      }
      const [created] = await tx
        .insert(businesses)
        .values({
          customerId: ctx.scope.customerId,
          name: args.name,
          kind: args.kind,
          phone: phone ?? null,
          notes: args.notes,
          namedByCustomerAt: grounded.named ? now : null,
        })
        .returning();
      return { row: created, ownNumber };
    });
    const notes: string[] = [];
    if (!row?.namedByCustomerAt) {
      notes.push(
        "Her messages do not name this business, so Tirwen will not contact it. Ask her which place she means.",
      );
    }
    if (ownNumber) {
      notes.push("That is her own number, so it was not saved as the business's number.");
    } else if (args.phone && !grounded.phoneGiven) {
      notes.push("That phone number is not in her messages, so it was not saved. Ask her for it.");
    }
    return {
      ok: true,
      business_id: row?.id,
      named_by_her: Boolean(row?.namedByCustomerAt),
      has_phone_number: Boolean(row?.phone),
      ...(notes.length > 0 ? { note: notes.join(" ") } : {}),
    };
  },
});

const bookByPhone = tool({
  name: "book_by_phone",
  description:
    "Phone one of her businesses to book an appointment. The call is placed by Tirwen and opens by saying it is an AI. share_health_details is for a medical office, which this version does not book: give false.",
  args: z.object({
    business_id: z.uuid(),
    service: shortText(160),
    when: shortText(160),
    notes: shortText(300).optional().describe("Null when there is nothing to add."),
    share_health_details: z.boolean().optional(),
  }),
  trust: HER_WORDS_ONLY,
  acts: true,
  async run(ctx, args) {
    const shareHealth = args.share_health_details === true;
    const proposal = await propose(ctx, {
      kind: "call.place",
      key: ctx.nextKey("call"),
      load: async (tx, now) => {
        const business = await loadBusiness(tx, args.business_id);
        return {
          businessId: args.business_id,
          before: business
            ? await earlierActions(tx, "call.place", business, now, ctx.eventId)
            : NOTHING_BEFORE,
          decide: async (earlier) =>
            decideCall({ trust: ctx.trust, business, shareHealth, earlierCall: earlier }),
          missing: business ? undefined : "that business is not in her list",
          payload: (repeat) => ({
            businessId: args.business_id,
            toNumber: business?.phone ?? "",
            service: args.service,
            when: args.when,
            ...(args.notes ? { notes: args.notes } : {}),
            shareHealth,
            ...(repeat ? { repeatAfterUnknown: true } : {}),
          }),
        };
      },
    });
    return carryOut(ctx, proposal);
  },
});

const proposePayment = tool({
  name: "propose_payment",
  description:
    "Ask to pay a business for her. She approves on a page before any money moves. Amount is in cents.",
  args: z.object({
    business_id: z.uuid(),
    amount_cents: z.number().int().positive().max(500_000),
    what: shortText(160),
  }),
  trust: HER_WORDS_ONLY,
  acts: true,
  async run(ctx, args) {
    const proposal = await propose(ctx, {
      kind: "payment.make",
      key: ctx.nextKey("payment"),
      load: async (tx, now) => {
        const business = await loadBusiness(tx, args.business_id);
        return {
          businessId: args.business_id,
          before: business
            ? await earlierActions(tx, "payment.make", business, now, ctx.eventId)
            : NOTHING_BEFORE,
          decide: async (earlier) =>
            decidePayment({
              trust: ctx.trust,
              business,
              amountCents: args.amount_cents,
              agreements: await tx
                .select()
                .from(agreements)
                .where(
                  and(eq(agreements.businessId, args.business_id), isNull(agreements.revokedAt)),
                ),
              now,
              earlierPayment: earlier,
            }),
          missing: business ? undefined : "that business is not in her list",
          payload: (repeat) => ({
            businessId: args.business_id,
            amountCents: args.amount_cents,
            what: args.what,
            ...(repeat ? { repeatAfterUnknown: true } : {}),
          }),
        };
      },
    });
    return carryOut(ctx, proposal);
  },
});

/**
 * What the model is told after an options text. It reads the stored offers, so a re-run of
 * the event says the same as the first run did.
 */
async function reportOptions(
  ctx: ToolContext,
  text: ActionRow,
  status: TextStatus,
): Promise<ToolOutput> {
  if (status === "failed") {
    return {
      ok: false,
      status: "not_sent",
      note: "The text with the open times did not go out, so she has not seen them and none can be booked. Do not describe the times yourself.",
    };
  }
  if (status === "unknown") {
    return {
      ok: false,
      status: "unknown",
      note: "The text with the open times could not be confirmed. She may not have it, so none of these times can be booked. Do not send it again.",
    };
  }
  if (status === "in_progress") {
    // The text is written down and not yet recorded as sent, so nothing in it can be
    // booked yet. The model is not handed times that she may never be shown.
    return {
      ok: false,
      status: "pending",
      note: "The text with the open times is still going out. Do not describe the times yourself, and do not look again in this run.",
    };
  }
  const shown = await ctx.scope.run((tx) =>
    tx
      .select()
      .from(offers)
      .where(eq(offers.textActionId, text.id))
      .orderBy(asc(offers.optionNumber)),
  );
  const listed = MessagePayload.safeParse(text.payload);
  const forMove = listed.success && listed.data.options?.moves !== undefined;
  return {
    ok: true,
    status: "shown",
    offers: shown.map(offerForModel),
    note: forMove
      ? "Code has texted her these numbered times to move her booking to. Do not repeat them. Stop here and wait for her answer. When it comes, call book_offer with the offer_id she chose. Code releases her old time itself. Do not call cancel_booking."
      : "Code has texted her these numbered times. Do not repeat them. Stop here and wait for her answer. When it comes, call book_offer with the offer_id she chose.",
  };
}

/**
 * The booking a list of times is for moving, if it can be moved: it stands, and no
 * cancellation of it is going out or is of unknown outcome. Call inside her scope.
 */
async function movable(
  tx: Tx,
  appointmentId: string,
  now: Date,
): Promise<AppointmentRow | undefined> {
  const appointment = await loadAppointment(tx, appointmentId);
  if (!appointment || !bookingStands(factsOf(appointment), now)) {
    return undefined;
  }
  return cancelState(await cancellationsOf(tx, appointment.id)) === "none"
    ? appointment
    : undefined;
}

const findOpenTimes = tool({
  name: "find_open_times",
  description:
    "Look for open appointment times at businesses that take bookings from Tirwen directly, with no phone call. It takes no area, so do not ask her where she is first. Give the service she asked for and the stretch of time to look in, as ISO 8601 times with an offset. Code texts her the numbered times it finds, so do not repeat them. Wait for her answer, then use book_offer. To move a booking Tirwen made to another time, give its appointment_id as moving_appointment_id as well. Give null for each id you have no real one for.",
  args: z.object({
    service: shortText(60),
    from: z.iso.datetime({ offset: true }),
    to: z.iso.datetime({ offset: true }),
    business_id: z
      .uuid()
      .optional()
      .describe("One of her_businesses, to look there only. Null to look everywhere."),
    /** A place from a list of places she was shown, when its line said it books directly. */
    place_id: z
      .uuid()
      .optional()
      .describe("A place she was shown whose books_directly is true. Otherwise null."),
    /** One of her bookings, when the times are wanted to move it to. */
    moving_appointment_id: z
      .uuid()
      .optional()
      .describe("Only when she asked to move that booking. Otherwise null."),
  }),
  trust: HER_WORDS_ONLY,
  async run(ctx, args) {
    const now = ctx.clock.now();
    // Nothing in the past is looked for, whatever window the model gave.
    const from = new Date(Math.max(Date.parse(args.from), now.getTime()));
    const to = new Date(args.to);
    if (to.getTime() <= from.getTime()) {
      return { ok: false, error: "that window has already passed, or ends before it starts" };
    }
    if (to.getTime() - from.getTime() > MAX_WINDOW_MS) {
      return { ok: false, error: "look in a window of two weeks or less" };
    }
    // The times are shown to her by a text from code. A run that may send no more texts
    // cannot show her anything, so it does not look.
    if (!mayText(ctx)) {
      return {
        ok: false,
        error:
          "no more texts can go to her in this run, so she cannot be shown any times. Stop here.",
      };
    }
    const key = ctx.nextKey("options");
    // A re-run of this event: the times were looked up and written down the first time.
    const before = await ctx.scope.run((tx) => ctx.outbox.findByKey(tx, key));
    if (before) {
      return reportOptions(ctx, before, await dispatchText(ctx, before));
    }
    // A list for a move is written only for a booking that can be moved. This is settled
    // before any business is asked anything.
    const movingId = args.moving_appointment_id;
    if (movingId !== undefined) {
      const stands = await ctx.scope.run((tx) => movable(tx, movingId, now));
      if (!stands) {
        return {
          ok: false,
          error:
            "that booking cannot be moved: it is not a confirmed booking of hers with its time still ahead, or a cancellation of it is under way or could not be confirmed",
        };
      }
    }
    // Every look that reaches the businesses counts, whether or not it finds anything.
    if (ctx.looksTried >= MAX_LOOKS_PER_RUN) {
      return { ok: false, error: "this run has already looked for open times enough. Stop here." };
    }
    ctx.looksTried += 1;

    const places = await ctx.scope.run(async (tx) => {
      const listed = await tx
        .select()
        .from(connectedBusinesses)
        .where(isNull(connectedBusinesses.disconnectedAt))
        .orderBy(asc(connectedBusinesses.name), asc(connectedBusinesses.id))
        .limit(500);
      if (args.place_id) {
        // A place she was shown that the directory matched by its phone number. This only
        // narrows where code looks: nothing is booked without her picking a time.
        const [place] = await tx
          .select({ connectedBusinessId: foundPlaces.connectedBusinessId })
          .from(foundPlaces)
          .where(eq(foundPlaces.id, args.place_id))
          .limit(1);
        if (!place) {
          return "not_hers" as const;
        }
        const same = listed.filter((entry) => entry.id === place.connectedBusinessId);
        return same.length === 1 ? same : ("not_connected" as const);
      }
      if (!args.business_id) {
        return listed.slice(0, MAX_PLACES);
      }
      const hers = await loadBusiness(tx, args.business_id);
      if (!hers) {
        return "not_hers" as const;
      }
      // One of her businesses is a connected one when exactly one connected business has
      // the same name. This only narrows where code looks: she still sees the place's name
      // in the text, and nothing is booked without her picking it.
      const name = normaliseName(hers.name);
      const same = listed.filter((place) => normaliseName(place.name) === name);
      return name.length >= 3 && same.length === 1 ? same : ("not_connected" as const);
    });
    if (places === "not_hers") {
      return {
        ok: false,
        error: args.place_id
          ? "that place is not one she was shown"
          : "that business is not in her list",
      };
    }
    if (places === "not_connected") {
      return {
        ok: false,
        // Which tool phones it depends on how the model named it, so the answer says.
        error: args.place_id
          ? "that place does not take bookings from Tirwen directly. Use call_place with its place_id to phone it."
          : "that business does not take bookings from Tirwen directly. If she gave its number, book_by_phone can call it.",
      };
    }

    // The businesses are asked outside any transaction: a slow calendar must not hold one open.
    const found: {
      businessId: string;
      businessName: string;
      alsoCalled: string | null;
      timezone: string;
      serviceId: string;
      staffId: string;
      staffName: string;
      startsAt: Date;
      slot: OpenSlot;
    }[] = [];
    const otherServices = new Set<string>();
    let unreachable = 0;
    await Promise.all(
      places.map(async (place) => {
        // The directory is our own, but a name is cleaned again wherever it is about to be
        // stored and shown.
        const businessName = cleanLabel(place.name);
        if (!businessName) {
          return;
        }
        try {
          const services = await ctx.booking.services(place);
          const wanted = services
            .filter((service) => matchesService(args.service, service.name))
            .slice(0, MAX_SERVICES_PER_PLACE);
          if (wanted.length === 0) {
            for (const service of services.slice(0, 5)) {
              otherServices.add(service.name);
            }
            return;
          }
          for (const service of wanted) {
            const slots = await ctx.booking.openTimes(place, {
              serviceId: service.serviceId,
              from,
              to,
            });
            for (const slot of slots) {
              found.push({
                businessId: place.id,
                businessName,
                alsoCalled: place.alsoCalled ? cleanLabel(place.alsoCalled) || null : null,
                timezone: place.timezone,
                serviceId: slot.serviceId,
                staffId: slot.staffId,
                staffName: slot.staffName,
                startsAt: slot.startsAt,
                slot,
              });
            }
          }
        } catch (error) {
          // One business that cannot be reached must not hide the others. The details go
          // on the run's record for a person to read.
          unreachable += 1;
          ctx.toolErrors.push(`find_open_times: ${place.id}: ${safeErrorText(error)}`);
        }
      }),
    );
    // Two offers that would read the same to her in every word are never both shown: on
    // the night the clocks go back 1:30 comes twice, and a business can list one service
    // twice. The earlier one is kept. Two services of one name that differ in price, terms
    // or length are two offers, and their lines say what differs.
    const reads = new Set<string>();
    const distinct = [...found]
      .sort(
        (a, b) =>
          a.startsAt.getTime() - b.startsAt.getTime() || a.serviceId.localeCompare(b.serviceId),
      )
      .filter((entry) => {
        const words = [
          entry.businessId,
          entry.staffName,
          entry.slot.serviceName,
          whenText(entry.startsAt, entry.timezone),
          entry.slot.priceCents,
          entry.slot.terms.depositCents,
          entry.slot.terms.cancellationFeeCents,
          lengthMinutes(entry.slot),
        ].join("|");
        if (reads.has(words)) {
          return false;
        }
        reads.add(words);
        return true;
      });
    const chosen = chooseSlots(distinct, MAX_OFFERS, MAX_OFFERS_PER_PLACE);
    const reach = unreachable > 0 ? { businesses_not_reached: unreachable } : {};
    if (chosen.length === 0) {
      return {
        ok: true,
        status: "nothing_open",
        note: "No open time was found, so she was not texted. Tell her, or look in another window.",
        ...reach,
        ...(otherServices.size > 0 ? { services_on_offer: [...otherServices].slice(0, 12) } : {}),
      };
    }

    const rowWords = (entry: (typeof chosen)[number]) => ({
      businessName: entry.businessName,
      serviceName: entry.slot.serviceName,
      staffName: entry.slot.staffName,
      startsAt: entry.slot.startsAt,
      timezone: entry.timezone,
      priceCents: entry.slot.priceCents,
      depositCents: entry.slot.terms.depositCents,
      cancellationFeeCents: entry.slot.terms.cancellationFeeCents,
    });
    const numbered = (first: number) =>
      chosen.map((entry, index) => {
        const optionNumber = first + index;
        const row = {
          connectedBusinessId: entry.businessId,
          optionNumber,
          businessName: entry.businessName,
          businessAlsoCalled: entry.alsoCalled,
          serviceId: entry.slot.serviceId,
          serviceName: entry.slot.serviceName,
          staffId: entry.slot.staffId,
          staffName: entry.slot.staffName,
          startsAt: entry.slot.startsAt,
          endsAt: entry.slot.endsAt,
          timezone: entry.timezone,
          priceCents: entry.slot.priceCents,
          depositCents: entry.slot.terms.depositCents,
          cancellationFeeCents: entry.slot.terms.cancellationFeeCents,
          // Until the text is recorded as sent these cannot be booked at all. The day they
          // last is counted again from the moment it is.
          expiresAt: new Date(
            Math.min(entry.slot.startsAt.getTime(), now.getTime() + OFFER_LIFE_MS),
          ),
          createdAt: now,
        };
        // Where another line would read the same without it, the line says how long it is.
        const twins = chosen.filter(
          (other) => offerLine(0, rowWords(other)) === offerLine(0, row),
        ).length;
        return { ...row, line: offerLine(optionNumber, row, twins > 1) };
      });
    const step = await ctx.scope.run(async (tx) => {
      await lockCustomer(tx, ctx.scope.customerId);
      // Another run of this event wrote the text already, and its offers with it.
      const raced = await ctx.outbox.findByKey(tx, key);
      if (raced) {
        return { action: raced };
      }
      // One list at a time is on its way to her. If an earlier list is written down and
      // not yet sent, or is being sent right now, a newer one could overtake it, and she
      // would get the older list last. Housekeeping settles such a text within minutes.
      const unsent = await tx
        .select({ payload: actions.payload })
        .from(actions)
        .where(
          and(eq(actions.kind, "message.send"), inArray(actions.status, ["approved", "sending"])),
        );
      if (
        unsent.some((row) => row.payload.options !== undefined || row.payload.places !== undefined)
      ) {
        return { action: undefined };
      }
      // The numbers carry on from her last list instead of starting at 1 again. Two lists
      // can reach her out of order, or she can scroll back to an old one. A number then
      // belongs to one offer only, so "2" can never be read against the wrong list.
      // "Her last list" is the newest one, not the highest number: after the numbers
      // have started again at 1, the highest number of two days is 99 for good.
      const [last] = await tx
        .select({ optionNumber: offers.optionNumber, createdAt: offers.createdAt })
        .from(offers)
        .where(gt(offers.createdAt, new Date(now.getTime() - 2 * OFFER_LIFE_MS)))
        .orderBy(desc(offers.createdAt), desc(offers.optionNumber))
        .limit(1);
      // A list of places is numbered in the same run of numbers, so the newest list of
      // either kind is the one to carry on from.
      const [lastPlace] = await tx
        .select({ optionNumber: foundPlaces.optionNumber, createdAt: foundPlaces.createdAt })
        .from(foundPlaces)
        .where(gt(foundPlaces.createdAt, new Date(now.getTime() - 2 * OFFER_LIFE_MS)))
        .orderBy(desc(foundPlaces.createdAt), desc(foundPlaces.optionNumber))
        .limit(1);
      const highest =
        lastPlace && (!last || lastPlace.createdAt.getTime() >= last.createdAt.getTime())
          ? lastPlace.optionNumber
          : (last?.optionNumber ?? 0);
      const rows = numbered(highest + chosen.length > MAX_OPTION_NUMBER ? 1 : highest + 1);
      // The booking to be moved is read again here, under the lock: the businesses were
      // asked in between, and the text must name the booking as it stands now.
      const moving = movingId === undefined ? undefined : await movable(tx, movingId, now);
      if (movingId !== undefined && !moving) {
        return { action: undefined, gone: true };
      }
      // Code writes the text from the rows it is about to store, one numbered line each.
      // The model's words are not in it, so what she sees and what is stored cannot differ.
      const lines = rows.map((row) => row.line);
      const anyBookable = rows.some((row) => row.depositCents === 0);
      const body = moving
        ? moveOptionsText(moving, lines, anyBookable)
        : optionsText(lines, anyBookable);
      // A newer list retires the older ones, so her answer is read against one list only.
      // It does so when it is recorded as sent, not before: if this text never reaches
      // her, the list she did get must stay good. The offers to retire are fixed here,
      // under the lock, so two lists can never retire each other.
      const standing = await tx
        .select({ id: offers.id })
        .from(offers)
        .where(isNull(offers.retiredAt))
        .limit(500);
      const recorded = await recordText(ctx, tx, key, body, {
        // The booking to be moved is stored with the list, so her pick of a number from it
        // is her own word for both halves of the move.
        options: {
          retires: standing.map((row) => row.id),
          ...(moving ? { moves: moving.id } : {}),
        },
      });
      await tx.insert(offers).values(
        rows.map((row) => ({
          ...row,
          customerId: ctx.scope.customerId,
          textActionId: recorded.action.id,
        })),
      );
      return recorded;
    });
    const action = step.action;
    if (!action && "gone" in step) {
      return {
        ok: false,
        error: "that booking can no longer be moved, so she was not shown any times",
      };
    }
    if (!action) {
      return {
        ok: false,
        status: "pending",
        note: "A list of open times is already on its way to her. Do not look again in this run.",
      };
    }
    return { ...(await reportOptions(ctx, action, await dispatchText(ctx, action))), ...reach };
  },
});

/** The most booking results one run sends her again at its start. */
const MAX_RESULTS_RETOLD = 2;

/**
 * Sends her, in the words code stored for it, any booking result she has not been told.
 * The runner calls this before the model is asked anything. Each is a recorded text of its
 * own, once per event, and counts as one of the run's texts. It does not count as the
 * run's reply: her new message still gets its answer.
 */
export async function tellBookingResults(ctx: ToolContext): Promise<void> {
  const untold = await ctx.scope.run((tx) => untoldBookingResults(tx));
  for (const result of untold.slice(0, MAX_RESULTS_RETOLD)) {
    if (!mayText(ctx)) {
      return;
    }
    const outcome = await ctx.outbox.tellBookingResult(
      ctx.scope,
      result.bookingActionId,
      ctx.eventId,
    );
    if (outcome === "skipped") {
      continue;
    }
    if (outcome === "unconfirmed_before") {
      // An earlier try at this same event sent it and could not confirm it. This try is
      // in the same position as that one was: she may have it, so it is not said again,
      // and nothing outside is started.
      ctx.resultsSent ??= new Map();
      ctx.resultsSent.set(result.bookingActionId, result.body);
      ctx.resultUnconfirmed = true;
      return;
    }
    ctx.textsTried += 1;
    if (outcome !== "failed") {
      // It went out, or may have. The model is not asked to tell her this one, and a reply
      // that holds it is not sent, in this run.
      ctx.resultsSent ??= new Map();
      ctx.resultsSent.set(result.bookingActionId, result.body);
    }
    if (outcome === "unknown") {
      ctx.resultUnconfirmed = true;
      // No more of these are tried in this run. Her new message is a separate matter and
      // still gets its answer: an old result that could not be confirmed must not cost
      // her the reply to what she has just asked.
      return;
    }
  }
}

/** The message that started this event, as stored, and where it sits in the order of messages. */
async function startingMessage(
  tx: Tx,
  eventId: string,
): Promise<{ seq: number; body: string; receivedAt: Date } | undefined> {
  const [event] = await tx
    .select({ payload: events.payload, receivedAt: events.receivedAt })
    .from(events)
    .where(eq(events.id, eventId))
    .limit(1);
  const received = MessageReceived.safeParse(event?.payload);
  if (!event || !received.success) {
    return undefined;
  }
  const [stored] = await tx
    .select({ seq: messages.seq, body: messages.body })
    .from(messages)
    .where(
      and(
        eq(messages.direction, "in"),
        eq(messages.externalId, `${received.data.source}:${received.data.externalId}`),
      ),
    )
    .limit(1);
  return stored ? { ...stored, receivedAt: event.receivedAt } : undefined;
}

/**
 * What already happened with bookings at the same place. For a booking "the same place" is
 * the same connected business, and "under way" is a booking for it that is approved or
 * being sent: a calendar answers at once, so there is no call still in progress to count.
 */
async function earlierBookings(
  tx: Tx,
  offer: OfferRow,
  now: Date,
  eventId: string,
): Promise<{ actions: EarlierActions; alreadyBooked: boolean }> {
  const since = new Date(now.getTime() - UNCONFIRMED_WINDOW_MS);
  const candidates = await tx
    .select()
    .from(actions)
    .where(
      and(
        eq(actions.kind, "booking.make"),
        or(
          gt(actions.updatedAt, since),
          inArray(actions.status, ["awaiting_approval", "approved", "sending"]),
        ),
      ),
    );
  const rows = candidates.filter(
    (row) => row.payload.connectedBusinessId === offer.connectedBusinessId,
  );
  const sameEvent = await tx.select({ id: runs.id }).from(runs).where(eq(runs.eventId, eventId));
  const runIds = new Set(sameEvent.map((run) => run.id));
  const fromThisEvent = (row: ActionRow) => row.runId !== null && runIds.has(row.runId);

  const waiting = rows.filter((row) => row.status === "awaiting_approval");
  // Only a request for this same offer is "the one already asked". A different time at the
  // same place is a newer request, and replaces the one that waits.
  const askedThisEvent = waiting.find(
    (row) => fromThisEvent(row) && row.payload.offerId === offer.id,
  );
  const unknown = rows.filter((row) => row.status === "unknown");
  const state: Earlier = rows.some((row) => row.status === "approved" || row.status === "sending")
    ? "in_flight"
    : unknown.some(fromThisEvent)
      ? "unknown_this_event"
      : unknown.length > 0
        ? "unknown_recently"
        : "none";

  // The same slot twice: she already holds this time with this person at this place.
  const [held] = await tx
    .select({ id: appointments.id })
    .from(appointments)
    .where(
      and(
        eq(appointments.connectedBusinessId, offer.connectedBusinessId),
        eq(appointments.staffId, offer.staffId),
        eq(appointments.startsAt, offer.startsAt),
        eq(appointments.status, "booked"),
      ),
    )
    .limit(1);
  return { actions: { state, waiting, askedThisEvent }, alreadyBooked: held !== undefined };
}

/** Loads everything the decision about one offer rests on, inside the deciding transaction. */
async function bookingSubject(
  ctx: ToolContext,
  tx: Tx,
  offerId: string,
  now: Date,
): Promise<Subject> {
  // Row security shows only her own offers, so an id from anywhere else finds nothing.
  const [offer] = await tx.select().from(offers).where(eq(offers.id, offerId)).limit(1);
  if (!offer) {
    return {
      before: NOTHING_BEFORE,
      decide: async () =>
        decideBooking({
          trust: ctx.trust,
          offer: undefined,
          shownWith: [],
          textStatus: undefined,
          herMessageSeq: undefined,
          herMessageAt: undefined,
          herAnswer: undefined,
          herName: undefined,
          herPhone: undefined,
          now,
          earlier: "none",
          textUndelivered: false,
          sheWroteLater: false,
          listTaken: false,
        }),
      missing: "that offer is not one of hers",
      payload: () => ({}),
    };
  }
  const shownWith = await tx
    .select()
    .from(offers)
    .where(eq(offers.textActionId, offer.textActionId))
    .orderBy(asc(offers.optionNumber));
  const [text] = await tx
    .select({
      status: actions.status,
      undeliveredAt: actions.undeliveredAt,
      payload: actions.payload,
    })
    .from(actions)
    .where(eq(actions.id, offer.textActionId))
    .limit(1);
  // A list written for moving one of her bookings names that booking on its text. Her pick
  // from such a list is a move: the new time is booked and the old one is then released.
  // A text that cannot be read might have been such a list, so it is treated as one whose
  // booking is gone, and nothing is booked from it.
  const listed = MessagePayload.safeParse(text?.payload);
  const movesId = listed.success ? listed.data.options?.moves : undefined;
  const isMove = movesId !== undefined || (text !== undefined && !listed.success);
  const old = movesId === undefined ? undefined : await loadAppointment(tx, movesId);
  const earlierCancel = old ? cancelState(await cancellationsOf(tx, old.id)) : "none";
  const sheWroteLater = await sheWroteAfter(tx, ctx.eventId);
  const listTaken = await listIsTaken(tx, offer.id);
  // Her answer is the one message that started this run, and only if it came after the
  // options text. What she wrote before she saw the times cannot pick one of them, and
  // an older answer is not read again once she has written something newer.
  const started = await startingMessage(tx, ctx.eventId);
  const herAnswer =
    started !== undefined &&
    offer.shownSeq !== null &&
    offer.shownAt !== null &&
    started.seq > offer.shownSeq &&
    started.receivedAt.getTime() > offer.shownAt.getTime()
      ? started.body
      : undefined;
  const [card] = await tx
    .select()
    .from(customerCards)
    .where(eq(customerCards.customerId, ctx.scope.customerId))
    .limit(1);
  const herName = cleanClientName(card?.data.name);
  const herPhone = await customerPhone(tx);
  const earlier = await earlierBookings(tx, offer, now, ctx.eventId);
  return {
    before: earlier.actions,
    decide: async (state) => {
      const booking = decideBooking({
        trust: ctx.trust,
        offer,
        shownWith,
        textStatus: text?.status,
        herMessageSeq: started?.seq,
        herMessageAt: started?.receivedAt,
        herAnswer,
        herName: herName || undefined,
        herPhone,
        now,
        earlier: earlier.alreadyBooked ? "already_booked" : state,
        // A text that cannot be read counts as one that did not arrive.
        textUndelivered: text?.undeliveredAt !== null,
        sheWroteLater,
        listTaken,
      });
      return isMove ? decideMove({ booking, old: factsOf(old), now, earlierCancel }) : booking;
    },
    // Every value is copied from the stored offer. The model named the offer and nothing else.
    payload: (repeat) => ({
      offerId: offer.id,
      connectedBusinessId: offer.connectedBusinessId,
      businessName: offer.businessName,
      serviceId: offer.serviceId,
      serviceName: offer.serviceName,
      staffId: offer.staffId,
      staffName: offer.staffName,
      startsAt: offer.startsAt.toISOString(),
      endsAt: offer.endsAt.toISOString(),
      timezone: offer.timezone,
      priceCents: offer.priceCents,
      depositCents: offer.depositCents,
      cancellationFeeCents: offer.cancellationFeeCents,
      ...(repeat ? { repeatAfterUnknown: true } : {}),
      // The booking being moved, copied from the stored appointment as it stands now.
      ...(old ? { moves: copyOf(old) } : {}),
    }),
  };
}

const bookOffer = tool({
  name: "book_offer",
  description:
    "Book one of the open times she was texted, straight into the business's calendar, with no phone call. Give the offer_id of the time she chose in her own reply, and nothing else. Code checks her words against it and tells her the result itself.",
  // Strict: the model names one stored offer. It cannot describe a booking.
  args: z.strictObject({ offer_id: z.uuid() }),
  trust: HER_WORDS_ONLY,
  acts: true,
  async run(ctx, args) {
    // She is told how a booking went by a text from code, and that text is one of the
    // run's three. A run that has none left does not book.
    if (!mayText(ctx)) {
      return {
        ok: false,
        error:
          "no more texts can go to her in this run, so she could not be told how the booking went. Stop here.",
      };
    }
    const proposal = await propose(ctx, {
      kind: "booking.make",
      // One key per offer per event, not per position in the run. A re-run that asks for a
      // different offer must not be handed the record of the first one.
      key: idempotencyKey("event", ctx.eventId, "booking", args.offer_id),
      load: (tx, now) => bookingSubject(ctx, tx, args.offer_id, now),
    });
    return carryOut(ctx, proposal);
  },
});

const rememberObservation = tool({
  name: "remember_observation",
  description:
    "Note something a business, an email or a web page said. It is kept apart from her card until she confirms it.",
  args: z.object({ content: shortText(1000) }),
  trust: ANY_RUN,
  async run(ctx, args) {
    await ctx.scope.run((tx) =>
      tx.insert(observations).values({
        customerId: ctx.scope.customerId,
        // The source is the kind of run, set by code. A note from outside stays marked as such.
        source: ctx.trust,
        content: args.content,
      }),
    );
    return { ok: true };
  },
});

const createTask = tool({
  name: "create_task",
  description: "Keep an open item for later, with an optional due time in ISO 8601 form.",
  args: z.object({
    title: shortText(200),
    due_at: z.iso.datetime({ offset: true }).optional().describe("Null when there is no due time."),
  }),
  trust: ANY_RUN,
  async run(ctx, args) {
    const [row] = await ctx.scope.run((tx) =>
      tx
        .insert(tasks)
        .values({
          customerId: ctx.scope.customerId,
          title: args.title,
          source: ctx.trust,
          dueAt: args.due_at ? new Date(args.due_at) : null,
          // Every task records what it rests on, so a change underneath can cancel it.
          basis: [{ type: "event", id: ctx.eventId }],
        })
        .returning({ id: tasks.id }),
    );
    return { ok: true, task_id: row?.id };
  },
});

const setUpkeep = tool({
  name: "set_upkeep",
  description:
    "Record something she does again and again, with how many days between visits, so Tirwen can ask before the next one is due.",
  args: z.object({
    label: shortText(120),
    cadence_days: z.number().int().min(1).max(730),
    business_id: z.uuid().optional().describe("One of her_businesses, or null."),
  }),
  trust: HER_WORDS_ONLY,
  async run(ctx, args) {
    const now = ctx.clock.now();
    return ctx.scope.run(async (tx) => {
      // A foreign key alone would accept another customer's business id. Check it is hers.
      if (args.business_id && !(await loadBusiness(tx, args.business_id))) {
        return { ok: false, error: "that business is not in her list" };
      }
      await tx.insert(upkeepItems).values({
        customerId: ctx.scope.customerId,
        businessId: args.business_id,
        label: args.label,
        cadenceDays: args.cadence_days,
        nextDueAt: new Date(now.getTime() + args.cadence_days * 86_400_000),
      });
      return { ok: true };
    });
  },
});

// biome-ignore lint/suspicious/noExplicitAny: the registry holds tools with different argument types.
const ALL_TOOLS: ToolDef<any>[] = [
  replyToCustomer,
  updateCard,
  addBusiness,
  bookByPhone,
  findOpenTimes,
  bookOffer,
  proposePayment,
  rememberObservation,
  createTask,
  setUpkeep,
  ...TIMER_TOOLS,
  ...herBookingTools({
    tool,
    ANY_RUN,
    HER_WORDS_ONLY,
    shortText,
    recordText,
    dispatchText,
    mayText,
    settled,
    propose,
    carryOut,
    startingMessage,
  }),
  // Finding a place lives in src/places/ and is built from the same parts as the tools
  // above: policy decides in `propose`, and the outbox records and sends in `carryOut`.
  ...placeTools({
    propose,
    carryOut,
    recordText,
    dispatchText,
    mayText,
    earlierActions,
    startingMessage,
  }),
  // Showing her things to buy lives in src/products/. Its tools reach nobody but her.
  ...productTools({ recordText, dispatchText, mayText }),
  // Her kept pictures live in src/pictures/: deleting them, and asking for new ones to be
  // made. Policy decides the second in `decidePictures`, and the outbox records and makes.
  ...pictureTools({ tool, HER_WORDS_ONLY, recordText, dispatchText, mayText, mustBeActing }),
];

/**
 * Each tool's arguments as JSON Schema, made once from its zod schema. What the model is
 * shown and the step that reads its arguments back both work from this.
 */
const PARAMETERS = new Map<string, Record<string, unknown>>(
  ALL_TOOLS.map((def) => [def.name, z.toJSONSchema(def.args) as Record<string, unknown>]),
);

/** The tools a run of this kind is offered. A run never sees a tool it may not use. */
export function toolsFor(trust: Trust): ToolSpec[] {
  return ALL_TOOLS.filter((def) => def.trust.includes(trust)).map((def) => ({
    name: def.name,
    description: def.description,
    parameters: PARAMETERS.get(def.name) ?? {},
  }));
}

/**
 * Runs one tool call from the model. The name is checked against what this run may use and
 * the arguments are checked against the tool's schema before anything happens.
 *
 * Before that check, `readArguments` takes out every optional argument the model filled
 * with "nothing" (null, a blank, the all-zeros id). This is the only place a tool's
 * schema is applied, so no tool can be reached past that step.
 */
export async function executeTool(
  ctx: ToolContext,
  name: string,
  rawArguments: string,
  // Only a test passes this, to put a tool of its own through the same checks.
  // biome-ignore lint/suspicious/noExplicitAny: the registry holds tools with different argument types.
  tools: readonly ToolDef<any>[] = ALL_TOOLS,
): Promise<ToolOutput> {
  const def = tools.find((candidate) => candidate.name === name);
  if (!def?.trust.includes(ctx.trust)) {
    return { ok: false, error: `the tool "${name}" is not available in this run` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawArguments);
  } catch {
    return { ok: false, error: "the arguments were not valid JSON" };
  }
  // A tool a test passed in is not in the map, and is read from its own schema.
  const read = readArguments(PARAMETERS.get(def.name) ?? z.toJSONSchema(def.args), parsed);
  if (!read.ok) {
    return { ok: false, error: read.error };
  }
  const checked = def.args.safeParse(read.value);
  if (!checked.success) {
    return { ok: false, error: `invalid arguments: ${z.prettifyError(checked.error)}` };
  }
  ctx.actingTool = def.acts === true;
  try {
    return await def.run(ctx, checked.data);
  } catch (error) {
    if (error instanceof ClaimLost) {
      // Another run owns this event now. The whole run stops, not just this tool.
      throw error;
    }
    // The model is told only that it failed. The details can hold database text, so they
    // go on the run's record for a person to read, not into the conversation.
    ctx.toolErrors.push(`${name}: ${safeErrorText(error)}`);
    return { ok: false, error: "the tool failed. Do not try it again in this run." };
  }
}

/**
 * Stops a tool that is not marked `acts` from proposing an action. The mark is what sends
 * a step to the acting model, so a tool that got to `propose` without it would have its
 * action decided by whichever model happened to ask. executeTool turns the failure into
 * "the tool failed", and it is kept on the run's record.
 */
export function mustBeActing(ctx: Pick<ToolContext, "actingTool">): void {
  if (!ctx.actingTool) {
    throw new Error("a tool that is not marked as acting tried to propose an action");
  }
}

/**
 * Whether a tool call is for a tool that acts. Asked by the runner of the tool's own
 * declaration, never of the model: a model's word that its call is harmless, or that it
 * is important, decides nothing about which model answers.
 */
export function toolActs(name: string): boolean {
  return ALL_TOOLS.some((def) => def.name === name && def.acts === true);
}

/** Every tool's name and whether it is marked as acting, for the test that checks the marks. */
export function toolMarks(): { name: string; acts: boolean }[] {
  return ALL_TOOLS.map((def) => ({ name: def.name, acts: def.acts === true }));
}

/** Builds the per-run key maker: the nth use of a label in one event always gets the same key. */
export function keyMaker(eventId: string): (label: string) => string {
  const counts = new Map<string, number>();
  return (label) => {
    const n = (counts.get(label) ?? 0) + 1;
    counts.set(label, n);
    return idempotencyKey("event", eventId, label, n);
  };
}

/** Her own most recent messages in a thread, newest first. Call inside her scope. */
export async function herRecentWords(tx: Tx, conversationId: string, limit = 6): Promise<string[]> {
  const rows = await tx
    .select({ body: messages.body })
    .from(messages)
    .where(and(eq(messages.conversationId, conversationId), eq(messages.direction, "in")))
    .orderBy(desc(messages.seq))
    .limit(limit);
  return rows.map((row) => row.body);
}
