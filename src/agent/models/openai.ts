import type { ModelClient, ModelMessage, ModelRequest, ModelResponse, ToolCall } from "../model.js";

export interface OpenAIModelOptions {
  apiKey: string;
  /** Defaults to https://api.openai.com/v1 */
  baseUrl?: string;
  timeoutMs?: number;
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

/**
 * OpenAI's Responses API, called over plain HTTPS.
 *
 * NOT YET RUN AGAINST THE LIVE API. No API key was available when this was written
 * (2026-11-13). The request and response shapes follow the published Responses API.
 * Check them with a real key before relying on this file.
 */
export class OpenAIModel implements ModelClient {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;

  constructor(private readonly options: OpenAIModelOptions) {
    this.baseUrl = (options.baseUrl ?? "https://api.openai.com/v1").replace(/\/$/, "");
    this.timeoutMs = options.timeoutMs ?? 60_000;
  }

  async respond(request: ModelRequest): Promise<ModelResponse> {
    const response = await fetch(`${this.baseUrl}/responses`, {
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
      }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!response.ok) {
      throw new Error(`the model request failed with status ${response.status}`);
    }
    const data = (await response.json()) as {
      output?: ResponsesOutputItem[];
      usage?: { input_tokens?: number; output_tokens?: number };
    };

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
