// The seam to a place-search provider (Google Places, Yelp and the like). Each provider
// gets one adapter behind this interface, and the agent asks one thing of all of them:
// which businesses of this kind, or of this name, are near this area. No provider is
// connected yet. docs/discovery.md explains the rules.
//
// Everything a provider returns is outside content. A listing was written by the business
// or by strangers and may say anything. Only PlaceDesk (desk.ts) calls a provider, and it
// cleans every field before the rest of the code sees it.

/** One search. Both fields are words, as the model took them from her message or her card. */
export interface PlaceQuery {
  /** What she is looking for: a kind of place ("nail salon") or a business's name. */
  what: string;
  /** Where: a neighbourhood, a town or a zip code. */
  near: string;
  /** The most places wanted back. */
  limit: number;
}

/**
 * One listing as a provider gave it. Nothing here is trusted: the desk checks the type of
 * every field, cleans the name and the address, and accepts the phone number only as one
 * whole US number.
 */
export interface FoundPlace {
  /** The provider's own id for the place. */
  ref: string;
  name: string;
  address: string;
  /** As the provider wrote it, or null when it gave none. */
  phone: string | null;
}

/** A listing after the desk has cleaned it. Safe to store, show her and give the model. */
export interface CleanPlace {
  /** Which provider it came from, such as "fake" or "google". */
  provider: string;
  ref: string;
  name: string;
  address: string;
  /** In the form +12015550199, or null when the listing held no usable number. */
  phone: string | null;
}

/**
 * What an adapter throws. Its message is fixed wording set in the adapter, with the HTTP
 * status and the provider's numeric code when there is one, and never the provider's or
 * the runtime's own words: those can quote a key, a listing or her search, and errors are
 * stored. The desk keeps this error's words and replaces any other error's.
 */
export class PlaceSearchError extends Error {
  override readonly name = "PlaceSearchError";
}

export interface PlaceProvider {
  readonly name: string;
  /**
   * A line the provider's terms require wherever its listings are shown, such as
   * "Listings from Example Maps". Fixed wording set in the adapter, never taken from an
   * answer. Null when none is required.
   */
  readonly credit: string | null;
  /** Reading listings changes nothing anywhere, so a search may be repeated freely. */
  search(query: PlaceQuery): Promise<FoundPlace[]>;
}
