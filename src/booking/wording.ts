// Every word she is sent about a direct booking is built here, by code, from stored
// values: the options text, the confirmation, the notices and the approval page. None of it
// is model output, so what she reads and what is stored cannot differ.

/** What these texts need to know about one time. An offer, a booking payload and an appointment all fit. */
export interface SlotWords {
  businessName: string;
  serviceName: string;
  staffName: string;
  startsAt: Date | string;
  /** The business's own timezone. A time at a salon is read on the salon's clock. */
  timezone: string;
  priceCents: number | null;
  depositCents?: number;
  cancellationFeeCents: number;
  /** When it ends, where it is known. Used to say how long it is. */
  endsAt?: Date | string;
}

/** How long it is, in whole minutes, or nothing when that cannot be worked out. */
export function lengthMinutes(slot: Pick<SlotWords, "startsAt" | "endsAt">): number | undefined {
  if (slot.endsAt === undefined) {
    return undefined;
  }
  const minutes = Math.round(
    (new Date(slot.endsAt).getTime() - new Date(slot.startsAt).getTime()) / 60_000,
  );
  return Number.isFinite(minutes) && minutes > 0 ? minutes : undefined;
}

/**
 * What the model is told about one offer. The names in it come from the business's own
 * system and were cleaned before they were stored. The model needs the id to name the offer
 * and the rest to understand her answer.
 */
export function offerForModel(
  offer: SlotWords & { id: string; optionNumber: number },
): Record<string, unknown> {
  const deposit = offer.depositCents ?? 0;
  return {
    offer_id: offer.id,
    option: offer.optionNumber,
    business: offer.businessName,
    service: offer.serviceName,
    person: offer.staffName,
    starts_at: new Date(offer.startsAt).toISOString(),
    when: whenText(offer.startsAt, offer.timezone),
    price_cents: offer.priceCents,
    ...(offer.cancellationFeeCents > 0
      ? { cancellation_fee_cents: offer.cancellationFeeCents, needs_her_tap: true }
      : {}),
    ...(deposit > 0 ? { deposit_cents: deposit, cannot_be_booked: "it needs a deposit" } : {}),
  };
}

/** "$65" for whole dollars, "$65.50" otherwise. */
export function money(cents: number): string {
  const dollars = cents / 100;
  return Number.isInteger(dollars) ? `$${dollars}` : `$${dollars.toFixed(2)}`;
}

/** The pieces of a time on the business's clock, as they are written in every text. */
export interface WhenParts {
  /** "Sat" */
  weekday: string;
  /** "Nov" */
  month: string;
  /** "14" */
  day: string;
  /** "11", on a twelve-hour clock */
  hour: string;
  /** "00" */
  minute: string;
  /** "AM" or "PM" */
  period: string;
  /** True when the timezone could not be read and UTC was used in its place. */
  utc: boolean;
}

/**
 * Reads a time on the business's clock. This is the one place a time is turned into words,
 * so the text she is shown and the check of her answer against it cannot drift apart.
 */
export function whenParts(startsAt: Date | string, timezone: string): WhenParts {
  const at = new Date(startsAt);
  const read = (zone: string, utc: boolean): WhenParts => {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      weekday: "short",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      hour12: true,
    }).formatToParts(at);
    const part = (type: string) => parts.find((entry) => entry.type === type)?.value ?? "";
    return {
      weekday: part("weekday"),
      month: part("month"),
      day: part("day"),
      hour: part("hour"),
      minute: part("minute"),
      period: part("dayPeriod").toUpperCase(),
      utc,
    };
  };
  try {
    return read(timezone, false);
  } catch {
    // A timezone that cannot be read is said out loud, never guessed at.
    return read("UTC", true);
  }
}

/**
 * A time as she reads it, such as "Sat, Nov 21 at 11:00 AM". The parts are put together
 * here with plain spaces, because a formatter may put an unusual space before AM or PM.
 */
export function whenText(startsAt: Date | string, timezone: string): string {
  const when = whenParts(startsAt, timezone);
  const text = `${when.weekday}, ${when.month} ${when.day} at ${when.hour}:${when.minute} ${when.period}`;
  return when.utc ? `${text} UTC` : text;
}

/** "$65", or the words for a price the business did not list. */
export function priceText(priceCents: number | null): string {
  return priceCents === null ? "price not listed" : money(priceCents);
}

/** The sentence about a cancellation fee, as every text about a booking writes it. */
export function feeText(cents: number): string {
  return `${money(cents)} fee if you cancel late or do not come.`;
}

/**
 * One numbered line of the options text. `withLength` adds how long it is, for the case
 * where two lines would otherwise read the same: two services of one name and one price.
 */
export function offerLine(optionNumber: number, slot: SlotWords, withLength = false): string {
  const minutes = withLength ? lengthMinutes(slot) : undefined;
  const service = minutes === undefined ? slot.serviceName : `${slot.serviceName} (${minutes} min)`;
  const parts = [
    `${optionNumber}. ${slot.businessName}: ${whenText(slot.startsAt, slot.timezone)} with ${slot.staffName}.`,
    `${service}, ${priceText(slot.priceCents)}.`,
  ];
  if (slot.cancellationFeeCents > 0) {
    parts.push(feeText(slot.cancellationFeeCents));
  }
  if ((slot.depositCents ?? 0) > 0) {
    parts.push(
      `Needs a ${money(slot.depositCents ?? 0)} deposit, which I cannot pay yet, so I cannot book this one.`,
    );
  }
  return parts.join(" ");
}

/** The text that shows her the open times. `anyBookable` is false when every time needs a deposit. */
export function optionsText(lines: readonly string[], anyBookable: boolean): string {
  return [
    "Here is what I found open:",
    ...lines,
    anyBookable
      ? "Reply with a number to book one."
      : "I cannot book these for you yet, because each needs a deposit.",
  ].join("\n");
}

/** The confirmation she gets once the business's calendar has taken the booking. */
export function bookedText(slot: SlotWords): string {
  const parts = [
    `Booked. ${whenText(slot.startsAt, slot.timezone)} with ${slot.staffName} at ${slot.businessName}.`,
    `${slot.serviceName}, ${priceText(slot.priceCents)}.`,
  ];
  if (slot.cancellationFeeCents > 0) {
    parts.push(feeText(slot.cancellationFeeCents));
  }
  return parts.join(" ");
}

/**
 * What she is told when a booking did not go through or could not be confirmed. `refused`
 * is true only when the business's own calendar turned it down, which nearly always means
 * someone else took the time.
 */
export function bookingNoticeText(
  outcome: "failed" | "unknown",
  refused: boolean,
  slot: SlotWords | undefined,
): string {
  if (!slot) {
    return outcome === "unknown"
      ? "I tried to make a booking for you, but I could not confirm it went through. I have not tried again."
      : "I could not make a booking for you. Nothing was booked.";
  }
  const when = whenText(slot.startsAt, slot.timezone);
  if (outcome === "unknown") {
    return `I tried to book ${slot.serviceName} at ${slot.businessName} for ${when}, but I could not confirm it went through. I have not tried again. Please check with ${slot.businessName} before you count on it.`;
  }
  if (refused) {
    return `That time has gone: ${slot.businessName}, ${when} with ${slot.staffName}. Nothing was booked. Ask me to look again and I will.`;
  }
  return `I could not book ${slot.serviceName} at ${slot.businessName} for ${when}. Nothing was booked.`;
}

/**
 * The words on the approval page for a booking: the place, the service, the person, the
 * time, the price and any fee. Her tap covers exactly these.
 */
export function bookingSummary(
  slot: SlotWords,
  repeatAfterUnknown: boolean,
): { title: string; lines: string[] } {
  const lines = [
    `${slot.serviceName} with ${slot.staffName}.`,
    `${whenText(slot.startsAt, slot.timezone)}.`,
    slot.priceCents === null ? "Price: not listed." : `Price: ${money(slot.priceCents)}.`,
  ];
  const minutes = lengthMinutes(slot);
  if (minutes !== undefined) {
    lines.push(`Length: ${minutes} minutes.`);
  }
  if (slot.cancellationFeeCents > 0) {
    lines.push(
      `Cancellation fee: ${money(slot.cancellationFeeCents)} if you cancel late or do not come.`,
    );
  }
  if (repeatAfterUnknown) {
    lines.push("An earlier booking could not be confirmed, so it may have gone through.");
  }
  return {
    title: repeatAfterUnknown ? `Book ${slot.businessName} again?` : `Book ${slot.businessName}?`,
    lines,
  };
}
