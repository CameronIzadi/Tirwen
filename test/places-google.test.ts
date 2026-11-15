import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createTirwen } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import type { Database } from "../src/db/client.js";
import { PlaceDesk } from "../src/places/desk.js";
import { GOOGLE_PLACES_FIELD_MASK, GooglePlaces } from "../src/places/google.js";
import { PlaceSearchError } from "../src/places/types.js";
import { freshDatabase } from "./helpers.js";

// Made up for these tests. Not a real key.
const API_KEY = "AIzaSy-test-key-that-must-not-leak";
const QUERY = { what: "zebra-stripe nails", near: "Quuxville NJ", limit: 3 };
// Words a provider or a runtime might write, which no error may repeat.
const PROVIDER_WORDS = "PERMISSION_DENIED consumer project blocked";

// Nothing in this file may reach the network. Every search goes through a fetch the test made.
const realFetch = vi.fn(() => {
  throw new Error("a test reached the real fetch");
});
beforeAll(() => {
  vi.stubGlobal("fetch", realFetch);
});
afterEach(() => {
  expect(realFetch).not.toHaveBeenCalled();
});
afterAll(() => {
  vi.unstubAllGlobals();
});

interface Call {
  url: string;
  init: RequestInit;
}

function fakeFetch(answer: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fn = (async (input: unknown, init?: RequestInit) => {
    const call = { url: String(input), init: init ?? {} };
    calls.push(call);
    return answer(call);
  }) as typeof fetch;
  return { fn, calls };
}

function json(body: unknown, status = 200): Response {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function google(fetchFn: typeof fetch, timeoutMs?: number): GooglePlaces {
  return new GooglePlaces({
    apiKey: API_KEY,
    fetch: fetchFn,
    ...(timeoutMs ? { timeoutMs } : {}),
  });
}

function place(id: string, more: Record<string, unknown> = {}) {
  return {
    id,
    displayName: { text: `Place ${id}`, languageCode: "en" },
    formattedAddress: `${id} Grove St, Hoboken, NJ 07030, USA`,
    nationalPhoneNumber: "(201) 555-0142",
    internationalPhoneNumber: "+1 201-555-0142",
    businessStatus: "OPERATIONAL",
    ...more,
  };
}

/** The error a search ends in, with everything it shows. */
async function failure(search: Promise<unknown>): Promise<{ error: unknown; said: string }> {
  try {
    await search;
  } catch (error) {
    const said: string[] = [];
    for (let at: unknown = error; at instanceof Error; at = at.cause) {
      said.push(at.message, String(at), at.stack ?? "", JSON.stringify(at));
    }
    return { error, said: said.join("\n") };
  }
  throw new Error("nothing was thrown");
}

function expectNothingLeaked(said: string): void {
  for (const secret of [API_KEY, "AIzaSy", QUERY.what, "zebra", QUERY.near, "Quuxville"]) {
    expect(said).not.toContain(secret);
  }
  for (const word of PROVIDER_WORDS.split(" ")) {
    expect(said).not.toContain(word);
  }
}

describe("the request to Google", () => {
  it("is one POST with the key in a header, the field mask and the query as JSON", async () => {
    const { fn, calls } = fakeFetch(() => json({ places: [] }));
    await google(fn).search(QUERY);
    expect(calls).toHaveLength(1);
    const call = calls[0] as Call;
    expect(call.url).toBe("https://places.googleapis.com/v1/places:searchText");
    expect(call.url).not.toContain(API_KEY);
    expect(call.init.method).toBe("POST");
    expect(call.init.headers).toEqual({
      "Content-Type": "application/json",
      "X-Goog-Api-Key": API_KEY,
      "X-Goog-FieldMask":
        "places.id,places.displayName,places.formattedAddress,places.nationalPhoneNumber,places.internationalPhoneNumber,places.businessStatus",
    });
    expect(GOOGLE_PLACES_FIELD_MASK).not.toContain(" ");
    expect(String(call.init.body)).not.toContain(API_KEY);
    expect(JSON.parse(String(call.init.body))).toEqual({
      textQuery: "zebra-stripe nails in Quuxville NJ",
      pageSize: 6,
      languageCode: "en",
      regionCode: "US",
    });
  });

  it("asks for twice the limit, at least 1 and at most 20", async () => {
    const sizes: [number, number][] = [
      [1, 2],
      [3, 6],
      [10, 20],
      [11, 20],
      [50, 20],
      [0, 1],
      [-4, 1],
    ];
    for (const [limit, pageSize] of sizes) {
      const { fn, calls } = fakeFetch(() => json({}));
      await google(fn).search({ ...QUERY, limit });
      expect(JSON.parse(String(calls[0]?.init.body)).pageSize).toBe(pageSize);
    }
  });

  it("goes to another base address when one is given, without a doubled slash", async () => {
    const { fn, calls } = fakeFetch(() => json({}));
    await new GooglePlaces({
      apiKey: API_KEY,
      fetch: fn,
      baseUrl: "https://places.test/",
    }).search(QUERY);
    expect(calls[0]?.url).toBe("https://places.test/v1/places:searchText");
  });
});

describe("reading Google's answer", () => {
  it("maps a listing to its id, name, address and phone", async () => {
    const { fn } = fakeFetch(() => json({ places: [place("a1"), place("b2")] }));
    expect(await google(fn).search(QUERY)).toEqual([
      {
        ref: "a1",
        name: "Place a1",
        address: "a1 Grove St, Hoboken, NJ 07030, USA",
        phone: "+1 201-555-0142",
      },
      {
        ref: "b2",
        name: "Place b2",
        address: "b2 Grove St, Hoboken, NJ 07030, USA",
        phone: "+1 201-555-0142",
      },
    ]);
  });

  it("gives no results for {} and for an empty list", async () => {
    for (const body of [{}, { places: [] }]) {
      const { fn } = fakeFetch(() => json(body));
      expect(await google(fn).search(QUERY)).toEqual([]);
    }
  });

  it("takes a places field that is not a list for a broken answer, not an empty one", async () => {
    for (const body of [{ places: null }, { places: "outage" }, { places: { id: "x" } }]) {
      const { fn } = fakeFetch(() => json(body));
      const error = await google(fn)
        .search(QUERY)
        .then(
          () => undefined,
          (thrown: unknown) => thrown,
        );
      expect(error, JSON.stringify(body)).toBeInstanceOf(PlaceSearchError);
      expect((error as Error).message).toBe("the place search's answer could not be read");
    }
  });

  it("closes the body of an answer it will not read", async () => {
    let cancelled = false;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array([32]));
      },
      cancel() {
        cancelled = true;
      },
    });
    const { fn } = fakeFetch(() => new Response(endless, { status: 503 }));
    const error = await google(fn)
      .search(QUERY)
      .then(
        () => undefined,
        (thrown: unknown) => thrown,
      );
    expect((error as Error).message).toBe("the place search failed (HTTP 503)");
    expect(cancelled).toBe(true);
  });

  it("skips a place that is not operational and keeps one with no status", async () => {
    const { fn } = fakeFetch(() =>
      json({
        places: [
          place("open"),
          place("shut", { businessStatus: "CLOSED_PERMANENTLY" }),
          place("paused", { businessStatus: "CLOSED_TEMPORARILY" }),
          place("soon", { businessStatus: "FUTURE_OPENING" }),
          place("odd", { businessStatus: "operational" }),
          place("silent", { businessStatus: undefined }),
        ],
      }),
    );
    const found = await google(fn).search(QUERY);
    expect(found.map((entry) => entry.ref)).toEqual(["open", "silent"]);
  });

  it("prefers the international number, then the national one, then none", async () => {
    const { fn } = fakeFetch(() =>
      json({
        places: [
          place("both"),
          place("national", { internationalPhoneNumber: undefined }),
          place("neither", { internationalPhoneNumber: undefined, nationalPhoneNumber: undefined }),
          place("numbers", {
            internationalPhoneNumber: 12015550142,
            nationalPhoneNumber: 2015550142,
          }),
          place("mixed", { internationalPhoneNumber: 12015550142 }),
        ],
      }),
    );
    const found = await google(fn).search(QUERY);
    expect(found.map((entry) => entry.phone)).toEqual([
      "+1 201-555-0142",
      "(201) 555-0142",
      null,
      null,
      "(201) 555-0142",
    ]);
  });

  it("does not throw on malformed entries: it skips or passes them on for the desk to drop", async () => {
    const { fn } = fakeFetch(() =>
      json({
        places: [
          null,
          "a string",
          42,
          ["a", "list"],
          { displayName: { text: "No id" } },
          { id: 7, displayName: { text: "Numeric id" } },
          { id: "no-name", formattedAddress: "1 Main St" },
          { id: "odd-name", displayName: "just a string", formattedAddress: 5 },
          place("good"),
        ],
      }),
    );
    const provider = google(fn);
    const found = await provider.search({ ...QUERY, limit: 10 });
    expect(found.map((entry) => entry.ref)).toEqual(["no-name", "odd-name", "good"]);
    expect(found[0]?.name).toBeUndefined();
    expect(found[1]?.address).toBe(5);
    // Behind the desk, only the well-formed one is left.
    const desk = new PlaceDesk({ providers: [provider] });
    const clean = await desk.search({ ...QUERY, limit: 10 });
    expect(clean.map((entry) => entry.ref)).toEqual(["good"]);
  });
});

describe("failures", () => {
  it.each([
    [400, "the place search was refused (HTTP 400)"],
    [403, "the place search was refused (HTTP 403)"],
    [429, "the place search was refused (HTTP 429)"],
    [500, "the place search failed (HTTP 500)"],
    [503, "the place search failed (HTTP 503)"],
    [302, "the place search failed (HTTP 302)"],
  ])("answers HTTP %i in fixed words, once, with nothing leaked", async (status, wording) => {
    const { fn, calls } = fakeFetch(() =>
      json(
        {
          error: {
            code: status,
            message: `${PROVIDER_WORDS}: key ${API_KEY} asked for ${QUERY.what} in ${QUERY.near}`,
            status: "PERMISSION_DENIED",
          },
        },
        status,
      ),
    );
    const { error, said } = await failure(google(fn).search(QUERY));
    expect(error).toBeInstanceOf(PlaceSearchError);
    expect((error as Error).message).toBe(wording);
    expectNothingLeaked(said);
    expect(calls).toHaveLength(1);
  });

  it.each([
    ["not JSON", `<html>${PROVIDER_WORDS} ${API_KEY} zebra-stripe nails Quuxville NJ</html>`],
    ["cut-off JSON", `{"places":[{"id":"${API_KEY}"`],
    ["an empty body", ""],
    ["a list", "[]"],
    ["null", "null"],
    ["a bare string", `"${API_KEY}"`],
  ])("refuses a 200 whose body is %s", async (_what, body) => {
    const { fn, calls } = fakeFetch(() => json(body));
    const { error, said } = await failure(google(fn).search(QUERY));
    expect(error).toBeInstanceOf(PlaceSearchError);
    expect((error as Error).message).toBe("the place search's answer could not be read");
    expectNothingLeaked(said);
    expect(calls).toHaveLength(1);
  });

  it("refuses a body over 1 MB, and reads one just under it", async () => {
    const padding = "x".repeat(1_000_000);
    const over = fakeFetch(() => json(JSON.stringify({ places: [], pad: padding })));
    const { error } = await failure(google(over.fn).search(QUERY));
    expect(error).toBeInstanceOf(PlaceSearchError);
    expect((error as Error).message).toBe("the place search's answer could not be read");
    expect(over.calls).toHaveLength(1);

    const under = fakeFetch(() =>
      json(JSON.stringify({ places: [place("big")], pad: "x".repeat(900_000) })),
    );
    expect((await google(under.fn).search(QUERY)).map((entry) => entry.ref)).toEqual(["big"]);
  });

  it("reads a body that has no stream, under the same cap", async () => {
    const bodyless = (text: string) =>
      ({
        status: 200,
        body: null,
        arrayBuffer: async () => new TextEncoder().encode(text).buffer,
      }) as unknown as Response;
    const small = fakeFetch(() => bodyless(JSON.stringify({ places: [place("plain")] })));
    expect((await google(small.fn).search(QUERY)).map((entry) => entry.ref)).toEqual(["plain"]);
    const large = fakeFetch(() => bodyless(`{"pad":"${"x".repeat(1_000_000)}"}`));
    const { error } = await failure(google(large.fn).search(QUERY));
    expect((error as Error).message).toBe("the place search's answer could not be read");
  });

  it("says only that it could not be reached when fetch throws", async () => {
    const { fn, calls } = fakeFetch(() => {
      throw new TypeError(
        `fetch failed: ${PROVIDER_WORDS} X-Goog-Api-Key: ${API_KEY} body ${QUERY.what} in ${QUERY.near}`,
        { cause: new Error(`getaddrinfo ENOTFOUND ${API_KEY}`) },
      );
    });
    const { error, said } = await failure(google(fn).search(QUERY));
    expect(error).toBeInstanceOf(PlaceSearchError);
    expect((error as Error).message).toBe("the place search could not be reached");
    expect((error as Error).cause).toBeUndefined();
    expectNothingLeaked(said);
    expect(calls).toHaveLength(1);
  });

  it("says only that the answer could not be read when the body breaks off", async () => {
    const { fn } = fakeFetch(
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"places":['));
              controller.error(new Error(`socket closed ${API_KEY} ${QUERY.what}`));
            },
          }),
          { status: 200 },
        ),
    );
    const { error, said } = await failure(google(fn).search(QUERY));
    expect(error).toBeInstanceOf(PlaceSearchError);
    expect((error as Error).message).toBe("the place search's answer could not be read");
    expectNothingLeaked(said);
  });

  it("gives up after its time limit when the transport never answers", async () => {
    let signal: AbortSignal | undefined;
    const { fn, calls } = fakeFetch((call) => {
      signal = call.init.signal ?? undefined;
      return new Promise<Response>(() => {});
    });
    const { error, said } = await failure(google(fn, 20).search(QUERY));
    expect(error).toBeInstanceOf(PlaceSearchError);
    expect((error as Error).message).toBe("the place search did not answer in time");
    expect(signal?.aborted).toBe(true);
    expectNothingLeaked(said);
    expect(calls).toHaveLength(1);
  });

  it("gives up in the same words when the transport obeys the abort with an error of its own", async () => {
    const { fn, calls } = fakeFetch(
      (call) =>
        new Promise<Response>((_resolve, reject) => {
          call.init.signal?.addEventListener("abort", () =>
            reject(new Error(`aborted ${PROVIDER_WORDS} ${API_KEY} ${QUERY.what} ${QUERY.near}`)),
          );
        }),
    );
    const { error, said } = await failure(google(fn, 20).search(QUERY));
    expect(error).toBeInstanceOf(PlaceSearchError);
    expect((error as Error).message).toBe("the place search did not answer in time");
    expectNothingLeaked(said);
    expect(calls).toHaveLength(1);
  });

  it("gives up when the headers came and the body never ends", async () => {
    const { fn } = fakeFetch(() => new Response(new ReadableStream({}), { status: 200 }));
    const { error } = await failure(google(fn, 20).search(QUERY));
    expect((error as Error).message).toBe("the place search did not answer in time");
  });
});

describe("behind the desk", () => {
  it("has its listings cleaned and carries Google's credit line", async () => {
    const { fn } = fakeFetch(() =>
      json({
        places: [
          place("ChIJ-halo_1", {
            displayName: { text: "Halo Nails https://evil.test/claim visit www.evil.test" },
            formattedAddress: "45 Grove St, Hoboken, NJ 07030, USA",
            internationalPhoneNumber: undefined,
            nationalPhoneNumber: "(201) 555-0142",
          }),
          place("ChIJ-shut_2", { businessStatus: "CLOSED_PERMANENTLY" }),
        ],
      }),
    );
    const desk = new PlaceDesk({ providers: [google(fn)] });
    expect(desk.connected).toBe(true);
    expect(desk.credit).toBe("Listings from Google Maps");
    expect(await desk.search(QUERY)).toEqual([
      {
        provider: "google",
        ref: "ChIJ-halo_1",
        name: "Halo Nails visit",
        address: "45 Grove St, Hoboken, NJ 07030, USA",
        phone: "+12015550142",
      },
    ]);
  });

  it("keeps the adapter's fixed words for a failure and nothing else", async () => {
    const { fn } = fakeFetch(() =>
      json({ error: { message: `${PROVIDER_WORDS} ${API_KEY}` } }, 403),
    );
    const desk = new PlaceDesk({ providers: [google(fn)] });
    const { error, said } = await failure(desk.search(QUERY));
    expect(error).toBeInstanceOf(PlaceSearchError);
    expect((error as Error).message).toBe("the place search was refused (HTTP 403)");
    expectNothingLeaked(said);
  });
});

describe("wiring", () => {
  let database: Database;
  beforeAll(async () => {
    database = await freshDatabase();
  });
  afterAll(async () => {
    await database.close();
  });

  it("uses Google and no stand-in when the key is set", async () => {
    const { fn, calls } = fakeFetch(() => json({ places: [place("wired")] }));
    const config = loadConfig({
      TIRWEN_ENV: "development",
      GOOGLE_PLACES_API_KEY: API_KEY,
    } as NodeJS.ProcessEnv);
    const tirwen = createTirwen(config, { database, fetch: fn });
    expect(tirwen.fakePlaces).toBeUndefined();
    // Nothing is asked of Google just by starting.
    expect(calls).toHaveLength(0);
  });

  it("keeps the stand-in when no key is set, and when providers are given by hand", () => {
    const none = createTirwen(loadConfig({ TIRWEN_ENV: "development" } as NodeJS.ProcessEnv), {
      database,
    });
    expect(none.fakePlaces).toBeDefined();
    const config = loadConfig({
      TIRWEN_ENV: "development",
      GOOGLE_PLACES_API_KEY: API_KEY,
    } as NodeJS.ProcessEnv);
    const byHand = createTirwen(config, { database, placeProviders: [] });
    expect(byHand.fakePlaces).toBeUndefined();
  });
});
