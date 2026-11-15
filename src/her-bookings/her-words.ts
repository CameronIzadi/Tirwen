// Reads the one message that asked for a cancellation, to see whether it names one booking
// without any guessing. It parses nothing out of her text: for each booking it writes out
// the short, whole messages that would name it, and her message must be exactly one of
// them. When in doubt it picks nothing, which costs her one tap on a page that names the
// booking.
//
// This file is pure and imports nothing, so policy can use it and it can be tested alone.

/** One direct booking on her list that stands, with the names she could call it by. */
export interface CancellableBooking {
  id: string;
  businessName: string;
  /** The business's one short name, from the offer the appointment was booked from. */
  businessAlsoCalled: string | null;
  serviceName: string;
}

const PRINTABLE_ASCII = /^[\x20-\x7e]*$/;

// Longer ones first, so that "can you please " is not read as "can you " and a core that
// starts with "please".
const LEAD_INS = [
  "could you please ",
  "can you please ",
  "could you ",
  "can you ",
  "please ",
  "pls ",
];
const ENDINGS = [" thank you", " please", " thanks", " pls"];

/** Messages that ask for a cancellation and name no booking. */
const NO_NAME_CORES = new Set([
  "cancel it",
  "cancel that",
  "cancel my appointment",
  "cancel my booking",
  "cancel the appointment",
  "cancel the booking",
  "cancel that appointment",
  "cancel that booking",
]);

/** Words that are part of the fixed messages themselves, and so can never be a name. */
const NOT_A_NAME = new Set(["it", "that", "appointment", "booking", "the", "my"]);

/**
 * Every word the fixed messages are built from. A name that holds one of them could be read
 * two ways: "cancel my haircut appointment" is the service "Haircut Appointment", and it is
 * also the fixed message about a thing called "Haircut". Such a name is never written out.
 */
const MESSAGE_WORDS = new Set([
  "cancel",
  "it",
  "that",
  "my",
  "the",
  "appointment",
  "booking",
  "at",
  "please",
  "pls",
  "can",
  "could",
  "you",
  "thanks",
  "thank",
]);

/**
 * A text as it is compared: lower case, trimmed, every run of spaces closed to one, and one
 * final full stop, exclamation mark or question mark dropped. Undefined when it holds any
 * character outside printable ASCII: such a text is never compared at all.
 */
function normalise(text: string): string | undefined {
  if (!PRINTABLE_ASCII.test(text)) {
    return undefined;
  }
  return text
    .toLowerCase()
    .trim()
    .replace(/ +/g, " ")
    .replace(/[.!?]$/, "");
}

/** A name of a business or a service, ready to be written into the fixed messages. */
function usableName(name: string | null): string | undefined {
  if (typeof name !== "string") {
    return undefined;
  }
  const plain = normalise(name);
  if (plain === undefined || plain.length < 3 || NOT_A_NAME.has(plain)) {
    return undefined;
  }
  if (plain.split(" ").some((word) => MESSAGE_WORDS.has(word))) {
    return undefined;
  }
  return plain;
}

/** How another thing on her list is searched for a name: lower case, runs of spaces closed. */
function searchable(text: string): string {
  return text.toLowerCase().replace(/ +/g, " ");
}

interface Written {
  core: string;
  /** The names the message was written from. */
  terms: string[];
}

/** Every whole message that would name this booking, with the names each one uses. */
function writtenOut(booking: CancellableBooking): Written[] {
  const written: Written[] = [];
  const places = [
    ...new Set(
      [usableName(booking.businessName), usableName(booking.businessAlsoCalled)].filter(
        (name): name is string => name !== undefined,
      ),
    ),
  ];
  const service = usableName(booking.serviceName);
  for (const x of places) {
    for (const core of [
      `cancel ${x}`,
      `cancel my ${x} appointment`,
      `cancel my ${x} booking`,
      `cancel the ${x} appointment`,
      `cancel the ${x} booking`,
      `cancel my appointment at ${x}`,
      `cancel my booking at ${x}`,
      `cancel the appointment at ${x}`,
      `cancel the booking at ${x}`,
    ]) {
      written.push({ core, terms: [x] });
    }
  }
  if (service !== undefined) {
    for (const core of [
      `cancel my ${service}`,
      `cancel the ${service}`,
      `cancel my ${service} appointment`,
      `cancel the ${service} appointment`,
      `cancel my ${service} booking`,
      `cancel the ${service} booking`,
    ]) {
      written.push({ core, terms: [service] });
    }
    for (const x of places) {
      written.push({ core: `cancel my ${service} at ${x}`, terms: [service, x] });
      written.push({ core: `cancel the ${service} at ${x}`, terms: [service, x] });
    }
  }
  return written;
}

/**
 * The booking her message asks to cancel, or undefined when code cannot tell without
 * guessing.
 *
 * `bookings` are the direct bookings on her list that stand. `others` holds, for every
 * other thing on her list (a booking that is not confirmed, a phone booking, an entry of
 * her own), one string with its names in it.
 */
export function readHerCancel(
  message: string | undefined,
  bookings: readonly CancellableBooking[],
  others: readonly string[],
): string | undefined {
  if (typeof message !== "string") {
    return undefined;
  }
  let core = normalise(message);
  if (core === undefined) {
    return undefined;
  }
  // At most one lead-in and one ending. "please please cancel it" is not a fixed message.
  const leadIn = LEAD_INS.find((candidate) => core?.startsWith(candidate));
  if (leadIn !== undefined) {
    core = core.slice(leadIn.length);
  }
  const ending = ENDINGS.find((candidate) => core?.endsWith(candidate));
  if (ending !== undefined) {
    core = core.slice(0, core.length - ending.length);
  }

  // A message that names no booking means the only thing on her whole list, or nothing.
  // It is settled here and never read as a name.
  if (NO_NAME_CORES.has(core)) {
    const [only] = bookings;
    return bookings.length === 1 && others.length === 0 && only ? only.id : undefined;
  }

  const matches = bookings
    .map((booking) => ({
      booking,
      written: writtenOut(booking).filter((entry) => entry.core === core),
    }))
    .filter((match) => match.written.length > 0);
  const [match] = matches;
  if (matches.length !== 1 || match === undefined) {
    return undefined;
  }
  // The names she used must fit nothing else on her list. "Cancel luna" with a booking at
  // Luna Salon and a dinner at Luna Park names two things, and code does not choose.
  const elsewhere = [
    ...bookings
      .filter((other) => other !== match.booking)
      .map((other) =>
        searchable(
          [other.businessName, other.businessAlsoCalled ?? "", other.serviceName].join("\n"),
        ),
      ),
    ...others.map(searchable),
  ];
  for (const { terms } of match.written) {
    if (elsewhere.some((text) => terms.every((term) => text.includes(term)))) {
      return undefined;
    }
  }
  return match.booking.id;
}
