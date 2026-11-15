// The seams to the outside world. Each provider (Linq or Sendblue for texts, Retell or Vapi
// for calls) gets one adapter behind these interfaces. Linq has one, in linq.ts, which met
// the live service once, in part, on 2026-11-15. Voice has none.

export interface OutboundMessage {
  to: string;
  channel: "imessage" | "sms";
  body: string;
  media?: { url: string }[];
}

export interface MessagingAdapter {
  readonly name: string;
  /**
   * True only if the provider recognises a repeated idempotency key and sends once.
   * When false, a send whose outcome is unknown is never tried again.
   */
  readonly idempotent: boolean;
  send(message: OutboundMessage, idempotencyKey: string): Promise<{ providerRef: string }>;
  /**
   * Shares the line's contact card (its name and picture) into one chat, named by the
   * provider's own id for it. The card itself is set up for the line outside this code.
   * One request and never a second: the provider documents no key for a repeat. A
   * DefiniteFailure means the provider clearly refused. Any other error means "unknown".
   */
  shareContactCard(chatId: string): Promise<void>;
}

/** Everything the voice agent is given for one call. Built by code, not by the model. */
export interface CallBrief {
  /**
   * Our own id for this call, stored before the call is placed. The provider must hand it
   * back with the call's result, so a result can be matched however early it arrives.
   */
  callId: string;
  toNumber: string;
  businessName: string;
  /** The first words spoken. A fixed line that says the caller is an AI. */
  openingLine: string;
  openingLineVersion: string;
  /** What the call is for. */
  goal: string;
  /** The only facts the voice agent may give out. */
  facts: { label: string; value: string }[];
  /** Fixed rules for the voice agent. */
  rules: string[];
}

export interface VoiceAdapter {
  readonly name: string;
  readonly idempotent: boolean;
  placeCall(brief: CallBrief, idempotencyKey: string): Promise<{ providerCallId: string }>;
}

export interface Adapters {
  messaging: MessagingAdapter;
  voice: VoiceAdapter;
}

/**
 * Thrown by an adapter when the provider clearly refused and nothing went out.
 * Any other error means the outcome is unknown.
 */
export class DefiniteFailure extends Error {
  override readonly name = "DefiniteFailure";
}
