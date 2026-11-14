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
  /** What requests are sent with. Tests pass their own, so nothing reaches the network. */
  fetch?: typeof fetch;
}

type InputItem =
  | { role: "user" | "assistant"; content: string }
  | { type: "function_call"; call_id: string; name: string; arguments: string }
  | { type: "function_call_output"; call_id: string; output: string };

interface ResponsesOutputItem {
  type: string;
  call_id?: string;
  name?: string;
  arguments?: string;
  content?: { type: string; text?: string }[];
}

/** The statuses OpenAI documents for a response. Only these are repeated in an error. */
const KNOWN_STATUSES = ["completed", "failed", "in_progress", "cancelled", "queued", "incomplete"];

/**
 * OpenAI's Responses API, called over plain HTTPS.
 *
 * Run against the live API on 2026-11-14, as the file stood at commit b76da22: five calls,
 * `gpt-6.1-terra` at effort `low` and `gpt-6.1-sol` at effort `medium`, each with
 * `max_output_tokens` 2000, `store: false` and the app's real tool list for a customer's
 * run. All came back HTTP 200 with status `completed`. The API accepted the tool schemas,
 * `reasoning.effort` and `max_output_tokens` as sent. Each model answered with one
 * `function_call`, which was read correctly. A second turn that handed the call and its
 * output back was accepted, and Sol then answered with a message whose only part was an
 * empty `output_text`, which is read as no text and no tool calls.
 *
 * NOT run against the live API: a cut-off response (`incomplete`), a failed status, a
 * timeout, the checks added after that commit (only a `completed` response is acted on;
 * transport and parser errors get fixed wording), the app's own server, and any other effort.
 *
 * The effort and output cap parameters (`reasoning.effort`, `max_output_tokens`) and the
 * `incomplete` status follow OpenAI's reference as read on 2026-11-14.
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
        input: request.messages.flatMap(toInputItems),
        tools: request.tools.map((tool) => ({
          type: "function",
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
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
      output?: ResponsesOutputItem[];
      usage?: { input_tokens?: number; output_tokens?: number };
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

    const toolCalls: ToolCall[] = [];
    const texts: string[] = [];
    for (const item of data.output ?? []) {
      if (item.type === "function_call" && item.call_id && item.name) {
        toolCalls.push({ id: item.call_id, name: item.name, arguments: item.arguments ?? "{}" });
      } else if (item.type === "message") {
        for (const part of item.content ?? []) {
          if (part.type === "output_text" && part.text) {
            texts.push(part.text);
          }
        }
      }
    }
    return {
      text: texts.length > 0 ? texts.join("\n") : undefined,
      toolCalls,
      usage: data.usage
        ? {
            inputTokens: data.usage.input_tokens ?? 0,
            outputTokens: data.usage.output_tokens ?? 0,
          }
        : undefined,
    };
  }
}

function toInputItems(message: ModelMessage): InputItem[] {
  switch (message.role) {
    case "user":
    case "assistant":
      return [{ role: message.role, content: message.content }];
    case "assistant_tool_calls":
      return message.calls.map((call) => ({
        type: "function_call",
        call_id: call.id,
        name: call.name,
        arguments: call.arguments,
      }));
    case "tool":
      return [{ type: "function_call_output", call_id: message.callId, output: message.content }];
  }
}
