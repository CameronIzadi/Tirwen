import { createHash } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { FAKE_PICTURE_COST_MICROS, FakeImageMaker } from "../src/pictures/maker-fake.js";
import {
  OPENAI_IMAGE_FALLBACK_MICROS,
  OpenAIImageMaker,
  type OpenAIImageMakerOptions,
} from "../src/pictures/maker-openai.js";
import { type MakeRequest, MakerRefused } from "../src/pictures/types.js";

// Made up for these tests. Not a real key.
const API_KEY = "sk-test-key-that-must-not-leak";
const PROMPT = "a quuxberry wool coat over the zebra-stripe dress";
// Words a provider or a runtime might write, which no error may repeat.
const PROVIDER_WORDS = "MARKER-provider-words-xyzzy";
const KEY = "make:7:1";

// Bytes chosen so that their base64 is easy to find in an error: "UElDVFVSRS1PTkUt..."
const FIRST = new TextEncoder().encode("PICTURE-ONE-bytes-of-her-photo");
const SECOND = new TextEncoder().encode("PICTURE-TWO-bytes-of-her-dress");
const FIRST_B64 = Buffer.from(FIRST).toString("base64");
const SECOND_B64 = Buffer.from(SECOND).toString("base64");

const MADE = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9]);
const MADE_B64 = Buffer.from(MADE).toString("base64");

// Nothing in this file may reach the network. Every request goes through a fetch the test made.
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

function request(more: Partial<MakeRequest> = {}): MakeRequest {
  return {
    prompt: PROMPT,
    references: [
      { bytes: FIRST, mediaType: "image/jpeg" },
      { bytes: SECOND, mediaType: "image/png" },
    ],
    size: "1024x1536",
    quality: "medium",
    ...more,
  };
}

function openai(fetchFn: typeof fetch, more: Partial<OpenAIImageMakerOptions> = {}) {
  return new OpenAIImageMaker({ apiKey: API_KEY, fetch: fetchFn, ...more });
}

function picture(more: Record<string, unknown> = {}) {
  return {
    created: 1,
    data: [{ b64_json: MADE_B64 }],
    output_format: "jpeg",
    quality: "medium",
    size: "1024x1536",
    note: PROVIDER_WORDS,
    ...more,
  };
}

/** An error body as OpenAI might write one, quoting everything an error must not repeat. */
function errorBody(code?: string) {
  return {
    error: {
      message: `${PROVIDER_WORDS} for key ${API_KEY} and prompt ${PROMPT}`,
      type: "image_generation_user_error",
      ...(code ? { code } : {}),
    },
  };
}

/** The error a request ends in, with everything it shows. */
async function failure(making: Promise<unknown>): Promise<{ error: Error; said: string }> {
  try {
    await making;
  } catch (error) {
    if (!(error instanceof Error)) {
      throw new Error("something that is not an error was thrown");
    }
    const said: string[] = [];
    for (let at: unknown = error; at instanceof Error; at = at.cause) {
      said.push(at.message, String(at), JSON.stringify(at), JSON.stringify(Object.entries(at)));
    }
    return { error, said: said.join("\n") };
  }
  throw new Error("nothing was thrown");
}

function expectNothingLeaked(error: Error, said: string): void {
  expect(error.cause).toBeUndefined();
  for (const secret of [
    API_KEY,
    "sk-test",
    PROMPT,
    "quuxberry",
    "zebra",
    PROVIDER_WORDS,
    "xyzzy",
    FIRST_B64,
    FIRST_B64.slice(0, 16),
    SECOND_B64,
    SECOND_B64.slice(0, 16),
    "PICTURE-ONE",
    MADE_B64,
  ]) {
    expect(said).not.toContain(secret);
  }
}

function sentBody(call: Call | undefined): Record<string, unknown> {
  return JSON.parse(String(call?.init.body)) as Record<string, unknown>;
}

describe("the stand-in image maker", () => {
  it("returns a real JPEG and records the request with its key", async () => {
    const maker = new FakeImageMaker();
    const asked = request();
    const made = await maker.make(asked, KEY);

    expect(made.mediaType).toBe("image/jpeg");
    expect(made.costMicros).toBe(34_000);
    expect(made.costMicros).toBe(FAKE_PICTURE_COST_MICROS);
    expect(made.bytes.byteLength).toBeGreaterThan(300);
    expect(made.bytes.byteLength).toBeLessThan(2100);
    expect([...made.bytes.slice(0, 3)]).toEqual([0xff, 0xd8, 0xff]);
    expect([...made.bytes.slice(-2)]).toEqual([0xff, 0xd9]);

    expect(maker.attempts).toBe(1);
    expect(maker.made).toEqual([{ request: asked, idempotencyKey: KEY }]);
    expect(maker.name).toBe("fake-maker");
    expect(maker.sizes).toEqual(["1024x1536", "1024x1024", "1536x1024"]);
    expect(maker.maxReferences).toBe(16);
  });

  it("gives each request its own copy of the picture", async () => {
    const maker = new FakeImageMaker();
    const one = await maker.make(request(), "a");
    one.bytes.fill(0);
    const two = await maker.make(request(), "b");
    expect([...two.bytes.slice(0, 3)]).toEqual([0xff, 0xd8, 0xff]);
  });

  it("refuses when told to, and nothing is made", async () => {
    const maker = new FakeImageMaker();
    maker.mode = "refuse";
    const { error } = await failure(maker.make(request(), KEY));
    expect(error).toBeInstanceOf(MakerRefused);
    expect((error as MakerRefused).underItsRules).toBe(false);
    expect(maker.attempts).toBe(1);
    expect(maker.made).toEqual([]);
  });

  it("refuses under its rules when told to", async () => {
    const maker = new FakeImageMaker();
    maker.mode = "refuse_rules";
    const { error } = await failure(maker.make(request(), KEY));
    expect(error).toBeInstanceOf(MakerRefused);
    expect((error as MakerRefused).underItsRules).toBe(true);
    expect(maker.made).toEqual([]);
  });

  it("fails like a timeout when told to: a plain error, not a refusal", async () => {
    const maker = new FakeImageMaker();
    maker.mode = "unknown";
    const { error } = await failure(maker.make(request(), KEY));
    expect(error).not.toBeInstanceOf(MakerRefused);
    expect(maker.attempts).toBe(1);
    expect(maker.made).toEqual([]);
  });

  it("lets a test fail one picture of several", async () => {
    const maker = new FakeImageMaker();
    const seen: number[] = [];
    maker.modeFor = (_request, n) => {
      seen.push(n);
      return n === 2 ? "unknown" : n === 3 ? "refuse_rules" : "ok";
    };
    await maker.make(request({ prompt: "one" }), "k1");
    await expect(maker.make(request({ prompt: "two" }), "k2")).rejects.toThrow();
    await expect(maker.make(request({ prompt: "three" }), "k3")).rejects.toBeInstanceOf(
      MakerRefused,
    );
    await maker.make(request({ prompt: "four" }), "k4");

    expect(seen).toEqual([1, 2, 3, 4]);
    expect(maker.attempts).toBe(4);
    expect(maker.made.map((entry) => entry.idempotencyKey)).toEqual(["k1", "k4"]);
    expect(maker.made.map((entry) => entry.request.prompt)).toEqual(["one", "four"]);
  });

  it("can pick the mode from the request itself", async () => {
    const maker = new FakeImageMaker();
    maker.mode = "refuse";
    maker.modeFor = (asked) => (asked.prompt === "good" ? "ok" : "refuse");
    await expect(maker.make(request({ prompt: "bad" }), "a")).rejects.toBeInstanceOf(MakerRefused);
    await expect(maker.make(request({ prompt: "good" }), "b")).resolves.toBeDefined();
  });

  it("runs the hook before it answers", async () => {
    const maker = new FakeImageMaker();
    const order: string[] = [];
    maker.whileMaking = async (asked) => {
      order.push(`making ${asked.prompt} with ${maker.made.length} made`);
    };
    await maker.make(request({ prompt: "one" }), KEY);
    order.push("answered");
    expect(order).toEqual(["making one with 0 made", "answered"]);

    maker.mode = "refuse";
    await expect(maker.make(request({ prompt: "two" }), KEY)).rejects.toBeInstanceOf(MakerRefused);
    expect(order).toHaveLength(3);
  });
});

describe("the OpenAI image maker: the request", () => {
  it("sends one request with the documented address, headers and body", async () => {
    const { fn, calls } = fakeFetch(() => json(picture()));
    const maker = openai(fn);
    const made = await maker.make(request(), KEY);

    expect(calls).toHaveLength(1);
    const call = calls[0];
    expect(call?.url).toBe("https://api.openai.com/v1/images/edits");
    expect(call?.init.method).toBe("POST");
    expect(call?.init.redirect).toBe("error");
    expect(call?.init.headers).toEqual({
      Authorization: `Bearer ${API_KEY}`,
      "Content-Type": "application/json",
      "X-Client-Request-Id": createHash("sha256").update(KEY).digest("hex").slice(0, 32),
    });
    expect(sentBody(call)).toEqual({
      model: "gpt-image-2.5-sunburst",
      prompt: PROMPT,
      images: [
        { image_url: `data:image/jpeg;base64,${FIRST_B64}` },
        { image_url: `data:image/png;base64,${SECOND_B64}` },
      ],
      n: 1,
      size: "1024x1536",
      quality: "medium",
      output_format: "jpeg",
      moderation: "auto",
    });

    expect(made.mediaType).toBe("image/jpeg");
    expect([...made.bytes]).toEqual([...MADE]);
    expect(maker.name).toBe("openai-images");
    expect(maker.sizes).toEqual(["1024x1536", "1024x1024", "1536x1024"]);
    expect(maker.maxReferences).toBe(16);
  });

  it("keeps the key out of the address and the body", async () => {
    const { fn, calls } = fakeFetch(() => json(picture()));
    await openai(fn).make(request(), KEY);
    expect(calls[0]?.url).not.toContain(API_KEY);
    expect(String(calls[0]?.init.body)).not.toContain(API_KEY);
    // Our own key for the request is not shown either: only a hash of it is.
    expect(JSON.stringify(calls[0]?.init.headers)).not.toContain(KEY);
  });

  it("sends the safety identifier only when one is given", async () => {
    const { fn, calls } = fakeFetch(() => json(picture()));
    const maker = openai(fn);
    await maker.make(request(), "a");
    await maker.make(request({ safetyId: undefined }), "b");
    await maker.make(request({ safetyId: "c0ffee" }), "c");

    expect("safety_identifier" in sentBody(calls[0])).toBe(false);
    expect("safety_identifier" in sentBody(calls[1])).toBe(false);
    expect(sentBody(calls[2]).safety_identifier).toBe("c0ffee");
  });

  it("uses the base address, the model and the quality it is given", async () => {
    const { fn, calls } = fakeFetch(() => json(picture()));
    const maker = openai(fn, { baseUrl: "https://example.test/v9/", model: "gpt-image-test" });
    await maker.make(request({ quality: "high", size: "1024x1024" }), KEY);
    expect(calls[0]?.url).toBe("https://example.test/v9/images/edits");
    expect(sentBody(calls[0])).toMatchObject({
      model: "gpt-image-test",
      quality: "high",
      size: "1024x1024",
    });
  });
});

describe("the OpenAI image maker: refusals before anything is sent", () => {
  const big = new Uint8Array(15_728_640);
  const cases: [string, MakeRequest][] = [
    ["an empty prompt", request({ prompt: "" })],
    ["a prompt of spaces", request({ prompt: "   " })],
    ["a prompt over 32,000 characters", request({ prompt: "x".repeat(32_001) })],
    ["no reference", request({ references: [] })],
    [
      "more than 16 references",
      request({
        references: Array.from({ length: 17 }, () => ({ bytes: FIRST, mediaType: "image/jpeg" })),
      }),
    ],
    ["a GIF", request({ references: [{ bytes: FIRST, mediaType: "image/gif" }] })],
    ["an SVG", request({ references: [{ bytes: FIRST, mediaType: "image/svg+xml" }] })],
    ["a type in capitals", request({ references: [{ bytes: FIRST, mediaType: "IMAGE/JPEG" }] })],
    ["a reference too large", request({ references: [{ bytes: big, mediaType: "image/jpeg" }] })],
    ["a size it does not take", request({ size: "2048x2048" })],
    ["the size auto", request({ size: "auto" })],
    ["a quality it does not take", request({ quality: "max" as MakeRequest["quality"] })],
  ];

  for (const [name, asked] of cases) {
    it(`${name} makes no request`, async () => {
      const { fn, calls } = fakeFetch(() => json(picture()));
      const { error, said } = await failure(openai(fn).make(asked, KEY));
      expect(calls).toHaveLength(0);
      expect(error).toBeInstanceOf(MakerRefused);
      expect((error as MakerRefused).underItsRules).toBe(false);
      expect(error.message).toContain("was not sent");
      expectNothingLeaked(error, said);
    });
  }

  it("takes the limits themselves", async () => {
    const { fn, calls } = fakeFetch(() => json(picture()));
    const maker = openai(fn);
    // "data:image/jpeg;base64," is 23 characters, so these bytes make an address of
    // exactly 20,971,520 characters only if the limit is counted on the whole address.
    const fits = new Uint8Array(15_728_640 - 18);
    await maker.make(
      request({
        prompt: "x".repeat(32_000),
        references: [
          { bytes: fits, mediaType: "image/webp" },
          ...Array.from({ length: 15 }, () => ({ bytes: FIRST, mediaType: "image/jpeg" })),
        ],
      }),
      KEY,
    );
    expect(calls).toHaveLength(1);
  });
});

describe("the OpenAI image maker: reading the answer", () => {
  it("counts the cost from the full token counts", async () => {
    const usage = {
      input_tokens: 2100,
      input_tokens_details: { text_tokens: 100, image_tokens: 2000 },
      output_tokens: 343,
      total_tokens: 2443,
    };
    const { fn } = fakeFetch(() => json(picture({ usage })));
    const made = await openai(fn).make(request(), KEY);
    expect(made.costMicros).toBe(100 * 5 + 2000 * 8 + 343 * 30);
    expect(made.costMicros).toBe(26_790);
  });

  it("counts all input at the picture rate when the split is missing", async () => {
    const { fn } = fakeFetch(() =>
      json(picture({ usage: { input_tokens: 2100, output_tokens: 343 } })),
    );
    const made = await openai(fn).make(request(), KEY);
    expect(made.costMicros).toBe(2100 * 8 + 343 * 30);
  });

  it("does the same when the split is not whole numbers", async () => {
    const usage = {
      input_tokens: 2100,
      input_tokens_details: { text_tokens: "100", image_tokens: 2000.5 },
      output_tokens: 343,
    };
    const { fn } = fakeFetch(() => json(picture({ usage })));
    const made = await openai(fn).make(request(), KEY);
    expect(made.costMicros).toBe(2100 * 8 + 343 * 30);
  });

  it("uses the stand-in figure for the quality when usage is missing or not sane", async () => {
    expect(OPENAI_IMAGE_FALLBACK_MICROS).toEqual({ low: 20_000, medium: 40_000, high: 60_000 });
    const broken: unknown[] = [
      undefined,
      null,
      "many",
      [],
      {},
      { input_tokens: 2100 },
      { output_tokens: 343 },
      { input_tokens: 2100, output_tokens: -1 },
      { input_tokens: 2100, output_tokens: 1.5 },
      { input_tokens: 2100, output_tokens: 1e12 },
      { input_tokens: 1e12, output_tokens: 343 },
      { input_tokens: "2100", output_tokens: 343 },
    ];
    for (const usage of broken) {
      for (const quality of ["low", "medium", "high"] as const) {
        const { fn } = fakeFetch(() => json(picture({ usage })));
        const made = await openai(fn).make(request({ quality }), KEY);
        expect(made.costMicros).toBe(OPENAI_IMAGE_FALLBACK_MICROS[quality]);
        expect([...made.bytes]).toEqual([...MADE]);
      }
    }
  });

  const unreadable: [string, () => Response][] = [
    ["a body that is not JSON", () => json(`<html>${PROVIDER_WORDS}</html>`)],
    ["an empty body", () => new Response("", { status: 200 })],
    ["a list", () => json([PROVIDER_WORDS])],
    ["no data", () => json({ created: 1, note: PROVIDER_WORDS })],
    ["data that is not a list", () => json(picture({ data: { b64_json: MADE_B64 } }))],
    ["an empty list", () => json(picture({ data: [] }))],
    [
      "an address in place of a picture",
      () => json(picture({ data: [{ url: "https://x.test/a" }] })),
    ],
    ["an empty picture", () => json(picture({ data: [{ b64_json: "" }] }))],
    ["a picture that is not a string", () => json(picture({ data: [{ b64_json: 7 }] }))],
    [
      "a picture that is not base64",
      () => json(picture({ data: [{ b64_json: `${PROVIDER_WORDS} !!` }] })),
    ],
    ["base64 cut short", () => json(picture({ data: [{ b64_json: "abcde" }] }))],
  ];

  for (const [name, answer] of unreadable) {
    it(`HTTP 200 with ${name} is an unknown outcome, not a refusal`, async () => {
      const { fn, calls } = fakeFetch(answer);
      const { error, said } = await failure(openai(fn).make(request(), KEY));
      expect(error).not.toBeInstanceOf(MakerRefused);
      expect(error.message).toContain("not known");
      expect(calls).toHaveLength(1);
      expectNothingLeaked(error, said);
    });
  }

  it("a 400 with the moderation code is a refusal under its rules", async () => {
    const { fn, calls } = fakeFetch(() => json(errorBody("moderation_blocked"), 400));
    const { error, said } = await failure(openai(fn).make(request(), KEY));
    expect(error).toBeInstanceOf(MakerRefused);
    expect((error as MakerRefused).underItsRules).toBe(true);
    expect(error.message).toContain("HTTP 400");
    expect(calls).toHaveLength(1);
    expectNothingLeaked(error, said);
  });

  const plain400: [string, () => Response][] = [
    ["another code", () => json(errorBody("invalid_value"), 400)],
    ["no code", () => json(errorBody(), 400)],
    ["a body that is not JSON", () => json(`moderation_blocked ${PROVIDER_WORDS}`, 400)],
    ["the code in the wrong place", () => json({ code: "moderation_blocked" }, 400)],
    ["no body", () => new Response(null, { status: 400 })],
  ];
  for (const [name, answer] of plain400) {
    it(`a 400 with ${name} is an ordinary refusal`, async () => {
      const { fn, calls } = fakeFetch(answer);
      const { error, said } = await failure(openai(fn).make(request(), KEY));
      expect(error).toBeInstanceOf(MakerRefused);
      expect((error as MakerRefused).underItsRules).toBe(false);
      expect(error.message).toContain("HTTP 400");
      expect(calls).toHaveLength(1);
      expectNothingLeaked(error, said);
    });
  }

  for (const status of [401, 403, 404, 413, 422, 429]) {
    it(`HTTP ${status} is a refusal: nothing was made`, async () => {
      // The moderation code counts only on a 400.
      const { fn, calls } = fakeFetch(() => json(errorBody("moderation_blocked"), status));
      const { error, said } = await failure(openai(fn).make(request(), KEY));
      expect(error).toBeInstanceOf(MakerRefused);
      expect((error as MakerRefused).underItsRules).toBe(false);
      expect(error.message).toContain(`HTTP ${status}`);
      expect(calls).toHaveLength(1);
      expectNothingLeaked(error, said);
    });
  }

  for (const status of [201, 202, 402, 408, 409, 418, 500, 502, 503, 504]) {
    it(`HTTP ${status} is an unknown outcome`, async () => {
      const { fn, calls } = fakeFetch(() => json(picture({ error: errorBody().error }), status));
      const { error, said } = await failure(openai(fn).make(request(), KEY));
      expect(error).not.toBeInstanceOf(MakerRefused);
      expect(error.message).toContain(`HTTP ${status}`);
      expect(error.message).toContain("not known");
      expect(calls).toHaveLength(1);
      expectNothingLeaked(error, said);
    });
  }

  it("a broken connection is an unknown outcome and keeps none of the runtime's words", async () => {
    const { fn, calls } = fakeFetch(() => {
      throw new TypeError(`fetch failed: ${PROVIDER_WORDS} ${API_KEY} ${PROMPT}`);
    });
    const { error, said } = await failure(openai(fn).make(request(), KEY));
    expect(error).not.toBeInstanceOf(MakerRefused);
    expect(error.constructor).toBe(Error);
    expect(calls).toHaveLength(1);
    expectNothingLeaked(error, said);
  });

  it("a body that breaks while it is read is an unknown outcome", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"data":[{"b64_json":"'));
        controller.error(new Error(`socket hang up ${PROVIDER_WORDS}`));
      },
    });
    const { fn, calls } = fakeFetch(() => new Response(stream, { status: 200 }));
    const { error, said } = await failure(openai(fn).make(request(), KEY));
    expect(error).not.toBeInstanceOf(MakerRefused);
    expect(calls).toHaveLength(1);
    expectNothingLeaked(error, said);
  });

  it("a request that is never answered ends as an unknown outcome, with one request made", async () => {
    let signal: AbortSignal | undefined;
    const { fn, calls } = fakeFetch((call) => {
      signal = call.init.signal ?? undefined;
      return new Promise<Response>(() => {});
    });
    const { error, said } = await failure(openai(fn, { timeoutMs: 30 }).make(request(), KEY));
    expect(error).not.toBeInstanceOf(MakerRefused);
    expect(error.constructor).toBe(Error);
    expect(error.message).toContain("in time");
    expect(signal?.aborted).toBe(true);
    expect(calls).toHaveLength(1);
    expectNothingLeaked(error, said);
  });

  it("the time limit also covers the reading of the body", async () => {
    // The headers arrive at once and the body never ends.
    const { fn, calls } = fakeFetch(
      () => new Response(new ReadableStream<Uint8Array>({ start() {} }), { status: 200 }),
    );
    const { error } = await failure(openai(fn, { timeoutMs: 30 }).make(request(), KEY));
    expect(error).not.toBeInstanceOf(MakerRefused);
    expect(error.message).toContain("in time");
    expect(calls).toHaveLength(1);
  });

  it("never makes a second request, whatever the first one came to", async () => {
    const answers: (() => Response)[] = [
      () => json(picture()),
      () => json(errorBody("moderation_blocked"), 400),
      () => json(errorBody(), 429),
      () => json(errorBody(), 500),
      () => json("not json"),
      () => {
        throw new Error("reset");
      },
    ];
    for (const answer of answers) {
      const { fn, calls } = fakeFetch(answer);
      await openai(fn)
        .make(request(), KEY)
        .catch(() => {});
      expect(calls).toHaveLength(1);
    }
  });
});
