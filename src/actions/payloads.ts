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
  /**
   * Set for the text that shows her open times. Its offers count as shown to her only once
   * this text is recorded as sent, and only then does it retire the older lists: "retires"
   * holds the offers that were still standing when this text was written. If this text
   * never reaches her, the list she did get stays good.
   */
  options: z
    .object({
      retires: z.array(z.uuid()).max(500),
      /**
       * Set when the list is for moving one of her bookings: the appointment to be moved.
       * Her pick from this list is then her word for both halves of the move.
       */
      moves: z.uuid().optional(),
    })
    .optional(),
  /**
   * Set for the text that shows her places a search found. Its places count as shown to
   * her only once this text is recorded as sent, and only then does it retire her older
   * lists: "retires" holds the places, and "retiresOffers" the open times, that were still
   * standing when this text was written.
   */
  places: z
    .object({
      retires: z.array(z.uuid()).max(500),
      retiresOffers: z.array(z.uuid()).max(500),
    })
    .optional(),
  /**
   * Set on a text that tells her how a booking went: the booking's action, or several when
   * one text carries several results. Until one such text is recorded as sent, the result
   * counts as not told, and code sends it again.
   */
  about: z.union([z.uuid(), z.array(z.uuid()).min(1).max(50)]).optional(),
  /**
   * Set on a text that reads one of her own entries back to her. The entry in "confirms"
   * goes on her list, and the entry in "ends" leaves it, only in the step that records this
   * text as sent. If the text never goes out, her list stays as it was.
   */
  entry: z
    .object({
      confirms: z.uuid().optional(),
      ends: z.object({ id: z.uuid(), as: z.enum(["replaced", "removed"]) }).optional(),
    })
    .optional(),
  /**
   * The pictures this text carries, each named by a stored row: a product a search found,
   * or a picture Tirwen made for her. Never an address and never bytes. Code resolves each
   * row at send time: a product's stored picture address, or a made picture's bytes from
   * the blob store. A text whose pictures cannot all be resolved is not sent.
   */
  pictures: z
    .array(z.union([z.object({ product: z.uuid() }), z.object({ made: z.uuid() })]))
    .min(1)
    .max(10)
    .optional(),
  /**
   * The products whose lines this text holds, with or without a picture. They count as
   * shown to her only once this text is recorded as sent.
   */
  shows: z.array(z.uuid()).max(10).optional(),
});
export type MessagePayload = z.infer<typeof MessagePayload>;

/**
 * A request to the image maker: the rows in picture_makes written in the same step as this
 * action. Everything the maker is given is read from those rows and from her stored
 * pictures at the moment it is asked. The model names her pictures by id and describes
 * what it wants, and supplies no picture and no address.
 */
export const PictureMakePayload = z.object({
  conversationId: z.uuid(),
  makeIds: z.array(z.uuid()).min(1).max(20),
  size: z.string().regex(/^[0-9]{3,4}x[0-9]{3,4}$/),
  quality: z.enum(["low", "medium", "high"]),
});
export type PictureMakePayload = z.infer<typeof PictureMakePayload>;

/**
 * The text that carries a sign-in link to the website. Its words are fixed and written by
 * code, with a placeholder where the link goes. The link is sealed, and is opened only at
 * the moment the text is sent.
 */
export const SignInPayload = z.object({
  conversationId: z.uuid(),
  body: z.string().min(1),
  sealed: z.record(z.string(), z.string()),
  /**
   * The last moment this text may still go out. A link's ten minutes run from when it was
   * asked for, so a text that is late would carry a link that is nearly dead.
   */
  sendBy: z.iso.datetime(),
});
export type SignInPayload = z.infer<typeof SignInPayload>;

/**
 * Sharing the line's contact card into her chat. It says nothing: the card is the line's
 * own name and picture, set up outside this code. The chat is named by the provider's id.
 */
export const ContactCardPayload = z.object({
  conversationId: z.uuid(),
  chatId: z.uuid(),
});
export type ContactCardPayload = z.infer<typeof ContactCardPayload>;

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
  /**
   * Set by code when the call is to a place a search found and she was shown. The number
   * above was copied from that stored place, and her pick of it covers this one call.
   */
  placeId: z.uuid().optional(),
  /** That place's address, as the list showed it. Shown on the approval page. */
  placeAddress: z.string().min(1).optional(),
  /**
   * That place's name, as the list showed it. The approval page and the call use this name
   * and not the name of the business in her list that the call hangs on: the two can
   * differ when her list already holds that number under another name.
   */
  placeName: z.string().min(1).optional(),
  /**
   * The number her list held for that business when the call was recorded, or null when it
   * held none. If she has given the business another number by the time she taps, her tap
   * does not put the place's number back over it.
   */
  phoneOnFileWas: z.string().nullable().optional(),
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

/**
 * The words and ids of one booked appointment, copied by code from the stored row. A
 * cancellation, and the release half of a move, name the appointment with these.
 */
const AppointmentCopy = z.object({
  appointmentId: z.uuid(),
  connectedBusinessId: z.uuid(),
  businessName: z.string().min(1),
  serviceName: z.string().min(1),
  staffName: z.string().min(1),
  startsAt: z.iso.datetime(),
  endsAt: z.iso.datetime(),
  timezone: z.string().min(1),
  priceCents: z.number().int().nonnegative().nullable(),
  cancellationFeeCents: z.number().int().nonnegative(),
});
export type AppointmentCopy = z.infer<typeof AppointmentCopy>;

/**
 * The cancellation of one direct booking. The model names the appointment and nothing else:
 * every other field is copied by code from the stored appointment, and her approval, when
 * one is needed, covers exactly these values.
 */
export const CancelPayload = AppointmentCopy.extend({
  /**
   * Set by code when this cancellation is the release half of a move: the booking action
   * that took the new time. Such a cancellation is never asked for by the model.
   */
  forMove: z.object({ bookingActionId: z.uuid() }).optional(),
});
export type CancelPayload = z.infer<typeof CancelPayload>;

/**
 * A booking made straight into a connected business's calendar. Every field is copied by
 * code from one stored offer: the model names the offer and describes nothing. Her approval,
 * when one is needed, covers exactly these values.
 */
export const BookingPayload = z.object({
  offerId: z.uuid(),
  connectedBusinessId: z.uuid(),
  businessName: z.string().min(1),
  serviceId: z.string().min(1),
  serviceName: z.string().min(1),
  staffId: z.string().min(1),
  staffName: z.string().min(1),
  startsAt: z.iso.datetime(),
  endsAt: z.iso.datetime(),
  /** The business's own timezone, so every text about this booking reads the same clock. */
  timezone: z.string().min(1),
  priceCents: z.number().int().nonnegative().nullable(),
  depositCents: z.number().int().nonnegative(),
  cancellationFeeCents: z.number().int().nonnegative(),
  /** Set by code when an earlier booking at this business could not be confirmed. Shown on the approval page. */
  repeatAfterUnknown: z.boolean().optional(),
  /**
   * Set by code when the offer came from a list for moving one of her bookings: the
   * appointment that is released once this booking is made, as it stood when she picked.
   */
  moves: AppointmentCopy.optional(),
});
export type BookingPayload = z.infer<typeof BookingPayload>;
