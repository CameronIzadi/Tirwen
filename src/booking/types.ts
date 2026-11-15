// The seam to a business's own calendar. Each booking platform a business can approve
// Tirwen on (Square, Acuity, Boulevard and so on) gets one adapter behind this interface,
// and the agent asks the same three things of all of them: what is open, with whom, and
// can it book. No platform is connected yet. docs/booking.md explains the rules.
//
// Everything an adapter returns is outside content. A service or staff name comes from
// the business's own system and may say anything. Code shows it to her as data and never
// treats it as an instruction.

/** One business that has approved Tirwen on its booking platform. Not customer data. */
export interface BookingConnection {
  /** Our id for the business in the directory of connected businesses. */
  connectedBusinessId: string;
  /** Which adapter serves it, such as "fake" or "square". */
  platform: string;
  /** The business's id on that platform. */
  externalRef: string;
  /**
   * The platform credentials for this business, opened by code at the moment of the request.
   * Null for a platform that needs none. Never shown to the model and never stored unsealed.
   */
  credentials: string | null;
}

export interface OfferedService {
  serviceId: string;
  name: string;
  durationMinutes: number;
  /** Null when the business does not publish a price. */
  priceCents: number | null;
}

/** What booking this slot commits her to, beyond turning up. */
export interface SlotTerms {
  /** Money the business takes to hold the slot. Zero when it takes none. */
  depositCents: number;
  /** What the business may charge if she cancels late or does not come. Zero when nothing. */
  cancellationFeeCents: number;
}

export interface OpenTimesQuery {
  serviceId: string;
  /** The window to look in. Both ends are instants, not local times. */
  from: Date;
  to: Date;
  /** Only this person's times. Left out for anyone who is free. */
  staffId?: string;
}

/** One time that can be booked, with one person, for one service. */
export interface OpenSlot {
  serviceId: string;
  serviceName: string;
  staffId: string;
  staffName: string;
  startsAt: Date;
  endsAt: Date;
  priceCents: number | null;
  terms: SlotTerms;
}

/** Everything a platform is given to make one booking. Built by code from a stored offer. */
export interface BookingRequest {
  /**
   * Our own id for this booking, stored before the request is sent, so a result can be
   * matched however it arrives.
   */
  bookingId: string;
  serviceId: string;
  staffId: string;
  startsAt: Date;
  endsAt: Date;
  /** Who the appointment is for. The only facts about her that the business is given. */
  client: { name: string; phone: string };
}

export interface BookingAdapter {
  readonly platform: string;
  /**
   * True only if the platform recognises a repeated idempotency key and books once.
   * When false, a booking whose outcome is unknown is never tried again.
   */
  readonly idempotent: boolean;
  listServices(connection: BookingConnection): Promise<OfferedService[]>;
  /** Reading open times changes nothing at the business, so it may be repeated freely. */
  openTimes(connection: BookingConnection, query: OpenTimesQuery): Promise<OpenSlot[]>;
  /**
   * Books one slot. Throw DefiniteFailure (src/channels/types.ts) only when the platform
   * clearly refused and no appointment exists, for example because the slot has gone.
   * Any other error means the outcome is unknown.
   */
  book(
    connection: BookingConnection,
    request: BookingRequest,
    idempotencyKey: string,
  ): Promise<{ providerRef: string }>;
  /** Cancels a booking this adapter made. The same rule for errors applies. */
  cancel(connection: BookingConnection, providerRef: string, idempotencyKey: string): Promise<void>;
}

/** The adapters that are wired in, by platform name. */
export type BookingAdapters = Readonly<Record<string, BookingAdapter>>;
