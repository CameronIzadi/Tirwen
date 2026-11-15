import { createHash, randomUUID } from "node:crypto";
import { and, asc, eq, gt, gte, inArray, isNotNull, isNull, lt, sql } from "drizzle-orm";
import {
  allowContactCard,
  allowMessageToCustomer,
  allowReleaseForMove,
  bookingStands,
  type Grant,
  OFFER_LIFE_MS,
} from "../agent/policy.js";
import { cleanClientName, cleanRef } from "../booking/clean.js";
import type { BookingDesk } from "../booking/desk.js";
import { bookedText, bookingNoticeText } from "../booking/wording.js";
import { type Adapters, DefiniteFailure, type OutboundMedia } from "../channels/types.js";
import { buildCallBrief, OPENING_LINE_VERSION } from "../channels/voice-brief.js";
import type { Clock } from "../core/clock.js";
import { idempotencyKey } from "../core/ids.js";
import type { Db, Tx } from "../db/client.js";
import {
  customerPhone,
  ensureCustomerConversation,
  listIsTaken,
  lockCustomer,
  sheWroteAfter,
  untoldBookingResults,
} from "../db/queries.js";
import {
  type ActionKind,
  actions,
  appointments,
  approvals,
  businesses,
  calls,
  connectedBusinesses,
  conversations,
  customerCards,
  messages,
  offers,
  pictureMakes,
  pictures,
  products,
  runs,
  sensitiveDetails,
  type Trust,
} from "../db/schema.js";
import { ClaimLost, customerScope, type Scope, systemRun } from "../db/scope.js";
import { applyEntryReadBack } from "../her-bookings/entries.js";
import {
  cancellationsOf,
  cancelState,
  factsOf,
  loadAppointment,
} from "../her-bookings/standing.js";
import {
  cancelledText,
  cancelNoticeText,
  movedText,
  moveHalfDoneText,
  oldTimeKeptSentence,
} from "../her-bookings/wording.js";
import { checkMadePicture } from "../pictures/check.js";
import { MAKE_ERRORS, picturesMadeText } from "../pictures/make-wording.js";
import { picturePrompt } from "../pictures/prompt.js";
import { type BlobStore, type ImageMaker, MakerRefused } from "../pictures/types.js";
import { markPlacesShown, pickCoversCall, placesStillStand } from "../places/store.js";
import { markProductsShown, threadHasOurText } from "../products/store.js";
import { safeErrorText } from "../secrets/redact.js";
import { insertSecrets, type Vault } from "../secrets/vault.js";
import {
  BookingPayload,
  CallPayload,
  CancelPayload,
  ContactCardPayload,
  MessagePayload,
  PictureMakePayload,
  SignInPayload,
} from "./payloads.js";

export type ActionRow = typeof actions.$inferSelect;

/**
 * An action to write down. It can be stored as "approved" only with a grant from policy,
 * so no code path can skip the decision. Otherwise it waits for her tap on a link.
 */
export type NewAction = {
  customerId: string;
  runId?: string | undefined;
  kind: ActionKind;
  businessId?: string | undefined;
  idempotencyKey: string;
  payload: Record<string, unknown>;
} & ({ status: "approved"; grant: Grant } | { status: "awaiting_approval"; reason: string });

export type DispatchResult =
  // "notice" is set when sending the action also sent her a text, such as a confirmation.
  | { status: "sent"; providerRef: string; notice?: NoticeOutcome }
  | { status: "failed" | "unknown"; error: string; notice?: NoticeOutcome }
  | { status: "skipped" };

/** What became of the text that tells her an action failed or could not be confirmed. */
export type NoticeOutcome = "sent" | "failed" | "unknown" | "skipped";

export interface OutboxDeps {
  db: Db;
  adapters: Adapters;
  /** The way to connected businesses' calendars. A booking is sent through it. */
  booking: BookingDesk;
  vault: Vault;
  clock: Clock;
  /**
   * Where the bytes of a picture Tirwen made are read from when a text carries one. Left
   * out, a text that names a made picture is not sent.
   */
  blobs?: BlobStore;
  /** Who makes pictures for her. Left out, a request for pictures fails before anyone is asked. */
  imageMaker?: ImageMaker | undefined;
  /** How many days a made picture is kept. */
  pictureKeepDays?: number;
  /** How long the maker may take over one picture. After it, that picture's outcome is unknown. */
  pictureMakeTimeoutMs?: number;
  /** How many pictures of one request are asked of the maker at the same moment. */
  picturesAtOnce?: number;
  /**
   * Where housekeeping hands a recovered request for pictures, so that its minutes do not
   * hold the rest of the pass. Left out, the pass waits for it.
   */
  background?: (work: () => Promise<unknown>) => void;
  /**
   * True once a contact card has been set up for the line with the texting provider. Left
   * out or false, no card is ever shared.
   */
  contactCard?: boolean | undefined;
}

/** The one line sent after the contact card has been shared. Fixed, written by code. */
export const CONTACT_CARD_LINE =
  "I sent you my contact card too. Save it and you can text me here anytime.";

/**
 * What a send hands back: the provider's reference, and what to save in the same step as
 * "sent". That step may write down a text for her, which is then sent straight after.
 */
interface Sent {
  providerRef: string;
  finalize?: (tx: Tx) => Promise<ActionRow | undefined>;
}

/** One picture of an outgoing text, after its stored row has been found. */
type CarriedPicture =
  | { kind: "product"; id: string; url: string }
  | { kind: "made"; id: string; mediaType: string };

/**
 * A definite failure that came from the provider itself: it answered, and the answer was
 * no. For a booking that nearly always means the time has gone, and she is told so.
 */
class RefusedByProvider extends DefiniteFailure {}

/**
 * Wraps the work done before a provider is reached. Whatever goes wrong there, nothing has
 * gone out, so it is a definite failure and never "unknown".
 */
async function beforeSending<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof DefiniteFailure) {
      throw error;
    }
    throw new DefiniteFailure(safeErrorText(error));
  }
}

/**
 * Runs the call to a provider. A provider's error can echo what it was sent, so the
 * secrets that went into this send are removed from the error before it is passed on
 * and stored.
 */
async function atProvider<T>(secrets: string[], work: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  // A provider that never answers must not hold a run for ever. After this long the
  // outcome is unknown: the request may still go through, so it is not tried again.
  const tooLong = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error("the provider did not answer in time")),
      PROVIDER_TIMEOUT_MS,
    );
    timer.unref?.();
  });
  try {
    return await Promise.race([work(), tooLong]);
  } catch (error) {
    const text = safeErrorText(error, secrets);
    throw error instanceof DefiniteFailure ? new RefusedByProvider(text) : new Error(text);
  } finally {
    clearTimeout(timer);
  }
}

/** An approved action that has waited this long without being sent is too old to send. */
const STALE_APPROVED_MS = 6 * 60 * 60_000;
const STALE_REASON = "it waited too long to be sent";
/** How long a provider may take to answer one request. */
const PROVIDER_TIMEOUT_MS = 60_000;
/**
 * How long a whole request for pictures may take, from its start. It is under the ten
 * minutes after which sweepStuck calls an action stuck, so a request that is still being
 * made is never taken for one a crash left behind.
 */
const PICTURES_DEADLINE_MS = 8 * 60_000;
const DAY_MS = 86_400_000;

type MakeRow = typeof pictureMakes.$inferSelect;

/** The words about one booking, read from its stored payload. Undefined if it cannot be read. */
function bookingWords(action: ActionRow): BookingPayload | undefined {
  const payload = BookingPayload.safeParse(action.payload);
  return payload.success ? payload.data : undefined;
}

/** The text that tells her a call or payment failed or could not be confirmed. Written by code. */
function noticeText(kind: ActionKind, outcome: "failed" | "unknown", who: string): string {
  if (kind === "payment.make") {
    return outcome === "unknown"
      ? `I tried to pay ${who}, but I could not confirm the payment went through. I have not tried again.`
      : `I could not pay ${who}. No money moved.`;
  }
  return outcome === "unknown"
    ? `I tried to call ${who}, but I could not confirm the call went through. I have not tried again.`
    : `I could not call ${who}. No call was placed.`;
}

/**
 * The action record. Rules it enforces:
 *  - every outgoing action is written down, with one key, before it is sent;
 *  - an action goes out only from the "approved" state, and only once;
 *  - when a send's outcome is unknown it is not tried again. The customer is told, and the
 *    notice is written in the same step that marks the outcome, so it cannot be lost.
 */
export class Outbox {
  constructor(private readonly deps: OutboxDeps) {}

  /** Writes the action down. Recording the same key twice returns the first record. */
  async record(tx: Tx, input: NewAction): Promise<{ action: ActionRow; created: boolean }> {
    if (input.status === "approved" && typeof input.grant?.reason !== "string") {
      throw new Error("an action can be recorded as approved only with a grant from policy");
    }
    const now = this.deps.clock.now();
    const [created] = await tx
      .insert(actions)
      .values({
        customerId: input.customerId,
        runId: input.runId,
        kind: input.kind,
        businessId: input.businessId,
        idempotencyKey: input.idempotencyKey,
        payload: input.payload,
        status: input.status,
        policyReason: input.status === "approved" ? input.grant.reason : input.reason,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing({ target: actions.idempotencyKey })
      .returning();
    if (created) {
      return { action: created, created: true };
    }
    const existing = await this.findByKey(tx, input.idempotencyKey);
    if (!existing) {
      throw new Error("an action with this key exists but is not visible in this scope");
    }
    return { action: existing, created: false };
  }

  async findByKey(tx: Tx, key: string): Promise<ActionRow | undefined> {
    const [row] = await tx.select().from(actions).where(eq(actions.idempotencyKey, key)).limit(1);
    return row;
  }

  /**
   * Withdraws an action that is still waiting for her approval. Nothing went out, so there
   * is nothing to tell her. Returns false if it was no longer waiting, for example because
   * she approved it a moment ago.
   */
  async cancelWaiting(tx: Tx, actionId: string, reason: string): Promise<boolean> {
    const [row] = await tx
      .update(actions)
      .set({ status: "cancelled", error: reason, updatedAt: this.deps.clock.now() })
      .where(and(eq(actions.id, actionId), eq(actions.status, "awaiting_approval")))
      .returning({ id: actions.id });
    return row !== undefined;
  }

  /**
   * Sends one approved action. Safe to call twice: the second call finds nothing to claim.
   *
   * An action that has been approved for too long is not sent, whoever asks: a late queue,
   * a retry or housekeeping. It is marked failed and she is told.
   */
  async dispatch(scope: Scope, actionId: string): Promise<DispatchResult> {
    const now = this.deps.clock.now();
    const tooOld = new Date(now.getTime() - STALE_APPROVED_MS);
    const claim = await scope.run(async (tx) => {
      const [fresh] = await tx
        .update(actions)
        .set({ status: "sending", updatedAt: now })
        .where(
          and(
            eq(actions.id, actionId),
            eq(actions.status, "approved"),
            gte(actions.updatedAt, tooOld),
          ),
        )
        .returning();
      if (fresh) {
        return { claimed: fresh };
      }
      // Nothing fresh to claim. If it is still approved, it has waited too long.
      await lockCustomer(tx, scope.customerId);
      const [stale] = await tx
        .update(actions)
        .set({ status: "failed", error: STALE_REASON, updatedAt: now })
        .where(and(eq(actions.id, actionId), eq(actions.status, "approved")))
        .returning();
      if (!stale) {
        return undefined;
      }
      return { expired: true as const, notice: await this.settleFailure(tx, stale, "failed") };
    });
    if (!claim) {
      return { status: "skipped" };
    }
    if ("expired" in claim) {
      const told = claim.notice ? await this.dispatch(scope, claim.notice.id) : undefined;
      return { status: "failed", error: STALE_REASON, ...(told ? { notice: told.status } : {}) };
    }
    const claimed = claim.claimed;

    let sent: Sent;
    try {
      sent = await this.send(scope, claimed);
    } catch (error) {
      const message = safeErrorText(error);
      const status = error instanceof DefiniteFailure ? "failed" : "unknown";
      const refused = error instanceof RefusedByProvider;
      // One step: mark the outcome and write the notice. A crash cannot separate them.
      const notice = await scope.run(async (tx) => {
        await lockCustomer(tx, claimed.customerId);
        await tx
          .update(actions)
          .set({ status, error: message, updatedAt: this.deps.clock.now() })
          .where(eq(actions.id, claimed.id));
        return this.settleFailure(tx, claimed, status, refused);
      });
      // The caller is told what became of the notice. If it could not be confirmed either,
      // a run must stop texting her, the same as after any text that could not be confirmed.
      const told = notice ? await this.dispatch(scope, notice.id) : undefined;
      return { status, error: message, ...(told ? { notice: told.status } : {}) };
    }

    // One step: what the send changed, the text that tells her, and the mark "sent".
    const followUp = await scope.run(async (tx) => {
      const text = await sent.finalize?.(tx);
      await tx
        .update(actions)
        .set({
          status: "sent",
          providerRef: sent.providerRef,
          sentAt: this.deps.clock.now(),
          updatedAt: this.deps.clock.now(),
        })
        .where(eq(actions.id, claimed.id));
      return text;
    });
    // If this send does not happen now, housekeeping sends the recorded text later.
    const told = followUp ? await this.dispatch(scope, followUp.id) : undefined;
    // What became of the one text about this action. A follow-up that is a text is that
    // text. A follow-up that is another action, the release half of a move, wrote the
    // text itself when it settled, so its own notice is the answer.
    const notice =
      followUp?.kind === "message.send"
        ? told?.status
        : told && told.status !== "skipped"
          ? told.notice
          : undefined;
    return {
      status: "sent",
      providerRef: sent.providerRef,
      ...(notice ? { notice } : {}),
    };
  }

  /**
   * Records that a text the provider had taken did not reach her, by the reference the
   * provider gave when it took it. The action is not rewritten: it went out, once, and
   * stays "sent". What changes is what may rest on it. Times that text showed can be
   * booked only with her tap, and a booking result it carried counts as not told again,
   * so the usual path sends it once more. Says whether a text of ours had that reference.
   *
   * A reference is one provider's own, so the text is found by both: only an action whose
   * stored outgoing message carries this provider's name with this reference is marked.
   */
  async markUndelivered(provider: string, providerRef: string): Promise<boolean> {
    const marked = await systemRun(this.deps.db, (tx) =>
      tx
        .update(actions)
        .set({ undeliveredAt: this.deps.clock.now() })
        .where(
          and(
            eq(actions.kind, "message.send"),
            eq(actions.status, "sent"),
            eq(actions.providerRef, providerRef),
            isNull(actions.undeliveredAt),
            sql`exists (select 1 from ${messages} where ${messages.customerId} = ${actions.customerId} and ${messages.direction} = 'out' and ${messages.externalId} = ${`${provider}:${providerRef}`})`,
          ),
        )
        .returning({ id: actions.id }),
    );
    return marked.length > 0;
  }

  /**
   * Sends her the result of a booking again, in the words code stored for it, if no text
   * about that booking is recorded as sent. One recorded text per `occasion`, so the same
   * occasion never sends twice. She must not stay booked and untold because one text
   * failed, and telling her must not hang on what the model then says.
   */
  async tellBookingResult(
    scope: Scope,
    bookingActionId: string,
    occasion: string,
  ): Promise<NoticeOutcome | "unconfirmed_before"> {
    const text = await scope.run(async (tx) => {
      await lockCustomer(tx, scope.customerId);
      const [untold] = await untoldBookingResults(tx, bookingActionId);
      if (!untold) {
        return undefined;
      }
      const { action, created } = await this.record(tx, {
        customerId: scope.customerId,
        kind: "message.send",
        idempotencyKey: idempotencyKey("booking-result", bookingActionId, occasion),
        payload: {
          conversationId: await ensureCustomerConversation(tx, scope.customerId),
          body: untold.body,
          notice: true,
          about: bookingActionId,
        },
        status: "approved",
        grant: allowMessageToCustomer(`the result of booking ${bookingActionId}, sent again`),
      });
      return { action, created };
    });
    if (!text) {
      return "skipped";
    }
    if (!text.created) {
      // An earlier try at this same occasion wrote it down. It is not sent again. If
      // nobody could confirm that try, the caller needs to know: she may have it.
      return text.action.status === "unknown" ? "unconfirmed_before" : "skipped";
    }
    const result = await this.dispatch(scope, text.action.id);
    return result.status;
  }

  /**
   * Shares the line's contact card into her chat, once for a customer, and then sends the
   * one fixed line. Called when a run started by her own text has ended, so the reply to
   * that text has had its turn first. Nothing happens unless all of these hold: a card is
   * set up for the line, policy grants it for this kind of run, the thread is iMessage,
   * the provider's id for the chat is known, a text of ours is recorded as sent in that
   * thread (the provider shares a card only into a chat the line has written in), and no
   * share was ever recorded for her. When one of them fails nothing is written down, so
   * a later text of hers can still bring the card.
   *
   * The share is an action like any other: recorded once with a key before it is sent,
   * and never tried again when its outcome is unknown. The line is written down only in
   * the step that marks the share as sent, so a share that failed sends no line.
   */
  async shareContactCard(
    scope: Scope,
    input: { trust: Trust; conversationId: string; runId?: string | undefined },
  ): Promise<DispatchResult> {
    const grant = allowContactCard(input.trust);
    if (!this.deps.contactCard || !grant) {
      return { status: "skipped" };
    }
    const key = idempotencyKey("contact-card", scope.customerId);
    const recorded = await scope.run(async (tx) => {
      await lockCustomer(tx, scope.customerId);
      if (await this.findByKey(tx, key)) {
        return undefined;
      }
      const [thread] = await tx
        .select({ channel: conversations.channel, chatId: conversations.providerChatId })
        .from(conversations)
        .where(eq(conversations.id, input.conversationId))
        .limit(1);
      if (thread?.channel !== "imessage" || !thread.chatId) {
        return undefined;
      }
      const [written] = await tx
        .select({ id: messages.id })
        .from(messages)
        .where(
          and(eq(messages.conversationId, input.conversationId), eq(messages.direction, "out")),
        )
        .limit(1);
      if (!written) {
        return undefined;
      }
      const { action, created } = await this.record(tx, {
        customerId: scope.customerId,
        runId: input.runId,
        kind: "contact.share",
        idempotencyKey: key,
        payload: { conversationId: input.conversationId, chatId: thread.chatId },
        status: "approved",
        grant,
      });
      return created ? action : undefined;
    });
    return recorded ? this.dispatch(scope, recorded.id) : { status: "skipped" };
  }

  /**
   * Finds actions left in "sending" by a crash and marks them unknown. They are not sent
   * again. Each customer is told. Runs across customers, so the search uses the system scope.
   */
  async sweepStuck(olderThanMinutes = 10): Promise<number> {
    const now = this.deps.clock.now();
    const cutoff = new Date(now.getTime() - olderThanMinutes * 60_000);
    const stuck = await systemRun(this.deps.db, (tx) =>
      tx
        .select({ id: actions.id, customerId: actions.customerId })
        .from(actions)
        .where(and(eq(actions.status, "sending"), lt(actions.updatedAt, cutoff))),
    );
    let swept = 0;
    for (const row of stuck) {
      const scope = customerScope(this.deps.db, row.customerId);
      const outcome = await scope.run(async (tx) => {
        const [marked] = await tx
          .update(actions)
          .set({ status: "unknown", error: "no result was recorded", updatedAt: now })
          .where(and(eq(actions.id, row.id), eq(actions.status, "sending")))
          .returning();
        if (!marked) {
          return undefined;
        }
        return { notice: await this.settleFailure(tx, marked, "unknown") };
      });
      if (outcome) {
        swept += 1;
        if (outcome.notice) {
          await this.dispatch(scope, outcome.notice.id);
        }
      }
    }
    return swept;
  }

  /**
   * Sends actions that were approved but never dispatched, such as after a crash between
   * her tap on an approval link and the send, or between writing a notice and sending it.
   */
  async sweepApproved(olderThanMinutes = 2): Promise<number> {
    const cutoff = new Date(this.deps.clock.now().getTime() - olderThanMinutes * 60_000);
    const waiting = await systemRun(this.deps.db, (tx) =>
      tx
        .select({ id: actions.id, customerId: actions.customerId, kind: actions.kind })
        .from(actions)
        .where(and(eq(actions.status, "approved"), lt(actions.updatedAt, cutoff))),
    );
    let handled = 0;
    for (const row of waiting) {
      const background = this.deps.background;
      if (background && row.kind === "picture.make") {
        // Pictures take minutes, and the rest of the pass must not wait for them. The
        // claim in dispatch still lets only one caller make them.
        background(() => this.dispatch(customerScope(this.deps.db, row.customerId), row.id));
        handled += 1;
        continue;
      }
      // dispatch sends what is recent and expires what has waited too long.
      const result = await this.dispatch(customerScope(this.deps.db, row.customerId), row.id);
      if (result.status !== "skipped") {
        handled += 1;
      }
    }
    return handled;
  }

  /**
   * What must happen in the same step as marking an action failed or unknown. The call's
   * row follows a failed call. A request whose approval text clearly did not go out stops
   * waiting. And the notice that tells her is written down.
   */
  private async settleFailure(
    tx: Tx,
    action: ActionRow,
    outcome: "failed" | "unknown",
    /** True when the provider itself answered no. Only then is a booking's time said to have gone. */
    refused = false,
  ): Promise<ActionRow | undefined> {
    if (outcome === "failed" && action.kind === "call.place") {
      await tx.update(calls).set({ status: "failed" }).where(eq(calls.actionId, action.id));
    }
    if (action.kind === "booking.make") {
      // The booking's own row follows the action. There is none yet if the send was stopped
      // before the request was written down.
      await tx
        .update(appointments)
        .set({ status: outcome })
        .where(and(eq(appointments.actionId, action.id), eq(appointments.status, "requested")));
      const payload = BookingPayload.safeParse(action.payload);
      if (refused && payload.success) {
        // The business turned this time down, so it is no longer on offer.
        await tx
          .update(offers)
          .set({ retiredAt: this.deps.clock.now() })
          .where(and(eq(offers.id, payload.data.offerId), isNull(offers.retiredAt)));
      }
    }
    if (outcome === "unknown" && action.kind === "booking.cancel") {
      // Nobody knows whether the booking still exists. It is shown to her as not
      // confirmed and is never cancelled again. A clear failure leaves it booked.
      const payload = CancelPayload.safeParse(action.payload);
      if (payload.success) {
        await tx
          .update(appointments)
          .set({ status: "cancel_unknown" })
          .where(
            and(eq(appointments.id, payload.data.appointmentId), eq(appointments.status, "booked")),
          );
      }
    }
    if (outcome === "failed" && action.kind === "message.send") {
      const carried = MessagePayload.safeParse(action.payload);
      const link = carried.success ? carried.data.approval : undefined;
      if (link) {
        // This text's own link is dead. The request stops waiting only if she holds no
        // other link for it: a later text may have delivered a fresh one.
        const now = this.deps.clock.now();
        await tx
          .update(approvals)
          .set({ expiresAt: now })
          .where(
            and(eq(approvals.id, link.id), isNull(approvals.usedAt), gt(approvals.expiresAt, now)),
          );
        const [other] = await tx
          .select({ id: approvals.id })
          .from(approvals)
          .where(
            and(
              eq(approvals.actionId, link.actionId),
              isNull(approvals.usedAt),
              gt(approvals.expiresAt, now),
            ),
          )
          .limit(1);
        if (!other) {
          await this.cancelWaiting(
            tx,
            link.actionId,
            "the text with the approval link could not be sent",
          );
        }
      }
    }
    if (action.kind === "picture.make") {
      // The request ended without settling its own rows: it failed before anyone was
      // asked, or a crash left it part-way. A picture that was being asked for may have
      // been made, so its outcome is unknown. One never asked for was not. Nothing asks
      // the maker again, and she gets the one text, with whatever was made before.
      const now = this.deps.clock.now();
      await tx
        .update(pictureMakes)
        .set({ status: "unknown", error: MAKE_ERRORS.interrupted, settledAt: now })
        .where(and(eq(pictureMakes.actionId, action.id), eq(pictureMakes.status, "asking")));
      await tx
        .update(pictureMakes)
        .set({ status: "failed", error: MAKE_ERRORS.neverAsked, settledAt: now })
        .where(and(eq(pictureMakes.actionId, action.id), eq(pictureMakes.status, "planned")));
      return this.writePicturesText(tx, action);
    }
    return this.recordNotice(tx, action, outcome, refused);
  }

  /**
   * Called just before a text with an approval link goes out, however late that is. The
   * text is refused if its request is no longer waiting or its link was used, so she is
   * never sent a dead link. Otherwise the link's time starts now, which keeps the text's
   * "expires in N minutes" true.
   */
  private async startApprovalClock(
    tx: Tx,
    customerId: string,
    approval: { id: string; actionId: string; ttlMinutes: number },
  ): Promise<void> {
    if (!(await this.armApproval(tx, customerId, approval))) {
      throw new DefiniteFailure("the request this approval link was for is no longer waiting");
    }
  }

  /**
   * Sets a link's time to run from now, if its request is still waiting and the link is
   * unused. Returns false, and changes nothing, otherwise.
   */
  private async armApproval(
    tx: Tx,
    customerId: string,
    approval: { id: string; actionId: string; ttlMinutes: number },
  ): Promise<boolean> {
    await lockCustomer(tx, customerId);
    const [request] = await tx
      .select({ status: actions.status })
      .from(actions)
      .where(eq(actions.id, approval.actionId))
      .limit(1);
    if (request?.status !== "awaiting_approval") {
      return false;
    }
    const expiresAt = new Date(this.deps.clock.now().getTime() + approval.ttlMinutes * 60_000);
    const [armed] = await tx
      .update(approvals)
      .set({ expiresAt })
      .where(and(eq(approvals.id, approval.id), isNull(approvals.usedAt)))
      .returning({ id: approvals.id });
    return armed !== undefined;
  }

  private async send(scope: Scope, action: ActionRow): Promise<Sent> {
    switch (action.kind) {
      case "message.send":
        return this.sendMessage(scope, action);
      case "call.place":
        return this.placeCall(scope, action);
      case "payment.make":
        throw new DefiniteFailure("payments are not connected yet");
      case "booking.make":
        return this.makeBooking(scope, action);
      case "booking.cancel":
        return this.cancelBooking(scope, action);
      case "picture.make":
        return this.makePictures(scope, action);
      case "signin.link":
        return this.sendSignInLink(scope, action);
      case "contact.share":
        return this.sendContactCard(scope, action);
    }
  }

  /**
   * Makes the pictures of one request, each asked of the maker once. It has its own time
   * limits and does not go through atProvider, whose one minute is far too short.
   *
   * Every row is marked "asking" before the maker is reached, and the database lets
   * nothing lead back from there, so no picture is asked for twice, by this call or by any
   * later one. When every row has settled the request counts as sent, even if no picture
   * was made: the rows carry what happened, and the one text for her is built from them.
   */
  private async makePictures(scope: Scope, action: ActionRow): Promise<Sent> {
    const startedAt = this.deps.clock.now().getTime();
    const prepared = await beforeSending(async () => {
      const payload = PictureMakePayload.parse(action.payload);
      const maker = this.deps.imageMaker;
      const blobs = this.deps.blobs;
      if (!maker || !blobs) {
        throw new DefiniteFailure("making pictures is not connected");
      }
      if (!maker.sizes.includes(payload.size)) {
        throw new DefiniteFailure("the image maker does not take the size this request names");
      }
      const rows = await scope.run((tx) =>
        tx
          .select()
          .from(pictureMakes)
          .where(eq(pictureMakes.actionId, action.id))
          .orderBy(asc(pictureMakes.position)),
      );
      if (rows.length === 0) {
        throw new DefiniteFailure("the pictures of this request are not on record");
      }
      return { payload, maker, blobs, rows };
    });
    const { payload, maker, blobs } = prepared;
    const deadline = startedAt + PICTURES_DEADLINE_MS;
    // The provider is given this so that it can tell one end user from another. It says
    // nothing about her: it is a hash of an id that means nothing outside this database.
    const safetyId = createHash("sha256").update(action.customerId).digest("hex");

    const waiting = prepared.rows.filter((row) => row.status === "planned");
    let stopped: { error: unknown } | undefined;
    const worker = async () => {
      while (!stopped) {
        const row = waiting.shift();
        if (!row) {
          return;
        }
        try {
          await this.makeOne(scope, action, row, {
            payload,
            maker,
            blobs,
            deadline,
            safetyId,
          });
        } catch (error) {
          // The database failed, or another run took over. The pictures already being
          // asked for are waited for, nothing new is started, and the request then ends
          // as any failed send does: its rows are settled and she is told.
          stopped ??= { error };
        }
      }
    };
    const atOnce = Math.max(1, Math.min(this.deps.picturesAtOnce ?? 3, 10));
    await Promise.all(Array.from({ length: atOnce }, worker));
    if (stopped) {
      throw stopped.error instanceof ClaimLost
        ? stopped.error
        : new Error("a request for pictures could not be carried through");
    }
    return {
      providerRef: maker.name,
      finalize: (tx) => this.writePicturesText(tx, action),
    };
  }

  /** Whether every id is a picture she sent herself and still kept. */
  private async referencesStand(tx: Tx, ids: readonly string[], now: Date): Promise<boolean> {
    if (ids.length === 0) {
      return false;
    }
    const rows = await tx
      .select({
        id: pictures.id,
        source: pictures.source,
        deletedAt: pictures.deletedAt,
        expiresAt: pictures.expiresAt,
      })
      .from(pictures)
      .where(inArray(pictures.id, [...ids]));
    return ids.every((id) => {
      const row = rows.find((candidate) => candidate.id === id);
      return (
        row?.source === "hers" && row.deletedAt === null && row.expiresAt.getTime() > now.getTime()
      );
    });
  }

  /**
   * Writes the outcome of one picture, from the state it must be in, and moves the
   * action's own clock forward so that housekeeping sees a request that is still working.
   * False when the row was no longer in that state: housekeeping settled it meanwhile.
   */
  private async settleMake(
    tx: Tx,
    action: ActionRow,
    rowId: string,
    from: "planned" | "asking",
    to: { status: "made" | "failed" | "unknown"; error?: string; costMicros?: number },
  ): Promise<boolean> {
    const now = this.deps.clock.now();
    const [settled] = await tx
      .update(pictureMakes)
      .set({
        status: to.status,
        settledAt: now,
        ...(to.error === undefined ? {} : { error: to.error }),
        ...(to.costMicros === undefined ? {} : { costMicros: to.costMicros }),
      })
      .where(and(eq(pictureMakes.id, rowId), eq(pictureMakes.status, from)))
      .returning({ id: pictureMakes.id });
    await tx
      .update(actions)
      .set({ updatedAt: now })
      .where(and(eq(actions.id, action.id), eq(actions.status, "sending")));
    return settled !== undefined;
  }

  /** One picture of a request: recorded as asked, asked for once, and its outcome written. */
  private async makeOne(
    scope: Scope,
    action: ActionRow,
    row: MakeRow,
    with_: {
      payload: PictureMakePayload;
      maker: ImageMaker;
      blobs: BlobStore;
      deadline: number;
      safetyId: string;
    },
  ): Promise<void> {
    const { payload, maker, blobs, deadline, safetyId } = with_;
    const settle = (
      from: "planned" | "asking",
      to: { status: "made" | "failed" | "unknown"; error?: string; costMicros?: number },
    ) => scope.run((tx) => this.settleMake(tx, action, row.id, from, to));
    const uses = Array.isArray(row.uses)
      ? row.uses.filter((id): id is string => typeof id === "string")
      : [];

    // Why this picture cannot be asked for now, if there is a reason: the request has run
    // out of time, or a photo it was to be made from is no longer one she sent and still
    // keeps. Checked whatever stood when she asked: she may have deleted a photo since,
    // and a deleted photo is handed to nobody.
    const whyNot = async (tx: Tx, now: Date): Promise<string | undefined> => {
      if (now.getTime() >= deadline) {
        return MAKE_ERRORS.tooLate;
      }
      if (uses.length > maker.maxReferences || !(await this.referencesStand(tx, uses, now))) {
        return MAKE_ERRORS.referenceGone;
      }
      return undefined;
    };
    // A picture that fails here was never asked for, so it does not count against her limits.
    const notAsked = (error: string) => settle("planned", { status: "failed", error });

    const early = await scope.run((tx) => whyNot(tx, this.deps.clock.now()));
    if (early) {
      await notAsked(early);
      return;
    }
    // Her photos, read outside any transaction: a slow store must not hold one open. They
    // are read before the row is marked as asked, so that a photo the store no longer
    // holds fails the picture without it counting as asked.
    const references: { bytes: Uint8Array; mediaType: string }[] = [];
    for (const id of uses) {
      let bytes: Uint8Array | undefined;
      try {
        bytes = await blobs.get("kept", id);
      } catch {
        bytes = undefined;
      }
      if (!(bytes instanceof Uint8Array) || bytes.length === 0) {
        await notAsked(MAKE_ERRORS.referenceGone);
        return;
      }
      // Every kept picture of hers was re-encoded by code as a JPEG before it was kept.
      references.push({ bytes, mediaType: "image/jpeg" });
    }

    // Recorded as asked BEFORE the maker is reached. From here the row can only go on to
    // its outcome, so nothing can ask for this picture a second time.
    const left = await scope.run(async (tx) => {
      // Her transactions take turns from here, so the last look at her photos and the
      // mark on the row are one decision.
      await lockCustomer(tx, action.customerId);
      const now = this.deps.clock.now();
      const late = await whyNot(tx, now);
      if (late) {
        await this.settleMake(tx, action, row.id, "planned", { status: "failed", error: late });
        return 0;
      }
      const [asking] = await tx
        .update(pictureMakes)
        .set({ status: "asking", askedAt: now })
        .where(and(eq(pictureMakes.id, row.id), eq(pictureMakes.status, "planned")))
        .returning({ id: pictureMakes.id });
      await tx
        .update(actions)
        .set({ updatedAt: now })
        .where(and(eq(actions.id, action.id), eq(actions.status, "sending")));
      // How long the maker gets: its own limit, or what is left of the whole request's.
      return asking
        ? Math.min(this.deps.pictureMakeTimeoutMs ?? 180_000, deadline - now.getTime())
        : 0;
    });
    if (!(left > 0)) {
      return;
    }

    let made: Awaited<ReturnType<ImageMaker["make"]>>;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // Once, and never again. The key names this one picture of this one request.
      const asked = maker.make(
        {
          prompt: picturePrompt(row.description),
          references,
          size: payload.size,
          quality: payload.quality,
          safetyId,
        },
        `${action.idempotencyKey}:${row.position}`,
      );
      // If the limit passes first, the late answer has nobody waiting for it.
      asked.catch(() => {});
      made = await Promise.race([
        asked,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error("took too long")), left);
          timer.unref?.();
        }),
      ]);
    } catch (error) {
      if (error instanceof ClaimLost) {
        throw error;
      }
      if (error instanceof MakerRefused) {
        // A clear no, with nothing made. The words stored are ours, never the maker's.
        await settle("asking", {
          status: "failed",
          error: error.underItsRules ? MAKE_ERRORS.rules : MAKE_ERRORS.refused,
        });
        return;
      }
      // Anything else, a timeout included: nobody knows whether a picture was made and
      // charged for. It is not asked for again by anything.
      await settle("asking", { status: "unknown", error: MAKE_ERRORS.unknown });
      return;
    } finally {
      clearTimeout(timer);
    }

    const cost =
      Number.isSafeInteger(made?.costMicros) && made.costMicros >= 0 ? made.costMicros : undefined;
    const paid = cost === undefined ? {} : { costMicros: cost };
    let checked: Awaited<ReturnType<typeof checkMadePicture>>;
    try {
      checked = await checkMadePicture(made?.bytes);
    } catch {
      await settle("asking", { status: "failed", error: MAKE_ERRORS.notAPicture, ...paid });
      return;
    }
    // Kept exactly as the maker returned it, under an id of our own.
    const pictureId = randomUUID();
    try {
      await blobs.put("kept", pictureId, checked.bytes);
    } catch {
      await settle("asking", { status: "failed", error: MAKE_ERRORS.notKept, ...paid });
      return;
    }
    const kept = await scope.run(async (tx) => {
      const now = this.deps.clock.now();
      if (!(await this.settleMake(tx, action, row.id, "asking", { status: "made", ...paid }))) {
        return false;
      }
      await tx.insert(pictures).values({
        id: pictureId,
        customerId: action.customerId,
        source: "made",
        makeId: row.id,
        mediaType: checked.mediaType,
        bytes: checked.bytes.length,
        width: checked.width,
        height: checked.height,
        expiresAt: new Date(now.getTime() + (this.deps.pictureKeepDays ?? 7) * DAY_MS),
        createdAt: now,
      });
      return true;
    });
    if (!kept) {
      // Housekeeping called this picture unknown while the maker was still working, and
      // has told her so. A picture with no row is kept by nothing.
      await blobs.delete("kept", pictureId).catch(() => {});
    }
  }

  /**
   * Writes down the one text that tells her how a request for pictures went, built from
   * its rows as they stand. The key comes from the request, so whoever settles it (the
   * send itself, a failure, or housekeeping after a crash) writes the same one text.
   */
  private async writePicturesText(tx: Tx, action: ActionRow): Promise<ActionRow> {
    await lockCustomer(tx, action.customerId);
    const rows = await tx
      .select({
        id: pictureMakes.id,
        position: pictureMakes.position,
        label: pictureMakes.label,
        status: pictureMakes.status,
        error: pictureMakes.error,
      })
      .from(pictureMakes)
      .where(eq(pictureMakes.actionId, action.id))
      .orderBy(asc(pictureMakes.position));
    const now = this.deps.clock.now();
    const kept =
      rows.length > 0
        ? await tx
            .select({ id: pictures.id, makeId: pictures.makeId })
            .from(pictures)
            .where(
              and(
                inArray(
                  pictures.makeId,
                  rows.map((row) => row.id),
                ),
                isNull(pictures.deletedAt),
                gt(pictures.expiresAt, now),
              ),
            )
        : [];
    const words = picturesMadeText(
      rows.map((row) => ({
        position: row.position,
        label: row.label,
        status: row.status,
        error: row.error,
        pictureId: kept.find((picture) => picture.makeId === row.id)?.id,
      })),
    );
    const payload = PictureMakePayload.safeParse(action.payload);
    const { action: text } = await this.record(tx, {
      customerId: action.customerId,
      runId: action.runId ?? undefined,
      kind: "message.send",
      idempotencyKey: idempotencyKey("pictures-made", action.id),
      payload: {
        conversationId: payload.success
          ? payload.data.conversationId
          : await ensureCustomerConversation(tx, action.customerId),
        body: words.body,
        ...(words.pictures.length > 0 ? { pictures: words.pictures } : { notice: true }),
      },
      status: "approved",
      grant: allowMessageToCustomer(`the result of the request for pictures ${action.id}`),
    });
    return text;
  }

  /**
   * Shares the contact card into the chat the action was recorded with. In the step that
   * marks it as sent, the one fixed line is written down, and it is sent straight after.
   */
  private async sendContactCard(scope: Scope, action: ActionRow): Promise<Sent> {
    const payload = await beforeSending(async () => ContactCardPayload.parse(action.payload));
    await atProvider([], () => this.deps.adapters.messaging.shareContactCard(payload.chatId));
    return {
      // The provider gives a share no id of its own.
      providerRef: `contact-card:${payload.chatId}`,
      finalize: async (tx) => {
        const { action: line } = await this.record(tx, {
          customerId: scope.customerId,
          runId: action.runId ?? undefined,
          kind: "message.send",
          idempotencyKey: idempotencyKey("contact-card-line", action.id),
          payload: { conversationId: payload.conversationId, body: CONTACT_CARD_LINE },
          status: "approved",
          grant: allowMessageToCustomer("the fixed line after her contact card was shared"),
        });
        return line;
      },
    };
  }

  /**
   * Sends the text that carries a sign-in link. The stored body keeps its placeholder and
   * the link goes in here, at send time, as an approval link does. The text is kept in
   * her thread with the placeholder, so the thread shows that a link was sent and never
   * what it was.
   */
  private async sendSignInLink(scope: Scope, action: ActionRow): Promise<Sent> {
    const payload = await beforeSending(async () => SignInPayload.parse(action.payload));
    const outgoing = await beforeSending(async () => {
      // A link lasts ten minutes from when it was asked for. A text that is this late,
      // sent by housekeeping after a crash say, would hand her a link that is dead or
      // nearly so. She asks again instead.
      if (this.deps.clock.now() > new Date(payload.sendBy)) {
        throw new DefiniteFailure("the sign-in link was too old to send");
      }
      const target = await scope.run(async (tx) => {
        const [conversation] = await tx
          .select({ channel: conversations.channel })
          .from(conversations)
          .where(eq(conversations.id, payload.conversationId))
          .limit(1);
        return { to: await customerPhone(tx), channel: conversation?.channel };
      });
      if (!target.to || !target.channel) {
        throw new DefiniteFailure("the customer has no verified phone number or thread");
      }
      const body = insertSecrets(payload.body, payload.sealed, this.deps.vault);
      const secrets = Object.values(payload.sealed).flatMap((sealed) => {
        const value = this.deps.vault.open(sealed);
        // A provider's error may repeat the token without the rest of the link.
        return [value, value.slice(value.lastIndexOf("/") + 1)];
      });
      return { message: { to: target.to, channel: target.channel, body }, secrets };
    });
    const { providerRef } = await atProvider(outgoing.secrets, () =>
      this.deps.adapters.messaging.send(outgoing.message, action.idempotencyKey),
    );
    return {
      providerRef,
      finalize: async (tx) => {
        await tx.insert(messages).values({
          customerId: scope.customerId,
          conversationId: payload.conversationId,
          direction: "out",
          senderKind: "tirwen",
          body: payload.body,
          externalId: `${this.deps.adapters.messaging.name}:${providerRef}`,
          createdAt: this.deps.clock.now(),
        });
        return undefined;
      },
    };
  }

  private async sendMessage(scope: Scope, action: ActionRow): Promise<Sent> {
    const payload = await beforeSending(async () => MessagePayload.parse(action.payload));
    const outgoing = await beforeSending(async () => {
      const target = await scope.run(async (tx) => {
        if (payload.approval) {
          await this.startApprovalClock(tx, action.customerId, payload.approval);
        }
        if (payload.options) {
          // A list of times that a newer list has already replaced is not sent, however
          // late this send is. She must never get an old list after a newer one.
          const [live] = await tx
            .select({ id: offers.id })
            .from(offers)
            .where(and(eq(offers.textActionId, action.id), isNull(offers.retiredAt)))
            .limit(1);
          if (!live) {
            throw new DefiniteFailure("these times were replaced by a newer list");
          }
        }
        // The same goes for a list of places.
        if (payload.places && !(await placesStillStand(tx, action.id))) {
          throw new DefiniteFailure("these places were replaced by a newer list");
        }
        const [conversation] = await tx
          .select({ channel: conversations.channel })
          .from(conversations)
          .where(eq(conversations.id, payload.conversationId))
          .limit(1);
        // Every picture is resolved here, from her own stored rows, before the provider is
        // reached. One that cannot be resolved stops the whole text.
        const carried = payload.pictures
          ? await this.resolvePictures(tx, payload.conversationId, payload.pictures)
          : [];
        return { to: await customerPhone(tx), channel: conversation?.channel, carried };
      });
      if (!target.to || !target.channel) {
        throw new DefiniteFailure("the customer has no verified phone number or thread");
      }
      // The bytes are read outside the transaction: a slow store must not hold one open.
      const media = await this.loadMedia(target.carried);
      // Secrets go in here, at send time. The stored body keeps its placeholders.
      const body = insertSecrets(payload.body, payload.sealed, this.deps.vault);
      const secrets = Object.values(payload.sealed ?? {}).flatMap((sealed) => {
        const value = this.deps.vault.open(sealed);
        // The last part of a link is its token. A provider's error may repeat the token
        // without the rest of the link, so it is looked for by itself as well.
        const tail = value.slice(value.lastIndexOf("/") + 1);
        return value.includes("/") && tail.length >= 16 ? [value, tail] : [value];
      });
      return {
        message: {
          to: target.to,
          channel: target.channel,
          body,
          ...(media.length > 0 ? { media } : {}),
        },
        secrets,
        // The products the text lists, and the ones named by a picture: a text recorded
        // before "shows" existed names them only there.
        shownProducts: [
          ...new Set([
            ...(payload.shows ?? []),
            ...target.carried.flatMap((entry) => (entry.kind === "product" ? [entry.id] : [])),
          ]),
        ],
        madePictures: target.carried.flatMap((entry) => (entry.kind === "made" ? [entry.id] : [])),
      };
    });
    const { providerRef, mediaRefs } = await atProvider(outgoing.secrets, () =>
      this.deps.adapters.messaging.send(outgoing.message, action.idempotencyKey),
    );
    return {
      providerRef,
      finalize: async (tx) => {
        if (payload.approval) {
          // The provider has taken the text. The link's time is counted again from now, in
          // case the provider was slow, so "expires in N minutes" is true when she reads it.
          await this.armApproval(tx, action.customerId, payload.approval);
        }
        const now = this.deps.clock.now();
        const [stored] = await tx
          .insert(messages)
          .values({
            customerId: scope.customerId,
            conversationId: payload.conversationId,
            direction: "out",
            senderKind: "tirwen",
            body: payload.body,
            // A made picture is named by the id of its row. Never bytes, never an address.
            ...(outgoing.madePictures.length > 0
              ? { media: outgoing.madePictures.map((picture) => ({ picture })) }
              : {}),
            externalId: `${this.deps.adapters.messaging.name}:${providerRef}`,
            createdAt: now,
          })
          .returning({ seq: messages.seq });
        // Only now has she been shown these products.
        await markProductsShown(tx, outgoing.shownProducts, now);
        // The provider now holds a copy of each made picture. Its name for that copy is
        // kept on the picture's row, so the copy can be removed when the picture is.
        for (const held of Array.isArray(mediaRefs) ? mediaRefs : []) {
          const ref = cleanRef(held?.ref);
          if (ref === undefined || !outgoing.madePictures.includes(held.pictureId)) {
            continue;
          }
          await tx
            .update(pictures)
            .set({
              providerRefs: sql`${pictures.providerRefs} || ${JSON.stringify([ref])}::jsonb`,
            })
            .where(
              and(
                eq(pictures.id, held.pictureId),
                sql`not (${pictures.providerRefs} @> ${JSON.stringify([ref])}::jsonb)`,
              ),
            );
        }
        if (payload.entry && stored) {
          await applyEntryReadBack(tx, payload.entry, stored.seq, now);
        }
        if (payload.options && stored) {
          // Only now have these times been shown to her. Each offer is marked with where
          // this text sits among her messages, so her answer can be told from what she
          // wrote before it, and its day starts now, however late the text went out.
          const shown = await tx
            .select({ id: offers.id, startsAt: offers.startsAt })
            .from(offers)
            .where(eq(offers.textActionId, action.id));
          for (const offer of shown) {
            const ends = Math.min(offer.startsAt.getTime(), now.getTime() + OFFER_LIFE_MS);
            await tx
              .update(offers)
              .set({ shownAt: now, shownSeq: stored.seq, expiresAt: new Date(ends) })
              .where(eq(offers.id, offer.id));
          }
          // Now that she has this list, the lists before it are done with.
          if (payload.options.retires.length > 0) {
            await tx
              .update(offers)
              .set({ retiredAt: now })
              .where(and(inArray(offers.id, payload.options.retires), isNull(offers.retiredAt)));
          }
        }
        if (payload.places && stored) {
          // Only now has she been shown these places, and the lists before them are done with.
          await markPlacesShown(tx, {
            textActionId: action.id,
            seq: stored.seq,
            now,
            retires: { places: payload.places.retires, offers: payload.places.retiresOffers },
          });
        }
        return undefined;
      },
    };
  }

  /**
   * Finds the stored row behind each picture a text names, in her scope. A product must
   * be hers, not run out and hold a picture address. A made picture must be hers, made by
   * Tirwen, not deleted and not run out. Anything else stops the text: nothing is sent
   * with a picture left out. The errors name no id and no address.
   */
  private async resolvePictures(
    tx: Tx,
    conversationId: string,
    named: NonNullable<MessagePayload["pictures"]>,
  ): Promise<CarriedPicture[]> {
    // Linq's guidance is that a first message holds no media. So a text with pictures
    // waits until her thread holds a text of ours.
    if (!(await threadHasOurText(tx, conversationId))) {
      throw new DefiniteFailure("a text with pictures cannot be the first text of her thread");
    }
    const now = this.deps.clock.now();
    const carried: CarriedPicture[] = [];
    for (const entry of named) {
      if ("product" in entry) {
        const [row] = await tx
          .select({ pictureUrl: products.pictureUrl, expiresAt: products.expiresAt })
          .from(products)
          .where(eq(products.id, entry.product))
          .limit(1);
        if (!row || row.pictureUrl === null || !(row.expiresAt.getTime() > now.getTime())) {
          throw new DefiniteFailure(
            "a product this text shows is not hers, has run out or has no picture",
          );
        }
        carried.push({ kind: "product", id: entry.product, url: row.pictureUrl });
      } else {
        const [row] = await tx
          .select({
            source: pictures.source,
            mediaType: pictures.mediaType,
            deletedAt: pictures.deletedAt,
            expiresAt: pictures.expiresAt,
          })
          .from(pictures)
          .where(eq(pictures.id, entry.made))
          .limit(1);
        if (
          row?.source !== "made" ||
          row.deletedAt !== null ||
          !(row.expiresAt.getTime() > now.getTime())
        ) {
          throw new DefiniteFailure(
            "a picture this text carries is not one Tirwen made for her, or was deleted or has run out",
          );
        }
        carried.push({ kind: "made", id: entry.made, mediaType: row.mediaType });
      }
    }
    return carried;
  }

  /**
   * What the texting provider is handed for each picture: a product's stored address, or
   * the bytes of a made picture from the blob store. The store's own error is never
   * passed on: it is replaced by fixed wording.
   */
  private async loadMedia(carried: readonly CarriedPicture[]): Promise<OutboundMedia[]> {
    const media: OutboundMedia[] = [];
    let made = 0;
    for (const entry of carried) {
      if (entry.kind === "product") {
        media.push({ url: entry.url });
        continue;
      }
      let bytes: Uint8Array | undefined;
      try {
        bytes = await this.deps.blobs?.get("kept", entry.id);
      } catch {
        throw new DefiniteFailure("a picture this text carries could not be read from the store");
      }
      if (!(bytes instanceof Uint8Array) || bytes.length === 0) {
        throw new DefiniteFailure("a picture this text carries is no longer kept");
      }
      made += 1;
      media.push({
        bytes,
        mediaType: entry.mediaType,
        // The name says nothing about her or the picture. Its ending matches what the file is.
        filename: `tirwen-picture-${made}.${entry.mediaType === "image/png" ? "png" : "jpg"}`,
        pictureId: entry.id,
      });
    }
    return media;
  }

  /**
   * Books one time straight into a business's calendar. Everything sent is read from the
   * stored action, which code copied from a stored offer. The business is given her name
   * and her phone number and nothing else about her.
   */
  private async makeBooking(scope: Scope, action: ActionRow): Promise<Sent> {
    const payload = await beforeSending(async () => BookingPayload.parse(action.payload));
    const prepared = await beforeSending(() =>
      scope.run(async (tx) => {
        // Checked again here, at send time, whatever policy said when the action was recorded.
        if (payload.depositCents > 0) {
          throw new DefiniteFailure("this time needs a deposit, and payments are not built");
        }
        if (new Date(payload.startsAt) <= this.deps.clock.now()) {
          throw new DefiniteFailure("that time has already passed");
        }
        // An offer that has been retired since is not booked, however the action came to
        // be approved: she has answered that list already, or a newer list replaced it.
        const [offer] = await tx
          .select({
            retiredAt: offers.retiredAt,
            expiresAt: offers.expiresAt,
            textActionId: offers.textActionId,
          })
          .from(offers)
          .where(eq(offers.id, payload.offerId))
          .limit(1);
        if (!offer || offer.retiredAt || offer.expiresAt <= this.deps.clock.now()) {
          throw new DefiniteFailure("that time is no longer on offer");
        }
        // From here to the end of this step her transactions take turns, so the next
        // three things are decided once: whether she has written again, whether the list
        // is free, and, by writing the appointment down below, that it now is not.
        await lockCustomer(tx, action.customerId);
        // A booking approved by her words, and not by her tap, is not sent once she has
        // written again: the message it rests on is no longer her last word.
        const [tapped] = await tx
          .select({ id: approvals.id })
          .from(approvals)
          .where(and(eq(approvals.actionId, action.id), isNotNull(approvals.usedAt)))
          .limit(1);
        if (!tapped && action.runId) {
          const [run] = await tx
            .select({ eventId: runs.eventId })
            .from(runs)
            .where(eq(runs.id, action.runId))
            .limit(1);
          if (run && (await sheWroteAfter(tx, run.eventId))) {
            throw new DefiniteFailure("she wrote again before this could be sent");
          }
        }
        // Nor is it sent on her words alone once the text that showed her this time has
        // been reported as not delivered. The report can come in between the decision and
        // this step. With her tap it goes: the page named the time.
        if (!tapped) {
          const [shown] = await tx
            .select({ undeliveredAt: actions.undeliveredAt })
            .from(actions)
            .where(eq(actions.id, offer.textActionId))
            .limit(1);
          if (shown?.undeliveredAt !== null) {
            throw new DefiniteFailure(
              "the text that showed this time was reported as not delivered",
            );
          }
        }
        // The times on one list are alternatives. This is where one of them takes the
        // list: before the business is reached, not after it has answered.
        if (await listIsTaken(tx, payload.offerId)) {
          throw new DefiniteFailure("another time from the same list is being booked");
        }
        // A move books the new time only while the old one can still be released after it.
        if (payload.moves) {
          const old = await loadAppointment(tx, payload.moves.appointmentId);
          if (
            !old ||
            !bookingStands(factsOf(old), this.deps.clock.now()) ||
            cancelState(await cancellationsOf(tx, old.id)) !== "none"
          ) {
            throw new DefiniteFailure("the booking that was to be moved no longer stands");
          }
        }
        const [business] = await tx
          .select()
          .from(connectedBusinesses)
          .where(eq(connectedBusinesses.id, payload.connectedBusinessId))
          .limit(1);
        if (!business || business.disconnectedAt || !this.deps.booking.canBook(business)) {
          throw new DefiniteFailure("the business is not connected for bookings");
        }
        const [card] = await tx
          .select()
          .from(customerCards)
          .where(eq(customerCards.customerId, scope.customerId))
          .limit(1);
        const name = cleanClientName(card?.data.name);
        if (!name) {
          throw new DefiniteFailure("her name is not known, and the business needs it");
        }
        const phone = await customerPhone(tx);
        if (!phone) {
          throw new DefiniteFailure("she has no verified phone number to give the business");
        }
        // The booking is written down before it is requested. Its id travels with the
        // request, so a result can be matched however it arrives.
        await tx
          .insert(appointments)
          .values({
            customerId: scope.customerId,
            actionId: action.id,
            offerId: payload.offerId,
            connectedBusinessId: payload.connectedBusinessId,
            businessName: payload.businessName,
            serviceId: payload.serviceId,
            serviceName: payload.serviceName,
            staffId: payload.staffId,
            staffName: payload.staffName,
            startsAt: new Date(payload.startsAt),
            endsAt: new Date(payload.endsAt),
            timezone: payload.timezone,
            priceCents: payload.priceCents,
            cancellationFeeCents: payload.cancellationFeeCents,
            status: "requested",
            createdAt: this.deps.clock.now(),
          })
          .onConflictDoNothing({ target: appointments.actionId });
        const [appointment] = await tx
          .select({ id: appointments.id })
          .from(appointments)
          .where(eq(appointments.actionId, action.id))
          .limit(1);
        if (!appointment) {
          throw new DefiniteFailure("the booking could not be recorded");
        }
        return {
          business,
          request: {
            bookingId: appointment.id,
            serviceId: payload.serviceId,
            staffId: payload.staffId,
            startsAt: new Date(payload.startsAt),
            endsAt: new Date(payload.endsAt),
            client: { name, phone },
          },
          secrets: this.deps.booking.secretsFor(business),
        };
      }),
    );

    const { providerRef } = await atProvider(prepared.secrets, () =>
      this.deps.booking.book(prepared.business, prepared.request, action.idempotencyKey),
    );
    return {
      providerRef,
      finalize: async (tx) => {
        await lockCustomer(tx, action.customerId);
        const now = this.deps.clock.now();
        await tx
          .update(appointments)
          .set({ status: "booked", providerRef })
          .where(eq(appointments.actionId, action.id));
        // She has chosen. The other times in that text are done with: a later "yes" or
        // "2" must not be read against a list she has already answered.
        const [offer] = await tx
          .select({ textActionId: offers.textActionId })
          .from(offers)
          .where(eq(offers.id, payload.offerId))
          .limit(1);
        if (offer) {
          await tx
            .update(offers)
            .set({ retiredAt: now })
            .where(and(eq(offers.textActionId, offer.textActionId), isNull(offers.retiredAt)));
        }
        if (payload.moves) {
          // A move is told to her in one text, written when the release of the old time
          // settles. So no confirmation is written here. The release is recorded in its
          // place, in the same step that records the new booking, and is sent straight
          // after, or by housekeeping if a crash comes in between.
          const { action: release } = await this.record(tx, {
            customerId: action.customerId,
            runId: action.runId ?? undefined,
            kind: "booking.cancel",
            idempotencyKey: idempotencyKey("release", action.id),
            payload: { ...payload.moves, forMove: { bookingActionId: action.id } },
            status: "approved",
            grant: allowReleaseForMove(action.id),
          });
          return release;
        }
        // The confirmation is written in the same step that records the booking, so a
        // crash cannot leave her booked and never told.
        const { action: text } = await this.record(tx, {
          customerId: action.customerId,
          runId: action.runId ?? undefined,
          kind: "message.send",
          idempotencyKey: idempotencyKey("booked", action.id),
          payload: {
            conversationId: await ensureCustomerConversation(tx, action.customerId),
            body: bookedText(payload),
            notice: true,
            about: action.id,
          },
          status: "approved",
          grant: allowMessageToCustomer(`the confirmation of booking ${action.id}`),
        });
        return text;
      },
    };
  }

  /**
   * The words for the new time of a move, read from the stored booking action that a
   * release names. Undefined if that action cannot be read as the move of this booking.
   */
  private async movedTo(tx: Tx, payload: CancelPayload): Promise<BookingPayload | undefined> {
    if (!payload.forMove) {
      return undefined;
    }
    const [booking] = await tx
      .select({ kind: actions.kind, payload: actions.payload })
      .from(actions)
      .where(eq(actions.id, payload.forMove.bookingActionId))
      .limit(1);
    const read =
      booking?.kind === "booking.make" ? BookingPayload.safeParse(booking.payload) : undefined;
    if (!read?.success || read.data.moves?.appointmentId !== payload.appointmentId) {
      return undefined;
    }
    // The booking action stays "sent" after she cancels the new appointment. Only while
    // that appointment still stands is this the release of a move: otherwise releasing the
    // old time would leave her with neither.
    const [held] = await tx
      .select({ status: appointments.status })
      .from(appointments)
      .where(eq(appointments.actionId, payload.forMove.bookingActionId))
      .limit(1);
    return held?.status === "booked" ? read.data : undefined;
  }

  /**
   * Cancels one direct booking at the business. Everything sent is read from the stored
   * action and the stored appointment: the platform is given its own reference for the
   * booking and nothing about her.
   */
  private async cancelBooking(scope: Scope, action: ActionRow): Promise<Sent> {
    const payload = await beforeSending(async () => CancelPayload.parse(action.payload));
    const prepared = await beforeSending(() =>
      scope.run(async (tx) => {
        await lockCustomer(tx, action.customerId);
        // Checked again here, at send time, whatever policy said when the action was recorded.
        const appointment = await loadAppointment(tx, payload.appointmentId);
        if (appointment?.status !== "booked") {
          throw new DefiniteFailure("that booking no longer stands");
        }
        if (appointment.startsAt <= this.deps.clock.now()) {
          throw new DefiniteFailure("the time of that booking has already passed");
        }
        if (!appointment.providerRef) {
          throw new DefiniteFailure(
            "the reference the business gave for that booking is not on record",
          );
        }
        if (payload.forMove) {
          // A release goes out only for a move whose new time is on record as booked.
          const [booking] = await tx
            .select({ status: actions.status })
            .from(actions)
            .where(eq(actions.id, payload.forMove.bookingActionId))
            .limit(1);
          if (booking?.status !== "sent" || !(await this.movedTo(tx, payload))) {
            throw new DefiniteFailure(
              "the move this release belongs to is not on record as booked",
            );
          }
        } else {
          // A cancellation approved by her words, and not by her tap, is not sent once she
          // has written again: the message it rests on is no longer her last word.
          const [tapped] = await tx
            .select({ id: approvals.id })
            .from(approvals)
            .where(and(eq(approvals.actionId, action.id), isNotNull(approvals.usedAt)))
            .limit(1);
          if (!tapped && action.runId) {
            const [run] = await tx
              .select({ eventId: runs.eventId })
              .from(runs)
              .where(eq(runs.id, action.runId))
              .limit(1);
            if (run && (await sheWroteAfter(tx, run.eventId))) {
              throw new DefiniteFailure("she wrote again before this could be sent");
            }
          }
        }
        const [business] = await tx
          .select()
          .from(connectedBusinesses)
          .where(eq(connectedBusinesses.id, appointment.connectedBusinessId))
          .limit(1);
        if (!business || business.disconnectedAt || !this.deps.booking.canBook(business)) {
          throw new DefiniteFailure("the business is not connected for bookings");
        }
        return {
          business,
          providerRef: appointment.providerRef,
          secrets: this.deps.booking.secretsFor(business),
        };
      }),
    );

    await atProvider(prepared.secrets, () =>
      this.deps.booking.cancel(prepared.business, prepared.providerRef, action.idempotencyKey),
    );
    return {
      providerRef: prepared.providerRef,
      finalize: async (tx) => {
        await lockCustomer(tx, action.customerId);
        // Housekeeping may have called a slow cancellation unknown in the meantime. It has
        // gone through, so the booking ends as cancelled from that mark too.
        await tx
          .update(appointments)
          .set({ status: "cancelled" })
          .where(
            and(
              eq(appointments.id, payload.appointmentId),
              inArray(appointments.status, ["booked", "cancel_unknown"]),
            ),
          );
        // The result is written in the same step that records the cancellation. For the
        // release half of a move it is the one text about the whole move, and it counts
        // as the result of the booking that took the new time.
        const fresh = await this.movedTo(tx, payload);
        const about = fresh && payload.forMove ? payload.forMove.bookingActionId : action.id;
        const { action: text } = await this.record(tx, {
          customerId: action.customerId,
          runId: action.runId ?? undefined,
          kind: "message.send",
          idempotencyKey: idempotencyKey("cancelled", action.id),
          payload: {
            conversationId: await ensureCustomerConversation(tx, action.customerId),
            body: fresh ? movedText(fresh, payload) : cancelledText(payload),
            notice: true,
            about,
          },
          status: "approved",
          grant: allowMessageToCustomer(`the result of cancellation ${action.id}`),
        });
        return text;
      },
    };
  }

  private async placeCall(scope: Scope, action: ActionRow): Promise<Sent> {
    const payload = await beforeSending(async () => CallPayload.parse(action.payload));
    const prepared = await beforeSending(() =>
      scope.run(async (tx) => {
        const [business] = await tx
          .select()
          .from(businesses)
          .where(eq(businesses.id, payload.businessId))
          .limit(1);
        if (!business?.phone) {
          throw new DefiniteFailure("the business has no phone number on file");
        }
        // She named it in her own words, or this call was recorded from a place she was
        // shown and picked, at the number stored with that place.
        if (!business.namedByCustomerAt && !(await pickCoversCall(tx, payload))) {
          throw new DefiniteFailure("the customer has not named this business");
        }
        // Her request, and any approval, covered one number. A different number on file
        // now means something changed in between, so the call does not go out.
        if (business.phone !== payload.toNumber) {
          throw new DefiniteFailure("the business's phone number changed after this was recorded");
        }
        // Checked again here, at send time, whatever policy said when the action was recorded.
        if (payload.shareHealth && !business.healthSharingApprovedAt) {
          throw new DefiniteFailure("she has not approved sharing health details with this office");
        }
        const [card] = await tx
          .select()
          .from(customerCards)
          .where(eq(customerCards.customerId, scope.customerId))
          .limit(1);
        const name = typeof card?.data.name === "string" ? card.data.name : undefined;

        // Health details leave the vault only for an office she has approved on the approval page.
        let healthDetails: { dateOfBirth?: string; insurance?: string } | undefined;
        const sharedSealed: string[] = [];
        if (payload.shareHealth) {
          const rows = await tx.select().from(sensitiveDetails);
          healthDetails = {};
          for (const row of rows) {
            if (row.kind === "date_of_birth") {
              healthDetails.dateOfBirth = this.deps.vault.open(row.ciphertext);
              sharedSealed.push(row.ciphertext);
            } else if (row.kind === "insurance") {
              healthDetails.insurance = this.deps.vault.open(row.ciphertext);
              sharedSealed.push(row.ciphertext);
            }
          }
        }

        // The call is written down before it is placed. Its id travels with the call, so the
        // result can be matched even if it arrives before the provider has answered us.
        await tx
          .insert(calls)
          .values({
            customerId: scope.customerId,
            actionId: action.id,
            businessId: payload.businessId,
            openingLineVersion: OPENING_LINE_VERSION,
            sharedSealed,
            status: "queued",
            createdAt: this.deps.clock.now(),
          })
          .onConflictDoNothing({ target: calls.actionId });
        const [call] = await tx
          .select({ id: calls.id })
          .from(calls)
          .where(eq(calls.actionId, action.id))
          .limit(1);
        if (!call) {
          throw new DefiniteFailure("the call could not be recorded");
        }
        const built = buildCallBrief({
          callId: call.id,
          // A place a search found is called by the name the list showed her.
          business: { name: payload.placeName ?? business.name, phone: payload.toNumber },
          customerName: name,
          callbackNumber: await customerPhone(tx),
          service: payload.service,
          when: payload.when,
          notes: payload.notes,
          healthDetails,
        });
        const secrets = [healthDetails?.dateOfBirth, healthDetails?.insurance].filter(
          (value): value is string => typeof value === "string",
        );
        return { brief: built, secrets };
      }),
    );
    const brief = prepared.brief;

    const { providerCallId } = await atProvider(prepared.secrets, () =>
      this.deps.adapters.voice.placeCall(brief, action.idempotencyKey),
    );
    return {
      providerRef: providerCallId,
      finalize: async (tx) => {
        await tx.update(calls).set({ providerCallId }).where(eq(calls.id, brief.callId));
        // Leave the status alone if the result has already come in.
        await tx
          .update(calls)
          .set({ status: "in_progress" })
          .where(and(eq(calls.id, brief.callId), eq(calls.status, "queued")));
        return undefined;
      },
    };
  }

  /**
   * Writes the text that tells her something failed or could not be confirmed. Call it in
   * the same transaction that marks the outcome. A failed text raises no further text: the
   * next run is shown it instead (see context.ts).
   */
  private async recordNotice(
    tx: Tx,
    action: ActionRow,
    outcome: "failed" | "unknown",
    refused = false,
  ): Promise<ActionRow | undefined> {
    // A failed sign-in text raises no text either. The page she asked on has already said
    // that a link is sent only if it can be, and a second text would say whose number it is.
    if (action.kind === "message.send" || action.kind === "signin.link") {
      return undefined;
    }
    // A card that could not be shared is nothing she asked for, so it raises no text.
    if (action.kind === "contact.share") {
      return undefined;
    }
    let body: string;
    // The booking this notice counts as the result of, when it is about a booking.
    let about: string | undefined;
    if (action.kind === "booking.make") {
      // A booking names a connected business, not one in her own list. Its words come
      // from the stored action.
      const words = bookingWords(action);
      body = bookingNoticeText(outcome, refused, words);
      if (words?.moves) {
        // The new half of a move did not go through, so the old time was left alone. That
        // is said only while the old booking does stand: it may have gone another way.
        const old = await loadAppointment(tx, words.moves.appointmentId);
        if (old?.status === "booked") {
          body += oldTimeKeptSentence(words.moves);
        }
      }
      about = action.id;
    } else if (action.kind === "booking.cancel") {
      const payload = CancelPayload.safeParse(action.payload);
      const fresh = payload.success ? await this.movedTo(tx, payload.data) : undefined;
      if (payload.success && fresh && payload.data.forMove) {
        // The release half of a move: the new time is booked, and the old one still
        // stands or may. This is the one text about the whole move.
        body = moveHalfDoneText(outcome, fresh, payload.data);
        about = payload.data.forMove.bookingActionId;
      } else {
        body = cancelNoticeText(outcome, refused, payload.success ? payload.data : undefined);
        about = action.id;
      }
    } else {
      const [business] = action.businessId
        ? await tx
            .select({ name: businesses.name })
            .from(businesses)
            .where(eq(businesses.id, action.businessId))
            .limit(1)
        : [];
      body = noticeText(action.kind, outcome, business?.name ?? "the business");
    }
    const conversationId = await ensureCustomerConversation(tx, action.customerId);
    const { action: notice } = await this.record(tx, {
      customerId: action.customerId,
      runId: action.runId ?? undefined,
      kind: "message.send",
      idempotencyKey: idempotencyKey("notice", action.id),
      payload: {
        conversationId,
        body,
        notice: true,
        ...(about ? { about } : {}),
      },
      status: "approved",
      grant: allowMessageToCustomer(`a notice about action ${action.id}`),
    });
    return notice;
  }
}
