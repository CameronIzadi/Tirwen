import type { ActionKind, Trust } from "../db/schema.js";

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
