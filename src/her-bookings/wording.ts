// Every word she is sent about her list and about the things she booked herself is built
// here, by code, from stored rows. The only words in it that code did not write are the
// stored, cleaned title and place of an entry, the name of one of her businesses, and, for
// a phone booking, the service and time she asked for and the report's cleaned words.

import { whenParts } from "../booking/wording.js";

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
    return `On your list, booked by phone at ${business}: ${entry.title}, ${listWhen(entry.startsAt, entry.timezone, now)}. That time is what ${business} reported, and I have not checked it. Tell me if it is wrong.`;
  }
  return `On your list: ${entryPhrase(entry, now)}. Tell me if any of that is wrong.`;
}

/** The text that reads a correction back to her, with what it replaces. */
export function changedText(entry: EntryWords, old: EntryWords, now: Date): string {
  return `Changed on your list: ${entryPhrase(entry, now)}. It was: ${entryPhrase(old, now)}.`;
}

/** The text that reads a removal back to her. */
export function removedText(entry: EntryWords, now: Date): string {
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
  if (item.phoneBusiness) {
    return `- ${when}: ${item.title}, booked by phone at ${item.phoneBusiness}. The time is what ${item.phoneBusiness} reported, and I have not checked it.`;
  }
  const what = item.place ? `${item.title} at ${item.place}` : item.title;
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
