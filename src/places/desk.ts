import { parsePhoneNumberFromString } from "libphonenumber-js/max";
import { cleanLabel, cleanRef } from "../booking/clean.js";
import { type CleanPlace, type PlaceProvider, type PlaceQuery, PlaceSearchError } from "./types.js";

const NAME_MAX = 60;
const ADDRESS_MAX = 120;
const CREDIT_MAX = 80;
const PHONE_FIELD_MAX = 40;
// How much of a provider's answer is looked at, however long it is.
const MOST_READ = 50;
const MOST_RETURNED = 20;
const NOT_CONNECTED = "no place search is connected";

// The only characters a phone field may hold besides the number itself: a space, a
// non-breaking space, a tab, the ASCII hyphen, a dot and round brackets. Other dashes are
// left in on purpose, so a field that uses one is refused and not guessed at.
const PHONE_PUNCTUATION = /[ \xa0\t\-.()]/g;
// +1 or 1 or nothing, then ten digits whose area code and exchange both start with 2 to 9.
const US_NUMBER = /^(?:\+1|1)?([2-9][0-9]{2}[2-9][0-9]{6})$/;
// Numbers that bill the caller by the minute.
const REFUSED_AREA_CODES = ["900", "976"];
// The kinds of line a business answers. Anything else, a premium-rate line above all, is
// not called.
const CALLABLE_KINDS: readonly (string | undefined)[] = [
  "FIXED_LINE",
  "MOBILE",
  "FIXED_LINE_OR_MOBILE",
  "TOLL_FREE",
  "VOIP",
];

/**
 * Whether +1 and these ten digits is a number in the United States. Canada, the Caribbean
 * and the US territories share the +1 code, and a call to some of them is billed as a
 * call abroad. Which area code belongs to which country is not worked out here: it is
 * asked of libphonenumber-js, Google's own table of the world's numbering plans.
 */
function isUsNumber(number: string): boolean {
  const read = parsePhoneNumberFromString(number);
  return (
    read !== undefined &&
    read.country === "US" &&
    read.number === number &&
    read.isValid() &&
    CALLABLE_KINDS.includes(read.getType())
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/**
 * The phone field of a listing, as +1 and ten digits, or null. This is not a reader of
 * free text: the whole field must be one US number and nothing else. An extension, a
 * word or a second number means the place has no number, which costs a call that cannot
 * be placed and never a call to the wrong number. Her own number is refused, so a listing
 * cannot make Tirwen phone her. So is a +1 number outside the United States.
 */
export function cleanPhone(value: unknown, herOwn?: string): string | null {
  if (typeof value !== "string" || value.length > PHONE_FIELD_MAX) {
    return null;
  }
  const match = US_NUMBER.exec(value.replace(PHONE_PUNCTUATION, ""));
  const tenDigits = match?.[1];
  if (tenDigits === undefined || REFUSED_AREA_CODES.includes(tenDigits.slice(0, 3))) {
    return null;
  }
  const number = `+1${tenDigits}`;
  return number === herOwn || !isUsNumber(number) ? null : number;
}

/**
 * The one place that talks to place-search providers. Everything a provider returns is
 * outside content: a listing was written by the business or by strangers. Four fields are
 * taken from each listing, each one cleaned, and anything malformed is dropped before the
 * rest of the code sees it.
 */
export class PlaceDesk {
  private readonly readTimeoutMs: number;

  constructor(
    private readonly deps: { providers: readonly PlaceProvider[]; readTimeoutMs?: number },
  ) {
    this.readTimeoutMs = deps.readTimeoutMs ?? 10_000;
  }

  // Only the first provider is asked for now. The list is kept so that a second one can
  // be added later, as a fallback or for another kind of place, without changing callers.
  private get active(): PlaceProvider | undefined {
    return this.deps.providers[0];
  }

  /** Whether any provider is wired in. */
  get connected(): boolean {
    return this.active !== undefined;
  }

  /**
   * The line the provider's terms require beside its listings, or null. It is fixed
   * wording from the adapter, and it is still shown to her, so one that the cleaner
   * would change is not passed on at all.
   */
  get credit(): string | null {
    const credit: unknown = this.active?.credit;
    if (typeof credit !== "string" || credit === "" || cleanLabel(credit, CREDIT_MAX) !== credit) {
      return null;
    }
    return credit;
  }

  async search(query: PlaceQuery, options?: { herOwnPhone?: string }): Promise<CleanPlace[]> {
    const provider = this.active;
    // The provider's name is stored with every place, so it is held to the rule for an id.
    const providerName = cleanRef(provider?.name);
    if (!provider || providerName === undefined) {
      throw new Error(NOT_CONNECTED);
    }
    const found = await this.read(provider, query);
    const most = Math.min(MOST_RETURNED, Number.isInteger(query.limit) ? query.limit : 0);
    const places: CleanPlace[] = [];
    for (const raw of Array.isArray(found) ? found.slice(0, MOST_READ) : []) {
      if (places.length >= most) {
        break;
      }
      if (!isRecord(raw)) {
        continue;
      }
      const ref = cleanRef(raw.ref);
      const name = cleanLabel(raw.name, NAME_MAX);
      const address = cleanLabel(raw.address, ADDRESS_MAX);
      if (ref === undefined || name === "" || address === "") {
        continue;
      }
      // A place with no usable number is kept: it can be shown to her, and not called.
      const phone = cleanPhone(raw.phone, options?.herOwnPhone);
      // Two listings of one number are one place: she would be picking between two lines
      // that lead to the same call.
      if (places.some((kept) => kept.ref === ref || (phone !== null && kept.phone === phone))) {
        continue;
      }
      places.push({ provider: providerName, ref, name, address, phone });
    }
    return places;
  }

  /** One search, with a time limit, and with any error made safe to keep. */
  private async read(provider: PlaceProvider, query: PlaceQuery): Promise<unknown> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const gaveUp = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new PlaceSearchError("the place search did not answer in time")),
          this.readTimeoutMs,
        );
        timer.unref?.();
      });
      return await Promise.race([provider.search(query), gaveUp]);
    } catch (error) {
      // A provider's error can echo what it was sent, a key included, or quote a listing,
      // and errors are stored. Only an adapter's own fixed wording is kept.
      if (error instanceof PlaceSearchError) {
        throw error;
      }
      throw new PlaceSearchError("the place search failed");
    } finally {
      clearTimeout(timer);
    }
  }
}
