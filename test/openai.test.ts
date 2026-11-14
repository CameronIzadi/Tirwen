import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { ModelRequest } from "../src/agent/model.js";
import { OpenAIModel } from "../src/agent/models/openai.js";
import { createMetis, type Metis } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { ManualClock } from "../src/core/clock.js";
import type { Database } from "../src/db/client.js";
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
