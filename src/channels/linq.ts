/**
 * Linq's Partner API v3 for texting (iMessage, RCS and SMS), called over plain HTTPS.
 *
 * RUN AGAINST THE LIVE API ONCE, IN PART (2026-11-15), on a free Linq "Shared Line": two
 * texts from one phone came in through the relay of Linq's command-line tool (`linq
 * webhooks listen --forward-to`), were verified and stored, and one reply was sent and
 * arrived on the phone. That relay signs each event itself with a secret for the session,
 * so a delivery signed by Linq's own servers has not been checked. Not run: a production
 * webhook subscription, message.failed, a refused send, a picture, and a retry by Linq.
 *
 * NEVER RUN: shareContactCard, written on 2026-11-15 from Linq's contact-card guide and the
 * reference page of the share call. No card was set up and no share was sent. The page
 * documents no answer for a share that worked, so any 2xx is taken as one.
 *
 * The request, response and webhook shapes follow Linq's published Partner API v3
 * documentation and OpenAPI file, read on 2026-11-14 and compared again on 2026-11-15.
 */

import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { MessageReceived } from "../events/types.js";
import { DefiniteFailure, type MessagingAdapter, type OutboundMessage } from "./types.js";

export const LINQ_DEFAULT_BASE_URL = "https://api.linqapp.com/api/partner";
/** How far a webhook's timestamp may be from our clock, either way. */
export const LINQ_TIMESTAMP_TOLERANCE_SECONDS = 300;
/** A message Linq recovered late is acted on only if it was sent this recently. */
export const LINQ_RECONCILED_MAX_AGE_MINUTES = 15;
/** What stands in for the words of a message that had only attachments. */
export const LINQ_MEDIA_ONLY_BODY = "[attachment, no text]";
/** What stands in for words that were too long to keep whole. A cut text is never acted on. */
export const LINQ_TOO_LONG_BODY = "[a message too long to be read here. Its words were not kept]";
/** What marks the place of a part that is not text, a link or an attachment. */
export const LINQ_UNREADABLE_PART_BODY = "[a card or app message, which cannot be read here]";
/** The one webhook layout this file reads. */
export const LINQ_WEBHOOK_VERSION = "2026-02-03";

/** The same pattern the router uses for a customer's number. */
const E164 = /^\+[1-9]\d{6,14}$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
/** An id that is safe to print in a log line: Linq's ids are UUIDs. */
const PLAIN_ID = /^[A-Za-z0-9_-]{1,64}$/;

const MAX_KEY_LENGTH = 255;
const MAX_BODY_LENGTH = 10_000;
/** Linq's limit on attachments by address in a message we send. Nothing limits what comes in. */
const MAX_MEDIA = 40;
const MAX_SIGNATURES = 10;
/** Linq documents its message ids as UUIDs. Nothing else is stored as one. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The answers that prove Linq turned a send down before anything was queued: an HTTP
 * status with the codes Linq's own error pages give for it, where the page describes a
 * fault in the request, the credentials, the permission, the recipient or the attachment.
 * Pages are at https://docs.linqapp.com/channel/imessage/error/codes/<N>xxx/<code>/ and
 * were read on 2026-11-14.
 *
 * Left out on purpose, so they stay "unknown": everything Linq returns with 404, 409 or a
 * 5xx; 4005 and 4008, which arrive later as message.failed; and 1008, 1009, 2018, 2023 and 2028, which are about parts this file never
 * sends. No code's page gives 422 for a send, so 422 has no entry.
 */
const REFUSALS: Readonly<Record<number, readonly number[]>> = {
  400: [
    1001, // a required field is missing
    1002, // a phone number is not E.164
    1003, // the request body is not valid JSON
    1004, // the message's parts are not valid
    1005, // a value is out of range or form (a link in a new chat's first message is this)
    5004, // the attachment's file type is not supported
    5005, // the attachment is too large
    5006, // the attachment's content type does not match its address
    5007, // the attachment's address could not be fetched
  ],
  401: [
    2004, // the token is missing or not valid
  ],
  403: [
    2005, // the token may not use this resource
    2006, // the account may not send from this number
    2008, // the recipient is not on the allowed list (sandbox: she must text first)
    2011, // the feature is not enabled for the account
    2024, // she asked to stop: "returned before the message is queued"
    2026, // the recipient is on our blocklist
    2027, // the line is restricted: "rejected before anything was created or sent"
    2032, // no international plan: "rejected before anything was created or sent"
    2033, // the line is unpublished: a POST that changes a chat "return[s] 403 with error code 2033"
  ],
  429: [
    1007, // rate limited. Linq's page does not say in words that nothing was queued.
  ],
};

export interface LinqMessagingOptions {
  apiKey: string;
  /** Our line's number, E.164. */
  fromNumber: string;
  /** Defaults to https://api.linqapp.com/api/partner */
  baseUrl?: string;
  timeoutMs?: number;
  /** Tests pass their own, so nothing reaches the network. */
  fetch?: typeof fetch;
}

export class LinqMessaging implements MessagingAdapter {
  readonly name = "linq";
  /**
   * Linq's sending guide: "If a message with the same key has already been processed, the
   * API returns the original response instead of sending again."
   *
   * Not documented: how long a key is remembered, and whether it is scoped to the account,
   * the line or the chat. So a repeat long after the first try is not covered by that
   * sentence. Nothing in the code reads this flag today: an unknown outcome is never retried.
   */
  readonly idempotent = true;

  private readonly url: string;
  private readonly timeoutMs: number;
  private readonly fetch: typeof fetch;

  constructor(private readonly options: LinqMessagingOptions) {
    this.url = `${(options.baseUrl ?? LINQ_DEFAULT_BASE_URL).replace(/\/+$/, "")}/v3/chats`;
    // The outbox gives every provider 60 seconds and then records "unknown". This stops the
    // request just inside that, so no request is still running after the verdict.
    this.timeoutMs = options.timeoutMs ?? 55_000;
    this.fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  }

  /**
   * One request and never a second. A DefiniteFailure means Linq refused, or the message
   * was never offered to it. Any other error means the outcome is unknown.
   *
   * No error from here carries words that Linq or anything else on the way wrote: only
   * fixed wording, the HTTP status and Linq's numeric code. An answer can repeat what it
   * was sent, an approval link included.
   */
  async send(message: OutboundMessage, idempotencyKey: string): Promise<{ providerRef: string }> {
    const media = message.media ?? [];
    // Each of these is found before anything is sent, so nothing went out.
    if (idempotencyKey.length === 0 || idempotencyKey.length > MAX_KEY_LENGTH) {
      throw new DefiniteFailure(
        "not sent to Linq: the idempotency key must be 1 to 255 characters",
      );
    }
    if (message.body.length === 0) {
      throw new DefiniteFailure("not sent to Linq: the message has no text");
    }
    if (message.body.length > MAX_BODY_LENGTH) {
      throw new DefiniteFailure("not sent to Linq: the text is longer than 10,000 characters");
    }
    if (media.length > MAX_MEDIA) {
      throw new DefiniteFailure("not sent to Linq: more than 40 attachments");
    }
    if (media.some((entry) => !entry.url.startsWith("https://"))) {
      throw new DefiniteFailure("not sent to Linq: an attachment's address is not https");
    }
    if (!E164.test(message.to)) {
      throw new DefiniteFailure("not sent to Linq: the recipient's number is not E.164");
    }

    // message.channel is not sent. Linq picks iMessage, then RCS, then SMS by itself, and its
    // preferred_service field is deprecated.
    const request = JSON.stringify({
      from: this.options.fromNumber,
      to: [message.to],
      message: {
        parts: [
          { type: "text", value: message.body },
          ...media.map((entry) => ({ type: "media", url: entry.url })),
        ],
        idempotency_key: idempotencyKey,
      },
    });

    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Ends the wait even if the transport ignores the abort signal.
    const tooLong = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        abort.abort();
        reject(new Error("timed out"));
      }, this.timeoutMs);
    });
    let status: number;
    let text: string;
    try {
      // The signal stays live until the body has been read, so the timeout covers both.
      [status, text] = await Promise.race([
        this.fetch(this.url, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${this.options.apiKey}`,
            "Content-Type": "application/json",
          },
          body: request,
          redirect: "error",
          signal: abort.signal,
        }).then(async (response) => [response.status, await response.text()] as const),
        tooLong,
      ]);
    } catch {
      // The transport's own error is not passed on: it is not ours to vouch for. The request
      // may have reached Linq all the same.
      throw new Error(
        abort.signal.aborted
          ? "Linq did not answer in time, so it is not known whether the text went out"
          : "the request to Linq failed on the way, so it is not known whether the text went out",
      );
    } finally {
      clearTimeout(timer);
    }

    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      body = undefined;
    }

    if (status >= 200 && status < 300) {
      const id = SendResult.safeParse(body);
      // Our own key, if it has a UUID's shape, could come back in the id's place.
      if (
        !id.success ||
        id.data.chat.message.id.toLowerCase() === this.options.apiKey.toLowerCase()
      ) {
        throw new Error(
          `Linq answered HTTP ${status} without a message id in the form of a UUID, so the text probably went out and cannot be matched`,
        );
      }
      if (isRecord(body) && (body.success === false || (body.error ?? null) !== null)) {
        throw new Error(
          `Linq answered HTTP ${status} with a message id and an error together, so it is not known whether the text went out`,
        );
      }
      // Accepted by Linq. Whether it was delivered arrives later, by webhook.
      return { providerRef: id.data.chat.message.id };
    }

    const refusal = Refusal.safeParse(body);
    // A refusal is believed only when everything about it agrees: Linq's whole error body,
    // the same status inside it, and a code its docs give for that status.
    if (
      refusal.success &&
      refusal.data.error.status === status &&
      REFUSALS[status]?.includes(refusal.data.error.code)
    ) {
      throw new DefiniteFailure(
        `Linq refused the text and nothing was queued: HTTP ${status}, Linq code ${refusal.data.error.code}`,
      );
    }
    // Everything else leaves it open. 404 can be a reused key whose message was deleted, 409
    // a chat that a concurrent request is still creating, a 5xx a failure part-way, and a
    // malformed or contradictory answer may not be Linq's at all.
    const code = isRecord(body) && isRecord(body.error) ? body.error.code : undefined;
    throw new Error(
      `HTTP ${status} is not a clear refusal by Linq, so it is not known whether the text went out${
        Number.isSafeInteger(code) ? ` (Linq code ${code})` : ""
      }`,
    );
  }

  /**
   * NEVER RUN against Linq. Shares the line's contact card into one chat:
   * POST /v3/chats/{chatId}/share_contact_card, with no body. Linq's guide: "A contact
   * card exists for the chat's from number", "The chat is an iMessage conversation" and
   * "There is at least one prior outbound message in the chat". The caller sees to the
   * last two. One request and never a second, with the same rule for errors as send: fixed
   * wording, the status and Linq's code only.
   */
  async shareContactCard(chatId: string): Promise<void> {
    // The id goes into the path, so nothing but a UUID is ever put there.
    if (!UUID.test(chatId)) {
      throw new DefiniteFailure("not sent to Linq: the chat id is not a UUID");
    }
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tooLong = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        abort.abort();
        reject(new Error("timed out"));
      }, this.timeoutMs);
    });
    let status: number;
    let text: string;
    try {
      [status, text] = await Promise.race([
        this.fetch(`${this.url}/${chatId.toLowerCase()}/share_contact_card`, {
          method: "POST",
          headers: { Authorization: `Bearer ${this.options.apiKey}` },
          redirect: "error",
          signal: abort.signal,
        }).then(async (response) => [response.status, await response.text()] as const),
        tooLong,
      ]);
    } catch {
      throw new Error(
        abort.signal.aborted
          ? "Linq did not answer in time, so it is not known whether the contact card was shared"
          : "the request to Linq failed on the way, so it is not known whether the contact card was shared",
      );
    } finally {
      clearTimeout(timer);
    }
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      body = undefined;
    }
    if (status >= 200 && status < 300) {
      if (isRecord(body) && (body.success === false || (body.error ?? null) !== null)) {
        throw new Error(
          `Linq answered HTTP ${status} with an error, so it is not known whether the contact card was shared`,
        );
      }
      return;
    }
    const refusal = Refusal.safeParse(body);
    if (
      refusal.success &&
      refusal.data.error.status === status &&
      CARD_REFUSALS[status]?.includes(refusal.data.error.code)
    ) {
      throw new DefiniteFailure(
        `Linq refused to share the contact card: HTTP ${status}, Linq code ${refusal.data.error.code}`,
      );
    }
    const code = isRecord(body) && isRecord(body.error) ? body.error.code : undefined;
    throw new Error(
      `HTTP ${status} is not a clear refusal by Linq, so it is not known whether the contact card was shared${
        Number.isSafeInteger(code) ? ` (Linq code ${code})` : ""
      }`,
    );
  }
}

/**
 * The answers that prove Linq turned a share of the contact card down, from the reference
 * page of POST /v3/chats/{chatId}/share_contact_card, read on 2026-11-15. A 404 with 2012
 * is "Contact card not found": no active card is set up for the line. 5xx stays "unknown".
 */
const CARD_REFUSALS: Readonly<Record<number, readonly number[]>> = {
  401: [2004],
  403: [2005],
  404: [2001, 2012],
  429: [1007], // "at most 1 share per chat every 5 minutes"
};

// The id is stored as the action's reference and the message's external id. Only a UUID
// is taken, so that nothing an answer echoes (a link, her text) can be stored through it.
const SendResult = z.object({
  chat: z.object({ message: z.object({ id: z.string().regex(UUID) }) }),
});

/**
 * Linq's error body with every field its schema requires. The message and the doc
 * address must be there and are never repeated. Which codes count is in REFUSALS.
 */
const Refusal = z.object({
  success: z.literal(false),
  error: z.object({
    status: z.number(),
    code: z.number(),
    message: z.string(),
    doc_url: z.string(),
  }),
});

/**
 * The key bytes of a webhook signing secret: "whsec_" and then base64. Throws, naming only
 * the setting and never its value, when it is not in that form.
 */
export function decodeLinqSecret(secret: string): Buffer {
  const encoded = secret.startsWith("whsec_") ? secret.slice(6) : secret;
  const key = BASE64.test(encoded) ? Buffer.from(encoded, "base64") : undefined;
  if (!key || key.length < 16) {
    throw new Error(
      "LINQ_WEBHOOK_SECRET must be whsec_ followed by base64 of at least 16 bytes, as Linq returned it",
    );
  }
  return key;
}

export interface LinqSignatureInput {
  secret: string;
  /** The webhook-id header. */
  id: string | undefined;
  /** The webhook-timestamp header: unix seconds. */
  timestamp: string | undefined;
  /** The webhook-signature header: one or more "v1,<base64>" entries, space-separated. */
  signature: string | undefined;
  /** The body exactly as received. */
  body: Uint8Array;
  now: Date;
}

/**
 * Checks a delivery against Linq's signing secret, by the Standard Webhooks scheme. Linq's
 * older X-Webhook-Signature header is not accepted: it is deprecated and how its key is
 * encoded is not documented.
 */
export function verifyLinqSignature(
  input: LinqSignatureInput,
): { ok: true } | { ok: false; reason: string } {
  const { id, timestamp, signature } = input;
  if (!id || !timestamp || !signature) {
    return { ok: false, reason: "a signature header is missing" };
  }
  if (!/^[0-9]{1,12}$/.test(timestamp)) {
    return { ok: false, reason: "the timestamp is not unix seconds" };
  }
  // Linq documents only "older than 5 minutes". A timestamp from the future is refused by
  // the same margin, so a captured delivery cannot be given a longer life.
  const apart = Math.abs(input.now.getTime() / 1000 - Number(timestamp));
  if (!(apart <= LINQ_TIMESTAMP_TOLERANCE_SECONDS)) {
    return { ok: false, reason: "the timestamp is too far from now" };
  }
  let key: Buffer;
  try {
    key = decodeLinqSecret(input.secret);
  } catch {
    return { ok: false, reason: "the signing secret is not usable" };
  }
  // Over the bytes as they arrived. Decoding the body to text and back could change them.
  const expected = createHmac("sha256", key)
    .update(Buffer.from(`${id}.${timestamp}.`, "utf8"))
    .update(input.body)
    .digest();
  const entries = signature
    .split(" ")
    .filter((entry) => entry.length > 0)
    .slice(0, MAX_SIGNATURES);
  for (const entry of entries) {
    if (!entry.startsWith("v1,")) {
      continue;
    }
    const encoded = entry.slice(3);
    if (!BASE64.test(encoded)) {
      continue;
    }
    const given = Buffer.from(encoded, "base64");
    if (given.length === expected.length && timingSafeEqual(given, expected)) {
      return { ok: true };
    }
  }
  return { ok: false, reason: "no signature matched" };
}

export type LinqEvent =
  | { kind: "message"; event: ReceivedEvent }
  | {
      kind: "ignored";
      reason: string;
      /** Set for message.failed, when both are in a form that is safe to log. */
      failed?: { messageId: string; code: number };
    }
  | { kind: "unreadable"; reason: string; eventId: string };

type ReceivedEvent = z.infer<typeof MessageReceived>;

const Handle = z.object({ handle: z.string(), is_me: z.boolean().nullish() });

/** message.received in the 2026-02-03 layout. Fields this file does not use are left out. */
const ReceivedData = z.object({
  // Linq's ids are UUIDs. Anything else is not stored as an event's id.
  id: z.string().regex(PLAIN_ID),
  direction: z.string(),
  sender_handle: Handle,
  parts: z.array(z.looseObject({ type: z.string() })),
  service: z.enum(["iMessage", "SMS", "RCS"]),
  chat: z.object({
    // Used only for sharing the contact card. Never required: a text without it is still hers.
    id: z.unknown().optional(),
    is_group: z.boolean().nullish(),
    owner_handle: Handle.nullish(),
  }),
  sent_at: z.string().nullish(),
  reconciled_at: z.unknown().optional(),
});

const MediaUrl = z.url();

/** Why a message.failed is called out: see ignoredFailure. */
export const LINQ_FAILED_REASON =
  "message.failed: Linq could not deliver a text it had accepted. The text is marked as not delivered";

/**
 * Turns a verified, parsed webhook payload into the router's message.received event. Call
 * it only after verifyLinqSignature has passed. It never throws.
 *
 * "ignored" is for deliveries that are fine and not for us, which the route acknowledges.
 * "unreadable" is for a message.received that cannot be understood, which the route answers
 * with an error so that Linq retries and the fault shows on Linq's side.
 */
export function readLinqEvent(raw: unknown, options: { ourNumber: string; now: Date }): LinqEvent {
  try {
    return read(raw, options);
  } catch {
    // Not eventIdOf here: whatever made the reading throw could make that throw too.
    return { kind: "unreadable", reason: "the payload could not be read", eventId: "unknown" };
  }
}

function eventIdOf(raw: unknown): string {
  const id = isRecord(raw) ? raw.event_id : undefined;
  return typeof id === "string" && PLAIN_ID.test(id) ? id : "unknown";
}

/**
 * A string the database can hold. Postgres refuses a NUL and half of a surrogate pair, and
 * would refuse the whole event on every retry until Linq gave up. Each becomes U+FFFD.
 */
function storable(text: string): string {
  // toWellFormed is in Node 20 and newer than this project's TypeScript library setting.
  const whole = (text as string & { toWellFormed(): string }).toWellFormed();
  return whole.replaceAll(String.fromCharCode(0), String.fromCharCode(0xfffd));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function ignoredFailure(data: unknown): LinqEvent {
  // A 2xx on the send meant "accepted". This is Linq saying the text then failed. The
  // action stays recorded as sent, so the route logs this where a person can see it.
  const messageId = isRecord(data) ? data.message_id : undefined;
  const code = isRecord(data) ? data.code : undefined;
  if (typeof messageId === "string" && PLAIN_ID.test(messageId) && Number.isInteger(code)) {
    return {
      kind: "ignored",
      reason: LINQ_FAILED_REASON,
      failed: { messageId, code: code as number },
    };
  }
  return { kind: "ignored", reason: LINQ_FAILED_REASON };
}

function read(raw: unknown, options: { ourNumber: string; now: Date }): LinqEvent {
  const eventId = eventIdOf(raw);
  const unreadable = (reason: string): LinqEvent => ({ kind: "unreadable", reason, eventId });
  const ignored = (reason: string): LinqEvent => ({ kind: "ignored", reason });

  if (!isRecord(raw) || typeof raw.event_type !== "string") {
    return unreadable("the payload names no event type");
  }
  if (raw.event_type === "message.failed") {
    return ignoredFailure(raw.data);
  }
  if (raw.event_type !== "message.received") {
    return ignored("not a message.received event");
  }
  if (raw.webhook_version !== LINQ_WEBHOOK_VERSION) {
    return unreadable(`the webhook is not in the ${LINQ_WEBHOOK_VERSION} layout`);
  }
  const parsed = ReceivedData.safeParse(raw.data);
  if (!parsed.success) {
    return unreadable(`the message does not match the ${LINQ_WEBHOOK_VERSION} layout`);
  }
  const data = parsed.data;

  // First, everything that can never be a customer's text. Each is acknowledged, so Linq
  // does not send it again.
  if (data.direction !== "inbound" || data.sender_handle.is_me === true) {
    return ignored("our own message, echoed back");
  }
  if (data.chat.is_group === true) {
    return ignored("a group thread: the sender cannot be answered alone");
  }
  const owner = data.chat.owner_handle?.handle;
  if (owner !== undefined && owner !== options.ourNumber) {
    return ignored("a message to another line on the account");
  }
  const from = data.sender_handle.handle;
  if (!E164.test(from)) {
    // iMessage can come from an email address, and a customer is known by her phone number.
    return ignored("the sender is not a phone number");
  }
  if (data.reconciled_at !== undefined && data.reconciled_at !== null) {
    // Linq's docs call a late-recovered message "history rather than a live inbound".
    // Acting on a stale request could place a booking call she no longer wants.
    const sentAt = typeof data.sent_at === "string" ? Date.parse(data.sent_at) : Number.NaN;
    const oldest = options.now.getTime() - LINQ_RECONCILED_MAX_AGE_MINUTES * 60_000;
    if (!(sentAt >= oldest)) {
      return ignored("a message recovered late, too old to act on");
    }
  }

  const words: string[] = [];
  const media: { url: string; contentType?: string }[] = [];
  let attachments = 0;
  // Where among her words the first card stood, if there was one.
  let cardAt: number | undefined;
  for (const part of data.parts) {
    if (part.type === "text" || part.type === "link") {
      if (typeof part.value !== "string") {
        return unreadable("a text part has no value");
      }
      if (part.value.length > 0) {
        words.push(part.value);
      }
    } else if (part.type === "media") {
      attachments += 1;
      // Stored as Linq hands it over. The address may stop working later. One that could
      // not be stored, or is not an address, is left out, and the attachment still counts.
      if (
        typeof part.url === "string" &&
        storable(part.url) === part.url &&
        MediaUrl.safeParse(part.url).success
      ) {
        media.push({
          url: part.url,
          ...(typeof part.mime_type === "string" ? { contentType: storable(part.mime_type) } : {}),
        });
      }
    } else if (cardAt === undefined) {
      // A card from an iMessage app, an app clip, or a kind this file does not know. Its
      // words and addresses are an app's and not hers, so none is copied. One marker, at
      // the place of the first, says something was there.
      cardAt = words.length;
    }
  }
  if (words.length === 0 && attachments === 0 && cardAt === undefined) {
    // No parts at all, or only text parts with nothing in them.
    return ignored("no text and no attachment");
  }

  // Only now, for a message that would become an event. Linq's schema lets both of these
  // be null. A text is taken as a customer's only when it is known to be hers alone and to
  // our line. Not knowing is an error, so that it shows on Linq's side.
  if (data.chat.is_group !== false) {
    return unreadable("the message does not say whether its thread is a group");
  }
  if (owner === undefined) {
    return unreadable("the message does not say which line it was sent to");
  }

  // "Too long" is decided on her words alone, so a marker can never push them over.
  const hers = storable(words.join("\n"));
  const withCard =
    cardAt === undefined
      ? hers
      : storable(
          [...words.slice(0, cardAt), LINQ_UNREADABLE_PART_BODY, ...words.slice(cardAt)].join("\n"),
        );
  let body: string;
  if (hers.length > MAX_BODY_LENGTH) {
    // The router takes at most 10,000 characters. A cut text could lose the end of what she
    // asked ("...do not book it"), so none of it is kept and nothing acts on part of it.
    body = LINQ_TOO_LONG_BODY;
  } else if (withCard.length > MAX_BODY_LENGTH) {
    // Her words fit and the card's marker does not. Her words are kept whole without it.
    body = hers;
  } else {
    body = withCard;
  }
  if (body.length === 0) {
    body = LINQ_MEDIA_ONLY_BODY;
  }

  const event = MessageReceived.safeParse({
    type: "message.received",
    source: "linq",
    // The message's id, not event_id. Linq's retries keep both, but a manual replay gets a
    // new event_id for the same message, and Linq's docs say to tell replays by this id.
    externalId: data.id,
    // The router's channels have no RCS. It is recorded as sms, and Linq picks the real
    // protocol for the reply whatever is recorded here.
    channel: data.service === "iMessage" ? "imessage" : "sms",
    from,
    body,
    ...(media.length > 0 ? { media } : {}),
    // Linq documents a chat's id as a UUID. Anything else is left out, and the card is
    // then not shared.
    ...(typeof data.chat.id === "string" && UUID.test(data.chat.id)
      ? { chatId: data.chat.id.toLowerCase() }
      : {}),
  });
  if (!event.success) {
    // Checked here so the router never drops, in silence, an event this file built.
    return unreadable("the message could not be put in the router's form");
  }
  return { kind: "message", event: event.data };
}
