import { cleanLabel, cleanRef } from "../booking/clean.js";
import {
  type CleanProduct,
  type ProductProvider,
  type ProductQuery,
  ProductSearchError,
} from "./types.js";

const NAME_MAX = 80;
const SHOP_MAX = 40;
const OPTION_MAX = 20;
const MOST_OPTIONS = 12;
// How many entries of a listing's sizes or shades are looked at, however long the list is.
const MOST_OPTIONS_READ = 50;
const PRICE_MAX_CENTS = 10_000_000;
const ADDRESS_MAX = 500;
// How much of a provider's answer is looked at, however long it is.
const MOST_READ = 50;
/** The most products one search hands back, and so the most that are stored from one. */
export const MOST_PRODUCTS = 12;
const NOT_CONNECTED = "no product search is connected";

// White space of any kind, control characters and invisible format characters. None has a
// place in an address, and each is a way to make one read differently from how it is used.
const NOT_IN_AN_ADDRESS = /[\p{Cc}\p{Cf}\p{Z}\p{Default_Ignorable_Code_Point}]/u;
// Linq refuses a picture whose address ending does not match what it finds there, and its
// documentation disagrees with itself about WebP. So only these three endings are taken.
const PICTURE_ENDING = /\.(?:jpg|jpeg|png)$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/**
 * An address from a catalogue's answer, or null when it may not be used. It is kept only
 * if all of this holds: it is a string of at most 500 characters with no white space or
 * control character; it parses; it is https; it has no user name, password or port; its
 * host is exactly one of the hosts the adapter names in its own code; and, for a picture,
 * its path ends in .jpg, .jpeg or .png.
 *
 * It must also be written the way the parser itself writes it. An address that only
 * parses to an allowed host (through a backslash, an upper-case host, a host in another
 * alphabet, a stray "@") could be read differently by whoever fetches it next, so the
 * string that is stored and sent is one with a single reading.
 */
export function cleanAddress(
  value: unknown,
  hosts: readonly string[],
  kind: "page" | "picture",
): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > ADDRESS_MAX) {
    return null;
  }
  if (NOT_IN_AN_ADDRESS.test(value)) {
    return null;
  }
  // A page address is written into a text, where "{{secret:name}}" is a placeholder that
  // code fills at send time. An address must not be able to hold one.
  if (value.includes("{") || value.includes("}")) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "" || url.port !== "") {
    return null;
  }
  if (!Array.isArray(hosts) || !hosts.some((host) => host === url.hostname)) {
    return null;
  }
  if (url.href !== value) {
    return null;
  }
  if (kind === "picture" && !PICTURE_ENDING.test(url.pathname)) {
    return null;
  }
  return value;
}

/** Up to twelve sizes or shades, each cleaned as a name is, with empty and repeated ones dropped. */
function cleanOptions(value: unknown): string[] {
  const kept: string[] = [];
  for (const raw of Array.isArray(value) ? value.slice(0, MOST_OPTIONS_READ) : []) {
    const option = cleanLabel(raw, OPTION_MAX);
    if (option !== "" && !kept.includes(option) && kept.length < MOST_OPTIONS) {
      kept.push(option);
    }
  }
  return kept;
}

/**
 * The one place that talks to product catalogues. Everything a catalogue returns is
 * outside content: a listing was written by a shop or by strangers. Six things are taken
 * from each listing (the provider's id, the name, the shop, the price, the sizes or
 * shades, and the two addresses), each one checked and cleaned, and anything else a
 * listing holds, a description or a review among it, is never read.
 */
export class ProductDesk {
  private readonly readTimeoutMs: number;

  constructor(
    private readonly deps: { providers: readonly ProductProvider[]; readTimeoutMs?: number },
  ) {
    this.readTimeoutMs = deps.readTimeoutMs ?? 10_000;
  }

  // Only the first provider is asked for now, as with place search.
  private get active(): ProductProvider | undefined {
    return this.deps.providers[0];
  }

  /** Whether any catalogue is wired in. */
  get connected(): boolean {
    return this.active !== undefined;
  }

  async search(query: ProductQuery): Promise<CleanProduct[]> {
    const provider = this.active;
    // The provider's name is stored with every product, so it is held to the rule for an id.
    const providerName = cleanRef(provider?.name);
    if (!provider || providerName === undefined) {
      throw new ProductSearchError(NOT_CONNECTED);
    }
    // Read once, before the search: the hosts are the adapter's own, and an answer must
    // not be able to change them while it is being read.
    const pageHosts = [...provider.pageHosts];
    const pictureHosts = [...provider.pictureHosts];
    const found = await this.read(provider, query);
    const most = Math.min(MOST_PRODUCTS, Number.isInteger(query.limit) ? query.limit : 0);
    const products: CleanProduct[] = [];
    for (const raw of Array.isArray(found) ? found.slice(0, MOST_READ) : []) {
      if (products.length >= most) {
        break;
      }
      if (!isRecord(raw)) {
        continue;
      }
      const ref = cleanRef(raw.ref);
      const name = cleanLabel(raw.name, NAME_MAX);
      const shop = cleanLabel(raw.shop, SHOP_MAX);
      const price = raw.priceCents;
      if (ref === undefined || name === "" || shop === "") {
        continue;
      }
      // A price that is not a plain whole number of cents is not guessed at.
      if (
        typeof price !== "number" ||
        !Number.isInteger(price) ||
        price < 0 ||
        price > PRICE_MAX_CENTS
      ) {
        continue;
      }
      // She gave a most she would pay. A catalogue that ignores it does not get to show
      // her something dearer.
      if (query.maxPriceCents !== undefined && price > query.maxPriceCents) {
        continue;
      }
      if (products.some((kept) => kept.ref === ref)) {
        continue;
      }
      products.push({
        provider: providerName,
        ref,
        name,
        shop,
        priceCents: price,
        options: cleanOptions(raw.options),
        // A product whose address fails is kept, and shown without it.
        pageUrl: cleanAddress(raw.pageUrl, pageHosts, "page"),
        pictureUrl: cleanAddress(raw.pictureUrl, pictureHosts, "picture"),
      });
    }
    return products;
  }

  /** One search, with a time limit, and with any error made safe to keep. */
  private async read(provider: ProductProvider, query: ProductQuery): Promise<unknown> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const gaveUp = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new ProductSearchError("the product search did not answer in time")),
          this.readTimeoutMs,
        );
        timer.unref?.();
      });
      return await Promise.race([provider.search(query), gaveUp]);
    } catch (error) {
      // A provider's error can echo what it was sent, a key included, or quote a listing,
      // and errors are stored. Only an adapter's own fixed wording is kept.
      if (error instanceof ProductSearchError) {
        throw error;
      }
      throw new ProductSearchError("the product search failed");
    } finally {
      clearTimeout(timer);
    }
  }
}
