import { and, eq, inArray, lt, or, sql } from "drizzle-orm";
import {
  claimSignUp,
  isLiveSignUpCode,
  isSignUpCode,
  SIGNUP_CODE_SHAPE,
} from "../account/signups.js";
import { DefiniteFailure, type MessagingAdapter } from "../channels/types.js";
import type { Clock } from "../core/clock.js";
import { idempotencyKey } from "../core/ids.js";
import type { Db, Tx } from "../db/client.js";
import { lockKey } from "../db/queries.js";
import {
  calls,
  customerCards,
  customerIdentities,
  customers,
  events,
  sensitiveDetails,
  type Trust,
  type TurnedAwayStatus,
  turnedAway,
} from "../db/schema.js";
import { systemRun } from "../db/scope.js";
import { redactInbound, scrubValues } from "../secrets/redact.js";
import type { Vault } from "../secrets/vault.js";
import type { EventQueue } from "../workflows/queue.js";
import { ExternalEvent, type InboundEvent } from "./types.js";

export type IngestResult =
  | { status: "accepted"; eventId: string; customerId: string }
  | { status: "duplicate" }
  | { status: "dropped"; reason: string }
  /**
   * A text from a number that has not signed up. Nothing of it was kept. "answered" says
   * what became of the fixed answer, or "not_again" when the number was answered already
   * within the day.
   */
  | { status: "turned_away"; answered: TurnedAwayStatus | "not_again" };

/** What ingest's own transaction hands back: a result, or an answer still to be sent. */
type Stored =
  | IngestResult
  | { status: "to_answer"; to: string; channel: "imessage" | "sms"; key: string };

type Message = Extract<InboundEvent, { type: "message.received" }>;

/**
 * The one text a number that has not signed up is answered with. Fixed, written by code.
 * It holds no web address: the texting provider refuses a link in a chat's first message.
 */
export const TURNED_AWAY_TEXT =
  "Hi, this is Tirwen. I can only chat with people who have signed up. Sign up on the Tirwen website, then text me from the button there.";
/** A number that has not signed up is answered at most once in this long. */
export const TURNED_AWAY_ANSWER_EVERY_MS = 24 * 60 * 60_000;
/** What is kept about such a number is removed this long after it was last answered. */
export const TURNED_AWAY_KEPT_MS = 30 * 24 * 60 * 60_000;
/** How long the provider may take over that answer before its outcome is called unknown. */
const ANSWER_TIMEOUT_MS = 60_000;
/** How many things shaped like a sign-up code may be tried as one in a first text. */
const MOST_CODES_TRIED = 3;
/** What stands in a stored text where a sign-up code was written. */
// Nine characters, the length of a code, so that putting it in never makes a text longer:
// a text at the length limit with a code in it would otherwise be refused by the run.
export const SIGNUP_CODE_REMOVED = "[removed]";
/**
 * How many different code-shaped words in one text are looked up to see whether each is
 * a code. Past this many, the rest are removed unasked: a text like that is no ordinary
 * text, and no code may be stored for want of a lookup.
 */
const MOST_CODES_CHECKED = 20;
// A code standing alone, in the text as she wrote it. The shape is the one a code has
// and nothing looser, with each of its letters allowed in lower case too: the text is
// never upper-cased whole, because that turns other characters (the long s, U+017F)
// into a code's letters. No letter or digit of any script may stand against it.
const CODE_IN_TEXT = new RegExp(
  `(?<![\\p{L}\\p{N}])${SIGNUP_CODE_SHAPE.source.replace(
    /\[([^\]]+)\]/g,
    (_class, inside: string) => `[${inside}${inside.toLowerCase()}]`,
  )}(?![\\p{L}\\p{N}])`,
  "gu",
);

export interface RouterDeps {
  db: Db;
  queue: EventQueue;
  clock: Clock;
  /** Opens a customer's sealed details, only to remove them from a call report. */
  vault: Vault;
  /** Sends the one fixed answer to a number that has not signed up. Nothing else here sends. */
  messaging: MessagingAdapter;
  /**
   * True when Tirwen talks only with people who have signed up on the website. False only
   * in development and tests: a first text from any number then makes a customer.
   */
  signUpRequired: boolean;
}

/**
 * What `ingest` would do with a text, asked before anything of it is fetched or stored:
 * take it, turn its sender away, or drop it as a repeat of a message already stored.
 */
export type Foreseen = "take" | "turn_away" | "repeat";

/** The key a second delivery of the same event is told by. */
const dedupeKeyOf = (event: InboundEvent) => `${event.type}:${event.source}:${event.externalId}`;

/** How many times one event may be run before it is given up on. */
export const MAX_ATTEMPTS = 3;
/** A run that has held an event this long without renewing its hold is taken to have died. */
export const STALE_CLAIM_MINUTES = 10;

/** What a call report's words are replaced with when they cannot be checked. */
export const REPORT_WITHHELD =
  "[The report's words were withheld, because they could not be checked for her private details.]";

const TRUST: Record<InboundEvent["type"], Trust> = {
  "message.received": "customer",
  "call.ended": "third_party",
  "timer.fired": "system",
  "approval.granted": "system",
};

/**
 * The front door for every event. It stores the event once, works out which customer it
 * belongs to and how far its content can be trusted, and queues one run for it.
 *
 * This is one of the few places that works across customers, because the customer is not
 * known until the sender has been matched.
 *
 * A text from a number that is not a customer's makes one only if it holds a live sign-up
 * code. Otherwise, while sign-up is required, it is turned away: nothing of it is stored,
 * and code answers it with one fixed text at most once a day.
 *
 * It does not check that an event is genuine. Each provider's webhook route must verify
 * the provider's signature before calling ingestExternal.
 */
export class Router {
  constructor(private readonly deps: RouterDeps) {}

  /** For webhooks. Accepts only the event types an outside party may deliver. */
  async ingestExternal(raw: unknown): Promise<IngestResult> {
    const parsed = ExternalEvent.safeParse(raw);
    if (!parsed.success) {
      return { status: "dropped", reason: "the event did not match a known shape" };
    }
    return this.ingest(parsed.data);
  }

  /**
   * What `ingest` would do with this text if it were handed over now. It writes nothing
   * and uses up no sign-up code. The Linq route asks it before it fetches a text's
   * pictures: for a number that would be turned away, or a delivery that is a repeat,
   * nothing is fetched, kept or deleted at the provider.
   *
   * It is an answer for this moment only. `ingest` decides again, in its own transaction,
   * and its answer is the one that counts: the route settles the pictures by it.
   */
  async foresee(message: Message): Promise<Foreseen> {
    const now = this.deps.clock.now();
    return systemRun(this.deps.db, async (tx): Promise<Foreseen> => {
      const [stored] = await tx
        .select({ id: events.id })
        .from(events)
        .where(eq(events.dedupeKey, dedupeKeyOf(message)))
        .limit(1);
      if (stored) {
        return "repeat";
      }
      if ((await this.customerOf(tx, message.from)) || !this.deps.signUpRequired) {
        return "take";
      }
      for (const candidate of this.codesTried(message.body)) {
        if (await isLiveSignUpCode(tx, candidate, now)) {
          return "take";
        }
      }
      return "turn_away";
    });
  }

  async ingest(input: InboundEvent): Promise<IngestResult> {
    const now = this.deps.clock.now();
    const dedupeKey = dedupeKeyOf(input);
    const stored = await systemRun(this.deps.db, async (tx): Promise<Stored> => {
      // Who a text is from is settled before anything of it is stored: a text from a
      // number that has not signed up leaves no event and none of its words.
      let texter: string | undefined;
      if (input.type === "message.received") {
        texter = await this.whoTexted(tx, input, now);
        if (texter === undefined) {
          return this.turnAway(tx, input, now);
        }
      }
      // Cleaned before anything is written, so the stored event never holds these.
      const event = await this.cleaned(
        tx,
        input.type === "message.received"
          ? { ...input, body: await this.withoutSignUpCodes(tx, input.body) }
          : input,
      );
      const [stored] = await tx
        .insert(events)
        .values({
          type: event.type,
          source: event.source,
          dedupeKey,
          trust: TRUST[event.type],
          payload: event,
          receivedAt: now,
        })
        .onConflictDoNothing({ target: events.dedupeKey })
        .returning({ id: events.id });
      if (!stored) {
        return { status: "duplicate" };
      }
      const customerId = texter ?? (await this.resolveCustomer(tx, event));
      if (!customerId) {
        const reason = "no customer matched this event";
        await tx
          .update(events)
          .set({ status: "dropped", error: reason, processedAt: now })
          .where(eq(events.id, stored.id));
        return { status: "dropped", reason };
      }
      await tx.update(events).set({ customerId }).where(eq(events.id, stored.id));
      return { status: "accepted", eventId: stored.id, customerId };
    });
    if (stored.status === "to_answer") {
      return { status: "turned_away", answered: await this.answerStranger(stored) };
    }
    if (stored.status === "accepted") {
      await this.deps.queue.enqueue({ eventId: stored.eventId, customerId: stored.customerId });
    }
    return stored;
  }

  /**
   * The customer a text is from, or undefined when its number is nobody's and must be
   * turned away. A number becomes a customer's here, in the same transaction that uses up
   * her sign-up code, so she never has an account without her name or a used code without
   * an account. A customer who already exists is never turned away, signed up or not.
   */
  private async whoTexted(tx: Tx, message: Message, now: Date): Promise<string | undefined> {
    const known = () => this.customerOf(tx, message.from);
    const already = await known();
    if (already) {
      return already;
    }
    // Two first texts from one number can arrive together. They take turns here, so the
    // second finds the account the first one made, or the answer the first one was given.
    await lockKey(tx, `phone:${message.from}`);
    const made = await known();
    if (made) {
      return made;
    }
    const signUp = await this.claimCodeIn(tx, message.body, now);
    if (!signUp && this.deps.signUpRequired) {
      return undefined;
    }
    // Her first text is her agreement to be texted. It creates her account.
    const [customer] = await tx.insert(customers).values({ createdAt: now }).returning();
    if (!customer) {
      throw new Error("could not create the customer");
    }
    await tx.insert(customerIdentities).values({
      customerId: customer.id,
      kind: "phone",
      value: message.from,
      verifiedAt: now,
    });
    // The name was cleaned and cut when the sign-up took it.
    await tx
      .insert(customerCards)
      .values({ customerId: customer.id, data: signUp ? { name: signUp.name } : {} });
    return customer.id;
  }

  /** The customer whose verified phone number this is, if there is one. */
  private async customerOf(tx: Tx, phone: string): Promise<string | undefined> {
    const [row] = await tx
      .select({ customerId: customerIdentities.customerId })
      .from(customerIdentities)
      .where(and(eq(customerIdentities.kind, "phone"), eq(customerIdentities.value, phone)))
      .limit(1);
    return row?.customerId;
  }

  /** The words in a text that are tried as a sign-up code: one shape, and the first few only. */
  private codesTried(body: string): string[] {
    // Only what matched is upper-cased, and it holds ASCII letters and digits only.
    return (body.match(CODE_IN_TEXT) ?? []).slice(0, MOST_CODES_TRIED);
  }

  /**
   * Looks in a first text for a live sign-up code and uses it up. Only the one shape a
   * code has is looked for, standing alone, in either case of letter, and only the first
   * few such things in a text are tried. A wrong, stale or used code finds nothing.
   */
  private async claimCodeIn(
    tx: Tx,
    body: string,
    now: Date,
  ): Promise<{ name: string } | undefined> {
    for (const candidate of this.codesTried(body)) {
      const claimed = await claimSignUp(tx, candidate, now);
      if (claimed) {
        return claimed;
      }
    }
    return undefined;
  }

  /**
   * Her text with a fixed marker in the place of every sign-up code, so that a code is
   * never stored and never reaches the model: only its hash is kept, with the sign-up.
   * This runs after any code in the text has been used, for a new customer and for one
   * who already exists. A word is a code when a sign-up is on record for it, used or not.
   * Words that only have a code's shape ("make-sure") are left as she wrote them.
   */
  private async withoutSignUpCodes(tx: Tx, body: string): Promise<string> {
    const written = [
      ...new Set((body.match(CODE_IN_TEXT) ?? []).map((code) => code.toUpperCase())),
    ];
    if (written.length === 0) {
      return body;
    }
    const codes = new Set<string>();
    for (const candidate of written.slice(0, MOST_CODES_CHECKED)) {
      if (await isSignUpCode(tx, candidate)) {
        codes.add(candidate);
      }
    }
    const unchecked = new Set(written.slice(MOST_CODES_CHECKED));
    return body.replace(CODE_IN_TEXT, (word) =>
      codes.has(word.toUpperCase()) || unchecked.has(word.toUpperCase())
        ? SIGNUP_CODE_REMOVED
        : word,
    );
  }

  /**
   * Writes down that a number which has not signed up wrote, and whether it is owed the
   * fixed answer. Its words are not kept. The answer is recorded here, with its key,
   * before it is sent, and the day until the next one counts from this moment, so an
   * answer whose outcome is never learned is not sent again. The caller holds the lock
   * on this number.
   */
  private async turnAway(tx: Tx, message: Message, now: Date): Promise<Stored> {
    const [seen] = await tx
      .select({ lastAnsweredAt: turnedAway.lastAnsweredAt })
      .from(turnedAway)
      .where(eq(turnedAway.phone, message.from))
      .limit(1);
    if (seen && now.getTime() - seen.lastAnsweredAt.getTime() < TURNED_AWAY_ANSWER_EVERY_MS) {
      await tx
        .update(turnedAway)
        .set({ texts: sql`${turnedAway.texts} + 1`, lastTextAt: now })
        .where(eq(turnedAway.phone, message.from));
      return { status: "turned_away", answered: "not_again" };
    }
    const key = idempotencyKey("turned-away", message.from, now.toISOString());
    await tx
      .insert(turnedAway)
      .values({
        phone: message.from,
        lastAnsweredAt: now,
        answerKey: key,
        answerStatus: "sending",
        lastTextAt: now,
        createdAt: now,
      })
      .onConflictDoUpdate({
        target: turnedAway.phone,
        set: {
          lastAnsweredAt: now,
          answerKey: key,
          answerStatus: "sending",
          texts: sql`${turnedAway.texts} + 1`,
          lastTextAt: now,
        },
      });
    return { status: "to_answer", to: message.from, channel: message.channel, key };
  }

  /**
   * Sends the fixed answer that turnAway wrote down, once, and records what became of
   * it. Nothing of the provider's error is kept: only which of the three it was.
   */
  private async answerStranger(answer: {
    to: string;
    channel: "imessage" | "sms";
    key: string;
  }): Promise<TurnedAwayStatus> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tooLong = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("timed out")), ANSWER_TIMEOUT_MS);
      timer.unref?.();
    });
    let outcome: TurnedAwayStatus;
    try {
      await Promise.race([
        this.deps.messaging.send(
          { to: answer.to, channel: answer.channel, body: TURNED_AWAY_TEXT },
          answer.key,
        ),
        tooLong,
      ]);
      outcome = "sent";
    } catch (error) {
      // A clear refusal, such as a number that asked the line to stop, is "failed".
      // Anything else is unknown. Neither is tried again inside the day.
      outcome = error instanceof DefiniteFailure ? "failed" : "unknown";
    } finally {
      clearTimeout(timer);
    }
    await systemRun(this.deps.db, (tx) =>
      tx
        .update(turnedAway)
        .set({ answerStatus: outcome })
        .where(and(eq(turnedAway.phone, answer.to), eq(turnedAway.answerKey, answer.key))),
    );
    return outcome;
  }

  /** Removes what is kept about numbers that were last answered thirty days ago or more. */
  async sweepTurnedAway(): Promise<number> {
    const cutoff = new Date(this.deps.clock.now().getTime() - TURNED_AWAY_KEPT_MS);
    const gone = await systemRun(this.deps.db, (tx) =>
      tx
        .delete(turnedAway)
        .where(lt(turnedAway.lastAnsweredAt, cutoff))
        .returning({ phone: turnedAway.phone }),
    );
    return gone.length;
  }

  /**
   * Queues again any event that was stored but did not finish: one that never ran, one
   * whose run died, or one whose run failed. Running an event twice is safe, because its
   * actions keep the same keys.
   *
   * There is no limit on attempts here on purpose. The runner counts them when it claims
   * the event, and it is the runner that gives up and tells her. An event left out here
   * after its last run died would sit unfinished for ever, and she would never hear.
   */
  async requeueStale(olderThanMinutes = 5): Promise<number> {
    const now = this.deps.clock.now().getTime();
    const cutoff = new Date(now - olderThanMinutes * 60_000);
    const deadClaim = new Date(now - STALE_CLAIM_MINUTES * 60_000);
    const stale = await systemRun(this.deps.db, (tx) =>
      tx
        .select({ id: events.id, customerId: events.customerId })
        .from(events)
        .where(
          or(
            and(eq(events.status, "received"), lt(events.receivedAt, cutoff)),
            and(inArray(events.status, ["processing", "failed"]), lt(events.claimedAt, deadClaim)),
          ),
        ),
    );
    let queued = 0;
    for (const row of stale) {
      if (row.customerId) {
        await this.deps.queue.enqueue({ eventId: row.id, customerId: row.customerId });
        queued += 1;
      }
    }
    return queued;
  }

  /**
   * Removes what must not be stored from outside text: card numbers and approval links
   * from any text, and from a call report also the details that were given to that office
   * (her date of birth and insurance), which a report may repeat back.
   */
  private async cleaned(tx: Tx, event: InboundEvent): Promise<InboundEvent> {
    if (event.type === "message.received") {
      return { ...event, body: redactInbound(event.body) };
    }
    if (event.type === "call.ended") {
      const [call] = await tx
        .select({ customerId: calls.customerId, sharedSealed: calls.sharedSealed })
        .from(calls)
        .where(eq(calls.id, event.callId))
        .limit(1);
      const secrets: string[] = [];
      let unreadable = false;
      if (call) {
        // What this call gave out, which is what its report can repeat, even if she has
        // changed a detail since. Her current details are removed as well.
        const current = await tx
          .select({ ciphertext: sensitiveDetails.ciphertext })
          .from(sensitiveDetails)
          .where(eq(sensitiveDetails.customerId, call.customerId));
        for (const sealed of [...call.sharedSealed, ...current.map((row) => row.ciphertext)]) {
          try {
            secrets.push(this.deps.vault.open(sealed));
          } catch {
            // Sealed with a key this process does not have, so it cannot be looked for.
            unreadable = true;
          }
        }
      }
      // If a detail cannot be read, the report cannot be checked for it. The words are
      // then withheld altogether, and only the outcome is kept.
      const summary = unreadable
        ? REPORT_WITHHELD
        : scrubValues(redactInbound(event.outcome.summary), secrets);
      return { ...event, outcome: { ...event.outcome, summary } };
    }
    return event;
  }

  private async resolveCustomer(tx: Tx, event: InboundEvent): Promise<string | undefined> {
    switch (event.type) {
      case "message.received":
        // Settled by whoTexted before the event was stored.
        return undefined;
      case "call.ended": {
        // Matched by our own call id, which is stored before the call is placed.
        const [call] = await tx
          .select({ customerId: calls.customerId })
          .from(calls)
          .where(eq(calls.id, event.callId))
          .limit(1);
        return call?.customerId;
      }
      case "timer.fired":
      case "approval.granted": {
        const [customer] = await tx
          .select({ id: customers.id })
          .from(customers)
          .where(eq(customers.id, event.customerId))
          .limit(1);
        return customer?.id;
      }
    }
  }
}
