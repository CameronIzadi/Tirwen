// Every word she is sent about her list and about the things she booked herself is built
// here, by code, from stored rows. The only words in it that code did not write are the
// stored, cleaned title and place of an entry, the name of one of her businesses, and, for
// a phone booking, the service and time she asked for and the report's cleaned words.

import {
  feeText,
  lengthMinutes,
  money,
  priceText,
  type SlotWords,
  whenParts,
  whenText,
} from "../booking/wording.js";

/** Past this far ahead a date without its year could be read as this year's. */
const YEAR_SHOWN_AFTER_MS = 180 * 86_400_000;
/** The most item lines one list text holds. */
export const MAX_LIST_LINES = 20;

/** The year of a time on a named clock, on UTC when the clock's name cannot be read. */
function yearOn(at: Date, timezone: string): string {
  const read = (zone: string) =>
    new Intl.DateTimeFormat("en-US", { timeZone: zone, year: "numeric" })
      .formatToParts(at)
      .find((part) => part.type === "year")?.value ?? "";
  try {
    return read(timezone);
  } catch {
    return read("UTC");
  }
}

/**
 * A time as she reads it on a named clock: "Sat, Nov 21 at 11:00 AM", or with the year
 * after the day, "Sat, Nov 20, 2027 at 8:00 PM", when it is more than 180 days away.
 */
export function listWhen(startsAt: Date | string, timezone: string, now: Date): string {
  const at = new Date(startsAt);
  const when = whenParts(at, timezone);
  const far = at.getTime() - now.getTime() > YEAR_SHOWN_AFTER_MS;
  const day = far
    ? `${when.weekday}, ${when.month} ${when.day}, ${yearOn(at, timezone)}`
    : `${when.weekday}, ${when.month} ${when.day}`;
  const text = `${day} at ${when.hour}:${when.minute} ${when.period}`;
  return when.utc ? `${text} UTC` : text;
}

/** What these texts need to know about one entry of her own. */
export interface EntryWords {
  title: string;
  place: string | null;
  startsAt: Date;
  timezone: string;
  /** The business a linked phone call went to, when the entry records such a call. */
  phoneBusiness?: string | null | undefined;
}

/** "<title>[ at <place>], <when>" */
function entryPhrase(entry: EntryWords, now: Date): string {
  const what = entry.place ? `${entry.title} at ${entry.place}` : entry.title;
  return `${what}, ${listWhen(entry.startsAt, entry.timezone, now)}`;
}

/** The text that reads a new entry back to her. */
export function addedText(entry: EntryWords, now: Date): string {
  if (entry.phoneBusiness) {
    const business = entry.phoneBusiness;
    return `On your list, booked by phone at ${business}: ${entryPhrase(entry, now)}. That time is what ${business} reported, and I have not checked it. Tell me if it is wrong.`;
  }
  return `On your list: ${entryPhrase(entry, now)}. Tell me if any of that is wrong.`;
}

/** The text that reads a correction back to her, with what it replaces. */
export function changedText(entry: EntryWords, old: EntryWords, now: Date): string {
  if (entry.phoneBusiness) {
    // A corrected entry is still the record of a phone booking, and still says so. Whoever
    // gave the new time, code has not checked it with the business.
    const business = entry.phoneBusiness;
    return `Changed on your list, booked by phone at ${business}: ${entryPhrase(entry, now)}. It was: ${entryPhrase(old, now)}. I have not checked the time with ${business}.`;
  }
  return `Changed on your list: ${entryPhrase(entry, now)}. It was: ${entryPhrase(old, now)}.`;
}

/** The text that reads a removal back to her. */
export function removedText(entry: EntryWords, now: Date): string {
  if (entry.phoneBusiness) {
    return `Removed from your list: ${entryPhrase(entry, now)}, booked by phone at ${entry.phoneBusiness}.`;
  }
  return `Removed from your list: ${entryPhrase(entry, now)}.`;
}

/** A direct booking, as the list words it. */
export interface DirectWords {
  businessName: string;
  serviceName: string;
  staffName: string;
  startsAt: Date;
  /** The business's own timezone. */
  timezone: string;
  status: "booked" | "unknown" | "cancel_unknown";
}

/** A booking made by a phone call. It has no time of its own: only what was asked and reported. */
export interface PhoneWords {
  business: string;
  service: string;
  askedFor: string;
  /** The report's words, already cleaned. Empty when nothing usable was reported. */
  report: string;
}

export type TimedWords = ({ kind: "direct" } & DirectWords) | ({ kind: "own" } & EntryWords);

function directLine(item: DirectWords, now: Date): string {
  const head = `- ${listWhen(item.startsAt, item.timezone, now)}: ${item.serviceName} with ${item.staffName} at ${item.businessName}.`;
  switch (item.status) {
    case "booked":
      return `${head} Booked by me.`;
    case "unknown":
      return `${head} I could not confirm this booking went through, so check with ${item.businessName}.`;
    case "cancel_unknown":
      return `${head} I could not confirm that this was cancelled, so check with ${item.businessName}.`;
  }
}

function ownLine(item: EntryWords, now: Date): string {
  const when = listWhen(item.startsAt, item.timezone, now);
  const what = item.place ? `${item.title} at ${item.place}` : item.title;
  if (item.phoneBusiness) {
    return `- ${when}: ${what}, booked by phone at ${item.phoneBusiness}. The time is what ${item.phoneBusiness} reported, and I have not checked it.`;
  }
  return `- ${when}: ${what}. You told me about this one.`;
}

function phoneLine(item: PhoneWords): string {
  const head = `- ${item.business}, ${item.service}. You asked for: ${item.askedFor}.`;
  return item.report ? `${head} The report said: "${item.report}".` : head;
}

/**
 * The whole list text. `timed` is the direct bookings and her own entries, already in order
 * of time. The lines carry no numbers: nothing reads a number against this list.
 */
export function listText(
  timed: readonly TimedWords[],
  phone: readonly PhoneWords[],
  now: Date,
): string {
  if (timed.length === 0 && phone.length === 0) {
    return "You have nothing coming up that I know of.";
  }
  const shownTimed = timed.slice(0, MAX_LIST_LINES);
  const shownPhone = phone.slice(0, MAX_LIST_LINES - shownTimed.length);
  const lines = [
    "Here is what you have coming up:",
    ...shownTimed.map((item) =>
      item.kind === "direct" ? directLine(item, now) : ownLine(item, now),
    ),
  ];
  if (shownPhone.length > 0) {
    lines.push(
      "Booked by phone, as the business reported it. I have not checked these:",
      ...shownPhone.map(phoneLine),
    );
  }
  const left = timed.length + phone.length - shownTimed.length - shownPhone.length;
  if (left > 0) {
    lines.push(`And ${left} more.`);
  }
  return lines.join("\n");
}

// Cancelling and moving a direct booking. Every word below is built from the stored
// appointment, or from the stored booking action for the new time of a move.

/** What these texts need to know about a booked appointment that is cancelled or moved. */
export interface BookedWords {
  businessName: string;
  serviceName: string;
  staffName: string;
  startsAt: Date | string;
  /** The business's own timezone. */
  timezone: string;
  cancellationFeeCents: number;
}

const whenOf = (booked: Pick<BookedWords, "startsAt" | "timezone">) =>
  whenText(booked.startsAt, booked.timezone);

/** "<when> with <person> at <business>" */
function timePersonPlace(booked: BookedWords): string {
  return `${whenOf(booked)} with ${booked.staffName} at ${booked.businessName}`;
}

/** She is told the cancellation went through. */
export function cancelledText(booked: BookedWords): string {
  return `Cancelled. ${booked.serviceName} at ${booked.businessName}, ${whenOf(booked)} with ${booked.staffName}.`;
}

/**
 * What she is told when a cancellation did not go through or could not be confirmed.
 * `refused` is true only when the business's own calendar turned it down.
 */
export function cancelNoticeText(
  outcome: "failed" | "unknown",
  refused: boolean,
  booked: BookedWords | undefined,
): string {
  if (!booked) {
    return outcome === "unknown"
      ? "I tried to cancel a booking for you, but I could not confirm it went through. I have not tried again. Please check with the business."
      : "I could not cancel a booking for you. It is still booked as far as I know.";
  }
  const what = `your ${booked.serviceName} at ${booked.businessName} on ${whenOf(booked)}`;
  if (outcome === "unknown") {
    return `I tried to cancel ${what}, but I could not confirm it went through. I have not tried again. Please check with ${booked.businessName}.`;
  }
  if (refused) {
    return `I could not cancel ${what}: ${booked.businessName}'s calendar turned the cancellation down. Please check with ${booked.businessName}.`;
  }
  return `I could not cancel ${what}. It is still booked as far as I know. To cancel it, contact ${booked.businessName}.`;
}

/** The one text about a move that went through: the new time, and the old one cancelled. */
export function movedText(fresh: SlotWords, old: BookedWords): string {
  const parts = [
    `Moved. ${fresh.serviceName} at ${fresh.businessName} is now ${whenOf(fresh)} with ${fresh.staffName}, ${priceText(fresh.priceCents)}.`,
    `Your old time, ${timePersonPlace(old)}, is cancelled.`,
  ];
  if (fresh.cancellationFeeCents > 0) {
    parts.push(feeText(fresh.cancellationFeeCents));
  }
  return parts.join(" ");
}

/**
 * The one text about a move whose new time is booked and whose old time was not released,
 * or whose release could not be confirmed. She has both, or may have.
 */
export function moveHalfDoneText(
  outcome: "failed" | "unknown",
  fresh: SlotWords,
  old: BookedWords,
): string {
  const booked = `Your new time is booked: ${timePersonPlace(fresh)}. ${fresh.serviceName}, ${priceText(fresh.priceCents)}.`;
  return outcome === "unknown"
    ? `${booked} But I could not confirm that your old time, ${timePersonPlace(old)}, was cancelled. I have not tried again. You may have both, so please check with ${old.businessName}.`
    : `${booked} But I could not cancel your old time, ${timePersonPlace(old)}. If it still stands you have both, so please cancel it with ${old.businessName}.`;
}

/** Added to a booking's failed or unknown notice when the booking was the new half of a move. */
export function oldTimeKeptSentence(old: BookedWords): string {
  return ` Your present booking, ${timePersonPlace(old)}, has not been cancelled.`;
}

/** The text that shows her open times to move a booking to. */
export function moveOptionsText(
  old: BookedWords,
  lines: readonly string[],
  anyBookable: boolean,
): string {
  return [
    `To move your ${old.serviceName} at ${old.businessName}, now ${whenOf(old)} with ${old.staffName}, here is what I found open:`,
    ...lines,
    anyBookable
      ? "Reply with a number to move it there. Your present time is kept until the new one is booked."
      : "I cannot book these for you yet, because each needs a deposit.",
  ].join("\n");
}

/** The words on the approval page for a cancellation. Her tap covers exactly this booking. */
export function cancelSummary(booked: BookedWords): { title: string; lines: string[] } {
  const lines = [`${booked.serviceName} with ${booked.staffName}.`, `${whenOf(booked)}.`];
  if (booked.cancellationFeeCents > 0) {
    lines.push(
      `${booked.businessName} may charge a ${money(booked.cancellationFeeCents)} fee for cancelling late or not coming. Tirwen cannot tell whether it applies now.`,
    );
  }
  return { title: `Cancel ${booked.businessName}?`, lines };
}

/** The words on the approval page for a move: both times, the price and every fee at stake. */
export function moveSummary(
  fresh: SlotWords,
  old: BookedWords,
  repeatAfterUnknown: boolean,
): { title: string; lines: string[] } {
  const lines = [
    `From: ${timePersonPlace(old)}.`,
    `To: ${timePersonPlace(fresh)}.`,
    `${fresh.serviceName}.`,
    fresh.priceCents === null ? "Price: not listed." : `Price: ${money(fresh.priceCents)}.`,
  ];
  const minutes = lengthMinutes(fresh);
  if (minutes !== undefined) {
    lines.push(`Length: ${minutes} minutes.`);
  }
  if (fresh.cancellationFeeCents > 0) {
    lines.push(
      `Cancellation fee: ${money(fresh.cancellationFeeCents)} if you cancel late or do not come.`,
    );
  }
  if (old.cancellationFeeCents > 0) {
    lines.push(
      `${old.businessName} may charge a ${money(old.cancellationFeeCents)} fee for cancelling the old time late. Tirwen cannot tell whether it applies now.`,
    );
  }
  lines.push("Your old time is cancelled only after the new one is booked.");
  if (repeatAfterUnknown) {
    lines.push("An earlier booking could not be confirmed, so it may have gone through.");
  }
  return { title: `Move your ${old.businessName} booking?`, lines };
}
