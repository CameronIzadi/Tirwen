// A stand-in for a place-search provider, for tests and local development. It holds a few
// made-up places in memory and reaches nothing: no network, no provider, no real business.

import type { FoundPlace, PlaceProvider, PlaceQuery } from "./types.js";

/** The words of a query, lower-cased, split on anything that is not a letter or a digit. */
function wordsOf(text: unknown): string[] {
  return typeof text === "string"
    ? text
        .toLowerCase()
        .split(/[^\p{L}\p{N}]+/u)
        .filter((word) => word !== "")
    : [];
}

export class FakePlaces implements PlaceProvider {
  readonly name = "fake";
  /** A test can set one, to see how the desk treats it. */
  credit: string | null = null;
  /** "fail" throws with text an error must not keep. "hang" never answers at all. */
  mode: "ok" | "fail" | "hang" = "ok";
  /** Returns every place whatever was asked, for tests about cleaning and not matching. */
  matchAll = false;
  /** Every search received, including ones that then failed or hung. */
  readonly queries: PlaceQuery[] = [];
  places: FoundPlace[] = [];

  /** Adds an entry of any shape, as a provider that misbehaves might return it. */
  addRaw(entry: unknown): void {
    (this.places as unknown[]).push(entry);
  }

  /**
   * Four made-up nail and hair places in Hoboken for the demo. The names are invented and
   * the numbers are in the 555-01xx range, which is set aside for fiction. They are
   * written the way a provider writes them, so the desk's reading of a number is shown.
   */
  seedDemoPlaces(): void {
    this.places.push(
      {
        ref: "fake-halo-nails",
        name: "Halo Nails",
        address: "45 Grove St, Hoboken, NJ 07030",
        phone: "(201) 555-0142",
      },
      {
        ref: "fake-polish-bar-hoboken",
        name: "Polish Bar Hoboken",
        address: "210 Washington St, Hoboken, NJ 07030",
        phone: "(201) 555-0167",
      },
      {
        ref: "fake-mile-square-nails",
        name: "Mile Square Nails",
        address: "88 Hudson Pl, Hoboken, NJ 07030",
        phone: "(201) 555-0118",
      },
      {
        ref: "fake-luna-salon",
        name: "Luna Salon",
        address: "12 Newark St, Hoboken, NJ 07030",
        phone: "(201) 555-0100",
      },
    );
  }

  async search(query: PlaceQuery): Promise<FoundPlace[]> {
    this.queries.push(query);
    if (this.mode === "hang") {
      await new Promise<never>(() => {});
    }
    if (this.mode === "fail") {
      // A key, a link and an approval link, as a real provider's error might echo them.
      throw new Error(
        "the provider refused: secret-key-123 https://example.test/x /a/AbCdEfGhIjKlMnOpQrStUvWx",
      );
    }
    const wanted = new Set([...wordsOf(query.what), ...wordsOf(query.near)]);
    const matches = (entry: unknown): boolean => {
      if (this.matchAll) {
        return true;
      }
      if (typeof entry !== "object" || entry === null) {
        return false;
      }
      const { name, address } = entry as Record<string, unknown>;
      return [...wordsOf(name), ...wordsOf(address)].some((word) => wanted.has(word));
    };
    return this.places.filter(matches).slice(0, Math.max(0, query.limit));
  }
}
