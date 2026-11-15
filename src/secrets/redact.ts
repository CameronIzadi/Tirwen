// Things that must not be stored or shown to the model even when someone types them into
// a conversation. This is the one place where an incoming text is changed before it is kept.

// A link that approves. Whoever holds one can use it, so one that she pastes or forwards
// into the chat is not kept.
const APPROVAL_LINK = /\/a\/[A-Za-z0-9_-]{20,}/g;
// A link that signs in. Its path is one no shop uses, so nothing else is taken for it:
// /sign-in-link/ and then exactly the 43 address-safe characters of a token, which is
// 32 bytes in base64url, with no such character after them. An address with /s/ in it,
// of any length, is a shop's and comes through whole.
const SIGNIN_LINK = /\/sign-in-link\/[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g;
const CARD_REMOVED = "[card number removed]";

/**
 * What may stand between two groups of one card number: a space or two (also a tab or a
 * non-breaking space, as pasted text has), a dash or a dot, a dash with a space on each
 * side, or a line break. Anything else ends the number. A full stop followed by a space
 * ends a sentence, so the digits after it are something else. A dash is the ASCII one or
 * any of U+2010 to U+2015, which pasted text often has in its place. The space on either
 * side of a spaced dash may be a non-breaking one.
 */
const CARD_GAP =
  /^(?:[ \t\u00a0]{1,2}|[-\u2010-\u2015]|\.|[ \u00a0][-\u2010-\u2015][ \u00a0]|\r?\n)$/;

/**
 * The separators a card could always have: a space or two, a plain dash or dot, a spaced
 * plain dash, a line break. The others above were added later. They count only in a card
 * that uses the one separator throughout, so that a reference joined to a card by an en
 * dash does not pair with it, and four clock times in two ranges are not a card.
 */
const BASE_CARD_GAP = /^(?:[ \t\u00a0]{1,2}|-|\.| - |\r?\n)$/;

/**
 * Digits that a dot or a dash, with no space, joins to more digits: the start of a date, an
 * amount, a house-number range, a measurement. The dash is the ASCII one or U+2010 to U+2015.
 */
const JOINED_ON = /^\d+[-.\u2010-\u2015]\d/;
/** The one exception: after the dash stands an expiry, as in 123-12/29 or 123-1/2029. */
const EXPIRY_JOINED_ON = /^\d+[-\u2010-\u2015]\d{1,2}\/(?:\d{2}|\d{4})(?!\d)/;

/** Card lengths, most usual first: 16 for most cards, 15 for Amex, then the rarer ones. */
const USUAL_LENGTHS = [16, 15, 19, 14, 13, 18, 17];

interface DigitGroup {
  digits: string;
  start: number;
  end: number;
}

function passesLuhn(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let n = digits.charCodeAt(i) - 48;
    if (double) {
      n *= 2;
      if (n > 9) {
        n -= 9;
      }
    }
    sum += n;
    double = !double;
  }
  return sum % 10 === 0;
}

/**
 * How the numbers of each card brand start, and how long they are. A number that starts
 * like no brand is not a card. A year such as 2026 starts like none, so dates never match.
 */
const BRANDS: { starts: RegExp; lengths: number[] }[] = [
  // Visa
  { starts: /^4/, lengths: [13, 16, 19] },
  // Mastercard: 51 to 55, and 2221 to 2720
  { starts: /^(?:5[1-5]|2(?:22[1-9]|2[3-9]\d|[3-6]\d\d|7[01]\d|720))/, lengths: [16] },
  // American Express
  { starts: /^3[47]/, lengths: [15] },
  // Diners Club
  { starts: /^3(?:0[0-5]|[689])/, lengths: [14, 16, 17, 18, 19] },
  // JCB
  { starts: /^35(?:2[89]|[3-8])/, lengths: [16, 17, 18, 19] },
  // Discover, UnionPay and Maestro
  { starts: /^(?:50|5[6-9]|6)/, lengths: [13, 14, 15, 16, 17, 18, 19] },
];

/**
 * The ways people write a card's digits: all in one run, in fours with a shorter group
 * allowed at the end, in two halves of eight, or in the layouts printed on American
 * Express, Diners and old Visa cards. A date (4-2-2) or a phone number (3-3-4) is none
 * of these.
 */
function writtenLikeACard(sizes: number[]): boolean {
  if (sizes.length === 1) {
    return true;
  }
  const layout = sizes.join("-");
  if (layout === "8-8" || layout === "4-6-5" || layout === "4-6-4" || layout === "4-3-3-3") {
    return true;
  }
  const last = sizes[sizes.length - 1] ?? 0;
  return sizes.slice(0, -1).every((size) => size === 4) && last >= 1 && last <= 4;
}

/**
 * Whether eight digits read as a real calendar date from 1900 to 2099, in any of the usual
 * orders of day, month and year. 31 February is no date, so it does not shield a card.
 */
function isCompactDate(digits: string): boolean {
  if (digits.length !== 8) {
    return false;
  }
  const plausible = (year: string, month: string, day: string) =>
    Number(year) >= 1900 &&
    Number(year) <= 2099 &&
    Number(month) >= 1 &&
    Number(month) <= 12 &&
    Number(day) >= 1 &&
    // A real day of that month: the day after the last one rolls over into the next month.
    new Date(Date.UTC(Number(year), Number(month) - 1, Number(day))).getUTCDate() === Number(day);
  return (
    plausible(digits.slice(4), digits.slice(2, 4), digits.slice(0, 2)) ||
    plausible(digits.slice(4), digits.slice(0, 2), digits.slice(2, 4)) ||
    plausible(digits.slice(0, 4), digits.slice(4, 6), digits.slice(6))
  );
}

/**
 * Whether these groups, read together, are a payment card number: the digits start and
 * measure like a card of some brand, they are written the way cards are written, and
 * they pass the standard check digit.
 */
function isCard(groups: DigitGroup[]): boolean {
  // Two dates written as eight digits each, such as 23112026 - 25112026, are a date range.
  if (groups.length === 2 && groups.every((group) => isCompactDate(group.digits))) {
    return false;
  }
  const digits = groups.map((group) => group.digits).join("");
  const ofSomeBrand = BRANDS.some(
    (brand) => brand.starts.test(digits) && brand.lengths.includes(digits.length),
  );
  return (
    ofSomeBrand &&
    writtenLikeACard(groups.map((group) => group.digits.length)) &&
    passesLuhn(digits)
  );
}

/**
 * Removes payment card numbers. It walks the groups of digits in the text. From each
 * group it takes the longest run of groups that reads as a card, so a card is found
 * whatever other numbers stand beside it: a year before it, an expiry or a phone number
 * after it.
 */
function removeCards(text: string): string {
  const groups: DigitGroup[] = [...text.matchAll(/\d+/g)].map((match) => ({
    digits: match[0],
    start: match.index,
    end: match.index + match[0].length,
  }));
  const joined = (a: DigitGroup, b: DigitGroup) => CARD_GAP.test(text.slice(a.end, b.start));

  // Whether the groups from one to another are written as one card is: with the long
  // accepted separators only, or with one and the same separator throughout.
  const writtenAsOne = (from: number, to: number) => {
    const gaps: string[] = [];
    for (let at = from; at < to; at += 1) {
      const [a, b] = [groups[at], groups[at + 1]];
      gaps.push(a && b ? text.slice(a.end, b.start) : "");
    }
    return gaps.every((gap) => BASE_CARD_GAP.test(gap)) || gaps.every((gap) => gap === gaps[0]);
  };

  // The search for a card that starts at one group. It is a function so that the group
  // after a card can be asked the same question, with the same rules.
  const cardFrom = (index: number): { chainEnd: number; cardEnd: number } => {
    // How far the groups from here run on as one number.
    let chainEnd = index;
    for (let next = groups[chainEnd + 1]; next; next = groups[chainEnd + 1]) {
      const current = groups[chainEnd];
      if (!current || !joined(current, next)) {
        break;
      }
      chainEnd += 1;
    }
    // Of the runs from here that read as a card, take the one with the most usual length.
    // A sixteen-digit card followed by another number is then not mistaken for a
    // nineteen-digit one that happens to pass the check.
    let cardEnd = -1;
    let bestRank = USUAL_LENGTHS.length;
    for (let last = index; last <= chainEnd; last += 1) {
      const window = groups.slice(index, last + 1);
      const length = window.reduce((sum, group) => sum + group.digits.length, 0);
      if (length > 19) {
        break;
      }
      const rank = USUAL_LENGTHS.indexOf(length);
      if (rank !== -1 && rank < bestRank && writtenAsOne(index, last) && isCard(window)) {
        cardEnd = last;
        bestRank = rank;
      }
    }
    return { chainEnd, cardEnd };
  };

  let result = "";
  let copied = 0;
  let index = 0;
  while (index < groups.length) {
    const start = groups[index];
    if (!start) {
      break;
    }
    const found = cardFrom(index);
    if (found.cardEnd === -1) {
      index += 1;
      continue;
    }
    const chainEnd = found.chainEnd;
    // A number in front of a card can pair with the card's first groups and read as a card
    // itself (4008 before 4111 1111 1111 1111), which would leave the real card's last
    // digits behind. So each later group of what was found is asked for a card too. One
    // that ends further on moves the end of the removal, and the asking goes on from there.
    // One thing stops it: a later card that ends just one group further on, where that
    // group begins a phone number written 3-3-4. That is a sixteen-digit card's own tail
    // read together with the phone's first three digits. A later card that ends two or
    // more groups further on always moves the end, or a real card behind it would be left.
    // So does a card that starts after the first card's last group: that is the next card.
    const beginsPhone = (at: number) => {
      const [a, b, c] = [groups[at], groups[at + 1], groups[at + 2]];
      return (
        a !== undefined &&
        b !== undefined &&
        c !== undefined &&
        a.digits.length === 3 &&
        b.digits.length === 3 &&
        c.digits.length === 4 &&
        BASE_CARD_GAP.test(text.slice(a.end, b.start)) &&
        BASE_CARD_GAP.test(text.slice(b.end, c.start))
      );
    };
    let cardStart = index;
    let cardEnd = found.cardEnd;
    for (let inner = index + 1; inner <= cardEnd; inner += 1) {
      const later = cardFrom(inner).cardEnd;
      const ownTail = inner <= found.cardEnd && later === cardEnd + 1 && beginsPhone(later);
      if (later > cardEnd && !ownTail) {
        cardStart = inner;
        cardEnd = later;
      }
    }
    // Three digits straight after a card are most likely its security code, so they go
    // too. American Express, the fifteen-digit card, has four. Four digits after any other
    // card are left alone: they are more likely a year. And digits that begin a phone
    // number (3-3-4 or 3-7), another card, a date or a decimal amount are left alone too.
    const after = groups[cardEnd + 1];
    const cardLength = groups
      .slice(cardStart, cardEnd + 1)
      .reduce((sum, group) => sum + group.digits.length, 0);
    const following = groups.slice(cardEnd + 1, chainEnd + 1).map((group) => group.digits.length);
    const phoneFollows =
      following[0] === 3 && ((following[1] === 3 && following[2] === 4) || following[1] === 7);
    // Four digits after an American Express card may be the start of the next card.
    const cardFollows = after !== undefined && cardFrom(cardEnd + 1).cardEnd !== -1;
    // Digits that run on into more digits (2026-11-14, 123.45, 123-125 Main St) are not a
    // code, unless what they run on into is the card's expiry ("123-12/29").
    const fromAfter = after === undefined ? "" : text.slice(after.start);
    const dateOrAmountFollows = JOINED_ON.test(fromAfter) && !EXPIRY_JOINED_ON.test(fromAfter);
    const securityCode =
      after !== undefined &&
      cardEnd + 1 <= chainEnd &&
      !cardFollows &&
      !phoneFollows &&
      !dateOrAmountFollows &&
      after.digits.length === (cardLength === 15 ? 4 : 3);
    // A group that makes the card a longer card of its brand, check digit and all, is card
    // digits. It goes whatever else it looks like: an amount, the start of a phone number
    // written 3-7. One thing it does not override: a phone number written 3-3-4, which has
    // always been left whole after a card.
    // It is a phone number only when the separators between its groups are ones a card
    // could always have. "128" then an en dash is not the start of one.
    const phoneInThrees = cardEnd + 3 <= chainEnd && beginsPhone(cardEnd + 1);
    const longerCard =
      after !== undefined &&
      cardEnd + 1 <= chainEnd &&
      isCard(groups.slice(cardStart, cardEnd + 2));
    const takeAfter = securityCode || (longerCard && !phoneInThrees);
    const lastRemoved = groups[takeAfter ? cardEnd + 1 : cardEnd];
    result += text.slice(copied, start.start) + CARD_REMOVED;
    copied = lastRemoved ? lastRemoved.end : start.end;
    index = (takeAfter ? cardEnd + 1 : cardEnd) + 1;
  }
  return result + text.slice(copied);
}

/**
 * Removes payment card numbers and approval links from text that came from outside.
 *
 * A card number is recognised when it starts and measures like a card of a known brand,
 * passes the standard check digit, and is written the way cards are written: in one run,
 * or in groups (fours, two eights, or the layouts printed on some cards) with a space or
 * two, a tab, a dash (the ASCII one or U+2010 to U+2015, alone or with a space on each
 * side), a dot or a line break between them. A card written some other way gets
 * through. Dates of birth and insurance numbers cannot be told apart from ordinary text,
 * so they are not caught here.
 */
export function redactInbound(text: string): string {
  return removeCards(
    text
      .replace(APPROVAL_LINK, "/a/[link removed]")
      .replace(SIGNIN_LINK, "/sign-in-link/[link removed]"),
  );
}

const MONTHS = [
  ["January", "Jan"],
  ["February", "Feb"],
  ["March", "Mar"],
  ["April", "Apr"],
  ["May", "May"],
  ["June", "Jun"],
  ["July", "Jul"],
  ["August", "Aug"],
  ["September", "Sept", "Sep"],
  ["October", "Oct"],
  ["November", "Nov"],
  ["December", "Dec"],
] as const;

const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// Between two characters of a value, up to three characters that are not letters or digits.
const GAP = "[^A-Za-z0-9]{0,3}";

/** The ways a date written as 1999-04-02 is commonly written or read out. */
function datePatterns(value: string): string[] {
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!iso) {
    return [];
  }
  const [, year = "", monthText = "", dayText = ""] = iso;
  const month = Number(monthText);
  const day = Number(dayText);
  const names = MONTHS[month - 1];
  if (!names || day < 1 || day > 31) {
    return [];
  }
  const yy = `(?:${year}|'?${year.slice(2)})`;
  const sep = "\\s*[/.-]\\s*";
  const name = `(?:${names.join("|")})\\.?`;
  const ordinal = "(?:st|nd|rd|th)?";
  return [
    `\\b0?${month}${sep}0?${day}${sep}${yy}\\b`,
    `\\b0?${day}${sep}0?${month}${sep}${yy}\\b`,
    `\\b${name}\\s+0?${day}${ordinal},?\\s+${yy}\\b`,
    `\\b0?${day}${ordinal}\\s+(?:of\\s+)?${name},?\\s+${yy}\\b`,
  ];
}

/**
 * Removes known secret values from text, such as her date of birth coming back in a call
 * report after it was given to an office. It matches the value's letters and digits in
 * order, in any case, with up to three other characters between each two, and a date in
 * its common written forms. A value with fewer than four letters or digits is not looked
 * for, because it would match too much.
 *
 * It cannot catch every way a person might say the same thing ("born in the spring of
 * ninety-nine"). The voice agent is also told not to repeat these details in its report.
 */
export function scrubValues(text: string, values: string[]): string {
  let result = text;
  for (const value of values) {
    // First the value exactly as it is. A link's token can hold runs of dashes and
    // underscores that the looser match below would not span.
    if (value.trim().length >= 4) {
      result = result.split(value).join("[removed]");
    }
    // Then the value's letters and digits, so "ABCD1234" also matches "abcd 1234" and "ABCD-12-34".
    const characters = Array.from(value.replace(/[^A-Za-z0-9]/g, ""));
    if (characters.length < 4) {
      continue;
    }
    const patterns = [characters.map(escapeRegex).join(GAP), ...datePatterns(value)];
    for (const pattern of patterns) {
      result = result.replace(new RegExp(pattern, "gi"), "[removed]");
    }
  }
  return result;
}

/**
 * Makes an error message safe to store. A provider's error can echo what it was sent, so
 * approval links, card numbers and the secrets used in that send are removed first.
 */
export function safeErrorText(error: unknown, secrets: string[] = []): string {
  const message = error instanceof Error ? error.message : String(error);
  return scrubValues(redactInbound(message), secrets).slice(0, 500);
}
