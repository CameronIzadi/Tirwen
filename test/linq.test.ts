import { createHmac } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { ModelRequest, ModelResponse } from "../src/agent/model.js";
import { type Script, ScriptedModel, call as toolCall } from "../src/agent/models/scripted.js";
import { createTirwen, type Tirwen } from "../src/app.js";
import { FakeMessaging, FakeVoice } from "../src/channels/fake.js";
import {
  decodeLinqSecret,
  LINQ_MEDIA_ONLY_BODY,
  LINQ_TOO_LONG_BODY,
  LINQ_UNREADABLE_PART_BODY,
  LinqMessaging,
  readLinqEvent,
  verifyLinqSignature,
} from "../src/channels/linq.js";
import { DefiniteFailure } from "../src/channels/types.js";
import { loadConfig } from "../src/config.js";
import { ManualClock } from "../src/core/clock.js";
import type { Database } from "../src/db/client.js";
import { actions, businesses, customerIdentities, events, messages } from "../src/db/schema.js";
import { customerScope, systemRun } from "../src/db/scope.js";
import { Vault } from "../src/secrets/vault.js";
import { freshDatabase, knownBusinessId, newPhone, replyOnce, toolOutputs } from "./helpers.js";

// Made up for these tests. None of them is a real key, secret or number.
const API_KEY = "linq-test-key-that-must-not-leak";
const SECRET = `whsec_${Buffer.alloc(32, 9).toString("base64")}`;
const OTHER_SECRET = `whsec_${Buffer.alloc(32, 4).toString("base64")}`;
const OUR_NUMBER = "+15550109999";
const CHATS_URL = "https://api.linqapp.com/api/partner/v3/chats";

let database: Database;
// Nothing in this file may reach the network. Every send goes through a fetch the test made.
const realFetch = vi.fn(() => {
  throw new Error("a test reached the real fetch");
});
beforeAll(async () => {
  database = await freshDatabase();
  vi.stubGlobal("fetch", realFetch);
});
afterEach(() => {
  expect(realFetch).not.toHaveBeenCalled();
  vi.restoreAllMocks();
});
afterAll(async () => {
  vi.unstubAllGlobals();
  await database.close();
});

/**
 * The signature as Linq's documentation computes it, copied from the Node sample on its
 * webhooks page. Written apart from the code under test on purpose.
 */
function docsSignature(secret: string, msgId: string, timestamp: string, rawBody: string): string {
  const secretStr = secret.startsWith("whsec_") ? secret.slice(6) : secret;
  const keyBytes = Buffer.from(secretStr, "base64");
  const signedContent = `${msgId}.${timestamp}.${rawBody}`;
  return createHmac("sha256", keyBytes).update(signedContent).digest("base64");
}

interface Call {
  url: string;
  init: RequestInit;
  json: {
    from: string;
    to: string[];
    message: { parts: Record<string, string>[]; idempotency_key: string };
  };
}

function fakeFetch(answer: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fn = (async (input: unknown, init?: RequestInit) => {
    const call = { url: String(input), init: init ?? {}, json: JSON.parse(String(init?.body)) };
    calls.push(call);
    return answer(call);
  }) as typeof fetch;
  return { fn, calls };
}

/** A message id in the form Linq documents. */
const uuid = (n: number) => `69a37c7d-af4f-4b5e-af42-${String(n).padStart(12, "0")}`;

let accepted = 0;
function acceptedResponse(id?: string): Response {
  accepted += 1;
  return new Response(
    JSON.stringify({
      chat: {
        id: "chat-1",
        message: { id: id ?? uuid(accepted), delivery_status: "pending" },
      },
    }),
    { status: 201 },
  );
}

function linqError(status: number, code: number, message = "Linq said no"): Response {
  return new Response(
    JSON.stringify({
      success: false,
      error: { status, code, message, doc_url: "https://docs.linqapp.com/error/" },
      trace_id: "trace-1",
    }),
    { status },
  );
}

async function outcome(work: Promise<unknown>): Promise<{ definite: boolean; message: string }> {
  try {
    await work;
  } catch (error) {
    if (!(error instanceof Error)) {
      throw new Error("something other than an Error was thrown");
    }
    return { definite: error instanceof DefiniteFailure, message: `${error.message} ${error}` };
  }
  throw new Error("the send did not fail");
}

function adapter(fetchFn: typeof fetch, timeoutMs?: number): LinqMessaging {
  return new LinqMessaging({
    apiKey: API_KEY,
    fromNumber: OUR_NUMBER,
    fetch: fetchFn,
    ...(timeoutMs ? { timeoutMs } : {}),
  });
}

const hello = { to: "+15550101234", channel: "imessage" as const, body: "Hello" };

describe("the Linq adapter", () => {
  it("sends one request to /v3/chats with the key inside the message", async () => {
    const { fn, calls } = fakeFetch(() => acceptedResponse(uuid(901)));
    const sent = await adapter(fn).send(
      { ...hello, media: [{ url: "https://cdn.test/a.jpg" }, { url: "https://cdn.test/b.png" }] },
      "action-key-1",
    );
    expect(sent).toEqual({ providerRef: uuid(901) });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(CHATS_URL);
    expect(calls[0]?.init.method).toBe("POST");
    expect(calls[0]?.init.redirect).toBe("error");
    expect(calls[0]?.init.headers).toEqual({
      Authorization: `Bearer ${API_KEY}`,
      "Content-Type": "application/json",
    });
    expect(calls[0]?.json).toEqual({
      from: OUR_NUMBER,
      to: ["+15550101234"],
      message: {
        parts: [
          { type: "text", value: "Hello" },
          { type: "media", url: "https://cdn.test/a.jpg" },
          { type: "media", url: "https://cdn.test/b.png" },
        ],
        idempotency_key: "action-key-1",
      },
    });
  });

  it("uses the base address it was given", async () => {
    const { fn, calls } = fakeFetch(() => acceptedResponse());
    const linq = new LinqMessaging({
      apiKey: API_KEY,
      fromNumber: OUR_NUMBER,
      baseUrl: "https://linq.test/partner/",
      fetch: fn,
    });
    await linq.send(hello, "k");
    expect(calls[0]?.url).toBe("https://linq.test/partner/v3/chats");
  });

  it("takes any 2xx with a message id as accepted", async () => {
    for (const status of [200, 201, 202]) {
      const { fn } = fakeFetch(
        () => new Response(JSON.stringify({ chat: { message: { id: uuid(status) } } }), { status }),
      );
      expect(await adapter(fn).send(hello, "k")).toEqual({ providerRef: uuid(status) });
    }
  });

  it.each([
    ["a body that is not JSON", "<html>ok</html>"],
    ["an empty body", ""],
    ["JSON with no message id", JSON.stringify({ chat: { id: "chat-1" } })],
    ["an empty message id", JSON.stringify({ chat: { message: { id: "" } } })],
    ["a message id that is not a string", JSON.stringify({ chat: { message: { id: 7 } } })],
    ["the id in another place", JSON.stringify({ message: { id: uuid(1) } })],
    [
      "an id that is not a UUID",
      JSON.stringify({
        chat: { message: { id: "NOT_AN_ID_abcdefghijklmnopqrstuvwxyz0123456789" } },
      }),
    ],
    [
      "a UUID with more after it",
      JSON.stringify({ chat: { message: { id: `${uuid(1)}NOT_AN_ID` } } }),
    ],
    [
      "a UUID after a line break",
      JSON.stringify({ chat: { message: { id: `NOT_AN_ID\n${uuid(1)}` } } }),
    ],
  ])("calls a 2xx with %s unknown", async (_name, body) => {
    const { fn, calls } = fakeFetch(() => new Response(body, { status: 201 }));
    const result = await outcome(adapter(fn).send(hello, "k"));
    expect(result.definite).toBe(false);
    expect(result.message).not.toContain("NOT_AN_ID");
    expect(calls).toHaveLength(1);
  });

  // Every pair Linq's error pages give for a send that was turned down before queueing.
  it.each([
    [400, 1001],
    [400, 1002],
    [400, 1003],
    [400, 1004],
    [400, 1005],
    [400, 5004],
    [400, 5005],
    [400, 5006],
    [400, 5007],
    [401, 2004],
    [403, 2005],
    [403, 2006],
    [403, 2008],
    [403, 2011],
    [403, 2024],
    [403, 2026],
    [403, 2027],
    [403, 2032],
    [403, 2033],
    [429, 1007],
  ])("calls HTTP %i with Linq's whole error body and code %i a refusal", async (status, code) => {
    const { fn, calls } = fakeFetch(() => linqError(status, code, "words written by Linq"));
    const result = await outcome(adapter(fn).send(hello, "k"));
    expect(result.definite).toBe(true);
    expect(result.message).toContain(`HTTP ${status}`);
    expect(result.message).toContain(`Linq code ${code}`);
    expect(result.message).not.toContain("words written by Linq");
    expect(calls).toHaveLength(1);
  });

  // Each of these has a status Linq refuses with, and still does not prove a refusal.
  const complete = (inner: number, code: unknown) =>
    JSON.stringify({ success: false, error: { status: inner, code, message: "m", doc_url: "d" } });
  it.each([
    [
      "403 with a code and nothing else",
      403,
      JSON.stringify({ success: false, error: { code: 4006 } }),
    ],
    [
      "400 that says 504 inside and that the message may still go out",
      400,
      JSON.stringify({
        success: false,
        error: { status: 504, code: 4006, message: "Message may still go out" },
      }),
    ],
    ["403 with delivery code 4008", 403, complete(403, 4008)],
    ["400 with code 2009, which Linq gives only with 409", 400, complete(400, 2009)],
    ["403 with code 2999, which Linq does not document", 403, complete(403, 2999)],
    ["403 with code 1005, which belongs to 400", 403, complete(403, 1005)],
    ["400 with code 2024, which belongs to 403", 400, complete(400, 2024)],
    ["401 with code 1007, which belongs to 429", 401, complete(401, 1007)],
    ["422 with code 1003, which Linq's page gives with 400", 422, complete(422, 1003)],
    ["422 with code 4005, which arrives later", 422, complete(422, 4005)],
    [
      "403 with no doc address",
      403,
      JSON.stringify({ success: false, error: { status: 403, code: 2024, message: "m" } }),
    ],
    ["403 with server code 3001", 403, complete(403, 3001)],
    ["403 with a code below Linq's ranges", 403, complete(403, 999)],
    ["403 with a code that is not whole", 403, complete(403, 2024.5)],
    ["403 with the code as text", 403, complete(403, "2024")],
    ["403 that says 401 inside", 403, complete(401, 2024)],
    [
      "403 with no message",
      403,
      JSON.stringify({ success: false, error: { status: 403, code: 2024, doc_url: "d" } }),
    ],
    [
      "403 with success not false",
      403,
      JSON.stringify({
        success: true,
        error: { status: 403, code: 2024, message: "m", doc_url: "d" },
      }),
    ],
  ])("calls HTTP %s unknown", async (_name, status, body) => {
    const { fn, calls } = fakeFetch(() => new Response(body, { status }));
    const result = await outcome(adapter(fn).send(hello, "k"));
    expect(result.definite).toBe(false);
    expect(result.message).toContain(`HTTP ${status}`);
    expect(calls).toHaveLength(1);
  });

  it.each([
    ["success false", { success: false, chat: { message: { id: uuid(1) } } }],
    ["an error object", { error: { code: 4006 }, chat: { message: { id: uuid(1) } } }],
    ["an error that is only text", { error: "failed", chat: { message: { id: uuid(1) } } }],
  ])("calls a 2xx that carries a message id and %s unknown", async (_name, body) => {
    const { fn, calls } = fakeFetch(() => new Response(JSON.stringify(body), { status: 201 }));
    expect((await outcome(adapter(fn).send(hello, "k"))).definite).toBe(false);
    expect(calls).toHaveLength(1);
  });

  it("takes a 2xx whose error field is null as accepted", async () => {
    const { fn } = fakeFetch(
      () =>
        new Response(
          JSON.stringify({ success: true, error: null, chat: { message: { id: uuid(2) } } }),
          { status: 201 },
        ),
    );
    expect(await adapter(fn).send(hello, "k")).toEqual({ providerRef: uuid(2) });
  });

  it.each([400, 401, 403, 422, 429])(
    "calls HTTP %i without Linq's error body unknown, because it is not clear who answered",
    async (status) => {
      const bodies = [
        "<html>Blocked by the proxy</html>",
        "",
        JSON.stringify({ error: "denied" }),
        JSON.stringify({ success: true, error: { code: 2024 } }),
        JSON.stringify({ success: false, error: { code: "2024" } }),
        JSON.stringify({ success: false }),
        "null",
      ];
      for (const body of bodies) {
        const { fn, calls } = fakeFetch(() => new Response(body, { status }));
        const result = await outcome(adapter(fn).send(hello, "k"));
        expect(result.definite).toBe(false);
        expect(calls).toHaveLength(1);
      }
    },
  );

  it.each([
    [404, 2001],
    [408, 3005],
    [409, 2009],
    [402, 1001],
    [410, 1001],
    [500, 3001],
    [502, 3001],
    [503, 4004],
    [504, 3005],
  ])("calls HTTP %i unknown even with Linq's error body", async (status, code) => {
    const { fn, calls } = fakeFetch(() => linqError(status, code));
    const result = await outcome(adapter(fn).send(hello, "k"));
    expect(result.definite).toBe(false);
    expect(result.message).toContain(`HTTP ${status}`);
    expect(calls).toHaveLength(1);
  });

  it("calls a 5xx, a redirect and a 1xx with no readable body unknown", async () => {
    const answers: (() => Response)[] = [
      () => new Response("Bad Gateway", { status: 502 }),
      () => new Response(null, { status: 302, headers: { Location: "https://elsewhere.test/" } }),
      () => new Response(null, { status: 304 }),
      // A Response cannot be built with a 1xx status, so this one is a bare stand-in.
      () => ({ status: 101, text: async () => "" }) as Response,
    ];
    for (const answer of answers) {
      const { fn, calls } = fakeFetch(answer);
      const result = await outcome(adapter(fn).send(hello, "k"));
      expect(result.definite).toBe(false);
      expect(calls).toHaveLength(1);
    }
  });

  it("calls a request that failed on the way unknown, and does not try again", async () => {
    const failures = [
      new TypeError("fetch failed"),
      new DOMException("The operation was aborted.", "AbortError"),
      new TypeError(`redirect mode is set to error, Bearer ${API_KEY}`),
    ];
    for (const failure of failures) {
      const { fn, calls } = fakeFetch(() => {
        throw failure;
      });
      const result = await outcome(adapter(fn).send(hello, "k"));
      expect(result.definite).toBe(false);
      expect(result.message).not.toContain(API_KEY);
      expect(calls).toHaveLength(1);
    }
  });

  it("calls a reply whose body cannot be read unknown", async () => {
    const { fn, calls } = fakeFetch(
      () =>
        ({
          status: 201,
          text: async () => {
            throw new Error("the connection dropped");
          },
        }) as unknown as Response,
    );
    expect((await outcome(adapter(fn).send(hello, "k"))).definite).toBe(false);
    expect(calls).toHaveLength(1);
  });

  it("stops waiting at its timeout, aborts the request and calls it unknown", async () => {
    let signal: AbortSignal | undefined;
    const { fn, calls } = fakeFetch(
      (call) =>
        new Promise<Response>((_, reject) => {
          signal = call.init.signal ?? undefined;
          signal?.addEventListener("abort", () =>
            reject(new DOMException("aborted", "AbortError")),
          );
        }),
    );
    const result = await outcome(adapter(fn, 30).send(hello, "k"));
    expect(result.definite).toBe(false);
    expect(result.message).toContain("did not answer in time");
    expect(signal?.aborted).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it("stops waiting at its timeout even when the transport ignores the abort", async () => {
    const never = fakeFetch(() => new Promise<Response>(() => {}));
    expect((await outcome(adapter(never.fn, 30).send(hello, "k"))).definite).toBe(false);
    expect(never.calls).toHaveLength(1);

    const stalledBody = fakeFetch(
      () => ({ status: 201, text: () => new Promise<string>(() => {}) }) as unknown as Response,
    );
    const result = await outcome(adapter(stalledBody.fn, 30).send(hello, "k"));
    expect(result.definite).toBe(false);
    expect(result.message).toContain("did not answer in time");
    expect(stalledBody.calls).toHaveLength(1);
  });

  it("never repeats what Linq wrote, the text that was sent or the API key in an error", async () => {
    const note = "a private note";
    // Linq's answer repeats the request: its text, its key and the header.
    const echo = (call: Call) =>
      `could not send "${call.json.message.parts[0]?.value}" with key ${call.json.message.idempotency_key}, header Authorization: Bearer ${API_KEY}`;
    for (const status of [403, 503]) {
      const { fn } = fakeFetch((call) => {
        expect(echo(call)).toContain(note);
        return linqError(status, 2005, echo(call));
      });
      const result = await outcome(adapter(fn).send({ ...hello, body: note }, "the-action-key"));
      expect(result.definite).toBe(status === 403);
      expect(result.message).toContain("Linq code 2005");
      expect(result.message).not.toContain(API_KEY);
      expect(result.message).not.toContain(note);
      expect(result.message).not.toContain("the-action-key");
      expect(result.message).not.toContain("could not send");
    }
    const { fn } = fakeFetch(
      () => new Response(`<html>${API_KEY} ${note}</html>`, { status: 403 }),
    );
    const result = await outcome(adapter(fn).send({ ...hello, body: note }, "k"));
    expect(result.message).not.toContain(API_KEY);
    expect(result.message).not.toContain(note);
  });

  it("refuses before sending what Linq would not take, without calling fetch", async () => {
    const { fn, calls } = fakeFetch(() => acceptedResponse());
    const linq = adapter(fn);
    const media = (count: number) =>
      Array.from({ length: count }, (_, index) => ({ url: `https://cdn.test/${index}.jpg` }));
    const refused: Promise<unknown>[] = [
      linq.send(hello, "k".repeat(256)),
      linq.send(hello, ""),
      linq.send({ ...hello, body: "" }, "k"),
      linq.send({ ...hello, body: "b".repeat(10_001) }, "k"),
      linq.send({ ...hello, media: [{ url: "http://cdn.test/a.jpg" }] }, "k"),
      linq.send({ ...hello, media: [{ url: " https://cdn.test/a.jpg" }] }, "k"),
      linq.send({ ...hello, media: media(41) }, "k"),
      linq.send({ ...hello, to: "5550101234" }, "k"),
      linq.send({ ...hello, to: "+15550101234\n" }, "k"),
      linq.send({ ...hello, to: "her@example.com" }, "k"),
    ];
    for (const work of refused) {
      expect((await outcome(work)).definite).toBe(true);
    }
    expect(calls).toHaveLength(0);

    // The largest of each that is allowed still goes.
    await linq.send({ ...hello, body: "b".repeat(10_000), media: media(40) }, "k".repeat(255));
    expect(calls).toHaveLength(1);
  });
});

describe("the Linq signature check", () => {
  // Computed once with the documentation's own Node sample, outside this repository.
  const known = {
    secret: "whsec_MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=",
    id: "msg_known_answer_1",
    timestamp: "1794500000",
    // An accented letter and a check mark, so the body is not one byte per character.
    body: `{"event_type":"message.sent","note":"caf${String.fromCharCode(0xe9)} ${String.fromCharCode(0x2713)}"}`,
    signature: "v1,sWQa7Jf7Pxp3z6t3lawc3Uypx6j+iIEM5X2HCUG3qyA=",
  };
  const at = (seconds: number) => new Date(seconds * 1000);
  const check = (over: Partial<Parameters<typeof verifyLinqSignature>[0]> = {}) =>
    verifyLinqSignature({
      secret: known.secret,
      id: known.id,
      timestamp: known.timestamp,
      signature: known.signature,
      body: Buffer.from(known.body, "utf8"),
      now: at(1_794_500_000),
      ...over,
    }).ok;

  it("accepts a fixed delivery whose signature was worked out by hand", () => {
    expect(Buffer.from(known.body, "utf8").length).toBeGreaterThan(known.body.length);
    expect(check()).toBe(true);
    expect(`v1,${docsSignature(known.secret, known.id, known.timestamp, known.body)}`).toBe(
      known.signature,
    );
  });

  it("refuses when any signed part differs", () => {
    expect(check({ id: "msg_known_answer_2" })).toBe(false);
    expect(check({ timestamp: "1794500001" })).toBe(false);
    expect(check({ body: Buffer.from(`${known.body} `, "utf8") })).toBe(false);
    expect(check({ body: Buffer.from(known.body, "latin1") })).toBe(false);
    expect(check({ secret: OTHER_SECRET })).toBe(false);
  });

  it("keeps to five minutes either way", () => {
    expect(check({ now: at(1_794_500_300) })).toBe(true);
    expect(check({ now: at(1_794_500_301) })).toBe(false);
    expect(check({ now: at(1_794_499_700) })).toBe(true);
    expect(check({ now: at(1_794_499_699) })).toBe(false);
    expect(check({ now: new Date(Number.NaN) })).toBe(false);
  });

  it("refuses a timestamp that is not plain digits", () => {
    for (const timestamp of [
      "",
      " 1794500000",
      "1794500000.0",
      "1.7945e9",
      "-1794500000",
      "0x6af",
    ]) {
      expect(check({ timestamp })).toBe(false);
    }
    expect(check({ timestamp: "1".repeat(13) })).toBe(false);
  });

  it("refuses missing or empty headers and a secret it cannot use, without throwing", () => {
    expect(check({ id: undefined })).toBe(false);
    expect(check({ id: "" })).toBe(false);
    expect(check({ timestamp: undefined })).toBe(false);
    expect(check({ signature: undefined })).toBe(false);
    expect(check({ signature: "" })).toBe(false);
    expect(check({ secret: "" })).toBe(false);
    expect(check({ secret: "whsec_not base64!" })).toBe(false);
  });

  it("skips entries it cannot read and looks at ten at most", () => {
    const good = known.signature;
    const raw = good.slice(3);
    expect(check({ signature: `v2,${raw}` })).toBe(false);
    expect(check({ signature: raw })).toBe(false);
    expect(check({ signature: `v1${raw}` })).toBe(false);
    expect(check({ signature: `V1,${raw}` })).toBe(false);
    expect(check({ signature: "v1,!!!!" })).toBe(false);
    expect(check({ signature: `v1,${raw.slice(0, 20)}` })).toBe(false);
    expect(check({ signature: `v1,${raw}AAAA` })).toBe(false);
    expect(check({ signature: "v1," })).toBe(false);
    expect(check({ signature: `v1,!!!! v2,${raw} v1,AAAA  ${good}` })).toBe(true);
    expect(check({ signature: `${"v1,AAAA ".repeat(9)}${good}` })).toBe(true);
    expect(check({ signature: `${"v1,AAAA ".repeat(10)}${good}` })).toBe(false);
  });

  it("reads a signing secret only in the form Linq gives it, and never repeats it", () => {
    expect(decodeLinqSecret(SECRET)).toEqual(Buffer.alloc(32, 9));
    expect(decodeLinqSecret(Buffer.alloc(16, 1).toString("base64"))).toHaveLength(16);
    const bad = [
      "",
      "whsec_",
      "whsec_c2hvcnQ=",
      "whsec_not-base64-because-of-dashes-xxxxxxxxxxxxxxxx",
      `whsec_${Buffer.alloc(32, 9).toString("base64")} `,
      `whsec_${Buffer.alloc(15, 9).toString("base64")}`,
    ];
    for (const secret of bad) {
      let message = "";
      try {
        decodeLinqSecret(secret);
      } catch (error) {
        message = String(error);
      }
      expect(message).toContain("LINQ_WEBHOOK_SECRET");
      if (secret.length > 6) {
        expect(message).not.toContain(secret.slice(6));
      }
    }
  });
});

// ---- The route and the whole app ----

const linqEnv = {
  TIRWEN_ENV: "development",
  PUBLIC_BASE_URL: "https://tirwen.test",
  // These tests make their customer by her first text. The rule that asks for a sign-up
  // is tested on its own, in test/signup-texting.test.ts.
  SIGNUP_REQUIRED: "off",
  LINQ_API_KEY: API_KEY,
  LINQ_WEBHOOK_SECRET: SECRET,
  LINQ_FROM_NUMBER: OUR_NUMBER,
} as NodeJS.ProcessEnv;

function linqApp(fetchFn: typeof fetch, reply: string | Script = "Got it.") {
  const clock = new ManualClock();
  const tirwen = createTirwen(loadConfig(linqEnv), {
    database,
    model: new ScriptedModel(typeof reply === "string" ? replyOnce(reply) : reply),
    clock,
    vault: Vault.ephemeral(),
    fetch: fetchFn,
    // Some scripts here say nothing to a text on purpose, which a real model does not.
    nothingSaidLine: false,
  });
  return { tirwen, clock };
}

let counter = 0;
/** A message.received payload in the 2026-02-03 layout, after the example in Linq's docs. */
function received(
  clock: ManualClock,
  data: Record<string, unknown> = {},
  top: Record<string, unknown> = {},
) {
  counter += 1;
  const tail = String(counter).padStart(12, "0");
  return {
    api_version: "v3",
    webhook_version: "2026-02-03",
    event_type: "message.received",
    event_id: `2915e81c-5068-4796-ace2-${tail}`,
    created_at: clock.now().toISOString(),
    trace_id: "8af9171a45022df2eb74ba4e4c83be0f",
    partner_id: "partner-1",
    ...top,
    data: {
      chat: {
        id: "8f392755-6865-4b18-880a-227f9d8b458f",
        is_group: false,
        owner_handle: { handle: OUR_NUMBER, is_me: true, service: "iMessage", status: "active" },
      },
      id: `89e3566e-1d13-49e5-a8ee-${tail}`,
      direction: "inbound",
      sender_handle: { handle: newPhone(), is_me: false, service: "iMessage", status: "active" },
      parts: [{ type: "text", value: "Hello!" }],
      effect: null,
      reply_to: null,
      sent_at: clock.now().toISOString(),
      delivered_at: null,
      read_at: null,
      service: "iMessage",
      ...data,
    },
  };
}
type Payload = ReturnType<typeof received>;
const messageId = (payload: Payload) => String(payload.data.id);
const sender = (payload: Payload) => (payload.data.sender_handle as { handle: string }).handle;

interface Delivery {
  secret?: string;
  /** Seconds added to the clock's time for the timestamp header. */
  skew?: number;
  /** Replaces or removes headers after signing. */
  headers?: Record<string, string | undefined>;
  /** What is sent in place of the signed body. */
  sendBody?: string;
}

async function deliver(
  app: { tirwen: Tirwen; clock: ManualClock },
  payload: unknown,
  options: Delivery = {},
): Promise<Response> {
  const raw = typeof payload === "string" ? payload : JSON.stringify(payload);
  const id = `delivery-${++counter}`;
  const timestamp = String(Math.floor(app.clock.now().getTime() / 1000) + (options.skew ?? 0));
  const headers: Record<string, string> = { "content-type": "application/json" };
  const signed: Record<string, string | undefined> = {
    "webhook-id": id,
    "webhook-timestamp": timestamp,
    "webhook-signature": `v1,${docsSignature(options.secret ?? SECRET, id, timestamp, raw)}`,
    ...options.headers,
  };
  for (const [name, value] of Object.entries(signed)) {
    if (value !== undefined) {
      headers[name] = value;
    }
  }
  return app.tirwen.http.request("/webhooks/linq", {
    method: "POST",
    headers,
    body: options.sendBody ?? raw,
  });
}

async function stored(tirwen: Tirwen, id: string) {
  return systemRun(tirwen.db, (tx) =>
    tx
      .select()
      .from(events)
      .where(eq(events.dedupeKey, `message.received:linq:${id}`)),
  );
}

async function textActions(tirwen: Tirwen, phone: string) {
  const [identity] = await systemRun(tirwen.db, (tx) =>
    tx
      .select({ customerId: customerIdentities.customerId })
      .from(customerIdentities)
      .where(eq(customerIdentities.value, phone))
      .limit(1),
  );
  if (!identity) {
    throw new Error(`no customer has the number ${phone}`);
  }
  return customerScope(tirwen.db, identity.customerId).run((tx) =>
    tx.select().from(actions).where(eq(actions.kind, "message.send")),
  );
}

describe("the Linq webhook", () => {
  it("stores a signed message once, under the message's id, and drops a repeat", async () => {
    const { fn } = fakeFetch(() => acceptedResponse());
    const app = linqApp(fn);
    const payload = received(app.clock);

    const first = await deliver(app, payload);
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ status: "accepted" });
    const rows = await stored(app.tirwen, messageId(payload));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.source).toBe("linq");
    expect(rows[0]?.trust).toBe("customer");
    expect(rows[0]?.payload).toEqual({
      type: "message.received",
      source: "linq",
      externalId: messageId(payload),
      channel: "imessage",
      from: sender(payload),
      body: "Hello!",
      // Linq's id for the chat, kept for sharing the contact card into it.
      chatId: "8f392755-6865-4b18-880a-227f9d8b458f",
    });

    // Linq's own retry: the same body under new headers.
    const again = await deliver(app, payload);
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ status: "duplicate" });

    // A manual replay: a new event id and signature for the same message.
    const replay = await deliver(app, {
      ...payload,
      event_id: "11111111-2222-4333-8444-555555555555",
    });
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual({ status: "duplicate" });
    expect(await stored(app.tirwen, messageId(payload))).toHaveLength(1);
  });

  it("turns away anything it cannot verify, with one fixed answer, before the router", async () => {
    const { fn, calls } = fakeFetch(() => acceptedResponse());
    const app = linqApp(fn);
    const reached = vi.spyOn(app.tirwen.router, "ingestExternal");
    const payload = received(app.clock);
    const raw = JSON.stringify(payload);
    const legacyHex = createHmac("sha256", decodeLinqSecret(SECRET)).update(raw).digest("hex");
    const stamp = String(Math.floor(app.clock.now().getTime() / 1000));
    const validElsewhere = docsSignature(SECRET, "another-id", stamp, raw);

    const attempts: Delivery[] = [
      { secret: OTHER_SECRET },
      { sendBody: raw.replace("Hello!", "Hello?") },
      { sendBody: `${raw} ` },
      { skew: -301 },
      { skew: 301 },
      { skew: 86_400 },
      { headers: { "webhook-id": undefined } },
      { headers: { "webhook-timestamp": undefined } },
      { headers: { "webhook-signature": undefined } },
      { headers: { "webhook-id": "" } },
      { headers: { "webhook-id": "some-other-delivery" } },
      { headers: { "webhook-signature": `v2,${validElsewhere}` } },
      { headers: { "webhook-signature": `v1,${validElsewhere}` } },
      { headers: { "webhook-signature": "v1,not*base64" } },
      { headers: { "webhook-signature": `v1,${legacyHex}` } },
      { headers: { "webhook-signature": `sha256=${legacyHex}` } },
      {
        headers: {
          "webhook-id": undefined,
          "webhook-timestamp": undefined,
          "webhook-signature": undefined,
          "X-Webhook-Timestamp": stamp,
          "X-Webhook-Signature": createHmac("sha256", decodeLinqSecret(SECRET))
            .update(`${stamp}.${raw}`)
            .digest("hex"),
        },
      },
    ];
    for (const attempt of attempts) {
      const response = await deliver(app, payload, attempt);
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: "unauthorized" });
    }
    expect(reached).not.toHaveBeenCalled();
    expect(await stored(app.tirwen, messageId(payload))).toHaveLength(0);
    expect(calls).toHaveLength(0);
  });

  it("accepts a timestamp just inside five minutes, and one good signature among several", async () => {
    const { fn } = fakeFetch(() => acceptedResponse());
    const app = linqApp(fn);
    for (const skew of [-299, 299]) {
      const payload = received(app.clock);
      const response = await deliver(app, payload, { skew });
      expect(await response.json()).toEqual({ status: "accepted" });
    }

    const payload = received(app.clock);
    const raw = JSON.stringify(payload);
    const stamp = String(Math.floor(app.clock.now().getTime() / 1000));
    const good = docsSignature(SECRET, "rotating", stamp, raw);
    const stale = docsSignature(OTHER_SECRET, "rotating", stamp, raw);
    const response = await deliver(app, payload, {
      headers: { "webhook-id": "rotating", "webhook-signature": `v1,${stale} v2,abc v1,${good}` },
    });
    expect(await response.json()).toEqual({ status: "accepted" });
  });

  it("refuses a body over 1 MB, and a signed body that is not JSON", async () => {
    const { fn } = fakeFetch(() => acceptedResponse());
    const app = linqApp(fn);
    const reached = vi.spyOn(app.tirwen.router, "ingestExternal");

    const huge = JSON.stringify({ event_type: "message.sent", filler: "x".repeat(1024 * 1024) });
    expect((await deliver(app, huge)).status).toBe(413);
    // The same body under a Content-Length header that understates it.
    const understated = await deliver(app, huge, { headers: { "content-length": "10" } });
    expect(understated.status).toBe(413);

    const notJson = await deliver(app, "this is not JSON");
    expect(notJson.status).toBe(400);
    expect(reached).not.toHaveBeenCalled();
  });

  it("acknowledges what is not a live text from a customer, and stores nothing", async () => {
    const { fn, calls } = fakeFetch(() => acceptedResponse());
    const app = linqApp(fn);
    const reached = vi.spyOn(app.tirwen.router, "ingestExternal");
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { clock } = app;
    const longAgo = new Date(clock.now().getTime() - 16 * 60_000).toISOString();
    const ours = { handle: OUR_NUMBER, is_me: true };

    const notForUs: Payload[] = [
      received(clock, {}, { event_type: "message.sent" }),
      received(clock, {}, { event_type: "message.delivered" }),
      received(clock, {}, { event_type: "chat.created" }),
      received(clock, { direction: "outbound", sender_handle: ours }),
      received(clock, { sender_handle: { handle: newPhone(), is_me: true } }),
      received(clock, { chat: { id: "c", is_group: true, owner_handle: ours } }),
      received(clock, {
        chat: { id: "c", is_group: false, owner_handle: { handle: "+15550108888" } },
      }),
      received(clock, { sender_handle: { handle: "her@example.com", is_me: false } }),
      received(clock, { sender_handle: { handle: "12345", is_me: false } }),
      received(clock, { reconciled_at: clock.now().toISOString(), sent_at: longAgo }),
      received(clock, { reconciled_at: clock.now().toISOString(), sent_at: null }),
      received(clock, { reconciled_at: clock.now().toISOString(), sent_at: "yesterday" }),
      received(clock, { parts: [] }),
      received(clock, { parts: [{ type: "text", value: "" }] }),
      // Known to be a group, or known to be another line, whatever else is missing.
      received(clock, { chat: { id: "c", is_group: true, owner_handle: null } }),
      received(clock, {
        chat: { id: "c", is_group: null, owner_handle: { handle: "+15550108888" } },
      }),
    ];
    for (const payload of notForUs) {
      const response = await deliver(app, payload);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ status: "ignored" });
      expect(await stored(app.tirwen, messageId(payload))).toHaveLength(0);
    }
    expect(warned).not.toHaveBeenCalled();

    const failed = await deliver(app, {
      webhook_version: "2026-02-03",
      event_type: "message.failed",
      event_id: "evt-failed",
      data: {
        chat_id: "chat-1",
        message_id: "69a37c7d-af4f-4b5e-af42-e28e98ce873a",
        code: 4001,
        reason: "Message send failed for +15550101234",
      },
    });
    expect(await failed.json()).toEqual({ status: "ignored" });
    expect(warned.mock.calls).toEqual([
      ["linq: message.failed for message 69a37c7d-af4f-4b5e-af42-e28e98ce873a, code 4001"],
    ]);

    // One whose id could forge a log line is acknowledged and not printed.
    warned.mockClear();
    const forged = await deliver(app, {
      event_type: "message.failed",
      data: { message_id: "x\nlinq: all is well", code: 4001 },
    });
    expect(await forged.json()).toEqual({ status: "ignored" });
    expect(warned).not.toHaveBeenCalled();

    expect(reached).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
  });

  it("acts on a late-recovered message that is still fresh", async () => {
    const { fn } = fakeFetch(() => acceptedResponse());
    const app = linqApp(fn);
    const recent = new Date(app.clock.now().getTime() - 14 * 60_000).toISOString();
    const payload = received(app.clock, {
      reconciled_at: app.clock.now().toISOString(),
      sent_at: recent,
    });
    expect(await (await deliver(app, payload)).json()).toEqual({ status: "accepted" });
  });

  it("answers 500 to a message it cannot read, so Linq retries, and logs no content", async () => {
    const { fn } = fakeFetch(() => acceptedResponse());
    const app = linqApp(fn);
    const reached = vi.spyOn(app.tirwen.router, "ingestExternal");
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const { clock } = app;
    const phone = "+12025559876";

    const oldLayout = {
      api_version: "v3",
      webhook_version: "2025-01-01",
      event_type: "message.received",
      event_id: "2915e81c-5068-4796-ace2-21d2c94ad298",
      data: {
        chat_id: "8f392755-6865-4b18-880a-227f9d8b458f",
        from: phone,
        from_handle: { handle: phone, is_me: false },
        is_from_me: false,
        is_group: false,
        message: {
          id: "89e3566e-1d13-49e5-a8ee-48490d5bfeb7",
          parts: [{ type: "text", value: "a private sentence" }],
        },
        service: "iMessage",
      },
    };
    const unreadable: unknown[] = [
      oldLayout,
      received(clock, {}, { webhook_version: undefined }),
      // The new version's name over the old version's layout.
      { ...oldLayout, webhook_version: "2026-02-03" },
      received(clock, { id: undefined }),
      received(clock, { id: "i".repeat(201) }),
      received(clock, { id: "an id with spaces" }),
      received(clock, { id: `89e3566e${String.fromCharCode(0)}` }),
      received(clock, { service: "WhatsApp" }),
      received(clock, { parts: "a private sentence" }),
      received(clock, { parts: [{ type: "text", value: 7 }] }),
      received(clock, { chat: null }),
      received(clock, { sender_handle: phone }),
      { event_id: "no-type" },
      ["a private sentence"],
      null,
    ];
    for (const payload of unreadable) {
      const response = await deliver(app, payload);
      expect(response.status).toBe(500);
    }
    expect(logged).toHaveBeenCalledTimes(unreadable.length);
    const lines = logged.mock.calls.map((call) => call.join(" ")).join("\n");
    expect(lines).toContain("linq: could not read event 2915e81c-5068-4796-ace2-21d2c94ad298");
    expect(lines).not.toContain(phone);
    expect(lines).not.toContain("a private sentence");
    expect(reached).not.toHaveBeenCalled();
    expect(await stored(app.tirwen, "89e3566e-1d13-49e5-a8ee-48490d5bfeb7")).toHaveLength(0);
  });

  it("acknowledges what could never be a customer's text, whatever else it leaves out", async () => {
    const { fn, calls } = fakeFetch(() => acceptedResponse());
    const app = linqApp(fn);
    const reached = vi.spyOn(app.tirwen.router, "ingestExternal");
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const { clock } = app;
    const ours = { handle: OUR_NUMBER, is_me: true };
    const email = { handle: "her@example.com", is_me: false };
    const longAgo = new Date(clock.now().getTime() - 16 * 60_000).toISOString();
    const stale = { reconciled_at: clock.now().toISOString(), sent_at: longAgo };

    const never: Payload[] = [
      received(clock, {
        sender_handle: email,
        chat: { id: "c", is_group: null, owner_handle: ours },
      }),
      received(clock, { parts: [], chat: { id: "c", is_group: false, owner_handle: null } }),
      received(clock, { sender_handle: email, chat: { id: "c" } }),
      received(clock, { parts: [], chat: { id: "c" } }),
      received(clock, { parts: [{ type: "text", value: "" }], chat: { id: "c", is_group: null } }),
      received(clock, { ...stale, chat: { id: "c", is_group: null, owner_handle: null } }),
      received(clock, { direction: "outbound", sender_handle: ours, chat: { id: "c" } }),
    ];
    for (const payload of never) {
      const response = await deliver(app, payload);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ status: "ignored" });
      expect(await stored(app.tirwen, messageId(payload))).toHaveLength(0);
    }
    expect(logged).not.toHaveBeenCalled();
    expect(reached).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
  });

  it("answers 500 when a message does not say it is one person's thread to our own line", async () => {
    const { fn, calls } = fakeFetch(() => acceptedResponse());
    const app = linqApp(fn);
    const reached = vi.spyOn(app.tirwen.router, "ingestExternal");
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const { clock } = app;
    const ours = { handle: OUR_NUMBER, is_me: true };

    const unknown: [Payload, string][] = [
      [received(clock, { chat: { id: "c", is_group: false, owner_handle: null } }), "which line"],
      [received(clock, { chat: { id: "c", is_group: null, owner_handle: ours } }), "is a group"],
      [received(clock, { chat: { id: "c", is_group: null, owner_handle: null } }), "is a group"],
      [received(clock, { chat: { id: "c", is_group: false } }), "which line"],
      [received(clock, { chat: { id: "c", owner_handle: ours } }), "is a group"],
      [received(clock, { chat: { id: "c" } }), "is a group"],
      // An attachment or a card alone would become an event too, so the same is asked of it.
      [
        received(clock, {
          parts: [{ type: "media", url: "https://cdn.linqapp.com/p.jpg", mime_type: "image/jpeg" }],
          chat: { id: "c", is_group: null, owner_handle: ours },
        }),
        "is a group",
      ],
      [
        received(clock, {
          parts: [{ type: "app_clip", value: "https://clip.test" }],
          chat: { id: "c", is_group: false, owner_handle: null },
        }),
        "which line",
      ],
      [
        received(clock, { chat: { id: "c", is_group: false, owner_handle: { handle: null } } }),
        "layout",
      ],
    ];
    for (const [payload, reason] of unknown) {
      logged.mockClear();
      const response = await deliver(app, payload);
      expect(response.status).toBe(500);
      expect(logged.mock.calls.join(" ")).toContain(reason);
      expect(await stored(app.tirwen, messageId(payload))).toHaveLength(0);
    }
    expect(reached).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
  });

  it("logs the route and the kind of error, and nothing of hers, when the router fails", async () => {
    const { fn } = fakeFetch(() => acceptedResponse());
    const app = linqApp(fn);
    const printed = [
      vi.spyOn(console, "error").mockImplementation(() => {}),
      vi.spyOn(console, "log").mockImplementation(() => {}),
      vi.spyOn(console, "warn").mockImplementation(() => {}),
    ];
    const lines = () =>
      printed.flatMap((spy) => spy.mock.calls.map((call) => call.join(" "))).join("\n");
    const payload = received(app.clock, {
      parts: [{ type: "text", value: "PRIVATE_REVIEW_TEXT" }],
    });
    // As the database driver fails: the row it was writing is in the message and the cause.
    class QueryError extends Error {}
    const failure = new QueryError(
      `Failed query: insert into events params: ${sender(payload)} PRIVATE_REVIEW_TEXT`,
      { cause: new Error(`${sender(payload)} PRIVATE_REVIEW_TEXT`) },
    );
    vi.spyOn(app.tirwen.router, "ingestExternal").mockRejectedValue(failure);

    const response = await deliver(app, payload);
    // Still an error answer, so Linq sends it again.
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "internal error" });
    expect(lines()).toBe("http: POST /webhooks/linq failed (QueryError)");

    const token = "tok_live_abcdefghijklmnopqrstuvwxyz0123456789";
    vi.spyOn(app.tirwen.approvals, "view").mockRejectedValue(new Error(`no row for ${token}`));
    vi.spyOn(app.tirwen.approvals, "redeem").mockRejectedValue(new Error(`no row for ${token}`));
    expect((await app.tirwen.http.request(`/a/${token}`)).status).toBe(500);
    expect((await app.tirwen.http.request(`/a/${token}`, { method: "POST" })).status).toBe(500);
    expect(lines()).toContain("http: GET /a/:token failed (Error)");
    expect(lines()).toContain("http: POST /a/:token failed (Error)");
    expect(lines()).not.toContain(token);
    expect(lines()).not.toContain("PRIVATE_REVIEW_TEXT");
    expect(lines()).not.toContain(sender(payload));
  });

  it("stores a text that holds a NUL or half a character, with a mark in its place", async () => {
    const { fn } = fakeFetch(() => acceptedResponse());
    const app = linqApp(fn);
    const mark = String.fromCharCode(0xfffd);
    for (const bad of [
      String.fromCharCode(0),
      String.fromCharCode(0xd800),
      String.fromCharCode(0xdc00),
    ]) {
      const payload = received(app.clock, {
        parts: [{ type: "text", value: `PRIVATE_REVIEW_TEXT${bad}TAIL` }],
      });
      const response = await deliver(app, payload);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ status: "accepted" });
      const rows = await stored(app.tirwen, messageId(payload));
      expect(rows).toHaveLength(1);
      expect(rows[0]?.payload).toMatchObject({ body: `PRIVATE_REVIEW_TEXT${mark}TAIL` });
    }
    // A whole character outside the basic plane is left as it is.
    const nails = String.fromCodePoint(0x1f485);
    const whole = received(app.clock, { parts: [{ type: "text", value: `gel ${nails}` }] });
    await deliver(app, whole);
    expect((await stored(app.tirwen, messageId(whole)))[0]?.payload).toMatchObject({
      body: `gel ${nails}`,
    });
  });

  it("stores a message whose attachment's address or type holds a NUL or half a character", async () => {
    const { fn } = fakeFetch(() => acceptedResponse());
    const app = linqApp(fn);
    const nul = String.fromCharCode(0);
    const half = String.fromCharCode(0xd800);
    const mark = String.fromCharCode(0xfffd);
    const payload = received(app.clock, {
      parts: [
        { type: "media", url: `https://cdn.linqapp.com/a${nul}.jpg`, mime_type: "image/jpeg" },
        { type: "media", url: `https://cdn.linqapp.com/b${half}.jpg`, mime_type: "image/jpeg" },
        {
          type: "media",
          url: "https://cdn.linqapp.com/c.jpg",
          mime_type: `image/${nul}jp${half}eg`,
        },
      ],
    });
    const response = await deliver(app, payload);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "accepted" });
    const row = (await stored(app.tirwen, messageId(payload)))[0]?.payload;
    expect(row).toMatchObject({ body: LINQ_MEDIA_ONLY_BODY });
    // No address is stored with the event, usable or not.
    expect(row).not.toHaveProperty("media");
    expect(JSON.stringify(row)).not.toContain("cdn.linqapp.com");
    const read = readLinqEvent(payload, { ourNumber: OUR_NUMBER, now: app.clock.now() });
    expect(read.kind === "message" && read.attachments).toBe(3);
    expect(read.kind === "message" && read.media).toEqual([
      { url: "https://cdn.linqapp.com/c.jpg", mimeType: `image/${mark}jp${mark}eg` },
    ]);

    // Attachments with no usable address at all still count as a message.
    const none = received(app.clock, {
      parts: [
        { type: "media", url: `https://cdn.linqapp.com/a${nul}.jpg`, mime_type: "image/jpeg" },
      ],
    });
    expect(await (await deliver(app, none)).json()).toEqual({ status: "accepted" });
    const kept = (await stored(app.tirwen, messageId(none)))[0]?.payload as Record<string, unknown>;
    expect(kept.body).toBe(LINQ_MEDIA_ONLY_BODY);
    expect(kept.media).toBeUndefined();
  });

  it("keeps a card or app message as one fixed marker, and none of the card's own words", async () => {
    const { fn } = fakeFetch(() => acceptedResponse());
    const app = linqApp(fn);
    const appCard = {
      type: "imessage_app",
      app: { name: "CARD_APP_NAME", bundle_id: "com.example.card" },
      url: "https://card.test/CARD_ADDRESS",
      fallback_text: "CARD_FALLBACK_WORDS",
      layout: { title: "CARD_TITLE", subtitle: "CARD_SUBTITLE" },
    };
    const clip = {
      type: "app_clip",
      value: "https://clip.test/CARD_ADDRESS",
      title: "CARD_TITLE",
      description: "CARD_DESCRIPTION",
    };
    const cases: [unknown[], string][] = [
      [[appCard], LINQ_UNREADABLE_PART_BODY],
      [[clip], LINQ_UNREADABLE_PART_BODY],
      [[{ type: "a_kind_from_next_year", value: "CARD_WORDS" }], LINQ_UNREADABLE_PART_BODY],
      [
        [
          { type: "text", value: "Book this one" },
          appCard,
          clip,
          { type: "text", value: "please" },
        ],
        `Book this one\n${LINQ_UNREADABLE_PART_BODY}\nplease`,
      ],
    ];
    for (const [parts, body] of cases) {
      const payload = received(app.clock, { parts });
      const response = await deliver(app, payload);
      expect(await response.json()).toEqual({ status: "accepted" });
      const [row] = await stored(app.tirwen, messageId(payload));
      expect((row?.payload as { body: string } | undefined)?.body).toBe(body);
      expect(JSON.stringify(row?.payload)).not.toContain("CARD_");
    }
  });

  it("reads text, link and media parts, and marks a message that is only an attachment", async () => {
    const { fn } = fakeFetch(() => acceptedResponse());
    const app = linqApp(fn);
    const photo = {
      type: "media",
      id: "f13dda7d-ecac-49eb-b3fe-16fe286abf19",
      filename: "photo.jpg",
      mime_type: "image/jpeg",
      size_bytes: 245_678,
      url: "https://cdn.linqapp.com/attachments/a1b2c3d4/photo.jpg?signature=abc",
    };

    const mixed = received(app.clock, {
      parts: [
        { type: "text", value: "Like this one" },
        { type: "link", value: "https://shop.test/dress" },
        photo,
        { type: "media", url: "not an address", mime_type: "image/png" },
        { type: "app_clip" },
        { type: "text", value: "in a medium" },
      ],
      service: "RCS",
    });
    expect(await (await deliver(app, mixed)).json()).toEqual({ status: "accepted" });
    expect((await stored(app.tirwen, messageId(mixed)))[0]?.payload).toMatchObject({
      // The router's channels have no RCS.
      channel: "sms",
      body: `Like this one\nhttps://shop.test/dress\n${LINQ_UNREADABLE_PART_BODY}\nin a medium`,
    });
    // The attachment's address is handed on beside the event and is not in what is stored.
    const storedMixed = (await stored(app.tirwen, messageId(mixed)))[0]?.payload;
    expect(storedMixed).not.toHaveProperty("media");
    expect(JSON.stringify(storedMixed)).not.toContain("signature=abc");
    const readMixed = readLinqEvent(mixed, { ourNumber: OUR_NUMBER, now: app.clock.now() });
    expect(readMixed.kind === "message" && readMixed.attachments).toBe(2);
    expect(readMixed.kind === "message" && readMixed.media).toEqual([
      { url: photo.url, id: photo.id, mimeType: "image/jpeg" },
    ]);

    const only = received(app.clock, { parts: [photo], service: "SMS" });
    expect(await (await deliver(app, only)).json()).toEqual({ status: "accepted" });
    expect((await stored(app.tirwen, messageId(only)))[0]?.payload).toMatchObject({
      channel: "sms",
      body: LINQ_MEDIA_ONLY_BODY,
    });
    expect((await stored(app.tirwen, messageId(only)))[0]?.payload).not.toHaveProperty("media");
  });

  it("hands on an attachment's address only when it is https on Linq's own host", () => {
    const clock = new ManualClock();
    const addresses = [
      "https://cdn.linqapp.com/a.jpg",
      "http://cdn.linqapp.com/b.jpg",
      "https://cdn.linqapp.com.evil.test/c.jpg",
      "https://evil.test/cdn.linqapp.com/d.jpg",
      "https://user:pass@cdn.linqapp.com/e.jpg",
      "https://cdn.linqapp.com:8443/f.jpg",
      "https://cdn.linqapp.com@evil.test/g.jpg",
      "https://169.254.169.254/latest/meta-data",
      "file:///etc/passwd",
      "not an address",
    ];
    const read = readLinqEvent(
      received(clock, {
        parts: addresses.map((url) => ({ type: "media", url, mime_type: "image/jpeg" })),
      }),
      { ourNumber: OUR_NUMBER, now: clock.now() },
    );
    expect(read.kind === "message" && read.attachments).toBe(addresses.length);
    expect(read.kind === "message" && read.media.map((entry) => entry.url)).toEqual([
      "https://cdn.linqapp.com/a.jpg",
    ]);
  });

  it("keeps none of a text that is too long, so that no cut instruction is acted on", async () => {
    const { fn } = fakeFetch(() => acceptedResponse());
    const app = linqApp(fn);
    const photo = { type: "media", url: "https://cdn.linqapp.com/p.jpg", mime_type: "image/jpeg" };
    const long = received(app.clock, {
      parts: [{ type: "text", value: `${"a".repeat(9998)}\nDo NOT book it` }, photo],
    });
    expect(await (await deliver(app, long)).json()).toEqual({ status: "accepted" });
    const [row] = await stored(app.tirwen, messageId(long));
    expect(row?.payload).toMatchObject({ body: LINQ_TOO_LONG_BODY });
    expect(row?.payload).not.toHaveProperty("media");
    expect(JSON.stringify(row?.payload)).not.toContain("aaaa");
    expect(JSON.stringify(row?.payload)).not.toContain("Do NOT book it");

    // Split over parts it is just as long.
    const options = { ourNumber: OUR_NUMBER, now: app.clock.now() };
    const split = readLinqEvent(
      received(app.clock, {
        parts: [
          { type: "text", value: "a".repeat(6000) },
          { type: "link", value: `https://shop.test/${"b".repeat(4000)}` },
        ],
      }),
      options,
    );
    expect(split.kind === "message" && split.event.body).toBe(LINQ_TOO_LONG_BODY);

    // Exactly as long as the router takes is kept whole.
    const most = `${"a".repeat(9985)}\nDo NOT book it`;
    expect(most).toHaveLength(10_000);
    const whole = readLinqEvent(
      received(app.clock, { parts: [{ type: "text", value: most }] }),
      options,
    );
    expect(whole.kind === "message" && whole.event.body).toBe(most);
  });

  it("never lets a card's marker push her own words over the limit", async () => {
    const { fn } = fakeFetch(() => acceptedResponse());
    const app = linqApp(fn);
    const clip = { type: "app_clip", value: "https://clip.test" };
    const hers = `${"x".repeat(9939)}Do NOT book it`;
    expect(hers).toHaveLength(9953);
    const payload = received(app.clock, { parts: [{ type: "text", value: hers }, clip] });
    expect(await (await deliver(app, payload)).json()).toEqual({ status: "accepted" });
    // The marker does not fit beside her words, so it is the marker that goes.
    expect((await stored(app.tirwen, messageId(payload)))[0]?.payload).toMatchObject({
      body: hers,
    });

    const options = { ourNumber: OUR_NUMBER, now: app.clock.now() };
    const bodyOf = (parts: unknown[]) => {
      const read = readLinqEvent(received(app.clock, { parts }), options);
      return read.kind === "message" ? read.event.body : read.kind;
    };
    const full = "y".repeat(10_000);
    expect(bodyOf([{ type: "text", value: full }, clip])).toBe(full);
    expect(bodyOf([clip, { type: "text", value: full }])).toBe(full);
    expect(bodyOf([{ type: "text", value: `${full}y` }, clip])).toBe(LINQ_TOO_LONG_BODY);
    // With room for it, the marker is there: 10,000 less the marker and the line break.
    const room = "z".repeat(10_000 - LINQ_UNREADABLE_PART_BODY.length - 1);
    expect(bodyOf([{ type: "text", value: room }, clip])).toBe(
      `${room}\n${LINQ_UNREADABLE_PART_BODY}`,
    );
    expect(bodyOf([{ type: "text", value: `${room}z` }, clip])).toBe(`${room}z`);
  });

  it("counts every attachment that comes in, and hands on the addresses of the first forty", () => {
    const clock = new ManualClock();
    const many = received(clock, {
      parts: Array.from({ length: 45 }, (_, index) => ({
        type: "media",
        url: `https://cdn.linqapp.com/${index}.jpg`,
        mime_type: "image/jpeg",
      })),
    });
    const read = readLinqEvent(many, { ourNumber: OUR_NUMBER, now: clock.now() });
    expect(read.kind === "message" && read.attachments).toBe(45);
    expect(read.kind === "message" && read.media).toHaveLength(40);
  });

  it("never throws, whatever it is handed", () => {
    const options = { ourNumber: OUR_NUMBER, now: new Date() };
    const hostile = new Proxy(
      {},
      {
        get() {
          throw new Error("a trap");
        },
      },
    );
    for (const raw of [undefined, null, 0, "text", [], {}, { event_type: 5 }, hostile]) {
      expect(readLinqEvent(raw, options).kind).toBe("unreadable");
    }
    expect(readLinqEvent({ event_type: "message.failed", data: null }, options).kind).toBe(
      "ignored",
    );
  });

  it("does not exist when Linq is not configured", async () => {
    const tirwen = createTirwen(loadConfig({ TIRWEN_ENV: "development" } as NodeJS.ProcessEnv), {
      database,
    });
    expect(tirwen.fakes?.messaging).toBeInstanceOf(FakeMessaging);
    expect(
      (await tirwen.http.request("/webhooks/linq", { method: "POST", body: "{}" })).status,
    ).toBe(404);
    // The stand-in for texting is in use, so its development endpoint is there.
    expect(
      (await tirwen.http.request("/dev/text", { method: "POST", body: "not json" })).status,
    ).toBe(400);
  });

  it("does not exist when the adapters were supplied by hand", async () => {
    const tirwen = createTirwen(loadConfig(linqEnv), {
      database,
      adapters: { messaging: new FakeMessaging(), voice: new FakeVoice() },
    });
    expect(
      (await tirwen.http.request("/webhooks/linq", { method: "POST", body: "{}" })).status,
    ).toBe(404);
  });
});

describe("the whole app on Linq", () => {
  it("answers a signed text through Linq, with the action's own key", async () => {
    const { fn, calls } = fakeFetch(() => acceptedResponse(uuid(902)));
    const app = linqApp(fn, "Which salon?");
    const payload = received(app.clock);
    expect(await (await deliver(app, payload)).json()).toEqual({ status: "accepted" });

    const [action] = await textActions(app.tirwen, sender(payload));
    expect(action?.status).toBe("sent");
    expect(action?.providerRef).toBe(uuid(902));
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(CHATS_URL);
    expect(calls[0]?.json).toEqual({
      from: OUR_NUMBER,
      to: [sender(payload)],
      message: {
        parts: [{ type: "text", value: "Which salon?" }],
        idempotency_key: action?.idempotencyKey,
      },
    });
    // The texting stand-in exists and was not used.
    expect(app.tirwen.fakes?.messaging.attempts).toBe(0);
  });

  it("records a refusal by Linq as failed", async () => {
    const { fn, calls } = fakeFetch(() => linqError(403, 2024, "Recipient has opted out"));
    const app = linqApp(fn);
    const payload = received(app.clock);
    await deliver(app, payload);

    const [action] = await textActions(app.tirwen, sender(payload));
    expect(action?.status).toBe("failed");
    expect(action?.error).toContain("Linq code 2024");
    expect(action?.error).not.toContain("opted out");
    expect(action?.error).not.toContain(API_KEY);
    expect(calls).toHaveLength(1);
  });

  /** After an unknown outcome, nothing that can happen next may send that text again. */
  async function neverSentAgain(app: { tirwen: Tirwen; clock: ManualClock }, payload: Payload) {
    const [action] = await textActions(app.tirwen, sender(payload));
    expect(action?.status).toBe("unknown");

    await app.tirwen.housekeeping();
    app.clock.advanceMinutes(15);
    await app.tirwen.housekeeping();
    expect(await (await deliver(app, payload)).json()).toEqual({ status: "duplicate" });
    const [event] = await stored(app.tirwen, messageId(payload));
    await app.tirwen.runner.processEvent(event?.id ?? "");
    app.clock.advanceMinutes(15);
    await app.tirwen.housekeeping();

    const [after] = await textActions(app.tirwen, sender(payload));
    expect(after?.status).toBe("unknown");
    return action?.idempotencyKey;
  }

  it("records a 503 as unknown and never sends that text again", async () => {
    const { fn, calls } = fakeFetch(() => linqError(503, 4004, "temporarily unavailable"));
    const app = linqApp(fn);
    const payload = received(app.clock);
    await deliver(app, payload);

    const key = await neverSentAgain(app, payload);
    expect(calls.filter((call) => call.json.message.idempotency_key === key)).toHaveLength(1);
    expect(calls).toHaveLength(1);
  });

  it("records a request that failed on the way as unknown and never sends that text again", async () => {
    const { fn, calls } = fakeFetch(() => {
      throw new DOMException("The operation timed out.", "TimeoutError");
    });
    const app = linqApp(fn);
    const payload = received(app.clock);
    await deliver(app, payload);

    const key = await neverSentAgain(app, payload);
    expect(calls.filter((call) => call.json.message.idempotency_key === key)).toHaveLength(1);
    expect(calls).toHaveLength(1);
  });

  it("records the adapter's own timeout as unknown", async () => {
    // The timeout cannot be set through the settings, so the adapter is handed in, and the
    // text arrives the way the test harness delivers one.
    const { fn, calls } = fakeFetch(
      (call) =>
        new Promise<Response>((_, reject) => {
          call.init.signal?.addEventListener("abort", () =>
            reject(new DOMException("aborted", "AbortError")),
          );
        }),
    );
    const tirwen = createTirwen(loadConfig(linqEnv), {
      database,
      model: new ScriptedModel(replyOnce("Got it.")),
      clock: new ManualClock(),
      vault: Vault.ephemeral(),
      adapters: {
        messaging: new LinqMessaging({
          apiKey: API_KEY,
          fromNumber: OUR_NUMBER,
          timeoutMs: 40,
          fetch: fn,
        }),
        voice: new FakeVoice(),
      },
    });
    const phone = newPhone();
    await tirwen.router.ingestExternal({
      type: "message.received",
      source: "linq",
      externalId: `timeout-${++counter}`,
      channel: "imessage",
      from: phone,
      body: "hello",
    });
    const [action] = await textActions(tirwen, phone);
    expect(action?.status).toBe("unknown");
    expect(action?.error).toContain("did not answer in time");
    await tirwen.housekeeping();
    expect(calls).toHaveLength(1);
  });

  /** A model that asks to pay her salon, which needs her tap and so sends an approval link. */
  const paymentScript = (request: ModelRequest): ModelResponse => {
    const id = knownBusinessId(request);
    if (!id || toolOutputs(request).length >= 1) {
      return { toolCalls: [] };
    }
    return {
      toolCalls: [
        toolCall("propose_payment", { business_id: id, amount_cents: 4500, what: "A deposit" }),
      ],
    };
  };

  /** Runs a conversation up to the approval text, which Linq answers as the test says. */
  async function sendApprovalText(answer: (token: string) => Response) {
    const tokens: string[] = [];
    const { fn } = fakeFetch((call) => {
      const token = /\/a\/([A-Za-z0-9_-]+)/.exec(call.json.message.parts[0]?.value ?? "")?.[1];
      if (!token) {
        return acceptedResponse();
      }
      tokens.push(token);
      return answer(token);
    });
    const app = linqApp(fn, paymentScript);
    const first = received(app.clock);
    await deliver(app, first);
    const phone = sender(first);
    const [identity] = await systemRun(app.tirwen.db, (tx) =>
      tx
        .select({ customerId: customerIdentities.customerId })
        .from(customerIdentities)
        .where(eq(customerIdentities.value, phone)),
    );
    const scope = customerScope(app.tirwen.db, identity?.customerId ?? "");
    await scope.run((tx) =>
      tx.insert(businesses).values({
        customerId: scope.customerId,
        name: "Halo Nails",
        kind: "salon",
        phone: "+15550100199",
        namedByCustomerAt: app.clock.now(),
      }),
    );
    const response = await deliver(
      app,
      received(app.clock, {
        sender_handle: { handle: phone, is_me: false },
        parts: [{ type: "text", value: "Pay the deposit at Halo Nails" }],
      }),
    );
    expect(tokens).toHaveLength(1);
    const token = tokens[0] ?? "";
    expect(token.length).toBeGreaterThanOrEqual(40);
    /** True if any 20 characters in a row of the token are in the text. */
    const holdsToken = (text: string) =>
      Array.from({ length: token.length - 19 }, (_, at) => token.slice(at, at + 20)).some((slice) =>
        text.includes(slice),
      );
    return { app, phone, scope, token, response, holdsToken };
  }

  it.each([
    ["an unknown outcome", 503, 4004, "unknown"],
    ["a refusal", 403, 2005, "failed"],
    ["a refusal because the line is unpublished", 403, 2033, "failed"],
  ])(
    "stores no part of an approval link that Linq's error repeats, after %s",
    async (_name, status, code, expected) => {
      // Padded so that a cut at 200 characters would fall one short of the token's end.
      const { app, phone, token, holdsToken } = await sendApprovalText((token) =>
        linqError(status, code, "X".repeat(158) + token),
      );
      // A text that was refused never reached her, so its link is ended. One whose outcome
      // is not known may have reached her, so its link stays.
      expect((await app.tirwen.approvals.view(token))?.state).toBe(
        expected === "failed" ? "expired" : "pending",
      );
      const texts = await textActions(app.tirwen, phone);
      const carried = texts.filter((action) => action.status === expected);
      expect(carried).toHaveLength(1);
      const everything = JSON.stringify(texts.map((action) => action.error));
      expect(everything).toContain(`Linq code ${code}`);
      expect(holdsToken(everything)).toBe(false);
      expect(everything).not.toContain("XXXX");
    },
  );

  it.each([
    ["the link's token", (token: string) => token],
    ["the token and a NUL", (token: string) => `${token}${String.fromCharCode(0)}`],
    ["the token after a real id", (token: string) => `${uuid(7)}${token}`],
  ])("stores no approval link that comes back as the message id: %s", async (_name, id) => {
    const printed = [
      vi.spyOn(console, "error").mockImplementation(() => {}),
      vi.spyOn(console, "log").mockImplementation(() => {}),
      vi.spyOn(console, "warn").mockImplementation(() => {}),
    ];
    const { app, phone, scope, response, holdsToken } = await sendApprovalText(
      (token) =>
        new Response(JSON.stringify({ chat: { id: "chat-1", message: { id: id(token) } } }), {
          status: 201,
        }),
    );
    expect(response.status).toBe(200);
    const texts = await textActions(app.tirwen, phone);
    // The approval text is the one that is not "sent": it probably went out, unmatched.
    expect(texts.filter((action) => action.status === "unknown")).toHaveLength(1);
    expect(texts.filter((action) => action.status === "sent")).toHaveLength(0);
    const kept = await scope.run((tx) => tx.select().from(messages));
    expect(holdsToken(JSON.stringify(texts))).toBe(false);
    expect(holdsToken(JSON.stringify(kept))).toBe(false);
    expect(holdsToken(JSON.stringify(printed.flatMap((spy) => spy.mock.calls)))).toBe(false);
  });

  it("does not take its own API key, echoed back, as a message id", async () => {
    // A key in the shape of a UUID, which would pass as an id.
    const key = "0a1b2c3d-4e5f-4a6b-8c7d-9e8f7a6b5c4d";
    const echoed = fakeFetch(() => acceptedResponse(key.toUpperCase()));
    const linq = new LinqMessaging({ apiKey: key, fromNumber: OUR_NUMBER, fetch: echoed.fn });
    const result = await outcome(linq.send(hello, "k"));
    expect(result.definite).toBe(false);
    expect(result.message.toLowerCase()).not.toContain(key);

    const { fn, calls } = fakeFetch(() => acceptedResponse(key));
    const clock = new ManualClock();
    const tirwen = createTirwen(loadConfig({ ...linqEnv, LINQ_API_KEY: key }), {
      database,
      model: new ScriptedModel(replyOnce("Got it.")),
      clock,
      vault: Vault.ephemeral(),
      fetch: fn,
    });
    const payload = received(clock);
    await deliver({ tirwen, clock }, payload);
    expect(calls).toHaveLength(1);
    const texts = await textActions(tirwen, sender(payload));
    expect(texts.map((action) => action.status)).toEqual(["unknown"]);
    const kept = await customerScope(tirwen.db, texts[0]?.customerId ?? "").run((tx) =>
      tx.select().from(messages),
    );
    expect(JSON.stringify([texts, kept]).toLowerCase()).not.toContain(key);
  });

  it("has no way to pose as a customer in development once Linq is connected", async () => {
    const { fn } = fakeFetch(() => acceptedResponse());
    const { tirwen } = linqApp(fn);
    const posed = await tirwen.http.request("/dev/text", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ from: newPhone(), body: "hi" }),
    });
    expect(posed.status).toBe(404);
    // Voice is still a stand-in, so its endpoints stay.
    expect(
      (await tirwen.http.request("/dev/call-ended", { method: "POST", body: "not json" })).status,
    ).toBe(400);
    const outbox = await tirwen.http.request("/dev/outbox");
    expect(await outbox.json()).toEqual({ texts: [], calls: [] });
  });

  it("still refuses to start in production, because voice is a stand-in", () => {
    const production = loadConfig({
      ...linqEnv,
      SIGNUP_REQUIRED: "on",
      TIRWEN_ENV: "production",
      DATABASE_URL: "postgres://unused",
      TIRWEN_VAULT_KEY: Buffer.alloc(32, 7).toString("base64"),
      OPENAI_API_KEY: "unused",
      PUBLIC_BASE_URL: "https://tirwen.test",
    } as NodeJS.ProcessEnv);
    expect(() => createTirwen(production, { database })).toThrow(/needs a real voice provider/);
  });
});

describe("a text Linq took and then could not deliver", () => {
  it("is marked as not delivered by its stored reference, and stays recorded as sent", async () => {
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { fn } = fakeFetch(() => acceptedResponse());
      const app = linqApp(fn);
      const payload = received(app.clock);
      expect(await (await deliver(app, payload)).json()).toEqual({ status: "accepted" });
      const [before] = await textActions(app.tirwen, sender(payload));
      expect(before).toMatchObject({ status: "sent", undeliveredAt: null });

      const report = {
        webhook_version: "2026-02-03",
        event_type: "message.failed",
        event_id: "evt-failed-after-accept",
        data: {
          chat_id: "chat-1",
          message_id: before?.providerRef,
          code: 4005,
          reason: "Message send failed",
        },
      };
      // A report that is not signed changes nothing.
      expect((await deliver(app, report, { secret: "not the secret" })).status).toBe(401);
      expect((await textActions(app.tirwen, sender(payload)))[0]?.undeliveredAt).toBeNull();

      const failed = await deliver(app, report);
      expect(failed.status).toBe(200);
      expect(await failed.json()).toEqual({ status: "ignored" });
      const [after] = await textActions(app.tirwen, sender(payload));
      // It did go out, and the record still says so. That it did not arrive is beside it.
      expect(after?.status).toBe("sent");
      expect(after?.undeliveredAt).not.toBeNull();
    } finally {
      warned.mockRestore();
    }
  });
});
