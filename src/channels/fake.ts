import { randomUUID } from "node:crypto";
import {
  type CallBrief,
  DefiniteFailure,
  type MessagingAdapter,
  type OutboundMessage,
  type SendResult,
  type VoiceAdapter,
} from "./types.js";

export type FakeMode = "ok" | "refuse" | "unknown";

/** Stands in for the texting provider in tests and local development. Sends nothing. */
export class FakeMessaging implements MessagingAdapter {
  readonly name = "fake-messaging";
  readonly idempotent = false;
  mode: FakeMode = "ok";
  readonly sent: { message: OutboundMessage; idempotencyKey: string; providerRef: string }[] = [];
  /** Every attempt, including ones that then timed out or were refused. */
  attempts = 0;
  /** Runs while the "provider" is still handling the request, before it answers. For tests. */
  whileSending: ((message: OutboundMessage) => Promise<void>) | undefined;
  /** Every copy of a picture it was asked to forget, by the name it gave that copy. */
  readonly forgotten: string[] = [];
  /** "fail" makes forgetMedia throw, as a provider that is down would. */
  forgetMode: "ok" | "fail" = "ok";

  async send(message: OutboundMessage, idempotencyKey: string): Promise<SendResult> {
    this.attempts += 1;
    if (this.whileSending) {
      await this.whileSending(message);
    }
    if (this.mode === "refuse") {
      throw new DefiniteFailure("the provider refused the message");
    }
    if (this.mode === "unknown") {
      throw new Error("the request timed out");
    }
    const providerRef = `msg_${randomUUID()}`;
    this.sent.push({ message, idempotencyKey, providerRef });
    // A real provider keeps a copy of each picture it is handed as bytes, under a name of
    // its own. A made-up name stands in for that here.
    const mediaRefs = (message.media ?? []).flatMap((entry) =>
      "bytes" in entry ? [{ pictureId: entry.pictureId, ref: randomUUID() }] : [],
    );
    return mediaRefs.length > 0 ? { providerRef, mediaRefs } : { providerRef };
  }

  async forgetMedia(ref: string): Promise<void> {
    if (this.forgetMode === "fail") {
      throw new Error("the provider did not remove its copy of the picture");
    }
    this.forgotten.push(ref);
  }

  /** How a share of the contact card ends. Separate from `mode`, so a test can fail one alone. */
  cardMode: FakeMode = "ok";
  /** The chats the contact card was shared into, oldest first. */
  readonly cardsShared: string[] = [];
  /** Every try at sharing the card, including ones that then timed out or were refused. */
  cardAttempts = 0;

  async shareContactCard(chatId: string): Promise<void> {
    this.cardAttempts += 1;
    if (this.cardMode === "refuse") {
      throw new DefiniteFailure("the provider refused to share the contact card");
    }
    if (this.cardMode === "unknown") {
      throw new Error("the request timed out");
    }
    this.cardsShared.push(chatId);
  }

  /** The text of everything sent so far, oldest first. Pass a number to see one person's texts. */
  bodies(to?: string): string[] {
    return this.sent
      .filter((entry) => to === undefined || entry.message.to === to)
      .map((entry) => entry.message.body);
  }
}

/** Stands in for the voice provider. Records the brief and places no call. */
export class FakeVoice implements VoiceAdapter {
  readonly name = "fake-voice";
  readonly idempotent = false;
  mode: FakeMode = "ok";
  readonly calls: { brief: CallBrief; idempotencyKey: string; providerCallId: string }[] = [];
  /** Every attempt, including ones that then timed out or were refused. */
  attempts = 0;
  /** Runs while the "provider" is still handling the request, before it answers. For tests. */
  whilePlacing: ((brief: CallBrief) => Promise<void>) | undefined;

  async placeCall(brief: CallBrief, idempotencyKey: string): Promise<{ providerCallId: string }> {
    this.attempts += 1;
    if (this.whilePlacing) {
      await this.whilePlacing(brief);
    }
    if (this.mode === "refuse") {
      throw new DefiniteFailure("the provider refused the call");
    }
    if (this.mode === "unknown") {
      throw new Error("the request timed out");
    }
    const providerCallId = `call_${randomUUID()}`;
    this.calls.push({ brief, idempotencyKey, providerCallId });
    return { providerCallId };
  }
}
