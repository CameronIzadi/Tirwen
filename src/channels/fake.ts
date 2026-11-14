import { randomUUID } from "node:crypto";
import {
  type CallBrief,
  DefiniteFailure,
  type MessagingAdapter,
  type OutboundMessage,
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

  async send(message: OutboundMessage, idempotencyKey: string): Promise<{ providerRef: string }> {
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
    return { providerRef };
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
