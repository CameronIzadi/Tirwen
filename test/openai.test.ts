import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { ModelRequest } from "../src/agent/model.js";
import { OpenAIModel } from "../src/agent/models/openai.js";
import { createTirwen, type Tirwen } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { ManualClock } from "../src/core/clock.js";
import type { Database } from "../src/db/client.js";
import { events } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import { Vault } from "../src/secrets/vault.js";
import { freshDatabase, newPhone } from "./helpers.js";

// Made up for these tests. It is not a key, and nothing here reaches OpenAI.
const DUMMY_KEY = "test-key-not-real";
const URL_DEFAULT = "https://api.openai.com/v1/responses";

let database: Database;
// Nothing in this file may reach the network. Every request goes through a fetch the test made.
const realFetch = vi.fn(() => {
  throw new Error("a test reached the real fetch");
});
beforeAll(async () => {
  database = await freshDatabase();
  vi.stubGlobal("fetch", realFetch);
});
afterEach(() => {
  expect(realFetch).not.toHaveBeenCalled();
});
afterAll(async () => {
  vi.unstubAllGlobals();
  await database.close();
});

type Json = Record<string, unknown>;
interface Sent {
  url: string;
  init: RequestInit;
  json: Json;
}

function fakeFetch(answer: (sent: Sent) => Json) {
  const sent: Sent[] = [];
  const fn = (async (input: unknown, init?: RequestInit) => {
    const one = { url: String(input), init: init ?? {}, json: JSON.parse(String(init?.body)) };
    sent.push(one);
    return new Response(JSON.stringify(answer(one)), { status: 200 });
  }) as typeof fetch;
  return { fn, sent };
}

const USAGE = { input_tokens: 11, output_tokens: 7 };

function textBody(text: string): Json {
  return {
    status: "completed",
    output: [{ type: "message", content: [{ type: "output_text", text }] }],
    usage: USAGE,
  };
}

let callCounter = 0;
function toolBody(name: string, args: Json): Json {
  callCounter += 1;
  return {
    status: "completed",
    output: [
      {
        type: "function_call",
        call_id: `call_${callCounter}`,
        name,
        arguments: JSON.stringify(args),
      },
    ],
    usage: USAGE,
  };
}

const request: ModelRequest = {
  model: "gpt-6.1-sol",
  system: "You are Tirwen.",
  messages: [{ role: "user", content: "hello" }],
  tools: [{ name: "reply_to_customer", description: "Text her.", parameters: { type: "object" } }],
};

describe("the OpenAI client", () => {
  it("sends the effort and the cap when it has them", async () => {
    const { fn, sent } = fakeFetch(() => textBody("Hi."));
    const model = new OpenAIModel({ apiKey: DUMMY_KEY, maxOutputTokens: 1234, fetch: fn });
    const response = await model.respond({ ...request, effort: "high" });

    expect(response).toEqual({
      text: "Hi.",
      toolCalls: [],
      usage: { inputTokens: 11, outputTokens: 7, cachedInputTokens: 0, cacheWriteTokens: 0 },
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toBe(URL_DEFAULT);
    expect(sent[0]?.init.method).toBe("POST");
    expect(sent[0]?.init.headers).toEqual({
      authorization: `Bearer ${DUMMY_KEY}`,
      "content-type": "application/json",
    });
    expect(sent[0]?.json).toEqual({
      model: "gpt-6.1-sol",
      instructions: "You are Tirwen.",
      input: [{ role: "user", content: "hello" }],
      tools: [
        {
          type: "function",
          name: "reply_to_customer",
          description: "Text her.",
          parameters: { type: "object" },
        },
      ],
      store: false,
      reasoning: { effort: "high" },
      max_output_tokens: 1234,
    });
  });

  it("leaves the effort and the cap out when it has neither", async () => {
    const { fn, sent } = fakeFetch(() => textBody("Hi."));
    await new OpenAIModel({ apiKey: DUMMY_KEY, fetch: fn }).respond(request);
    await new OpenAIModel({ apiKey: DUMMY_KEY, fetch: fn }).respond({
      ...request,
      effort: undefined,
    });
    for (const one of sent) {
      expect(Object.keys(one.json).sort()).toEqual([
        "input",
        "instructions",
        "model",
        "store",
        "tools",
      ]);
      expect(one.json.store).toBe(false);
    }
    expect(sent).toHaveLength(2);
  });

  it("sends each of the two on its own", async () => {
    const { fn, sent } = fakeFetch(() => textBody("Hi."));
    await new OpenAIModel({ apiKey: DUMMY_KEY, fetch: fn }).respond({ ...request, effort: "none" });
    await new OpenAIModel({ apiKey: DUMMY_KEY, maxOutputTokens: 16, fetch: fn }).respond(request);
    expect(sent[0]?.json.reasoning).toEqual({ effort: "none" });
    expect("max_output_tokens" in (sent[0]?.json ?? {})).toBe(false);
    expect(sent[1]?.json.max_output_tokens).toBe(16);
    expect("reasoning" in (sent[1]?.json ?? {})).toBe(false);
    for (const one of sent) {
      expect("temperature" in one.json).toBe(false);
    }
  });

  it("uses the global fetch of the moment when it is given none", async () => {
    const { fn, sent } = fakeFetch(() => textBody("Hi."));
    const model = new OpenAIModel({ apiKey: DUMMY_KEY, baseUrl: "https://openai.test/v1/" });
    vi.stubGlobal("fetch", fn);
    try {
      await model.respond(request);
    } finally {
      vi.stubGlobal("fetch", realFetch);
    }
    expect(sent.map((one) => one.url)).toEqual(["https://openai.test/v1/responses"]);
  });

  it("still reads a tool call from a completed response", async () => {
    const { fn } = fakeFetch(() => toolBody("reply_to_customer", { text: "Hi", finished: true }));
    const response = await new OpenAIModel({ apiKey: DUMMY_KEY, fetch: fn }).respond(request);
    expect(response.toolCalls).toHaveLength(1);
    expect(response.toolCalls[0]?.name).toBe("reply_to_customer");
    expect(response.toolCalls[0]?.arguments).toBe('{"text":"Hi","finished":true}');
  });

  it("reads the live API's closing turn, a message with an empty text, as nothing said", async () => {
    // The shape the live API returned on 2026-11-14 after a tool's output was handed back.
    const { fn } = fakeFetch(() => ({
      status: "completed",
      output: [
        {
          type: "message",
          phase: "final_answer",
          content: [{ type: "output_text", text: "", annotations: [], logprobs: [] }],
        },
      ],
      usage: {
        input_tokens: 10,
        output_tokens: 1,
        input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
        output_tokens_details: { reasoning_tokens: 0 },
      },
    }));
    const response = await new OpenAIModel({ apiKey: DUMMY_KEY, fetch: fn }).respond(request);
    expect(response).toEqual({
      text: undefined,
      toolCalls: [],
      usage: { inputTokens: 10, outputTokens: 1, cachedInputTokens: 0, cacheWriteTokens: 0 },
    });
    expect("text" in response && response.text !== undefined).toBe(false);
  });

  it("reads one tool call from a completed response, whatever else the item carries", async () => {
    const { fn } = fakeFetch(() => ({
      status: "completed",
      error: null,
      output: [
        {
          type: "function_call",
          id: "fc_123",
          call_id: "call_live_1",
          name: "reply_to_customer",
          arguments: '{"text":"Which salon?"}',
          status: "completed",
          phase: "commentary",
          something_new: { nested: [1, 2] },
        },
      ],
      usage: { input_tokens: 900, output_tokens: 40 },
    }));
    const response = await new OpenAIModel({ apiKey: DUMMY_KEY, fetch: fn }).respond(request);
    expect(response).toEqual({
      text: undefined,
      toolCalls: [
        { id: "call_live_1", name: "reply_to_customer", arguments: '{"text":"Which salon?"}' },
      ],
      usage: { inputTokens: 900, outputTokens: 40, cachedInputTokens: 0, cacheWriteTokens: 0 },
    });
  });

  it("throws on a response cut off by the cap, and hands back nothing from it", async () => {
    const cutOff: Json[] = [
      { status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output: [] },
      { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } },
      {
        status: "incomplete",
        incomplete_details: { reason: "max_output_tokens" },
        output: [
          { type: "message", content: [{ type: "output_text", text: "Booked for Thu" }] },
          {
            type: "function_call",
            call_id: "call_cut",
            name: "reply_to_customer",
            arguments: '{"text":"Booked for Thursday at 5:30 with K',
          },
        ],
        usage: USAGE,
      },
      {
        // A whole tool call beside the flag is still not acted on.
        ...toolBody("reply_to_customer", { text: "Hi", finished: true }),
        status: "incomplete",
        incomplete_details: { reason: "max_output_tokens" },
      },
    ];
    for (const body of cutOff) {
      const { fn } = fakeFetch(() => body);
      const model = new OpenAIModel({ apiKey: DUMMY_KEY, maxOutputTokens: 16, fetch: fn });
      let returned: unknown = "nothing returned";
      let error: unknown;
      try {
        returned = await model.respond(request);
      } catch (thrown) {
        error = thrown;
      }
      expect(returned).toBe("nothing returned");
      expect(error).toBeInstanceOf(Error);
      const message = (error as Error).message;
      expect(message).toContain("MODEL_MAX_OUTPUT_TOKENS");
      expect(message).toContain("max_output_tokens");
      expect(message).not.toContain("Booked");
      expect(message).not.toContain(DUMMY_KEY);
    }
  });

  it("throws on a response left incomplete for another reason, naming a known reason only", async () => {
    const cases: [Json, string][] = [
      [{ incomplete_details: { reason: "content_filter" } }, "content_filter"],
      [{ incomplete_details: { reason: "words of their own choosing" } }, "no known reason"],
      [{ incomplete_details: null }, "no known reason"],
      [{}, "no known reason"],
    ];
    for (const [extra, expected] of cases) {
      const { fn } = fakeFetch(() => ({
        ...toolBody("reply_to_customer", { text: "Hi", finished: true }),
        status: "incomplete",
        ...extra,
      }));
      const model = new OpenAIModel({ apiKey: DUMMY_KEY, fetch: fn });
      const said = await model.respond(request).then(
        () => "nothing was thrown",
        (error: unknown) => (error as Error).message,
      );
      expect(said).toContain("incomplete");
      expect(said).toContain(expected);
      expect(said).not.toContain("MODEL_MAX_OUTPUT_TOKENS");
      expect(said).not.toContain("words of their own");
    }
  });
});

const ASK = "Can you get me a gel mani at Halo Nails this week? Their number is +1 555 010 0199";

/**
 * Answers as a model that books would: add the business she named, phone it, tell her. On
 * a call's report it passes the news on. It reads the request the way OpenAI would receive it.
 */
function bookingAnswers(sent: Sent): Json {
  // The note code writes stands last in a run's first request. It is not what was said.
  const input = (sent.json.input as Json[]).filter((item) => item.role !== "developer");
  const last = input.at(-1);
  const outputs = input.flatMap((item) =>
    item.type === "function_call_output" ? [JSON.parse(String(item.output)) as Json] : [],
  );
  if (last?.role === "user" && String(last.content).startsWith("[A booking call has ended")) {
    return toolBody("reply_to_customer", {
      text: "Booked. Thursday at 5:30 with Kim.",
      finished: false,
    });
  }
  if (last?.role === "user") {
    return toolBody("add_business", { name: "Halo Nails", kind: "salon", phone: "+15550100199" });
  }
  const added = outputs.find((output) => typeof output.business_id === "string");
  const booked = outputs.find((output) => "status" in output);
  if (added && !booked) {
    return toolBody("book_by_phone", {
      business_id: added.business_id,
      service: "gel manicure",
      when: "this week, after 5 pm",
      share_health_details: false,
    });
  }
  if (booked?.status === "calling" && outputs.length === 2) {
    return toolBody("reply_to_customer", {
      text: "On it. Calling Halo Nails now.",
      finished: false,
    });
  }
  return textBody("Done.");
}

function appOn(fetchFn: typeof fetch, settings: Record<string, string> = {}): Tirwen {
  const config = loadConfig({
    TIRWEN_ENV: "test",
    PUBLIC_BASE_URL: "https://tirwen.test",
    SIGNUP_REQUIRED: "off",
    OPENAI_API_KEY: DUMMY_KEY,
    ...settings,
  } as NodeJS.ProcessEnv);
  // No model is passed, so the app builds the real OpenAI client on the test's fetch.
  return createTirwen(config, {
    database,
    clock: new ManualClock(),
    vault: Vault.ephemeral(),
    fetch: fetchFn,
  });
}

let textCounter = 0;
function text(tirwen: Tirwen, from: string, body: string) {
  textCounter += 1;
  return tirwen.router.ingestExternal({
    type: "message.received",
    source: "openai-test",
    externalId: `text-${textCounter}`,
    channel: "imessage",
    from,
    body,
  });
}

/** Her text, the call it leads to, and that call's report: a run she started and a run a business's words started. */
async function bookAndReport(tirwen: Tirwen): Promise<void> {
  await text(tirwen, newPhone(), ASK);
  const voice = tirwen.fakes?.voice;
  const callId = voice?.calls.at(-1)?.brief.callId;
  if (!callId) {
    throw new Error("the booking did not place a call");
  }
  await tirwen.router.ingestExternal({
    type: "call.ended",
    source: "openai-test",
    externalId: `ended-${callId}`,
    callId,
    outcome: { result: "booked", summary: "Thursday at 5:30 with Kim." },
  });
}

function isReport(sent: Sent): boolean {
  return JSON.stringify(sent.json.input).includes("[A booking call has ended");
}

describe("effort and cap through the whole app", () => {
  it("sends each request to the model for its work, with the default effort and the cap", async () => {
    const { fn, sent } = fakeFetch(bookingAnswers);
    const tirwen = appOn(fn);
    await bookAndReport(tirwen);

    const hers = sent.filter((one) => !isReport(one));
    const report = sent.filter(isReport);
    // Her text starts on Terra, which saves the business. Terra then asks for the call,
    // so that step is asked again of Sol, with the same input, and Sol keeps the run.
    expect(hers.map((one) => one.json.model)).toEqual([
      "gpt-6.1-terra",
      "gpt-6.1-terra",
      "gpt-6.1-sol",
      "gpt-6.1-sol",
      "gpt-6.1-sol",
    ]);
    expect(hers[2]?.json.input).toEqual(hers[1]?.json.input);
    expect(tirwen.fakes?.voice.calls).toHaveLength(1);
    expect(report.length).toBeGreaterThanOrEqual(1);
    for (const one of report) {
      expect(one.json.model).toBe("gpt-6.1-sol");
    }
    for (const one of sent) {
      expect(one.json.reasoning).toEqual({ effort: "medium" });
    }
    for (const one of sent) {
      expect(one.url).toBe(URL_DEFAULT);
      expect(one.json.max_output_tokens).toBe(8000);
      expect(one.json.store).toBe(false);
      expect("temperature" in one.json).toBe(false);
    }
    expect(tirwen.fakes?.messaging.bodies()).toEqual([
      "On it. Calling Halo Nails now.",
      "Booked. Thursday at 5:30 with Kim.",
    ]);
  });

  it("carries settings that are not the defaults to the request", async () => {
    const { fn, sent } = fakeFetch(bookingAnswers);
    const tirwen = appOn(fn, {
      MODEL_TALK_EFFORT: "none",
      MODEL_ACT_EFFORT: "high",
      MODEL_OUTSIDE: "gpt-6.1-terra",
      MODEL_OUTSIDE_EFFORT: "low",
      MODEL_MAX_OUTPUT_TOKENS: "1234",
      OPENAI_BASE_URL: "https://openai.test/v1",
    });
    await bookAndReport(tirwen);

    const hers = sent.filter((one) => !isReport(one));
    const report = sent.filter(isReport);
    expect(hers.map((one) => [one.json.model, one.json.reasoning])).toEqual([
      ["gpt-6.1-terra", { effort: "none" }],
      ["gpt-6.1-terra", { effort: "none" }],
      ["gpt-6.1-sol", { effort: "high" }],
      ["gpt-6.1-sol", { effort: "high" }],
      ["gpt-6.1-sol", { effort: "high" }],
    ]);
    expect(report.length).toBeGreaterThanOrEqual(1);
    for (const one of report) {
      expect(one.json.model).toBe("gpt-6.1-terra");
      expect(one.json.reasoning).toEqual({ effort: "low" });
    }
    for (const one of sent) {
      expect(one.url).toBe("https://openai.test/v1/responses");
      expect(one.json.max_output_tokens).toBe(1234);
    }
  });

  it("does not act on a tool call from a response the cap cut off", async () => {
    const { fn, sent } = fakeFetch(() => ({
      ...toolBody("reply_to_customer", { text: "This must not be sent.", finished: true }),
      status: "incomplete",
      incomplete_details: { reason: "max_output_tokens" },
    }));
    const tirwen = appOn(fn);
    // The in-process queue hands the run's error back to whoever delivered the text.
    await text(tirwen, newPhone(), "hi").catch(() => undefined);
    expect(sent.length).toBeGreaterThanOrEqual(1);
    expect(tirwen.fakes?.messaging.bodies() ?? []).not.toContain("This must not be sent.");
  });
});

// Made up. It only looks like a key, and the line break is what the runtime objects to.
const KEY_WITH_BREAK = "sk-review-DUMMY-SECRET\nX";
const KEY_PART = "sk-review-DUMMY-SECRET";

/** A fetch that builds the headers as the real one does, so a bad header value throws the same way. */
function headerCheckingFetch() {
  let tried = 0;
  const fn = (async (_input: unknown, init?: RequestInit) => {
    tried += 1;
    new Headers(init?.headers);
    return new Response(JSON.stringify(textBody("Hi.")), { status: 200 });
  }) as typeof fetch;
  return { fn, tried: () => tried };
}

function rawFetch(body: string) {
  let tried = 0;
  const fn = (async () => {
    tried += 1;
    return new Response(body, { status: 200 });
  }) as typeof fetch;
  return { fn, tried: () => tried };
}

/** Everything an error shows: its message, its printed form, its stack and whatever it wraps. */
async function whatItSays(work: Promise<unknown>): Promise<{ said: string; error: Error }> {
  try {
    await work;
  } catch (error) {
    if (!(error instanceof Error)) {
      throw new Error("something other than an Error was thrown");
    }
    return {
      said: [error.message, String(error), error.stack ?? "", String(error.cause)].join("\n"),
      error,
    };
  }
  throw new Error("nothing was thrown");
}

/** The stored state of an event and everything the queue kept about its failure. */
async function afterText(tirwen: Tirwen, body = "hi") {
  const result = await text(tirwen, newPhone(), body);
  if (result.status !== "accepted") {
    throw new Error("the text was not accepted");
  }
  const [row] = await systemRun(tirwen.db, (tx) =>
    tx
      .select({ status: events.status, error: events.error })
      .from(events)
      .where(eq(events.id, result.eventId)),
  );
  const failures = (tirwen.inlineQueue?.failures ?? []).map(({ error }) =>
    error instanceof Error ? `${error.message}\n${error.stack}\n${String(error.cause)}` : "",
  );
  return { status: row?.status, error: row?.error ?? "", failures: failures.join("\n") };
}

const FAILED_WITH_TOOL_CALL: Json = {
  status: "failed",
  error: { code: "server_error", message: "PRIVATE42" },
  output: [
    {
      type: "function_call",
      call_id: "c1",
      name: "reply_to_customer",
      arguments: '{"text":"from a failed response"}',
    },
  ],
};

describe("a response that is not a completed one", () => {
  it("throws with fixed wording and hands back nothing", async () => {
    const good = toolBody("reply_to_customer", {
      text: "from a response that must not be used",
      finished: true,
    });
    const cases: [Json, string][] = [
      [FAILED_WITH_TOOL_CALL, "not a completed one (status: failed)"],
      [{ status: "failed", output: [] }, "not a completed one (status: failed)"],
      [{ error: { message: "bad PRIVATE42" } }, "status: missing or not a known one"],
      [{ status: "completed" }, "had no list of output"],
      [{ ...good, status: "PRIVATE42" }, "status: missing or not a known one"],
      [{ ...good, status: "in_progress" }, "status: in_progress"],
      [{ ...good, status: "queued" }, "status: queued"],
      [{ ...good, status: "cancelled" }, "status: cancelled"],
      [{ ...good, status: undefined }, "status: missing or not a known one"],
      [{ ...good, status: ["completed"] }, "status: missing or not a known one"],
      [{ ...good, error: { message: "PRIVATE42" } }, "carried an error"],
      [{ ...good, error: "PRIVATE42" }, "carried an error"],
      [{ ...good, error: false }, "carried an error"],
      [{ ...good, output: { 0: good.output } }, "had no list of output"],
      [{ ...good, output: null }, "had no list of output"],
    ];
    for (const [body, expected] of cases) {
      const { fn } = fakeFetch(() => body);
      const model = new OpenAIModel({ apiKey: DUMMY_KEY, fetch: fn });
      const { said, error } = await whatItSays(model.respond(request));
      expect(said).toContain(expected);
      expect(said).not.toContain("PRIVATE42");
      expect(said).not.toContain("from a");
      expect(error.cause).toBeUndefined();
    }
  });

  it("still takes a completed response with nothing in it, and one whose error is null", async () => {
    for (const body of [
      { status: "completed", output: [] },
      { status: "completed", error: null, output: [] },
    ]) {
      const { fn } = fakeFetch(() => body);
      const response = await new OpenAIModel({ apiKey: DUMMY_KEY, fetch: fn }).respond(request);
      expect(response).toEqual({ text: undefined, toolCalls: [], usage: undefined });
    }
  });

  it("sends her nothing through the whole app and leaves the event failed", async () => {
    const { fn, sent } = fakeFetch(() => FAILED_WITH_TOOL_CALL);
    const tirwen = appOn(fn);
    const after = await afterText(tirwen);
    expect(sent).toHaveLength(1);
    expect(tirwen.fakes?.messaging.bodies()).toEqual([]);
    expect(after.status).toBe("failed");
    expect(after.error).toContain("not a completed one (status: failed)");
    expect(after.error + after.failures).not.toContain("PRIVATE42");
  });
});

describe("errors from the transport and the parser", () => {
  it("does not pass on a runtime error that repeats the key", async () => {
    const { fn, tried } = headerCheckingFetch();
    const model = new OpenAIModel({ apiKey: KEY_WITH_BREAK, fetch: fn });
    const { said, error } = await whatItSays(model.respond(request));
    expect(tried()).toBe(1);
    expect(error.message).toBe("the model request could not be completed");
    expect(said).not.toContain(KEY_PART);
    expect(said).not.toContain("Bearer");
    expect(error.cause).toBeUndefined();
  });

  it("does not pass on an error thrown before the fetch returns a promise", async () => {
    const fn = (() => {
      throw new Error(`refused ${KEY_PART}`);
    }) as unknown as typeof fetch;
    const model = new OpenAIModel({ apiKey: DUMMY_KEY, fetch: fn });
    const { said, error } = await whatItSays(model.respond(request));
    expect(error.message).toBe("the model request could not be completed");
    expect(said).not.toContain(KEY_PART);
    expect(error.cause).toBeUndefined();
  });

  it("says so when its own timeout ended the request", async () => {
    const fn = ((_input: unknown, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error(`gave up ${KEY_PART}`)));
      })) as typeof fetch;
    const model = new OpenAIModel({ apiKey: DUMMY_KEY, fetch: fn, timeoutMs: 20 });
    const { said, error } = await whatItSays(model.respond(request));
    expect(error.message).toBe("the model request could not be completed (timed out)");
    expect(said).not.toContain(KEY_PART);
    expect(error.cause).toBeUndefined();
  });

  it("does not pass on a parser's error that quotes the body", async () => {
    for (const body of [
      "PRIVATE42",
      '{"status":"completed","output":[PRIVATE42',
      "",
      "null",
      '"PRIVATE42"',
      "42",
    ]) {
      const { fn, tried } = rawFetch(body);
      const model = new OpenAIModel({ apiKey: DUMMY_KEY, fetch: fn });
      const { said, error } = await whatItSays(model.respond(request));
      expect(tried()).toBe(1);
      expect(error.message).toBe("the model's answer was not JSON");
      expect(said).not.toContain("PRIVATE42");
      expect(error.cause).toBeUndefined();
    }
  });

  it("still names the status of a refused request, and nothing from its body", async () => {
    const fn = (async () => new Response("PRIVATE42", { status: 401 })) as typeof fetch;
    const model = new OpenAIModel({ apiKey: DUMMY_KEY, fetch: fn });
    const { said, error } = await whatItSays(model.respond(request));
    expect(error.message).toBe("the model request failed with status 401");
    expect(said).not.toContain("PRIVATE42");
  });

  it("keeps the key out of the stored event through the whole app", async () => {
    const { fn, tried } = headerCheckingFetch();
    const config = loadConfig({
      TIRWEN_ENV: "test",
      PUBLIC_BASE_URL: "https://tirwen.test",
      SIGNUP_REQUIRED: "off",
    } as NodeJS.ProcessEnv);
    // Set past loadConfig, which may refuse such a key at start. The client must hold alone.
    const tirwen = createTirwen(
      { ...config, OPENAI_API_KEY: KEY_WITH_BREAK },
      { database, clock: new ManualClock(), vault: Vault.ephemeral(), fetch: fn },
    );
    const after = await afterText(tirwen);
    expect(tried()).toBe(1);
    expect(after.status).toBe("failed");
    expect(after.error).toContain("the model request could not be completed");
    expect(after.error + after.failures).not.toContain(KEY_PART);
    expect(tirwen.fakes?.messaging.bodies()).toEqual([]);
  });

  it("keeps an unreadable body out of the stored event through the whole app", async () => {
    const { fn, tried } = rawFetch("PRIVATE42");
    const tirwen = appOn(fn);
    const after = await afterText(tirwen);
    expect(tried()).toBe(1);
    expect(after.status).toBe("failed");
    expect(after.error).toContain("the model's answer was not JSON");
    expect(after.error + after.failures).not.toContain("PRIVATE42");
    expect(tirwen.fakes?.messaging.bodies()).toEqual([]);
  });
});

const call = (extra: Json): Json => ({
  type: "function_call",
  call_id: "c",
  name: "reply_to_customer",
  arguments: '{"text":"from a call that must not run"}',
  ...extra,
});
const completed = (output: unknown, usage?: unknown): Json => ({
  status: "completed",
  output,
  ...(usage === undefined ? {} : { usage }),
});
const ITEM_ERROR = "the model's response had an output item that was unfinished or malformed";
const USAGE_ERROR = "the model's response had token counts that were not whole numbers";

describe("the items of a completed response", () => {
  it("refuses the whole response when one item is unfinished or malformed", async () => {
    const good = call({ status: "completed" });
    const text = (value: unknown): Json => ({
      type: "message",
      content: [{ type: "output_text", text: value }],
    });
    const outputs: unknown[][] = [
      [call({ status: "incomplete" })],
      [call({ status: "in_progress" })],
      [call({ status: null })],
      [call({ arguments: ['{"text":"from a call that must not run"}'] })],
      [call({ arguments: { text: "from a call that must not run" } })],
      [call({ arguments: undefined })],
      [call({ call_id: "" })],
      [call({ call_id: 7 })],
      [call({ name: "" })],
      [call({ name: ["reply_to_customer"] })],
      [42],
      [null],
      ["from a call that must not run"],
      [[good]],
      [{ call_id: "c", name: "reply_to_customer", arguments: "{}" }],
      [{ ...good, type: 7 }],
      [text({ toString: "from a call that must not run" })],
      [text(42)],
      [text(undefined)],
      [{ type: "message", content: "from a call that must not run" }],
      [{ type: "message", content: [null] }],
      [{ type: "message", content: ["from a call that must not run"] }],
      [{ ...text("from a call that must not run"), status: "in_progress" }],
      // A good call beside a bad item is not handed back either.
      [good, call({ status: "incomplete" })],
      [good, 42],
      [good, text({})],
    ];
    for (const output of outputs) {
      const { fn } = fakeFetch(() => completed(output));
      const model = new OpenAIModel({ apiKey: DUMMY_KEY, fetch: fn });
      const { said, error } = await whatItSays(model.respond(request));
      expect(error.message).toBe(ITEM_ERROR);
      expect(said).not.toContain("must not run");
      expect(error.cause).toBeUndefined();
    }
  });

  it("reads a finished call as the live API sends it, and skips items of other kinds", async () => {
    const { fn } = fakeFetch(() =>
      completed([
        { type: "reasoning", id: "rs_1", summary: [], status: "in_progress", content: 42 },
        {
          type: "function_call",
          id: "fc_live",
          status: "completed",
          call_id: "call_live_2",
          name: "reply_to_customer",
          arguments: '{"text":"Which salon?"}',
          phase: "commentary",
          something_new: [1, { two: 2 }],
        },
        { type: "something_later", status: "incomplete", arguments: ["x"] },
        {
          type: "message",
          status: "completed",
          content: [
            { type: "refusal", text: 42 },
            { type: "output_text", text: "", annotations: [] },
          ],
        },
        { type: "message" },
      ]),
    );
    const response = await new OpenAIModel({ apiKey: DUMMY_KEY, fetch: fn }).respond(request);
    expect(response).toEqual({
      text: undefined,
      toolCalls: [
        { id: "call_live_2", name: "reply_to_customer", arguments: '{"text":"Which salon?"}' },
      ],
      usage: undefined,
    });
  });

  it("sends her nothing from an unfinished call through the whole app, and leaves the event failed", async () => {
    for (const status of ["incomplete", "in_progress"]) {
      const { fn, sent } = fakeFetch(() =>
        completed([call({ status, arguments: '{"text":"from incomplete call"}' })]),
      );
      const tirwen = appOn(fn);
      const after = await afterText(tirwen);
      expect(sent).toHaveLength(1);
      expect(tirwen.fakes?.messaging.bodies()).toEqual([]);
      expect(after.status).toBe("failed");
      expect(after.error).toContain(ITEM_ERROR);
    }
  });
});

describe("the token counts of a completed response", () => {
  it("refuses a count that is not a whole number of zero or more", async () => {
    const bodies: string[] = [
      ...[
        { input_tokens: "12" },
        { output_tokens: "12" },
        { input_tokens: -1 },
        { output_tokens: -1 },
        { input_tokens: 1.5 },
        { input_tokens: null },
        { input_tokens: "NaN" },
        { input_tokens: [3] },
        { input_tokens: { valueOf: 3 } },
        { input_tokens: true },
        { input_tokens: 3, output_tokens: "PRIVATE42" },
        "PRIVATE42",
        7,
        [3, 4],
      ].map((usage) => JSON.stringify(completed([call({})], usage))),
      // Written out, because JSON.stringify cannot carry these.
      '{"status":"completed","output":[],"usage":{"input_tokens":1e400}}',
      '{"status":"completed","output":[],"usage":{"output_tokens":9007199254740993}}',
      '{"status":"completed","output":[],"usage":{"input_tokens":-0.5}}',
    ];
    for (const body of bodies) {
      const { fn } = rawFetch(body);
      const model = new OpenAIModel({ apiKey: DUMMY_KEY, fetch: fn });
      const { said, error } = await whatItSays(model.respond(request));
      expect(error.message).toBe(USAGE_ERROR);
      expect(said).not.toContain("PRIVATE42");
      expect(error.cause).toBeUndefined();
    }
  });

  it("reads whole counts, takes a missing one as zero and ignores the rest of usage", async () => {
    const cases: [unknown, unknown][] = [
      [
        { input_tokens: 0, output_tokens: 0 },
        { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0 },
      ],
      [
        { input_tokens: 5 },
        { inputTokens: 5, outputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0 },
      ],
      [{}, { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0 }],
      [
        {
          input_tokens: 10,
          output_tokens: 1,
          input_tokens_details: null,
          output_tokens_details: { reasoning_tokens: -1 },
          total_tokens: "11",
        },
        { inputTokens: 10, outputTokens: 1, cachedInputTokens: 0, cacheWriteTokens: 0 },
      ],
      // The caching guide's own example: 12,000 in, 4,000 read from the cache, 7,000 written.
      [
        {
          input_tokens: 12_000,
          output_tokens: 3,
          input_tokens_details: { cached_tokens: 4000, cache_write_tokens: 7000, other: "x" },
        },
        { inputTokens: 12_000, outputTokens: 3, cachedInputTokens: 4000, cacheWriteTokens: 7000 },
      ],
      [
        { input_tokens: 9, input_tokens_details: { cached_tokens: 9 } },
        { inputTokens: 9, outputTokens: 0, cachedInputTokens: 9, cacheWriteTokens: 0 },
      ],
      [null, undefined],
    ];
    for (const [usage, expected] of cases) {
      const { fn } = fakeFetch(() => ({ status: "completed", output: [], usage }));
      const response = await new OpenAIModel({ apiKey: DUMMY_KEY, fetch: fn }).respond(request);
      expect(response.usage).toEqual(expected);
    }
  });

  it("uses the answer and leaves both cache counts out when they cannot be read, whatever shape they came in", async () => {
    const shapes: unknown[] = [
      { cached_tokens: "PRIVATE42" },
      { cache_write_tokens: 1.5 },
      { cached_tokens: -1 },
      { cached_tokens: 3, cache_write_tokens: "PRIVATE42" },
      { cached_tokens: 3, cache_write_tokens: null },
      { cached_tokens: 1_000_000_001 },
      { cached_tokens: Number.MAX_SAFE_INTEGER, cache_write_tokens: Number.MAX_SAFE_INTEGER },
      "PRIVATE42",
      [4],
      7,
      true,
      // Whole numbers that do not fit inside the input.
      { cached_tokens: 6, cache_write_tokens: 5 },
      { cached_tokens: 11 },
      { cache_write_tokens: 11 },
    ];
    for (const details of shapes) {
      const { fn } = fakeFetch(() =>
        completed([call({})], {
          input_tokens: 10,
          output_tokens: 2,
          input_tokens_details: details,
        }),
      );
      const response = await new OpenAIModel({ apiKey: DUMMY_KEY, fetch: fn }).respond(request);
      // The answer is used: its tool call is read as any other.
      expect(response.toolCalls, JSON.stringify(details)).toHaveLength(1);
      expect(response.usage, JSON.stringify(details)).toEqual({ inputTokens: 10, outputTokens: 2 });
      expect(JSON.stringify(response)).not.toContain("PRIVATE42");
    }
    // A cache count is still read when there is no input count beside it to hold it to.
    const { fn } = fakeFetch(() =>
      completed([], { input_tokens_details: { cache_write_tokens: 1 } }),
    );
    const response = await new OpenAIModel({ apiKey: DUMMY_KEY, fetch: fn }).respond(request);
    expect(response.usage).toEqual({ inputTokens: 0, outputTokens: 0 });
  });

  it("keeps a count that repeats the request's key out of the stored event", async () => {
    // A provider at fault that hands the Authorization header back as a count.
    const fn = (async (_input: unknown, init?: RequestInit) => {
      const header = new Headers(init?.headers).get("authorization");
      return new Response(
        JSON.stringify(completed([], { input_tokens: `${header}\u0000`, output_tokens: 0 })),
        { status: 200 },
      );
    }) as typeof fetch;
    const config = loadConfig({
      TIRWEN_ENV: "test",
      PUBLIC_BASE_URL: "https://tirwen.test",
      SIGNUP_REQUIRED: "off",
      OPENAI_API_KEY: KEY_PART,
    } as NodeJS.ProcessEnv);
    const tirwen = createTirwen(config, {
      database,
      clock: new ManualClock(),
      vault: Vault.ephemeral(),
      fetch: fn,
    });
    const after = await afterText(tirwen);
    expect(after.status).toBe("failed");
    expect(after.error).toBe(USAGE_ERROR);
    expect(after.error + after.failures).not.toContain("DUMMY-SECRET");
    expect(after.error + after.failures).not.toContain("Bearer");
  });
});

// Made up. The reviewer's name for a tool: something key-like, too long, ending in a NUL.
const HOSTILE_NAME = `Bearer PLACEHOLDER-KEY|${"x".repeat(600)}\u0000`;

describe("names, ids and roles in a completed response", () => {
  async function refused(output: unknown[]): Promise<void> {
    const { fn } = fakeFetch(() => completed(output));
    const model = new OpenAIModel({ apiKey: DUMMY_KEY, fetch: fn });
    const { said, error } = await whatItSays(model.respond(request));
    expect(error.message).toBe(ITEM_ERROR);
    expect(said).not.toContain("PLACEHOLDER-KEY");
    expect(said).not.toContain("must not run");
    expect(error.cause).toBeUndefined();
  }

  it("refuses a tool name that is not shaped like one", async () => {
    for (const name of [
      HOSTILE_NAME,
      "   ",
      "\u0000",
      "reply_to_customer ",
      "reply to customer",
      "reply_to_customer\n",
      "reply.to.customer",
      "x".repeat(65),
    ]) {
      await refused([call({ name })]);
      await refused([call({ status: "completed" }), call({ call_id: "d", name })]);
    }
  });

  it("refuses a call id that is not shaped like one", async () => {
    for (const id of [
      "c\u0000",
      "\u0000",
      "call 1",
      " ",
      "call\t1",
      "call\n",
      "c\u00e9",
      "c".repeat(201),
    ]) {
      await refused([call({ call_id: id })]);
    }
  });

  it("takes a name and an id at the edge of what is allowed", async () => {
    const name = `${"A-z_09".repeat(10)}abcd`;
    const id = "~".repeat(200);
    const { fn } = fakeFetch(() => completed([call({ name, call_id: id, arguments: "{}" })]));
    const response = await new OpenAIModel({ apiKey: DUMMY_KEY, fetch: fn }).respond(request);
    expect(name).toHaveLength(64);
    expect(response.toolCalls).toEqual([{ id, name, arguments: "{}" }]);
  });

  it("refuses two calls that share an id", async () => {
    await refused([call({}), call({})]);
    await refused([call({}), { type: "reasoning" }, call({ arguments: "{}" })]);
    const { fn } = fakeFetch(() => completed([call({}), call({ call_id: "d" })]));
    const response = await new OpenAIModel({ apiKey: DUMMY_KEY, fetch: fn }).respond(request);
    expect(response.toolCalls.map((one) => one.id)).toEqual(["c", "d"]);
  });

  it("refuses a message that is not the assistant's", async () => {
    const message = (role: unknown): Json => ({
      type: "message",
      role,
      content: [{ type: "output_text", text: "from a call that must not run" }],
    });
    for (const role of [
      "user",
      "system",
      "developer",
      "Assistant",
      "assistant ",
      "",
      null,
      7,
      ["assistant"],
    ]) {
      await refused([message(role)]);
    }
    const { fn } = fakeFetch(() =>
      completed([
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "Hi." }] },
      ]),
    );
    const response = await new OpenAIModel({ apiKey: DUMMY_KEY, fetch: fn }).respond(request);
    expect(response.text).toBe("Hi.");
  });

  it("sends her nothing through the whole app for any of these, and leaves the event failed", async () => {
    const reply = (extra: Json) =>
      call({ arguments: '{"text":"This must not be sent."}', ...extra });
    const bodies: unknown[][] = [
      [call({ name: HOSTILE_NAME })],
      [call({ name: "\u0000" })],
      [reply({}), reply({})],
      [
        {
          type: "message",
          role: "user",
          content: [{ type: "output_text", text: "This must not be sent." }],
        },
      ],
    ];
    for (const output of bodies) {
      // A second answer of nothing, as the reviewer's stub gave: only the first may matter.
      let turn = 0;
      const { fn } = fakeFetch(() => {
        turn += 1;
        return turn === 1 ? completed(output) : completed([]);
      });
      const tirwen = appOn(fn);
      const after = await afterText(tirwen);
      expect(turn).toBe(1);
      expect(tirwen.fakes?.messaging.bodies()).toEqual([]);
      expect(after.status).toBe("failed");
      expect(after.error).toBe(ITEM_ERROR);
      expect(after.error + after.failures).not.toContain("PLACEHOLDER-KEY");
    }
  });
});

describe("the size of a token count", () => {
  it("takes a count of a thousand million and refuses anything above it", async () => {
    const top = 1_000_000_000;
    const { fn } = fakeFetch(() => completed([], { input_tokens: top, output_tokens: top }));
    const response = await new OpenAIModel({ apiKey: DUMMY_KEY, fetch: fn }).respond(request);
    expect(response.usage).toEqual({
      inputTokens: top,
      outputTokens: top,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
    });

    for (const usage of [
      { input_tokens: top + 1 },
      { output_tokens: top + 1 },
      { input_tokens: Number.MAX_SAFE_INTEGER },
      { input_tokens: 1, output_tokens: Number.MAX_SAFE_INTEGER },
    ]) {
      const refusing = fakeFetch(() => completed([call({})], usage));
      const model = new OpenAIModel({ apiKey: DUMMY_KEY, fetch: refusing.fn });
      const { error } = await whatItSays(model.respond(request));
      expect(error.message).toBe(USAGE_ERROR);
    }
  });
});
