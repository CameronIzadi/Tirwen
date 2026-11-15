import { z } from "zod";

const E164 = /^\+[1-9]\d{6,14}$/;

/** A text from a customer, as delivered by the texting provider. */
export const MessageReceived = z.object({
  type: z.literal("message.received"),
  /** Which provider delivered it, such as "linq". */
  source: z.string().min(1).max(40),
  /** The provider's own id for this message. A repeat with the same id is dropped. */
  externalId: z.string().min(1).max(200),
  channel: z.enum(["imessage", "sms"]),
  from: z.string().regex(E164),
  body: z.string().min(1).max(10_000),
  media: z.array(z.object({ url: z.url(), contentType: z.string().optional() })).optional(),
  /**
   * The provider's own id for the chat this text came in, when it gives one. The line's
   * contact card is shared into a chat by this id. Only a UUID is taken, because the id
   * goes into the path of a request.
   */
  chatId: z.uuid().optional(),
});

/** The result of a booking call, as reported by the voice provider. Outside content: not trusted. */
export const CallEnded = z.object({
  type: z.literal("call.ended"),
  source: z.string().min(1).max(40),
  externalId: z.string().min(1).max(200),
  /** Our own id for the call, which we gave the provider when the call was placed. */
  callId: z.uuid(),
  outcome: z.object({
    result: z.enum(["booked", "no_answer", "declined", "needs_card", "other"]),
    /** What was said or agreed, in the provider's or the business's words. */
    summary: z.string().max(4000),
  }),
});

/** A scheduled check found something. Made by our own code, never by a webhook. */
export const TimerFired = z.object({
  type: z.literal("timer.fired"),
  source: z.literal("schedule"),
  externalId: z.string().min(1).max(200),
  customerId: z.uuid(),
  kind: z.enum(["appointment_reminder", "upkeep_due", "watch_found", "watch_ended"]),
  data: z.record(z.string(), z.unknown()),
});

/** She tapped an approval link. Made by our own code, never by a webhook. */
export const ApprovalGranted = z.object({
  type: z.literal("approval.granted"),
  source: z.literal("approval"),
  externalId: z.string().min(1).max(200),
  customerId: z.uuid(),
  actionId: z.uuid(),
});

/** The only events a webhook may deliver. */
export const ExternalEvent = z.discriminatedUnion("type", [MessageReceived, CallEnded]);
export type ExternalEvent = z.infer<typeof ExternalEvent>;

export const InboundEvent = z.discriminatedUnion("type", [
  MessageReceived,
  CallEnded,
  TimerFired,
  ApprovalGranted,
]);
export type InboundEvent = z.infer<typeof InboundEvent>;
