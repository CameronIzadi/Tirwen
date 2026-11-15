/**
 * Google's Places API (New), Text Search, called over plain HTTPS.
 *
 * NOT YET RUN AGAINST THE LIVE API. No Google Cloud account or API key existed when this
 * was written (15 November 2026). The request and response shapes follow Google's
 * published documentation as a research helper read it that day. Not confirmed: the
 * layout of the two phone fields (Google calls both "human-readable" and documents no
 * exact form), whether a zip code works inside textQuery, the rate limits, and the shape
 * of an error body. Check them with a real key before relying on this file.
 *
 * DO NOT CONNECT THIS FOR REAL CUSTOMERS YET. Google's Maps Platform terms (section
 * 3.2.3) bar saving business names, addresses and other content outside its services,
 * apart from the place id. Tirwen stores a place's name, address and number for the day a
 * list stands, and keeps the number she picks. The terms also leave open whether a model
 * may read the results and whether an AI voice may speak a name taken from Google. Those
 * questions have to be put to Google or a lawyer first. Keep this notice until someone has.
 *
 * Cost, as read the same day: a request is billed at the highest tier any masked field
 * needs. The phone fields make it "Text Search Enterprise", $0.035 a request, with 1,000
 * free a month.
 */

import { type FoundPlace, type PlaceProvider, type PlaceQuery, PlaceSearchError } from "./types.js";

export const GOOGLE_PLACES_DEFAULT_BASE_URL = "https://places.googleapis.com";
/** The only fields asked for. Each one named here is billed for, so none is spare. */
export const GOOGLE_PLACES_FIELD_MASK =
  "places.id,places.displayName,places.formattedAddress,places.nationalPhoneNumber,places.internationalPhoneNumber,places.businessStatus";

/** Google's limit on pageSize. */
const MAX_PAGE_SIZE = 20;
/** An answer of twenty listings is a few thousand bytes. Anything near this is not one. */
const MAX_ANSWER_BYTES = 1_000_000;

const UNREADABLE = "the place search's answer could not be read";

export interface GooglePlacesOptions {
  apiKey: string;
  /** Tests pass their own, so nothing reaches the network. */
  fetch?: typeof fetch;
  /** Defaults to https://places.googleapis.com */
  baseUrl?: string;
  timeoutMs?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The body as text, or a refusal once it has passed the cap. Never more than the cap is held. */
async function readCapped(response: Response): Promise<string> {
  const stream = response.body;
  if (!stream) {
    const all = new Uint8Array(await response.arrayBuffer());
    if (all.byteLength > MAX_ANSWER_BYTES) {
      throw new PlaceSearchError(UNREADABLE);
    }
    return new TextDecoder().decode(all);
  }
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      return text + decoder.decode();
    }
    bytes += value.byteLength;
    if (bytes > MAX_ANSWER_BYTES) {
      // Stop the download. Whether that works does not change the answer.
      await reader.cancel().catch(() => {});
      throw new PlaceSearchError(UNREADABLE);
    }
    text += decoder.decode(value, { stream: true });
  }
}

export class GooglePlaces implements PlaceProvider {
  readonly name = "google";
  /** Google's terms ask for the words "Google Maps" as credit where space is short. */
  readonly credit = "Listings from Google Maps";

  private readonly url: string;
  private readonly timeoutMs: number;
  private readonly fetch: typeof fetch;

  constructor(private readonly options: GooglePlacesOptions) {
    const base = (options.baseUrl ?? GOOGLE_PLACES_DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.url = `${base}/v1/places:searchText`;
    // The desk gives a search 10 seconds. This stops the request inside that, so no
    // request is still running after the desk has given up.
    this.timeoutMs = options.timeoutMs ?? 8000;
    this.fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  }

  /**
   * One request and never a second: each one is billed.
   *
   * Every failure is a PlaceSearchError in fixed words, with the HTTP status when there
   * is one. Nothing Google or the runtime wrote is repeated: an error body can quote the
   * key or her search, and errors are stored.
   *
   * The strings in a listing are passed on as Google gave them. The desk is the one place
   * that cleans them.
   */
  async search(query: PlaceQuery): Promise<FoundPlace[]> {
    const request = JSON.stringify({
      textQuery: `${query.what} in ${query.near}`,
      // The desk drops listings it cannot use, so twice what is wanted is asked for.
      pageSize: Math.min(MAX_PAGE_SIZE, Math.max(1, query.limit * 2)),
      languageCode: "en",
      regionCode: "US",
    });

    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Ends the wait even if the transport ignores the abort signal.
    const tooLong = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        abort.abort();
        reject(new Error("timed out"));
      }, this.timeoutMs);
    });
    let text: string;
    try {
      // The signal stays live until the body has been read, so the timeout covers both.
      text = await Promise.race([this.ask(request, abort.signal), tooLong]);
    } catch (error) {
      if (abort.signal.aborted) {
        throw new PlaceSearchError("the place search did not answer in time");
      }
      // Only this file's own wording is passed on, never the transport's.
      if (error instanceof PlaceSearchError) {
        throw error;
      }
      throw new PlaceSearchError("the place search could not be reached");
    } finally {
      clearTimeout(timer);
    }

    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      throw new PlaceSearchError(UNREADABLE);
    }
    if (!isRecord(body)) {
      throw new PlaceSearchError(UNREADABLE);
    }
    // Google may answer {} with no places key when nothing matched. A places key that is
    // there and is not a list is a broken answer, not an empty one: she must not be told
    // that nothing was found when the search did not work.
    if (body.places !== undefined && !Array.isArray(body.places)) {
      throw new PlaceSearchError(UNREADABLE);
    }
    const listed = body.places ?? [];
    const found: FoundPlace[] = [];
    for (const place of listed) {
      if (!isRecord(place) || typeof place.id !== "string") {
        continue;
      }
      // A place that is closed, for now or for good, or not open yet, must not be offered.
      // A listing that gives no status is kept.
      if (typeof place.businessStatus === "string" && place.businessStatus !== "OPERATIONAL") {
        continue;
      }
      const international = place.internationalPhoneNumber;
      const national = place.nationalPhoneNumber;
      found.push({
        ref: place.id,
        // Not checked here on purpose: the desk drops a listing whose name or address is
        // not usable text.
        name: (isRecord(place.displayName) ? place.displayName.text : undefined) as string,
        address: place.formattedAddress as string,
        phone:
          typeof international === "string"
            ? international
            : typeof national === "string"
              ? national
              : null,
      });
    }
    return found;
  }

  /** Sends the request and returns the body of a 2xx answer. */
  private async ask(request: string, signal: AbortSignal): Promise<string> {
    const response = await this.fetch(this.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        // The key goes here and nowhere else: an address ends up in logs.
        "X-Goog-Api-Key": this.options.apiKey,
        "X-Goog-FieldMask": GOOGLE_PLACES_FIELD_MASK,
      },
      body: request,
      redirect: "error",
      signal,
    });
    const status = response.status;
    if (!(status >= 200 && status < 300)) {
      // The error body is not read at all: nothing in it is used. It is closed, so that
      // a body that never ends does not hold the connection open.
      await response.body?.cancel().catch(() => {});
      const shown = Number.isInteger(status) ? ` (HTTP ${status})` : "";
      throw new PlaceSearchError(
        status >= 400 && status < 500
          ? `the place search was refused${shown}`
          : `the place search failed${shown}`,
      );
    }
    try {
      return await readCapped(response);
    } catch {
      throw new PlaceSearchError(UNREADABLE);
    }
  }
}
