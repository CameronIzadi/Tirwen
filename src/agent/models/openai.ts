import { declareForStrictMode } from "../arguments.js";
import type { ModelClient, ModelMessage, ModelRequest, ModelResponse, ToolCall } from "../model.js";

export interface OpenAIModelOptions {
  apiKey: string;
  /** Defaults to https://api.openai.com/v1 */
  baseUrl?: string;
  timeoutMs?: number;
  /**
   * The most tokens one response may produce. OpenAI counts reasoning tokens against it as
   * well as what the model writes. Left out, the API's own limit applies.
   */
  maxOutputTokens?: number;
  /**
   * How closely the model looks at a picture: OpenAI's `detail` on an image part. Left
   * out, "high". Their own default, "auto", sends a large photo at full size, which costs
   * several times as many tokens.
   */
  pictureDetail?: PictureDetail;
  /** What requests are sent with. Tests pass their own, so nothing reaches the network. */
  fetch?: typeof fetch;
}

/** The values OpenAI's reference lists for an image part's `detail`. */
export type PictureDetail = "low" | "high" | "auto" | "original";

type ContentPart =
  | { type: "input_text"; text: string }
  | { type: "input_image"; image_url: string; detail: PictureDetail };

type InputItem =
  | { role: "user" | "assistant" | "developer"; content: string }
  | { role: "user"; content: ContentPart[] }
  | { type: "function_call"; call_id: string; name: string; arguments: string }
  | { type: "function_call_output"; call_id: string; output: string | ContentPart[] };

/** The statuses OpenAI documents for a response. Only these are repeated in an error. */
const KNOWN_STATUSES = ["completed", "failed", "in_progress", "cancelled", "queued", "incomplete"];

/**
 * OpenAI's Responses API, called over plain HTTPS.
 *
 * Run against the live API twice.
 *
 * On 2026-11-15, before optional arguments were declared as they are now: 238 calls
 * through `npm run eval` on another branch, which sends 27 made-up conversations through the runner with stand-in
 * texting, voice, booking and place search. Half the calls had `gpt-6.1-sol` at effort
 * `medium` as the main model and half `gpt-6.1-terra` at `medium`, each with
 * `gpt-6.1-terra` at `low` for routine runs, `max_output_tokens` 8000 and `store: false`.
 * The report of that run shows no call that failed. That covered runs of several turns, with tool
 * calls and their outputs handed back up to four times, two tool calls in one response,
 * and the token counts. It also showed what the model sends for an optional argument:
 * tools were then declared with their schemas as zod writes them, optional properties left
 * out of `required`, and every optional id came back as the all-zeros id. See
 * `src/agent/arguments.ts`.
 *
 * The declaration that this file sends since then (every argument required, an optional
 * one allowed to be null) follows OpenAI's function-calling guide as read on 2026-11-15.
 * The project lead reports one conversation on the live API with it, later that day: the
 * model sent null for the three optional ids of `find_open_times`, and a haircut was
 * booked. Nothing wider than that one conversation has been run with it.
 *
 * On 2026-11-14, as the file stood at commit b76da22: five calls,
 * `gpt-6.1-terra` at effort `low` and `gpt-6.1-sol` at effort `medium`, each with
 * `max_output_tokens` 2000, `store: false` and the app's real tool list for a customer's
 * run. All came back HTTP 200 with status `completed`. The API accepted the tool schemas,
 * `reasoning.effort` and `max_output_tokens` as sent. Each model answered with one
 * `function_call`, which was read correctly. A second turn that handed the call and its
 * output back was accepted, and Sol then answered with a message whose only part was an
 * empty `output_text`, which is read as no text and no tool calls.
 *
 * NOT run against the live API on either day: a cut-off response (`incomplete`), a failed status, a
 * timeout, the checks added after that commit (only a `completed` response is acted on;
 * transport and parser errors get fixed wording; the whole response is refused when a
 * function call is not finished, has a name or id that is not shaped like one, repeats
 * another call's id or has arguments that are not a string, when a message is not finished,
 * is not the assistant's or has text that is not a string, when an item is not an object
 * with a type, or when a token count is not a whole number from 0 to 1,000,000,000), the
 * app's own server, and any other effort. Items of other types are not checked.
 *
 * THE LAYOUT OF A REQUEST SINCE 2026-11-16 HAS NEVER MET THE LIVE API. `instructions` now
 * holds only the rules, the same for every customer. The time and what is known about her
 * go as one input message of role `developer`, a plain string, placed after the
 * conversation and before the run's own tool calls. The counts of cached and
 * cache-written input are read from `usage.input_tokens_details` (`cached_tokens`,
 * `cache_write_tokens`), and are left out, never refused, when they cannot be read. All of this follows OpenAI's prompt-caching guide and Responses
 * reference as the project lead read them through a fetch tool that day: caching is on by
 * default for these models, one breakpoint is placed at the end of the latest user
 * message or tool result, and a developer message later in the input is not one. No
 * `prompt_cache_key` and no other caching parameter is sent, on purpose: a key for each
 * customer would stop customers sharing the cached tools and rules. Not known until a
 * real run: whether the API accepts a developer message in that place, whether the model
 * reads it as intended, and how much of a run's first request is in fact read from the
 * cache.
 *
 * The effort and output cap parameters (`reasoning.effort`, `max_output_tokens`) and the
 * `incomplete` status follow OpenAI's reference as read on 2026-11-14.
 *
 * SENDING A PICTURE HAS NEVER BEEN RUN AGAINST THE LIVE API. A user message with pictures
 * is sent as a list of parts (`input_text`, and `input_image` with a base64 data address
 * and a `detail`), as OpenAI's vision guide and Responses reference described it on
 * 2026-11-15. Not on the pages that were read: how `gpt-6.1-sol` and `gpt-6.1-terra`
 * count a picture's tokens (the guide's table has no row for either), and so what a
 * picture costs. Whether both accept `detail: "original"` is not known either. Read
 * `usage` on the first real call. A user message without pictures is sent exactly as it
 * was on the day of the live run.
 *
 * A PICTURE IN A FUNCTION'S OUTPUT HAS NEVER MET THE LIVE API EITHER. The result of
 * look_at_pictures is sent as a `function_call_output` whose `output` is a list of parts
 * (`input_text` with the result's JSON, then for each picture an `input_text` line with
 * its id and an `input_image`), which OpenAI's Responses reference allows as the project
 * lead read it on 2026-11-16 ("string or array of ResponseInputTextContent or
 * ResponseInputImageContent or ResponseInputFileContent"). Not known until a real run:
 * whether `gpt-6.1-sol` and `gpt-6.1-terra` accept it, whether they see the picture, and
 * what it costs. A tool result without pictures is sent as a plain string, as before.
 */
export class OpenAIModel implements ModelClient {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;

  constructor(private readonly options: OpenAIModelOptions) {
    this.baseUrl = (options.baseUrl ?? "https://api.openai.com/v1").replace(/\/$/, "");
    this.timeoutMs = options.timeoutMs ?? 60_000;
  }

  async respond(request: ModelRequest): Promise<ModelResponse> {
    // Looked up at call time, so a test that replaces the global one is honoured.
    const send = this.options.fetch ?? globalThis.fetch;
    const ours = AbortSignal.timeout(this.timeoutMs);
    // The runtime's own error can repeat the key (a header it would not accept) and the
    // provider's can repeat anything. This error is stored and logged, so its wording is
    // fixed and the original is not kept as a cause.
    const response = await this.post(send, ours, request);
    if (!response) {
      throw new Error(
        ours.aborted
          ? "the model request could not be completed (timed out)"
          : "the model request could not be completed",
      );
    }
    if (!response.ok) {
      throw new Error(`the model request failed with status ${response.status}`);
    }
    return this.read(response);
  }

  /** The request. Undefined when it could not be completed, whatever the reason. */
  private async post(
    send: typeof fetch,
    signal: AbortSignal,
    request: ModelRequest,
  ): Promise<Response | undefined> {
    try {
      return await this.send(send, signal, request);
    } catch {
      return undefined;
    }
  }

  private send(send: typeof fetch, signal: AbortSignal, request: ModelRequest): Promise<Response> {
    return send(`${this.baseUrl}/responses`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.options.apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: request.model,
        instructions: request.system,
        input: request.messages.flatMap((message) =>
          toInputItems(message, request.pictures, this.options.pictureDetail ?? "high"),
        ),
        tools: request.tools.map((tool) => ({
          type: "function",
          name: tool.name,
          description: tool.description,
          // Every argument required, an optional one allowed to be null: the form the
          // API's strict mode asks for. `strict` itself is left out, as it was for every
          // call that has met the live API: the API then uses strict mode when the schema
          // allows it and its best effort otherwise, and this form reads the same in both.
          parameters: declareForStrictMode(tool.parameters),
        })),
        // Conversations are kept in our own database, word for word. Nothing is stored upstream.
        store: false,
        // Each is sent only when set, so that leaving one out means the API's default.
        // No temperature is sent: the models reject it while reasoning is on.
        ...(request.effort ? { reasoning: { effort: request.effort } } : {}),
        ...(this.options.maxOutputTokens !== undefined
          ? { max_output_tokens: this.options.maxOutputTokens }
          : {}),
      }),
      signal,
    });
  }

  private async read(response: Response): Promise<ModelResponse> {
    // A parser's error quotes the text it could not read, so it is not passed on either.
    const parsed: unknown = await response.json().catch(() => undefined);
    if (typeof parsed !== "object" || parsed === null) {
      throw new Error("the model's answer was not JSON");
    }
    const data = parsed as {
      status?: unknown;
      error?: unknown;
      incomplete_details?: { reason?: unknown } | null;
      output?: unknown;
      usage?: unknown;
    };
    if (data.status === "incomplete") {
      // A response that was cut off comes back with HTTP 200. It can hold half a tool call,
      // so none of it is used: the run fails and the event is tried again.
      const reason = data.incomplete_details?.reason;
      if (reason === "max_output_tokens") {
        throw new Error(
          "the model's response was cut off (max_output_tokens). Raise MODEL_MAX_OUTPUT_TOKENS if this keeps happening",
        );
      }
      // Only a reason from OpenAI's documented list is repeated. Anything else is their text.
      const known =
        reason === "content_filter" || reason === "max_messages" || reason === "steered";
      throw new Error(
        `the model's response was incomplete (${known ? reason : "no known reason"})`,
      );
    }
    // Only a completed response is acted on. A failed one comes back with HTTP 200 too, and
    // can still carry a tool call. Nothing from the response is repeated in these errors.
    if (data.status !== "completed") {
      const status = KNOWN_STATUSES.find((known) => known === data.status);
      throw new Error(
        `the model's response was not a completed one (status: ${status ?? "missing or not a known one"})`,
      );
    }
    if (data.error !== undefined && data.error !== null) {
      throw new Error("the model's response carried an error");
    }
    if (!Array.isArray(data.output)) {
      throw new Error("the model's response had no list of output");
    }

    // Every item is checked before anything is handed back, so one bad item means no tool
    // call from this response runs. An item of a kind not read here (reasoning, and
    // whatever comes later) is skipped untouched.
    const toolCalls: ToolCall[] = [];
    const texts: string[] = [];
    const seen = new Set<string>();
    for (const item of data.output as unknown[]) {
      if (!isRecord(item) || typeof item.type !== "string") {
        throw new Error(MALFORMED_ITEM);
      }
      if (item.type === "function_call") {
        // The whole response can be completed while one call in it is marked unfinished.
        const finished = item.status === undefined || item.status === "completed";
        // The name and the id are stored on the run and handed back to the API, so each
        // must look like one. A name the database cannot hold would otherwise come back
        // inside the database's own error.
        if (
          !finished ||
          typeof item.call_id !== "string" ||
          !CALL_ID.test(item.call_id) ||
          typeof item.name !== "string" ||
          !TOOL_NAME.test(item.name) ||
          typeof item.arguments !== "string"
        ) {
          throw new Error(MALFORMED_ITEM);
        }
        // Two calls under one id could not be told apart when their outputs go back.
        if (seen.has(item.call_id)) {
          throw new Error(MALFORMED_ITEM);
        }
        seen.add(item.call_id);
        toolCalls.push({ id: item.call_id, name: item.name, arguments: item.arguments });
      } else if (item.type === "message") {
        const finished = item.status === undefined || item.status === "completed";
        // A message that is not the assistant's is not the model's answer.
        const ours = item.role === undefined || item.role === "assistant";
        if (!finished || !ours || (item.content !== undefined && !Array.isArray(item.content))) {
          throw new Error(MALFORMED_ITEM);
        }
        for (const part of (item.content ?? []) as unknown[]) {
          if (!isRecord(part)) {
            throw new Error(MALFORMED_ITEM);
          }
          if (part.type === "output_text") {
            if (typeof part.text !== "string") {
              throw new Error(MALFORMED_ITEM);
            }
            // The live API closes a run with an empty text. That is nothing said.
            if (part.text) {
              texts.push(part.text);
            }
          }
        }
      }
    }
    const usage = readUsage(data.usage);
    return {
      text: texts.length > 0 ? texts.join("\n") : undefined,
      toolCalls,
      usage,
    };
  }
}

const MALFORMED_ITEM = "the model's response had an output item that was unfinished or malformed";

/** OpenAI's own rule for a function's name. */
const TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/;
/** Visible ASCII with no spaces. The ids the live API sent were far shorter than 200. */
const CALL_ID = /^[!-~]{1,200}$/;
/**
 * The most tokens one response may report on either side. No real response comes near it.
 * It keeps the runner's sum over a run's turns exact, which a few counts near the largest
 * safe integer would not.
 */
const MAX_TOKEN_COUNT = 1_000_000_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The token counts, which the runner adds up and stores. A count that is not a plain whole
 * number would be joined on as text or break the write, and the database's error would
 * then quote it. Other fields inside `usage` are ignored.
 */
function readUsage(usage: unknown): ModelResponse["usage"] {
  if (usage === undefined || usage === null) {
    return undefined;
  }
  if (!isRecord(usage)) {
    throw new Error(MALFORMED_USAGE);
  }
  const inputTokens = count(usage.input_tokens);
  const outputTokens = count(usage.output_tokens);
  return { inputTokens, outputTokens, ...readCacheCounts(usage.input_tokens_details, inputTokens) };
}

/**
 * How much of the input was read from the provider's prompt cache and written to it. These
 * two are bookkeeping, so nothing about them may fail a customer's run: when they cannot
 * be read as two whole numbers that fit inside the input, both are left out, the answer is
 * used as it is, and the run stores no cache counts. No details at all means nothing was
 * read and nothing written.
 */
function readCacheCounts(
  details: unknown,
  inputTokens: number,
): { cachedInputTokens?: number; cacheWriteTokens?: number } {
  if (details === undefined || details === null) {
    return { cachedInputTokens: 0, cacheWriteTokens: 0 };
  }
  if (!isRecord(details)) {
    return {};
  }
  const cached = details.cached_tokens === undefined ? 0 : details.cached_tokens;
  const written = details.cache_write_tokens === undefined ? 0 : details.cache_write_tokens;
  if (!isCount(cached) || !isCount(written) || cached + written > inputTokens) {
    return {};
  }
  return { cachedInputTokens: cached, cacheWriteTokens: written };
}

const MALFORMED_USAGE = "the model's response had token counts that were not whole numbers";

function isCount(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= MAX_TOKEN_COUNT
  );
}

function count(value: unknown): number {
  if (value === undefined) {
    return 0;
  }
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 0 ||
    value > MAX_TOKEN_COUNT
  ) {
    throw new Error(MALFORMED_USAGE);
  }
  return value;
}

/**
 * A user message, or a tool's result, that names pictures, as a list of parts: the words,
 * then each picture after a line that gives its id, so that the model can name the
 * picture in a tool call. A picture whose bytes are not at hand is a line of text that
 * says so.
 */
function withPictures(
  content: string,
  ids: readonly string[],
  pictures: ModelRequest["pictures"],
  detail: PictureDetail,
): ContentPart[] {
  const parts: ContentPart[] = [{ type: "input_text", text: content }];
  for (const id of ids) {
    const picture = pictures?.get(id);
    if (!picture) {
      parts.push({ type: "input_text", text: `[picture ${id}: no longer kept]` });
      continue;
    }
    parts.push({ type: "input_text", text: `[picture ${id}]` });
    parts.push({
      type: "input_image",
      image_url: `data:${picture.mediaType};base64,${Buffer.from(picture.bytes).toString("base64")}`,
      detail,
    });
  }
  return parts;
}

function toInputItems(
  message: ModelMessage,
  pictures: ModelRequest["pictures"],
  detail: PictureDetail,
): InputItem[] {
  switch (message.role) {
    case "user":
      // Without pictures the message goes exactly as it always has: a plain string.
      if (message.pictures && message.pictures.length > 0) {
        return [
          {
            role: "user",
            content: withPictures(message.content, message.pictures, pictures, detail),
          },
        ];
      }
      return [{ role: "user", content: message.content }];
    case "assistant":
      return [{ role: message.role, content: message.content }];
    case "state":
      // Code's note for the run, never her message: a developer message, as a plain string.
      return [{ role: "developer", content: message.content }];
    case "assistant_tool_calls":
      return message.calls.map((call) => ({
        type: "function_call",
        call_id: call.id,
        name: call.name,
        arguments: call.arguments,
      }));
    case "tool":
      // A result that hands the model pictures goes as a list of parts: the result's JSON,
      // then each picture after a line that gives its id. Any other result goes exactly
      // as it always has, as a plain string.
      if (message.pictures && message.pictures.length > 0) {
        return [
          {
            type: "function_call_output",
            call_id: message.callId,
            output: withPictures(message.content, message.pictures, pictures, detail),
          },
        ];
      }
      return [{ type: "function_call_output", call_id: message.callId, output: message.content }];
  }
}
