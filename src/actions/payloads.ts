import { z } from "zod";

/** A text to the customer. The body may hold {{secret:name}} placeholders, filled at send time. */
export const MessagePayload = z.object({
  conversationId: z.uuid(),
  body: z.string().min(1),
  /** Sealed values for the placeholders. Opened by code only when the message is sent. */
  sealed: z.record(z.string(), z.string()).optional(),
  /** True for "I could not confirm that went through" notices, which never raise another notice. */
  notice: z.boolean().optional(),
  /**
   * Set when this text carries an approval link. The link's clock starts when the text is
   * really sent, and the text is not sent at all once its request has stopped waiting. If
   * the text clearly fails to send, its link is ended, and the request stops waiting
   * unless she holds another live link for it.
   */
  approval: z
    .object({ id: z.uuid(), actionId: z.uuid(), ttlMinutes: z.number().int().positive() })
    .optional(),
});
export type MessagePayload = z.infer<typeof MessagePayload>;

/** A booking call to one of her businesses. */
export const CallPayload = z.object({
  businessId: z.uuid(),
  /**
   * The number to call, fixed when the action is recorded. Her approval covers this number.
   * If the business's number has changed by the time the call is placed, the call is refused.
   */
  toNumber: z.string().regex(/^\+[1-9]\d{6,14}$/),
  service: z.string().min(1),
  when: z.string().min(1),
  notes: z.string().optional(),
  /** Whether the call may give her date of birth and insurance. Needs her approval per office. */
  shareHealth: z.boolean(),
  /** Set by code when an earlier call to this business could not be confirmed. Shown on the approval page. */
  repeatAfterUnknown: z.boolean().optional(),
});
export type CallPayload = z.infer<typeof CallPayload>;

export const PaymentPayload = z.object({
  businessId: z.uuid(),
  amountCents: z.number().int().positive(),
  what: z.string().min(1),
  /** Set by code when an earlier payment to this business could not be confirmed. */
  repeatAfterUnknown: z.boolean().optional(),
});
export type PaymentPayload = z.infer<typeof PaymentPayload>;
