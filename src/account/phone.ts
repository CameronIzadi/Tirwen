// The number typed into the sign-in form. This is not a reader of free text: the whole
// field must be one US number written one of the usual ways, or it is nothing. A number
// that is refused, or read as one that is nobody's, costs only that no link is sent, so
// there is no reason to guess.

/** Ten digits in three groups, with an optional +1 or 1 in front. Nothing before or after. */
const US_NUMBER = /^(?:\+?1[ .-]?)?(?:\((\d{3})\)|(\d{3}))[ .-]?(\d{3})[ .-]?(\d{4})$/;

/** The number as it is stored for a customer (+1 and ten digits), or undefined. */
export function normaliseUsPhone(typed: unknown): string | undefined {
  if (typeof typed !== "string" || typed.length > 40) {
    return undefined;
  }
  const match = US_NUMBER.exec(typed.trim());
  if (!match) {
    return undefined;
  }
  return `+1${match[1] ?? match[2]}${match[3]}${match[4]}`;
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
