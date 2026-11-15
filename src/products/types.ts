// The seam to a product catalogue (a shop's feed, an affiliate network's search and the
// like). Each provider gets one adapter behind this interface, and the agent asks one thing
// of all of them: which products match these words. No provider is connected: a stand-in
// catalogue answers. docs/pictures.md explains the rules.
//
// Everything a catalogue returns is outside content. A listing was written by a shop or by
// strangers and may say anything. Only ProductDesk (desk.ts) calls a provider, and it
// cleans every field before the rest of the code sees it.

/** One search, in words the model took from her message or her card. */
export interface ProductQuery {
  /** What she is looking for: "black wool coat", "red lipstick". */
  what: string;
  /** The most she wants to pay, in cents, when she said. */
  maxPriceCents?: number | undefined;
  /** The most products wanted back. */
  limit: number;
}

/**
 * One listing as a provider gave it. Nothing here is trusted: the desk checks the type of
 * every field, cleans the words, and accepts an address only on a host the adapter names.
 */
export interface FoundProduct {
  /** The provider's own id for the product. */
  ref: string;
  name: string;
  shop: string;
  priceCents: number;
  /** Sizes or shades. */
  options: string[];
  /** The product's page, or null when the provider gave none. */
  pageUrl: string | null;
  /** The product's picture, or null when the provider gave none. */
  pictureUrl: string | null;
}

/** A listing after the desk has cleaned it. Safe to store, show her and give the model. */
export interface CleanProduct {
  provider: string;
  ref: string;
  name: string;
  shop: string;
  priceCents: number;
  options: string[];
  /** https, on one of the adapter's page hosts, or null. */
  pageUrl: string | null;
  /** https, on one of the adapter's picture hosts, ending in .jpg, .jpeg or .png, or null. */
  pictureUrl: string | null;
}

/**
 * What an adapter throws. Its message is fixed wording set in the adapter, with the HTTP
 * status when there is one, and never the provider's or the runtime's own words. The desk
 * keeps this error's words and replaces any other error's.
 */
export class ProductSearchError extends Error {
  override readonly name = "ProductSearchError";
}

export interface ProductProvider {
  readonly name: string;
  /**
   * The only hosts a product's page may be on, and the only hosts its picture may be on.
   * Fixed in the adapter's own code, never taken from an answer: an address on any other
   * host is dropped by the desk, so a listing cannot point her, or the texting provider's
   * fetch, at a place of its own choosing.
   */
  readonly pageHosts: readonly string[];
  readonly pictureHosts: readonly string[];
  /** Reading listings changes nothing anywhere, so a search may be repeated freely. */
  search(query: ProductQuery): Promise<FoundProduct[]>;
}
