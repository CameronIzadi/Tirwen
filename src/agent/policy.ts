import { whenParts } from "../booking/wording.js";
import type { ActionKind, Trust } from "../db/schema.js";
import { type CancellableBooking, readHerCancel } from "../her-bookings/her-words.js";

/**
 * The model proposes and this file decides. Every rule here is plain code with a test.
 */

declare const granted: unique symbol;

/**
 * Proof that policy allowed an action. Only this file makes one, and the action record
 * will not store an action as "approved" without it. It guards against a code path that
 * forgets to ask policy. It is a type-level guard, not a defence against hostile code.
 */
export interface Grant {
  readonly [granted]: true;
  readonly reason: string;
}

function grant(reason: string): Grant {
  return { reason } as Grant;
}

export type Decision =
  | { decision: "allow"; reason: string; grant: Grant }
  | { decision: "needs_approval"; reason: string }
  | { decision: "deny"; reason: string };

const allow = (reason: string): Decision => ({ decision: "allow", reason, grant: grant(reason) });
const deny = (reason: string): Decision => ({ decision: "deny", reason });

export interface BusinessFacts {
  kind: string;
  phone: string | null;
  namedByCustomerAt: Date | null;
  healthSharingApprovedAt: Date | null;
}

export interface AgreementFacts {
  actionKind: ActionKind;
  capCents: number;
  expiresAt: Date;
  revokedAt: Date | null;
}

/**
 * What a run may do depends on whose words started it.
 *  - customer: her own text. The run may act for her.
 *  - third_party: something a business, an email or a web page said. The run may tell her
 *    and take notes. It may not call, pay or book, whatever that content says.
 *  - system: a timer. Same limits as third_party.
 */
export function mayStartOutsideActions(trust: Trust): boolean {
  return trust === "customer";
}

/** A text to the customer herself is always allowed. Tools cap how many a run may send. */
export function allowMessageToCustomer(reason = "a message to the customer herself"): Grant {
  return grant(reason);
}

/**
 * The grant for sharing the line's contact card into her chat, after her text has been
 * answered. Only a run started by her own message may do it: a run started by a
 * business's words or a timer gets no grant, so it can share nothing.
 */
export function allowContactCard(trust: Trust): Grant | undefined {
  return trust === "customer"
    ? grant("the line's contact card, shared once into her own chat after her text was answered")
    : undefined;
}

/**
 * The text with a sign-in link, asked for on the website by someone who typed her number.
 * It goes only to her own number, and the website's code limits how many go out.
 */
export function allowSignInLink(): Grant {
  return grant("a sign-in link she asked for on the website, sent to her own number");
}

/** A name as lower-case words, so "Halo  Nails!" and "halo nails" are the same business. */
export function normaliseName(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/**
 * What may stand between two groups of one phone number: a space or two (also a tab or a
 * non-breaking space, as pasted text has), a dash with or without spaces round it, a dot,
 * the brackets round an area code, or a line break.
 */
const PHONE_GAP =
  /^(?:[ \t\u00a0]{1,2}|[ \u00a0]?[-\u2010-\u2015][ \u00a0]?|\.|\)[ \u00a0]{0,2}|\)-|[ \u00a0]{0,2}\(|\r?\n)$/;

/** A slash, a colon or a currency sign next to digits marks a date, a time or a price. */
const MARKS_BEFORE = /[/:$\u20ac\u00a3]/;
const MARKS_AFTER = /[/:$\u20ac\u00a3]/;
// The brackets round an area code may stand against the slash: "(30) / 415", "30 / (415)".
const SLASH_GAP = /^[ \u00a0]?\)?[ \u00a0]?\/[ \u00a0]?\(?$/;
/**
 * Any currency sign against the digits, or one space away from them. A sign one space away
 * with other digits on its far side, touching it or one space off ("2671 $45", "2671 $ 45"),
 * belongs to that amount instead.
 */
const PRICE_BEFORE = /\p{Sc}$|(?<!\d[ \u00a0]?)\p{Sc}[ \u00a0]$/u;
const PRICE_AFTER = /^\p{Sc}|^[ \u00a0]\p{Sc}(?![ \u00a0]?\d)/u;

/**
 * Digits inside a link are an address or an order number, never a phone number. A link is a
 * run of characters with no space in it that holds "://" or starts with "www.". Each of its
 * characters becomes BLANK before anything else is read, so the text keeps its length and
 * the link holds no digit and no plus sign for a later rule to trip over. BLANK is a
 * character nobody types, so that the place where a link stood can still be told: a link
 * may have ended in a country code, and the digits straight after it are then its number.
 */
const BLANK = "\u0001";
// Should a text hold that character itself, it becomes another that nobody types and that
// is, like it, no space and no separator, so that it joins and parts exactly what it did.
const TYPED_BLANK = "\u0002";
function withoutLinks(text: string): string {
  return text
    .split(BLANK)
    .join(TYPED_BLANK)
    .replace(/\S*:\/\/\S*|(?<!\S)www\.\S*/gi, (link) => BLANK.repeat(link.length));
}

/** Whether the digits that start at this place have a plus sign in front of them. */
function hasPlus(text: string, at: number): boolean {
  return /\+\(?$/.test(text.slice(Math.max(0, at - 2), at));
}

/** How the ten digits of a US number are grouped when written, with and without the leading 1. */
const US_LAYOUTS = new Set(["10", "3-3-4", "3-7", "6-4"]);
const US_LAYOUTS_WITH_CODE = new Set([
  "11",
  "1-10",
  "1-3-3-4",
  "1-3-7",
  "1-6-4",
  // The country code written against the area code, as in 1415-555-2671.
  "4-3-4",
  "4-7",
]);

/**
 * Whether a text holds this phone number, given in the form +15550100199.
 *
 * The number that is wanted is looked for directly, as whole groups of digits. Nothing has
 * to be guessed about where a number in her text begins or ends, so a year written before
 * it, or a date or a time after it, does not change the answer.
 *
 *  - A US number may be written with or without its country code, and must be grouped the
 *    way US numbers are (415 555 2671, not 2026 415 555).
 *  - A US reading is refused when its digits are joined to an earlier number that began
 *    with a plus sign, unless that earlier number is a complete US one (+1 and ten digits)
 *    that ended at or before the reading, with its plus sign two or more groups back.
 *  - A US reading is refused straight after a link, which may have held a country code.
 *  - A number of any other country must be written with its plus sign.
 *  - Digits that belong to a time, a date, a path or a link (a ":" or a "/" against them,
 *    or anywhere in a link, which is blanked first) or
 *    to a price (a currency sign against them, or one space away with no digit on its far
 *    side, and the other half of a decimal amount) are never part of a phone number.
 *
 * It shows that she wrote these digits. It cannot show whose number it is. Only the ASCII
 * digits 0 to 9 are seen. For a number
 * outside the US, if more digits follow it joined by anything PHONE_GAP allows (a line
 * break included), a longer reading of the number is accepted too. And two numbers joined
 * by a slash are both taken for a date and not read.
 */
export function wroteNumber(text: string, wanted: string): boolean {
  const digits = wanted.replace(/\D/g, "");
  if (digits.length < 7 || digits.length > 15) {
    return false;
  }
  const usa = digits.length === 11 && digits.startsWith("1");
  // "(0)" after a country code is a trunk digit that is not dialled from abroad. It is
  // dropped wherever it stands, with the white space round it.
  const cleaned = withoutLinks(text).replace(/\s*\(0\)\s*/g, " ");
  const groups = [...cleaned.matchAll(/\d+/g)]
    .map((match) => ({
      digits: match[0],
      start: match.index,
      end: match.index + match[0].length,
    }))
    .map((group) => ({
      ...group,
      // Part of a date, a time or a price, so not part of any phone number. A slash or a
      // colon against the digits always counts, whatever is on its far side: it is as
      // likely a path, an address or an order number ("Order:5550100199") as a time.
      other:
        PRICE_BEFORE.test(cleaned.slice(Math.max(0, group.start - 6), group.start)) ||
        PRICE_AFTER.test(cleaned.slice(group.end, group.end + 6)) ||
        MARKS_BEFORE.test(cleaned.charAt(group.start - 1)) ||
        MARKS_AFTER.test(cleaned.charAt(group.end)),
    }));
  // A decimal amount is one amount. The group that a single dot joins to a priced group, on
  // the side away from the currency sign, is part of the same price (4155552671.00$).
  for (let at = 0; at < groups.length; at += 1) {
    const group = groups[at];
    const left = groups[at - 1];
    const right = groups[at + 1];
    if (!group) {
      continue;
    }
    if (
      left &&
      cleaned.slice(left.end, group.start) === "." &&
      PRICE_AFTER.test(cleaned.slice(group.end, group.end + 6))
    ) {
      left.other = true;
    }
    if (
      right &&
      cleaned.slice(group.end, right.start) === "." &&
      PRICE_BEFORE.test(cleaned.slice(Math.max(0, group.start - 6), group.start))
    ) {
      right.other = true;
    }
  }

  for (let first = 0; first < groups.length; first += 1) {
    const start = groups[first];
    if (!start || start.other) {
      continue;
    }
    const plus = hasPlus(cleaned, start.start);
    // Digits that follow another country's code are that country's number, not a US one,
    // whether they read as ten digits or as eleven with a leading 1.
    // The code may stand several groups back (+49 30 415 555 2671), so walk back through the
    // groups this one is joined to. One earlier number does not count: a complete US number
    // (+1 and ten digits) that ended at or before this group. What stands between its end
    // and this group (another number of a contact list, a year) is not its business.
    let afterForeignCode = false;
    let between = "";
    const earlierSizes: number[] = [];
    let leftOfSlash: number | null = null;
    for (let back = first - 1; back >= 0; back -= 1) {
      const earlier = groups[back];
      const later = groups[back + 1];
      if (!earlier || !later || earlier.other) {
        break;
      }
      // For this guard only, a slash also joins: other countries write an area code and the
      // rest that way (+49 30 / 415-555-2671). It never joins the groups of a US number.
      const gap = cleaned.slice(earlier.end, later.start);
      const slash = SLASH_GAP.test(gap);
      if (!slash && !PHONE_GAP.test(gap)) {
        break;
      }
      if (slash && leftOfSlash === null) {
        leftOfSlash = 0;
      }
      if (leftOfSlash !== null) {
        leftOfSlash += earlier.digits.length;
      }
      between = earlier.digits + between;
      earlierSizes.unshift(earlier.digits.length);
      if (hasPlus(cleaned, earlier.start)) {
        // Seven digits or more before the slash are a whole number of their own, and the
        // slash stands between two numbers (+49 30 12345678 / 415 555 2671).
        if (leftOfSlash !== null && leftOfSlash >= 7) {
          break;
        }
        let reach = 0;
        let complete = false;
        for (const size of earlierSizes) {
          reach += size;
          if (reach >= 11) {
            complete = reach === 11;
            break;
          }
        }
        // A plus sign on the group directly before the reading always refuses it, as it
        // always has: +12125550000 5550100199 is one number and something else, and the
        // something else is as likely an address or an order number as a second number.
        afterForeignCode = back === first - 1 || !(between.startsWith("1") && complete);
        break;
      }
    }
    // Digits straight after a link are not read as a US number either: the link may have
    // held the country code (tel://+49 555 010 0199). Go back to the first group of the
    // run this reading belongs to, and see whether only a gap parts it from a link.
    let runStart = first;
    for (let back = first - 1; back >= 0; back -= 1) {
      const earlier = groups[back];
      const later = groups[back + 1];
      if (
        !earlier ||
        !later ||
        earlier.other ||
        !PHONE_GAP.test(cleaned.slice(earlier.end, later.start))
      ) {
        break;
      }
      runStart = back;
    }
    const beforeRun = cleaned.slice(0, groups[runStart]?.start ?? 0);
    const linkAt = beforeRun.lastIndexOf(BLANK);
    const afterLink =
      linkAt !== -1 &&
      (linkAt === beforeRun.length - 1 || PHONE_GAP.test(beforeRun.slice(linkAt + 1)));
    let joined = "";
    const sizes: number[] = [];
    for (let last = first; last < groups.length; last += 1) {
      const group = groups[last];
      const previous = groups[last - 1];
      if (!group || group.other) {
        break;
      }
      if (last > first && !(previous && PHONE_GAP.test(cleaned.slice(previous.end, group.start)))) {
        break;
      }
      joined += group.digits;
      sizes.push(group.digits.length);
      if (joined.length > digits.length) {
        break;
      }
      const layout = sizes.join("-");
      if (usa) {
        if (
          joined === digits &&
          US_LAYOUTS_WITH_CODE.has(layout) &&
          !afterForeignCode &&
          !afterLink
        ) {
          return true;
        }
        if (
          joined === digits.slice(1) &&
          US_LAYOUTS.has(layout) &&
          !afterForeignCode &&
          !afterLink
        ) {
          return true;
        }
      } else if (plus && joined === digits) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Did she name this business herself? Code checks her own recent messages for the name,
 * as whole words, and separately for the exact phone number. The model's word for it is
 * not enough: a model that has read hostile content could otherwise invent her permission.
 *
 * This shows she wrote the name and the number. It cannot show that the number belongs to
 * that business, or that she asked for a call.
 */
export function groundInHerWords(input: {
  trust: Trust;
  herWords: string[];
  name: string;
  phone: string | undefined;
}): { named: boolean; phoneGiven: boolean } {
  if (!mayStartOutsideActions(input.trust)) {
    return { named: false, phoneGiven: false };
  }
  const name = normaliseName(input.name);
  const named =
    name.length >= 3 &&
    input.herWords.some((words) => ` ${normaliseName(words)} `.includes(` ${name} `));
  const wanted = input.phone;
  const phoneGiven =
    wanted !== undefined && input.herWords.some((words) => wroteNumber(words, wanted));
  return { named, phoneGiven };
}

/**
 * What already happened with the same kind of action to the same business.
 *  - in_flight: one is being sent, or a call is under way right now.
 *  - unknown_this_event: one could not be confirmed while handling this same event.
 *  - unknown_recently: one could not be confirmed a short while ago, in an earlier event.
 */
export type Earlier = "none" | "in_flight" | "unknown_this_event" | "unknown_recently";

/** A booking call to a business. */
export function decideCall(input: {
  trust: Trust;
  business: BusinessFacts | undefined;
  shareHealth: boolean;
  earlierCall: Earlier;
}): Decision {
  if (!mayStartOutsideActions(input.trust)) {
    return deny("only her own message can start a call");
  }
  const business = input.business;
  if (!business) {
    return deny("that business is not in her list");
  }
  if (!business.namedByCustomerAt) {
    return deny(
      "she has not named this business in her own messages. Ask her which place she means",
    );
  }
  if (!business.phone) {
    return deny("there is no phone number for this business. Ask her for it");
  }
  if (input.shareHealth && business.kind !== "medical") {
    return deny("her health details go only to a medical office");
  }
  if (input.earlierCall === "in_flight") {
    return deny("a call to this business is already under way");
  }
  if (input.earlierCall === "unknown_this_event") {
    return deny(
      "an earlier call to this business could not be confirmed. It is not tried again. She has been told",
    );
  }
  // Two things need her tap: her health details going to an office for the first time, and
  // calling again when an earlier call may in fact have gone through.
  if (input.earlierCall === "unknown_recently") {
    return {
      decision: "needs_approval",
      reason:
        "an earlier call to this business could not be confirmed, so calling again needs her approval",
    };
  }
  if (input.shareHealth && !business.healthSharingApprovedAt) {
    return {
      decision: "needs_approval",
      reason: "sharing her health details with a new office needs her approval",
    };
  }
  return allow("she named this business and asked for the booking");
}

/** Anything that costs money. */
export function decidePayment(input: {
  trust: Trust;
  business: BusinessFacts | undefined;
  amountCents: number;
  agreements: AgreementFacts[];
  now: Date;
  earlierPayment: Earlier;
}): Decision {
  if (!mayStartOutsideActions(input.trust)) {
    return deny("only her own message can start a payment");
  }
  if (!input.business?.namedByCustomerAt) {
    return deny("she has not named this business in her own messages");
  }
  if (input.earlierPayment === "in_flight") {
    return deny("a payment to this business is already being sent");
  }
  if (input.earlierPayment === "unknown_this_event") {
    return deny(
      "an earlier payment to this business could not be confirmed. It is not tried again. She has been told",
    );
  }
  // Paying again when an earlier payment may have gone through always needs her tap, even
  // inside a standing permission. A standing permission must never pay twice by accident.
  if (input.earlierPayment === "unknown_recently") {
    return {
      decision: "needs_approval",
      reason:
        "an earlier payment to this business could not be confirmed, so paying again needs her approval",
    };
  }
  // Standing permission is narrow: this business, this kind of action, a cap and an end date.
  const covered = input.agreements.some(
    (agreement) =>
      agreement.actionKind === "payment.make" &&
      agreement.revokedAt === null &&
      agreement.expiresAt > input.now &&
      input.amountCents <= agreement.capCents,
  );
  if (covered) {
    return allow("within a standing permission she set on an approval page");
  }
  return { decision: "needs_approval", reason: "anything that costs money needs her approval" };
}

/** How long an offer can be booked after she was shown it, unless its time comes first. */
export const OFFER_LIFE_MS = 24 * 60 * 60_000;

/** What the reader of her words needs to know about one offer she was shown. */
export interface OfferFacts {
  id: string;
  optionNumber: number;
  connectedBusinessId: string;
  businessName: string;
  businessAlsoCalled: string | null;
  staffName: string;
  serviceName: string;
  startsAt: Date;
  /** The business's timezone, the one the text she was shown was written in. */
  timezone: string;
}

/** A whole message that is one of these, once normalised, accepts the one offer she was shown. */
const PLAIN_YES = new Set([
  "yes",
  "yes please",
  "yes thanks",
  "yep",
  "yeah",
  "ok",
  "okay",
  "sure",
  "book it",
  "yes book it",
  "please book it",
  "go ahead",
  "sounds good",
  "perfect",
  "that works",
  "do it",
]);

/**
 * The whole message must be the option reference and nothing else. A number is read in no
 * other place, because a number inside a sentence is as likely a time, a date or a price.
 */
const OPTION_ALONE =
  /^(?:(?:option|number)\s+|#\s?)?([1-9]\d?)(?:\s+(?:please|pls|thanks|thank you))?[.!]*$/i;

/**
 * A message that holds one of these is not read as a yes or by names, whatever else is in
 * it, even when the word is part of a place's own name. A salon called "No Way" or "Maybe"
 * would otherwise turn "no way" and "maybe" into a booking. Such a place can still be
 * picked by its number, or by her tap.
 */
const REFUSING_WORDS = new Set([
  "no",
  "nope",
  "nah",
  "not",
  "never",
  "none",
  "neither",
  "nor",
  "nothing",
  "maybe",
  "perhaps",
  "cancel",
  "stop",
  "wait",
  "dont",
  "don",
  "cant",
  "wont",
  "without",
  "except",
  "instead",
  "unless",
  "if",
  "or",
  "but",
  "either",
  "other",
  "another",
  "else",
  "later",
  "sorry",
  "skip",
  "pass",
  "hold",
  "forget",
  "nevermind",
  "nvm",
  "changed",
  "mind",
  "rather",
  "unsure",
  "idk",
  "hmm",
  // What is left of "can't", "won't", "isn't" and every other n't once the apostrophe is
  // gone, so that none of them can hide inside a name.
  "t",
  "cannot",
]);

/** Stands in the list of her words where she wrote a comma or ended a sentence. No name holds it. */
const BREAK = "|";

/** A question is not a choice. The question marks of other alphabets count too. */
const QUESTION_MARK = /[?\uff1f\u061f\u037e\u00bf]/;

/**
 * The characters a message may hold if it is to be read as a yes or by names: letters,
 * digits, spaces, a little punctuation, the apostrophe phones type, and a colon inside a
 * time. An emoji, a word in another script or ":(" can turn a choice into its opposite, and
 * the word check below would not even see them. A slash is not here: "11/15" is a date,
 * and with the slash dropped it would read as the time 11:15.
 */
const PLAIN_CHARACTERS = /^(?:[A-Za-z0-9 .,!'\u2019-]|(?<=[0-9]):(?=[0-9]))*$/;

/**
 * Where her message is cut before names and times are looked for: at every comma, full
 * stop and exclamation mark, and at a hyphen or an apostrophe unless it joins two letters
 * ("Dana-Lee" and "I'll" are one word each; "Dana - Lee", "11-15" and 'Dana' 'Lee' in
 * quotation marks are two things).
 */
const BREAKS = /[,.!]|(?<![A-Za-z])[-'\u2019]|[-'\u2019](?![A-Za-z])/;

/** The characters a name may hold if it is to be looked for in her words. */
const NAME_CHARACTERS = /^[A-Za-z0-9 '&.,()/+-]*$/;

/**
 * The words that may stand round the names in a message that is nothing but a choice. The
 * list is fixed and very short on purpose: any other word stops the pick, unless it is
 * part of a phrase for that offer's own time. So "not", "maybe", "for", "ok", "do you like"
 * and a stranger's name all stop it. "one" is not here either: "at one" is a time.
 */
const JOINING_WORDS = new Set([
  "at",
  "with",
  "on",
  "the",
  "please",
  "pls",
  "thanks",
  "book",
  "i",
  "ll",
  "take",
  "want",
]);

/** A day or a month in full, and the short forms it is written in. */
const SHORT_FORMS = new Map<string, readonly string[]>([
  ["monday", ["mon"]],
  ["tuesday", ["tue", "tues"]],
  ["wednesday", ["wed"]],
  ["thursday", ["thu", "thur", "thurs"]],
  ["friday", ["fri"]],
  ["saturday", ["sat"]],
  ["sunday", ["sun"]],
  ["january", ["jan"]],
  ["february", ["feb"]],
  ["march", ["mar"]],
  ["april", ["apr"]],
  ["june", ["jun"]],
  ["july", ["jul"]],
  ["august", ["aug"]],
  ["september", ["sep", "sept"]],
  ["october", ["oct"]],
  ["november", ["nov"]],
  ["december", ["dec"]],
]);

/** Words for a day, a month or a time of day. A name that holds one is never matched. */
const CALENDAR_WORDS = new Set([
  "am",
  "pm",
  "noon",
  "midnight",
  "morning",
  "afternoon",
  "evening",
  "night",
  "today",
  "tomorrow",
  "tonight",
  "may",
  ...SHORT_FORMS.keys(),
  ...[...SHORT_FORMS.values()].flat(),
]);

/**
 * Words too ordinary to be a name on their own. A person called "Morning" or a place also
 * called "Thanks" would turn "in the morning" or "ok thanks" into a choice.
 */
const COMMON_WORDS = new Set([
  ...JOINING_WORDS,
  "for",
  "a",
  "an",
  "one",
  // Words that answer "which one" without naming anything. The list cannot be complete:
  // a platform could still call a person by some other ordinary word.
  "either",
  "neither",
  "none",
  "no",
  "not",
  "any",
  "anyone",
  "anybody",
  "whoever",
  "whichever",
  "whenever",
  "later",
  "earlier",
  "sooner",
  "first",
  "second",
  "third",
  "last",
  "next",
  "other",
  "another",
  "same",
  "both",
  "all",
  "early",
  "late",
  ...[...SHORT_FORMS.keys()].filter((name) => name.endsWith("day")).map((name) => `${name}s`),
  ...[...PLAIN_YES].flatMap((phrase) => phrase.split(" ")),
  "am",
  "pm",
  "noon",
  "morning",
  "afternoon",
  "evening",
  "today",
  "tomorrow",
  "tonight",
  "may",
  ...SHORT_FORMS.keys(),
  ...[...SHORT_FORMS.values()].flat(),
]);

/**
 * A name as the words to look for in her message, or nothing when it cannot be used: it
 * holds an accent or another script (her typing of it cannot be matched safely), it is one
 * character or has no letter (it would match a stray "a" or a time), one of its words holds
 * a digit (a person called "11am" or "14th" would be taken for a time or a date), or it is
 * made only of common words. An offer whose name cannot be used can still be picked by
 * number or by tap.
 */
function wordsToLookFor(name: string | null): string[] | undefined {
  if (name === null || !NAME_CHARACTERS.test(name)) {
    return undefined;
  }
  const normalised = normaliseName(name);
  if (normalised.length < 2 || !/[a-z]/.test(normalised)) {
    return undefined;
  }
  const words = normalised.split(" ");
  if (words.some((word) => /[0-9]/.test(word))) {
    return undefined;
  }
  // "Dana May" would swallow the month out of "Dana, May 14th".
  if (words.some((word) => CALENDAR_WORDS.has(word))) {
    return undefined;
  }
  return words.some((word) => !COMMON_WORDS.has(word)) ? words : undefined;
}

/** The words of a stored name or label, lower-case, with nothing empty among them. */
function wordsIn(text: string): string[] {
  return normaliseName(text)
    .split(" ")
    .filter((word) => word !== "");
}

/**
 * The ways a stored name may be written in plain letters: as it is, and with wide forms
 * and accents folded away ("Luna S\u00fcn" as "luna sun"). Used only to stop a pick, never to
 * make one: a name she would type without its accent must still be able to say "she may
 * have meant me".
 */
function waysToWrite(text: string): string[][] {
  const folded = text.normalize("NFKD").replace(/\p{M}/gu, "");
  const ways = [wordsIn(text), wordsIn(folded)].filter((words) => words.length > 0);
  return ways.filter((words, i) => ways.findIndex((w) => w.join(" ") === words.join(" ")) === i);
}

/** Where a name's words stand in her message, next to each other and in order. */
function runsOf(tokens: readonly string[], words: readonly string[]): number[] {
  const starts: number[] = [];
  for (let at = 0; at + words.length <= tokens.length; at += 1) {
    if (words.every((word, i) => tokens[at + i] === word)) {
      starts.push(at);
    }
  }
  return starts;
}

/**
 * Takes for this name or phrase every run of its words that nothing else has taken yet,
 * and says whether there was one. A word belongs to one name only.
 */
function claim(
  tokens: readonly string[],
  used: boolean[],
  words: readonly string[],
  /** When given, the run counts only where this word stands directly before it. */
  after?: string,
  /**
   * For a time: the run does not count where a number stands right before or right after
   * it. "11:11 am" is not the 11:00, though "11 am" is in it.
   */
  apartFromNumbers = false,
): boolean {
  let found = false;
  for (const at of runsOf(tokens, words)) {
    if (after !== undefined && tokens[at - 1] !== after) {
      continue;
    }
    if (apartFromNumbers) {
      // The nearest word on each side, looking past any comma or full stop: "11.11 am"
      // is cut at the stop, and is still not the 11:00.
      let before = at - 1;
      while (tokens[before] === BREAK) {
        before -= 1;
      }
      let behind = at + words.length;
      while (tokens[behind] === BREAK) {
        behind += 1;
      }
      if (/^[0-9]/.test(tokens[before] ?? "") || /^[0-9]/.test(tokens[behind] ?? "")) {
        continue;
      }
    }
    if (words.every((_, i) => !used[at + i])) {
      for (let i = 0; i < words.length; i += 1) {
        used[at + i] = true;
      }
      found = true;
    }
  }
  return found;
}

/** Longer names are looked for first, so "Dana Lee" is not taken for "Dana". */
function longerFirst(a: readonly string[], b: readonly string[]): number {
  const one = a.join(" ");
  const other = b.join(" ");
  return b.length - a.length || other.length - one.length || (one < other ? -1 : 1);
}

/** "14th", "21st", "22nd", "23rd", with 11th, 12th and 13th as the exceptions. */
function ordinal(day: string): string {
  const n = Number(day);
  const teens = n % 100 >= 11 && n % 100 <= 13;
  const ending = teens ? "th" : (["th", "st", "nd", "rd"][n % 10] ?? "th");
  return `${day}${ending}`;
}

/**
 * The ways she may write this offer's own time, each as a run of words. Code writes them
 * out from the stored start time, with the same pieces the text she was shown was built
 * from, and her words are only compared with them. Nothing is read out of her message: a
 * digit of hers counts only as part of one of these phrases, so "at 3pm" or "on the 15th"
 * does not pick an offer on the 14th at 11.
 *
 * A time written without am or pm counts only straight after "at". "Luna on the 11" or
 * "Luna 11/15" is a date, not the 11:00 or the 11:15.
 */
interface TimePhrase {
  words: string[];
  after?: "at";
}

function timePhrases(offer: OfferFacts): TimePhrase[] {
  let when: ReturnType<typeof whenParts>;
  try {
    when = whenParts(offer.startsAt, offer.timezone);
  } catch {
    // A start time that cannot be read has no words.
    return [];
  }
  // With an unreadable timezone the text showed her UTC, which is not a time she would echo.
  if (when.utc) {
    return [];
  }
  const weekday = when.weekday.toLowerCase();
  const month = when.month.toLowerCase();
  const period = when.period.toLowerCase();
  const { day, hour, minute } = when;
  const pieces = [weekday, month, period, day, hour, minute];
  if (!pieces.every((piece) => /^[a-z0-9]+$/.test(piece))) {
    return [];
  }
  const shortAndFull = (short: string): string[] => {
    const full = [...SHORT_FORMS].find(([, shorts]) => shorts.includes(short))?.[0];
    return full === undefined ? [short] : [short, full];
  };
  const days = shortAndFull(weekday);
  const months = shortAndFull(month);
  // A bare "14" is not a date and, with minutes, a bare "2" is not a time.
  const bare = minute === "00" ? [[hour], [hour, "00"]] : [[hour, minute]];
  const withPeriod =
    minute === "00"
      ? [[hour, period], [`${hour}${period}`], [hour, "00", period], [hour, `00${period}`]]
      : [
          [hour, minute, period],
          [hour, `${minute}${period}`],
        ];
  return [
    ...days.map((name) => ({ words: [name] })),
    ...months.flatMap((name) => [{ words: [name, day] }, { words: [name, ordinal(day)] }]),
    { words: [ordinal(day)] },
    ...withPeriod.map((words) => ({ words })),
    ...bare.map((words) => ({ words, after: "at" as const })),
  ];
}

/**
 * Which offer this one message of hers picks, if it plainly picks one. `offers` are all the
 * offers the options text showed.
 *
 * This is a deliberately small reader. When it picks nothing she is sent a link to tap, so
 * a miss costs her a tap. Picking an offer she did not choose is the failure to avoid, so
 * a message picks only when it is nothing but a choice: the option's number alone, a plain
 * yes to the one offer shown, or that offer's names with nothing round them but a few
 * joining words and that offer's own time.
 */
export function readHerPick(herAnswer: string, offers: readonly OfferFacts[]): string | undefined {
  if (offers.length === 0 || QUESTION_MARK.test(herAnswer)) {
    return undefined;
  }
  // An id that two offers share could not say which of them she picked.
  if (new Set(offers.map((offer) => offer.id)).size !== offers.length) {
    return undefined;
  }

  const option = OPTION_ALONE.exec(herAnswer.trim());
  if (option) {
    // A message that is an option reference is read as that and nothing else: no other rule
    // gets a try at it. If a place is itself called "Number 3" or "7" she may mean the place,
    // so then no option reference picks anything.
    // Compatibility forms are folded first, so a place whose name is a full-width "2"
    // counts as a place called 2.
    const looksLikeAnOption = (name: string | null) => {
      const folded = (name ?? "").normalize("NFKD").replace(/\p{M}/gu, "");
      return OPTION_ALONE.test(folded.trim()) || OPTION_ALONE.test(normaliseName(folded));
    };
    if (
      offers.some(
        (offer) =>
          looksLikeAnOption(offer.businessName) || looksLikeAnOption(offer.businessAlsoCalled),
      )
    ) {
      return undefined;
    }
    const wanted = Number(option[1]);
    const numbered = offers.filter((offer) => offer.optionNumber === wanted);
    return numbered.length === 1 ? numbered[0]?.id : undefined;
  }

  if (!PLAIN_CHARACTERS.test(herAnswer)) {
    return undefined;
  }
  const plain = normaliseName(herAnswer);
  if (plain.split(" ").some((word) => REFUSING_WORDS.has(word))) {
    return undefined;
  }

  if (PLAIN_YES.has(plain)) {
    // "yes" says which offer only when there was one to say yes to. With more it picks
    // nothing, even if a business happens to be called "Perfect".
    return offers.length === 1 ? offers[0]?.id : undefined;
  }

  const namesByBusiness = new Map<string, string[][]>();
  // Every name a business has on file, as words, whether or not it can be used to pick.
  // A name that cannot authorise a pick must still be able to stop one: with a "Luna Sun"
  // on the list, her "Luna Sun" names that place, and is not Luna on a Sunday.
  const everyNameByBusiness = new Map<string, string[][]>();
  const otherWords = new Set<string>();
  const staff = new Map<string, string[]>();
  // One business has one name and one short name. If two offers of one business disagree,
  // the list is not what it should be, and nothing in it is picked by names.
  const calledBy = new Map<string, string>();
  for (const offer of offers) {
    const called = `${offer.businessName}\n${offer.businessAlsoCalled ?? ""}`;
    if ((calledBy.get(offer.connectedBusinessId) ?? called) !== called) {
      return undefined;
    }
    calledBy.set(offer.connectedBusinessId, called);
  }
  for (const offer of offers) {
    const names = namesByBusiness.get(offer.connectedBusinessId) ?? [];
    const full = wordsToLookFor(offer.businessName);
    if (full) {
      names.push(full);
    }
    // A short name is one word ("NJN"), or a shortening made of the full name's own
    // words ("Luna" for "Luna Salon"). A short name that is some other phrase, such as
    // "I changed my mind", is not one, whoever put it on file.
    const short = wordsToLookFor(offer.businessAlsoCalled);
    const fullWords = new Set(normaliseName(offer.businessName).split(" "));
    if (short && (short.length === 1 || short.every((word) => fullWords.has(word)))) {
      names.push(short);
    }
    namesByBusiness.set(offer.connectedBusinessId, names);
    everyNameByBusiness.set(
      offer.connectedBusinessId,
      [offer.businessName, offer.businessAlsoCalled ?? ""].flatMap((name) => waysToWrite(name)),
    );
    for (const text of [offer.businessName, offer.businessAlsoCalled ?? "", offer.serviceName]) {
      for (const word of waysToWrite(text).flat()) {
        otherWords.add(word);
      }
    }
    // People are looked for across every offer, not only one business's, so that a person
    // she names who works somewhere else stops the pick.
    const words = wordsToLookFor(offer.staffName);
    if (words) {
      staff.set(words.join(" "), words);
    }
  }
  // A person whose name holds a word of a place's name or of a service ("Luna" at another
  // salon, a stylist called "Gel"): her word for one cannot be told from her word for the
  // other, so nothing is picked by names in this batch.
  // Every person's name counts here, including one that is never matched: "Luna Sun"
  // the stylist is still what her "Luna Sun" may mean.
  if (
    offers.some((offer) =>
      waysToWrite(offer.staffName)
        .flat()
        .some((word) => otherWords.has(word)),
    )
  ) {
    return undefined;
  }
  // The same goes for two people who share a word of their names: "Dana" and "Dana Sun",
  // "Dana" and "Dana Please", "Dana K" and "Dana M". Every name counts here, including
  // the ones that are never matched, because "Dana Sun" is still what she may have
  // written. Which Dana she means is then for a number or a tap to say.
  // A name is read here in every way it may be written, so "Dana" and a "Dana Sun" stored
  // with an accent or in wide letters share the word "dana" as surely as plain ones do.
  const wordsOfPeople = new Map<string, string>();
  for (const offer of offers) {
    for (const word of waysToWrite(offer.staffName).flat()) {
      if ((wordsOfPeople.get(word) ?? offer.staffName) !== offer.staffName) {
        return undefined;
      }
      wordsOfPeople.set(word, offer.staffName);
    }
  }

  // The words of her message, with a mark wherever she put a comma or ended a sentence.
  // A name or a time is looked for as words standing next to each other, so it cannot be
  // put together across such a mark: "Dana, Lee" names two people, not Dana Lee.
  const tokens = herAnswer.split(BREAKS).flatMap((part, i) => [
    ...(i > 0 ? [BREAK] : []),
    ...normaliseName(part)
      .split(" ")
      .filter((token) => token !== ""),
  ]);

  // A person's name alone is not enough, and nor are two businesses. Which businesses
  // she named is asked of every name on file. Whether the one she named may be picked is
  // asked of its usable names only.
  // For this question her commas and full stops are ignored: a place called "Luna, Sun"
  // is named by "Luna, Sun", though no name is ever matched across a comma for a pick.
  const unbroken = tokens.filter((token) => token !== BREAK);
  const named = [...everyNameByBusiness].filter(([, every]) =>
    every.some((words) => runsOf(unbroken, words).length > 0),
  );
  const business = named.length === 1 ? named[0]?.[0] : undefined;
  const names = business === undefined ? [] : (namesByBusiness.get(business) ?? []);
  if (business === undefined || !names.some((words) => runsOf(tokens, words).length > 0)) {
    return undefined;
  }

  const used = tokens.map(() => false);
  for (const words of [...names].sort(longerFirst)) {
    claim(tokens, used, words);
  }
  const people: string[] = [];
  for (const [person, words] of [...staff].sort((a, b) => longerFirst(a[1], b[1]))) {
    if (claim(tokens, used, words)) {
      people.push(person);
    }
  }
  if (people.length > 1) {
    return undefined;
  }

  let candidates = offers.filter((offer) => offer.connectedBusinessId === business);
  const [person] = people;
  if (person !== undefined) {
    candidates = candidates.filter(
      (offer) => wordsToLookFor(offer.staffName)?.join(" ") === person,
    );
  }
  const candidate = candidates.length === 1 ? candidates[0] : undefined;
  if (!candidate) {
    return undefined;
  }
  // Another person on the list whom her words name, in any way that name may be written,
  // stops the pick, even if that name can never be matched for a pick itself: with a
  // stylist elsewhere called "Sat" with an accent, "Luna Sat" may be about that person.
  if (
    offers.some(
      (offer) =>
        offer.staffName !== candidate.staffName &&
        waysToWrite(offer.staffName).some((words) => runsOf(unbroken, words).length > 0),
    )
  ) {
    return undefined;
  }

  // Whatever is left may be this offer's own time, written as code would write it, and a
  // few joining words. One other word or number, and it is not plainly a choice of it:
  // "not Luna", "Luna with Zoe", "Luna at 3pm".
  for (const phrase of timePhrases(candidate).sort((a, b) => longerFirst(a.words, b.words))) {
    claim(tokens, used, phrase.words, phrase.after, true);
  }
  // Three joining words can also be things: "the book on Luna", "the take on Luna".
  // "book" joins only as the first word, "take" only in "I'll take" and "want" only in
  // "I want".
  const joins = (token: string, i: number): boolean => {
    if (!JOINING_WORDS.has(token)) {
      return false;
    }
    if (token === "book") {
      return i === 0;
    }
    if (token === "take") {
      return tokens[i - 1] === "ll" && tokens[i - 2] === "i";
    }
    if (token === "want") {
      return tokens[i - 1] === "i";
    }
    return true;
  };
  const plainChoice = tokens.every((token, i) => used[i] || token === BREAK || joins(token, i));
  return plainChoice ? candidate.id : undefined;
}

export type EarlierBooking = Earlier | "already_booked";

export interface BookingFacts extends OfferFacts {
  depositCents: number;
  cancellationFeeCents: number;
  expiresAt: Date;
  retiredAt: Date | null;
  /** Where the options text sits in the stored order of messages. Null until it is recorded as sent. */
  shownSeq: number | null;
  /** When the options text was recorded as sent. */
  shownAt: Date | null;
}

/** A booking made straight into a business's calendar, from an offer she was shown. */
export function decideBooking(input: {
  trust: Trust;
  /** The offer the model named, if it is one of hers. */
  offer: BookingFacts | undefined;
  /** Every offer the same options text showed, the named one included. */
  shownWith: readonly OfferFacts[];
  /** What became of the options text. */
  textStatus: import("../db/schema.js").ActionStatus | undefined;
  /** Where the message that started this run sits in the stored order of messages. */
  herMessageSeq: number | undefined;
  /** When that message arrived, which can be well before the run that handles it. */
  herMessageAt: Date | undefined;
  /** The message that started this run, as stored, when it came after the options text. Only this message can pick an offer. */
  herAnswer: string | undefined;
  herName: string | undefined;
  herPhone: string | undefined;
  now: Date;
  earlier: EarlierBooking;
  /** The provider took the options text and later reported that it did not reach her. */
  textUndelivered: boolean;
  /** She has sent another message since the one that started this run. */
  sheWroteLater: boolean;
  /** Another time from the same list is being booked, is booked, or may be. */
  listTaken: boolean;
}): Decision {
  if (!mayStartOutsideActions(input.trust)) {
    return deny("only her own message can start a booking");
  }
  const offer = input.offer;
  if (!offer || typeof offer.id !== "string" || offer.id === "") {
    return deny("that offer is not one of hers. Look for open times again");
  }
  // Every comparison below is written so that a value that cannot be read (a missing
  // number, an invalid date, a state this code does not know) refuses the booking. A
  // comparison with such a value is false, and "false" must never mean "go ahead".
  const place = (value: unknown): value is number =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  const instant = (value: unknown): number =>
    value instanceof Date ? value.getTime() : Number.NaN;
  if (offer.retiredAt) {
    return deny(
      "those times were replaced by a newer list or are no longer on offer. Look for open times again",
    );
  }
  // She can only have picked from a text that reached her.
  if (input.textStatus !== "sent" || !place(offer.shownSeq)) {
    return deny(
      "the text that showed her these times is not recorded as sent, so she may not have seen them. Look for open times again",
    );
  }
  // The stored end of its life is not taken on trust: an offer never outlasts its own
  // start, or the day after it was shown.
  const ends = Math.min(
    instant(offer.expiresAt),
    instant(offer.startsAt),
    instant(offer.shownAt) + OFFER_LIFE_MS,
  );
  if (!(instant(input.now) < ends)) {
    return deny("that offer has expired. Look for open times again");
  }
  // A message from before the options text cannot be an answer to it. Both orders are
  // checked: a message is stored when its run starts, so one that arrived while the text
  // was still going out is stored after it, and only its time of arrival shows the truth.
  if (
    !place(input.herMessageSeq) ||
    !(input.herMessageSeq > offer.shownSeq) ||
    // Strictly after. A message that arrived in the same instant the text was sent
    // cannot be an answer to it. And not from the future.
    !(instant(input.herMessageAt) > instant(offer.shownAt)) ||
    !(instant(input.herMessageAt) <= instant(input.now))
  ) {
    return deny("she has not answered since these times were shown. Wait for her reply");
  }
  if (!place(offer.depositCents) || !place(offer.cancellationFeeCents)) {
    return deny("what this time costs could not be read, so it is not booked");
  }
  if (offer.depositCents > 0) {
    return deny(
      "this time needs a deposit, and Tirwen cannot pay one yet. She can book it with the business herself, or pick another time",
    );
  }
  // A name is something with a letter in it. A space that cannot be seen is not a name.
  if (
    typeof input.herName !== "string" ||
    !/\p{L}/u.test(input.herName.replace(/\p{Default_Ignorable_Code_Point}/gu, ""))
  ) {
    return deny(
      "her name is not known, and the business needs it. Ask her name, save it with update_card under the field name, then book",
    );
  }
  if (typeof input.herPhone !== "string" || !/^\+[1-9]\d{6,14}$/.test(input.herPhone)) {
    return deny("she has no verified phone number to give the business");
  }
  // A pick does not outlive a later message of hers. A queue can run her messages out of
  // order, and "1" must not book after "no, do not book anything" has already arrived.
  if (input.sheWroteLater !== false) {
    return deny(
      "she has sent a newer message since this one, so this one can no longer pick a time. Her newest message decides",
    );
  }
  if (input.earlier === "already_booked") {
    return deny("she already has this time booked");
  }
  if (input.earlier === "in_flight") {
    return deny("a booking at this business is already going through");
  }
  if (input.earlier === "unknown_this_event") {
    return deny(
      "an earlier booking at this business could not be confirmed. It is not tried again. She has been told",
    );
  }
  // The times on one list are alternatives. While one of them is being booked, or is
  // booked, or may be, the others are not booked too. This stands before the tap that
  // an unconfirmed booking allows, so that no page is offered that could not be used.
  if (input.listTaken !== false) {
    return deny(
      "a time from that list is being booked, has been, or may have been. Look for open times again if she wants another",
    );
  }
  if (input.earlier === "unknown_recently") {
    return {
      decision: "needs_approval",
      reason:
        "an earlier booking at this business could not be confirmed, so booking again needs her approval",
    };
  }
  if (input.earlier !== "none") {
    return deny("what happened before at this business could not be read, so nothing is booked");
  }
  if (offer.cancellationFeeCents > 0) {
    return {
      decision: "needs_approval",
      reason: "this time has a cancellation fee, so it needs her approval",
    };
  }
  // A text the provider says it could not deliver may never have shown her these times.
  // Her words cannot pick from a list she may not have seen. A page that names the time can.
  if (input.textUndelivered !== false) {
    return {
      decision: "needs_approval",
      reason:
        "the text that showed her these times was reported as not delivered, so booking one needs her approval",
    };
  }
  // The offer must be on the list her answer is read against, once, and as the same time
  // at the same place with the same person. An id alone could match some other record.
  const listed = input.shownWith.filter((candidate) => candidate.id === offer.id);
  const [same] = listed;
  if (
    listed.length !== 1 ||
    same === undefined ||
    same.optionNumber !== offer.optionNumber ||
    same.connectedBusinessId !== offer.connectedBusinessId ||
    same.businessName !== offer.businessName ||
    same.businessAlsoCalled !== offer.businessAlsoCalled ||
    same.staffName !== offer.staffName ||
    same.serviceName !== offer.serviceName ||
    same.timezone !== offer.timezone ||
    instant(same.startsAt) !== instant(offer.startsAt)
  ) {
    return {
      decision: "needs_approval",
      reason: "this offer is not on the list she was answering, so it needs her approval",
    };
  }
  // Code's own reading of her words and the model's choice must be the same offer.
  const pick =
    typeof input.herAnswer === "string" ? readHerPick(input.herAnswer, input.shownWith) : undefined;
  if (pick === undefined || pick !== offer.id) {
    return {
      decision: "needs_approval",
      reason: "her own words do not single out this offer, so it needs her approval",
    };
  }
  return allow("she picked this offer in her own words");
}

/** What policy needs to know about one booked appointment before it is cancelled or moved. */
export interface AppointmentFacts {
  id: string;
  status: string;
  startsAt: Date;
  /** Whether the platform's own reference for the booking is on record. Without it nothing can be cancelled. */
  hasProviderRef: boolean;
  cancellationFeeCents: number;
}

/** What happened before with cancellations of the same appointment. */
export type EarlierCancel = "none" | "in_flight" | "unknown";

/**
 * Whether a booking stands: it is booked, its time is still ahead, and the platform's
 * reference for it is on record. Written so that a value that cannot be read says no.
 */
export function bookingStands(appointment: AppointmentFacts | undefined, now: Date): boolean {
  if (appointment?.status !== "booked" || appointment.hasProviderRef !== true) {
    return false;
  }
  const starts = appointment.startsAt instanceof Date ? appointment.startsAt.getTime() : Number.NaN;
  const at = now instanceof Date ? now.getTime() : Number.NaN;
  return starts > at;
}

const readableFee = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** The cancellation of one direct booking, asked for by the model with an appointment id. */
export function decideCancel(input: {
  trust: Trust;
  /** The appointment the model named, if it is one of hers. */
  appointment: AppointmentFacts | undefined;
  now: Date;
  /** Other cancellations of the same appointment. */
  earlier: EarlierCancel;
  /** The message that started this run, as stored. Only this message can name the booking. */
  herMessage: string | undefined;
  /** The direct bookings on her list that stand. */
  bookings: readonly CancellableBooking[];
  /** The names of every other thing on her list, one string each. */
  others: readonly string[];
  /** She has sent another message since the one that started this run. */
  sheWroteLater: boolean;
}): Decision {
  if (!mayStartOutsideActions(input.trust)) {
    return deny("only her own message can start a cancellation");
  }
  const appointment = input.appointment;
  if (!appointment || typeof appointment.id !== "string" || appointment.id === "") {
    return deny("that booking is not one of hers");
  }
  if (appointment.status !== "booked") {
    if (appointment.status === "cancelled") {
      return deny("that booking is already cancelled");
    }
    if (appointment.status === "cancel_unknown") {
      return deny(
        "an earlier cancellation of that booking could not be confirmed. It is not tried again. She has been told to check with the business",
      );
    }
    return deny("that is not a confirmed booking, so there is nothing to cancel");
  }
  const starts = appointment.startsAt instanceof Date ? appointment.startsAt.getTime() : Number.NaN;
  const at = input.now instanceof Date ? input.now.getTime() : Number.NaN;
  if (!(starts > at)) {
    return deny("that booking's time has already passed");
  }
  if (appointment.hasProviderRef !== true) {
    return deny(
      "the business's reference for that booking is not on record, so Tirwen cannot cancel it. She can cancel it with the business",
    );
  }
  if (input.earlier === "in_flight") {
    return deny("a cancellation of that booking is already going through");
  }
  if (input.earlier === "unknown") {
    return deny(
      "an earlier cancellation of that booking could not be confirmed. It is not tried again. She has been told",
    );
  }
  if (input.earlier !== "none") {
    return deny("what happened before with that booking could not be read, so it is not cancelled");
  }
  // A cancellation does not outlive a later message of hers, as a pick does not.
  if (input.sheWroteLater !== false) {
    return deny(
      "she has sent a newer message since this one, so this one can no longer cancel anything. Her newest message decides",
    );
  }
  if (!readableFee(appointment.cancellationFeeCents)) {
    return deny("what cancelling would cost could not be read, so it is not cancelled");
  }
  // Code does not know a business's cut-off for cancelling late, so a fee is always hers to weigh.
  if (appointment.cancellationFeeCents > 0) {
    return {
      decision: "needs_approval",
      reason: "cancelling may carry a fee, so it needs her approval",
    };
  }
  // Code's own reading of her words and the model's choice must be the same booking.
  const named = readHerCancel(input.herMessage, input.bookings, input.others);
  if (named === undefined || named !== appointment.id) {
    return {
      decision: "needs_approval",
      reason: "her own words do not single out this booking, so it needs her approval",
    };
  }
  return allow("she asked in her own words to cancel this booking");
}

/**
 * A move: the booking of a new time picked from a list that was written for moving one of
 * her bookings. Everything asked of a booking is asked of the new time first. On top of
 * it the old booking must still stand, and a fee on it is hers to approve.
 */
export function decideMove(input: {
  /** What decideBooking said about the new time. */
  booking: Decision;
  /** The booking being moved, if it is one of hers. */
  old: AppointmentFacts | undefined;
  now: Date;
  /** Cancellations of the booking being moved. */
  earlierCancel: EarlierCancel;
}): Decision {
  const booking = input.booking;
  if (booking.decision === "deny") {
    return booking;
  }
  if (!bookingStands(input.old, input.now) || input.old === undefined) {
    return deny(
      "the booking that was to be moved no longer stands. Look for open times again, without moving",
    );
  }
  if (input.earlierCancel !== "none") {
    return deny(
      "a cancellation of the booking that was to be moved is going through or could not be confirmed, so it is not moved",
    );
  }
  if (!readableFee(input.old.cancellationFeeCents)) {
    return deny(
      "what cancelling the present booking would cost could not be read, so it is not moved",
    );
  }
  if (input.old.cancellationFeeCents > 0) {
    return {
      decision: "needs_approval",
      reason: "the booking being moved has a cancellation fee, so the move needs her approval",
    };
  }
  if (booking.decision !== "allow" && booking.decision !== "needs_approval") {
    return deny("the decision about the new time could not be read, so nothing is moved");
  }
  return booking;
}

/**
 * The grant for the release half of a move. The move itself was allowed as a booking, by
 * her words or her tap. The release of the old time follows from it and is never asked for
 * by the model: code records it in the step that records the new booking.
 */
export function allowReleaseForMove(bookingActionId: string): Grant {
  return grant(`the release half of the move she approved with booking ${bookingActionId}`);
}

/** How long a list of places can be picked from after she was shown it. */
export const PLACE_LIFE_MS = 24 * 60 * 60_000;

/** What the reader of her words needs to know about one place she was shown. */
export interface PlaceWords {
  id: string;
  optionNumber: number;
  /** The place's name as the list showed it. A provider's word, cleaned before it was stored. */
  name: string;
}

/**
 * Which place this one message of hers picks, if it plainly picks one. `places` are all the
 * places the list showed.
 *
 * It is the reader of her pick of an open time, asked about places: each place stands as a
 * business of its own with no person, no service and no time. So a place is picked by its
 * option number alone, by a plain yes when the list held one place, or by its name with
 * nothing round it but the reader's few joining words, when one place on the list has that
 * name. Nothing of a time, an address or a phone number is read: a time that cannot be
 * read has no words in that reader, and a place is given such a time on purpose.
 */
export function readHerPlacePick(
  herAnswer: string,
  places: readonly PlaceWords[],
): string | undefined {
  const noTime = new Date(Number.NaN);
  return readHerPick(
    herAnswer,
    places.map((place) => ({
      id: place.id,
      optionNumber: place.optionNumber,
      connectedBusinessId: place.id,
      businessName: place.name,
      businessAlsoCalled: null,
      staffName: "",
      serviceName: "",
      startsAt: noTime,
      timezone: "UTC",
    })),
  );
}

export interface PlaceFacts extends PlaceWords {
  address: string;
  /** In the form +12015550199. Null when the listing held no usable number. */
  phone: string | null;
  expiresAt: Date;
  retiredAt: Date | null;
  /** Where the list's text sits in the stored order of messages. Null until it is recorded as sent. */
  shownSeq: number | null;
  /** When the list's text was recorded as sent. */
  shownAt: Date | null;
}

/** A call to a business that a search found, from a place she was shown. */
export function decidePlaceCall(input: {
  trust: Trust;
  /** The place the model named, if it is one of hers. */
  place: PlaceFacts | undefined;
  /** Every place the same list showed, the named one included. */
  shownWith: readonly PlaceFacts[];
  /** What became of the list's text. */
  textStatus: import("../db/schema.js").ActionStatus | undefined;
  /** The provider took the list's text and later reported that it did not reach her. */
  textUndelivered: boolean;
  /** Another list, of places or of open times, was written after this one. */
  newerList: boolean;
  /** Where the message that started this run sits in the stored order of messages. */
  herMessageSeq: number | undefined;
  /** When that message arrived, which can be well before the run that handles it. */
  herMessageAt: Date | undefined;
  /** The message that started this run, as stored, when it came after the list. Only this message can pick a place. */
  herAnswer: string | undefined;
  herPhone: string | undefined;
  now: Date;
  earlierCall: Earlier;
  /** She has sent another message since the one that started this run. */
  sheWroteLater: boolean;
}): Decision {
  if (!mayStartOutsideActions(input.trust)) {
    return deny("only her own message can start a call");
  }
  const place = input.place;
  if (!place || typeof place.id !== "string" || place.id === "") {
    return deny("that place is not one of hers. Search again");
  }
  // As in decideBooking: a value that cannot be read refuses the call. A comparison with
  // such a value is false, and "false" must never mean "go ahead".
  const position = (value: unknown): value is number =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  const instant = (value: unknown): number =>
    value instanceof Date ? value.getTime() : Number.NaN;
  if (place.retiredAt) {
    return deny(
      "that place was picked already or a newer list replaced it. Search again if she wants it",
    );
  }
  // She can only have picked from a text that reached her.
  if (input.textStatus !== "sent" || !position(place.shownSeq)) {
    return deny(
      "the text that showed her these places is not recorded as sent, so she may not have seen them. Search again",
    );
  }
  // The stored end of its life is not taken on trust: a place never outlasts the day
  // after it was shown.
  const ends = Math.min(instant(place.expiresAt), instant(place.shownAt) + PLACE_LIFE_MS);
  if (!(instant(input.now) < ends)) {
    return deny("that list of places has run out. Search again");
  }
  // One US number in one form, and never her own.
  if (typeof place.phone !== "string" || !/^\+1[2-9]\d{9}$/.test(place.phone)) {
    return deny("no phone number is on file for that place, so it cannot be called");
  }
  if (place.phone === input.herPhone) {
    return deny("that is her own number, so it is not called");
  }
  // A message from before the list cannot be an answer to it. Both orders are checked,
  // for the reason given in decideBooking.
  if (
    !position(input.herMessageSeq) ||
    !(input.herMessageSeq > place.shownSeq) ||
    !(instant(input.herMessageAt) > instant(place.shownAt)) ||
    !(instant(input.herMessageAt) <= instant(input.now))
  ) {
    return deny("she has not answered since these places were shown. Wait for her reply");
  }
  // A pick does not outlive a later message of hers.
  if (input.sheWroteLater !== false) {
    return deny(
      "she has sent a newer message since this one, so this one can no longer pick a place. Her newest message decides",
    );
  }
  if (input.earlierCall === "in_flight") {
    return deny("a call to this place is already under way");
  }
  if (input.earlierCall === "unknown_this_event") {
    return deny(
      "an earlier call to this place could not be confirmed. It is not tried again. She has been told",
    );
  }
  if (input.earlierCall === "unknown_recently") {
    return {
      decision: "needs_approval",
      reason:
        "an earlier call to this place could not be confirmed, so calling again needs her approval",
    };
  }
  if (input.earlierCall !== "none") {
    return deny("what happened before at this place could not be read, so nothing is called");
  }
  // A text the provider says it could not deliver may never have shown her these places.
  if (input.textUndelivered !== false) {
    return {
      decision: "needs_approval",
      reason:
        "the text that showed her these places was reported as not delivered, so calling one needs her approval",
    };
  }
  // With a newer list written since, her words may be about that list and not this one.
  if (input.newerList !== false) {
    return {
      decision: "needs_approval",
      reason: "a newer list was written after this one, so calling this place needs her approval",
    };
  }
  // The place must be on the list her answer is read against, once, and as the same place
  // with the same number. An id alone could match some other record.
  const listed = input.shownWith.filter((candidate) => candidate.id === place.id);
  const [same] = listed;
  if (
    listed.length !== 1 ||
    same === undefined ||
    same.optionNumber !== place.optionNumber ||
    same.name !== place.name ||
    same.address !== place.address ||
    same.phone !== place.phone
  ) {
    return {
      decision: "needs_approval",
      reason: "this place is not on the list she was answering, so it needs her approval",
    };
  }
  // Code's own reading of her words and the model's choice must be the same place.
  const pick =
    typeof input.herAnswer === "string"
      ? readHerPlacePick(input.herAnswer, input.shownWith)
      : undefined;
  if (pick === undefined || pick !== place.id) {
    return {
      decision: "needs_approval",
      reason: "her own words do not single out this place, so it needs her approval",
    };
  }
  return allow("she picked this place from a list code showed her");
}

/** What code counted, under her lock, before a request for pictures is recorded. */
export interface PictureRequestFacts {
  trust: Trust;
  /** How many pictures this request asks for. */
  asked: number;
  /** The limits, from the settings. */
  perRequestMax: number;
  perDayMax: number;
  perMonthMax: number;
  /** Pictures already planned for her in the last 24 hours and the last 30 days. */
  plannedLastDay: number;
  plannedLastMonth: number;
  /** True while an earlier request of hers has not settled. */
  earlierUnsettled: boolean;
}

/**
 * A request to make pictures for her. This is the only place a grant for a picture.make
 * action is made. Her message is the request: no tap is asked. The limits are counted in
 * pictures planned, so one whose outcome nobody knows counts as made.
 */
export function decidePictures(input: PictureRequestFacts): Decision {
  if (!mayStartOutsideActions(input.trust)) {
    return deny("only her own message can ask for pictures to be made");
  }
  if (!Number.isSafeInteger(input.asked) || input.asked < 1) {
    return deny("no picture was asked for");
  }
  if (input.asked > input.perRequestMax) {
    return deny(
      `at most ${input.perRequestMax} pictures can be made in one request. Nothing was made. Ask for fewer`,
    );
  }
  if (input.earlierUnsettled) {
    return deny(
      "an earlier request for pictures is still being made. Tell her those are on the way, and do not ask again until they have reached her",
    );
  }
  if (input.plannedLastDay + input.asked > input.perDayMax) {
    return deny(
      `that would take her past the limit of ${input.perDayMax} pictures in 24 hours. Nothing was made. Tell her plainly that she has reached the limit for today`,
    );
  }
  if (input.plannedLastMonth + input.asked > input.perMonthMax) {
    return deny(
      `that would take her past the limit of ${input.perMonthMax} pictures in 30 days. Nothing was made. Tell her plainly that she has reached the limit for this month`,
    );
  }
  return allow("her own message asked for these pictures, within her limits");
}
