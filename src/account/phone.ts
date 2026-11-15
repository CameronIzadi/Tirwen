// The number typed into the sign-in form. This is not a reader of free text: the whole
// field must be one US number written one of the usual ways, or it is nothing. A number
// that is refused, or read as one that is nobody's, costs only that no link is sent, so
// there is no reason to guess.

import { parsePhoneNumberFromString } from "libphonenumber-js/max";

/** Ten digits in three groups, with an optional +1 or 1 in front. Nothing before or after. */
const US_LAYOUT = /^(?:\+?1[ .-]?)?(?:\((\d{3})\)|(\d{3}))[ .-]?(\d{3})[ .-]?(\d{4})$/;

/**
 * Whether +1 and these ten digits is a number in the United States. Canada, the Caribbean
 * and the US territories share the +1 code. Which area code belongs to which country is
 * not worked out here: it is asked of libphonenumber-js, as src/places/desk.ts does.
 */
function isUsNumber(number: string): boolean {
  const read = parsePhoneNumberFromString(number);
  return read !== undefined && read.country === "US" && read.number === number && read.isValid();
}

/** The number as it is stored for a customer (+1 and ten digits), or undefined. */
export function normaliseUsPhone(typed: unknown): string | undefined {
  if (typeof typed !== "string" || typed.length > 40) {
    return undefined;
  }
  // The layout is checked by a pattern of our own, so the library is never asked to find
  // a number in a field: it is asked only whether the one number read is a US number.
  const match = US_LAYOUT.exec(typed.trim());
  if (!match) {
    return undefined;
  }
  const number = `+1${match[1] ?? match[2]}${match[3]}${match[4]}`;
  return isUsNumber(number) ? number : undefined;
}

/** A phone number with every digit but the last four hidden. */
export function maskPhone(phone: string): string {
  const digits = phone.replace(/\D/g, "").length;
  let seen = 0;
  return phone.replace(/\d/g, (digit) => {
    seen += 1;
    return seen > digits - 4 ? digit : "*";
  });
}
