import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { ModelRequest } from "../src/agent/model.js";
import { OpenAIModel } from "../src/agent/models/openai.js";
import { createMetis, type Metis } from "../src/app.js";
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
  system: "You are Metis.",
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
      usage: { inputTokens: 11, outputTokens: 7 },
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
      instructions: "You are Metis.",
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
    const { fn } = fakeFetch(() => toolBody("reply_to_customer", { text: "Hi" }));
    const response = await new OpenAIModel({ apiKey: DUMMY_KEY, fetch: fn }).respond(request);
    expect(response.toolCalls).toHaveLength(1);
    expect(response.toolCalls[0]?.name).toBe("reply_to_customer");
    expect(response.toolCalls[0]?.arguments).toBe('{"text":"Hi"}');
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
      usage: { inputTokens: 10, outputTokens: 1 },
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
      usage: { inputTokens: 900, outputTokens: 40 },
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
        ...toolBody("reply_to_customer", { text: "Hi" }),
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
        ...toolBody("reply_to_customer", { text: "Hi" }),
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
  const input = sent.json.input as Json[];
  const last = input.at(-1);
  const outputs = input.flatMap((item) =>
    item.type === "function_call_output" ? [JSON.parse(String(item.output)) as Json] : [],
  );
  if (last?.role === "user" && String(last.content).startsWith("[A booking call has ended")) {
    return toolBody("reply_to_customer", { text: "Booked. Thursday at 5:30 with Kim." });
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
    return toolBody("reply_to_customer", { text: "On it. Calling Halo Nails now." });
  }
  return textBody("Done.");
}

function appOn(fetchFn: typeof fetch, settings: Record<string, string> = {}): Metis {
  const config = loadConfig({
    METIS_ENV: "test",
    PUBLIC_BASE_URL: "https://metis.test",
    OPENAI_API_KEY: DUMMY_KEY,
    ...settings,
  } as NodeJS.ProcessEnv);
  // No model is passed, so the app builds the real OpenAI client on the test's fetch.
  return createMetis(config, {
    database,
    clock: new ManualClock(),
    vault: Vault.ephemeral(),
    fetch: fetchFn,
  });
}

let textCounter = 0;
function text(metis: Metis, from: string, body: string) {
  textCounter += 1;
  return metis.router.ingestExternal({
    type: "message.received",
    source: "openai-test",
    externalId: `text-${textCounter}`,
    channel: "imessage",
    from,
    body,
  });
}

/** Her text, the call it leads to, and that call's report: one main run and one routine run. */
async function bookAndReport(metis: Metis): Promise<void> {
  await text(metis, newPhone(), ASK);
  const voice = metis.fakes?.voice;
  const callId = voice?.calls.at(-1)?.brief.callId;
  if (!callId) {
    throw new Error("the booking did not place a call");
  }
  await metis.router.ingestExternal({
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
  it("sends the default effort for each kind of run, and the cap on both", async () => {
    const { fn, sent } = fakeFetch(bookingAnswers);
    const metis = appOn(fn);
    await bookAndReport(metis);

    const main = sent.filter((one) => !isReport(one));
    const routine = sent.filter(isReport);
    expect(main.length).toBeGreaterThanOrEqual(3);
    expect(routine.length).toBeGreaterThanOrEqual(1);
    for (const one of main) {
      expect(one.json.model).toBe("gpt-6.1-sol");
      expect(one.json.reasoning).toEqual({ effort: "medium" });
    }
    for (const one of routine) {
      expect(one.json.model).toBe("gpt-6.1-terra");
      expect(one.json.reasoning).toEqual({ effort: "low" });
    }
    for (const one of sent) {
      expect(one.url).toBe(URL_DEFAULT);
      expect(one.json.max_output_tokens).toBe(8000);
      expect(one.json.store).toBe(false);
      expect("temperature" in one.json).toBe(false);
    }
    expect(metis.fakes?.messaging.bodies()).toEqual([
      "On it. Calling Halo Nails now.",
      "Booked. Thursday at 5:30 with Kim.",
    ]);
  });

  it("carries settings that are not the defaults to the request", async () => {
    const { fn, sent } = fakeFetch(bookingAnswers);
    const metis = appOn(fn, {
      MODEL_MAIN_EFFORT: "high",
      MODEL_ROUTINE_EFFORT: "none",
      MODEL_MAX_OUTPUT_TOKENS: "1234",
      OPENAI_BASE_URL: "https://openai.test/v1",
    });
    await bookAndReport(metis);

    const main = sent.filter((one) => !isReport(one));
    const routine = sent.filter(isReport);
    expect(main.length).toBeGreaterThanOrEqual(3);
    expect(routine.length).toBeGreaterThanOrEqual(1);
    for (const one of main) {
      expect(one.json.reasoning).toEqual({ effort: "high" });
    }
    for (const one of routine) {
      expect(one.json.reasoning).toEqual({ effort: "none" });
    }
    for (const one of sent) {
      expect(one.url).toBe("https://openai.test/v1/responses");
      expect(one.json.max_output_tokens).toBe(1234);
    }
  });

  it("does not act on a tool call from a response the cap cut off", async () => {
    const { fn, sent } = fakeFetch(() => ({
      ...toolBody("reply_to_customer", { text: "This must not be sent." }),
      status: "incomplete",
      incomplete_details: { reason: "max_output_tokens" },
    }));
    const metis = appOn(fn);
    // The in-process queue hands the run's error back to whoever delivered the text.
    await text(metis, newPhone(), "hi").catch(() => undefined);
    expect(sent.length).toBeGreaterThanOrEqual(1);
    expect(metis.fakes?.messaging.bodies() ?? []).not.toContain("This must not be sent.");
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
async function afterText(metis: Metis, body = "hi") {
  const result = await text(metis, newPhone(), body);
  if (result.status !== "accepted") {
    throw new Error("the text was not accepted");
  }
  const [row] = await systemRun(metis.db, (tx) =>
    tx
      .select({ status: events.status, error: events.error })
      .from(events)
      .where(eq(events.id, result.eventId)),
  );
  const failures = (metis.inlineQueue?.failures ?? []).map(({ error }) =>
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
    const good = toolBody("reply_to_customer", { text: "from a response that must not be used" });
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
    const metis = appOn(fn);
    const after = await afterText(metis);
    expect(sent).toHaveLength(1);
    expect(metis.fakes?.messaging.bodies()).toEqual([]);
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
      METIS_ENV: "test",
      PUBLIC_BASE_URL: "https://metis.test",
    } as NodeJS.ProcessEnv);
    // Set past loadConfig, which may refuse such a key at start. The client must hold alone.
    const metis = createMetis(
      { ...config, OPENAI_API_KEY: KEY_WITH_BREAK },
      { database, clock: new ManualClock(), vault: Vault.ephemeral(), fetch: fn },
    );
    const after = await afterText(metis);
    expect(tried()).toBe(1);
    expect(after.status).toBe("failed");
    expect(after.error).toContain("the model request could not be completed");
    expect(after.error + after.failures).not.toContain(KEY_PART);
    expect(metis.fakes?.messaging.bodies()).toEqual([]);
  });

  it("keeps an unreadable body out of the stored event through the whole app", async () => {
    const { fn, tried } = rawFetch("PRIVATE42");
    const metis = appOn(fn);
    const after = await afterText(metis);
    expect(tried()).toBe(1);
    expect(after.status).toBe("failed");
    expect(after.error).toContain("the model's answer was not JSON");
    expect(after.error + after.failures).not.toContain("PRIVATE42");
    expect(metis.fakes?.messaging.bodies()).toEqual([]);
  });
});
