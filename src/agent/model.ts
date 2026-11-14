// The seam to the language model. The runner depends on this interface only, so tests use a
// scripted model and production can use any provider.

export interface ToolSpec {
  name: string;
  description: string;
  /** JSON Schema for the arguments. */
  parameters: Record<string, unknown>;
}

export interface ToolCall {
  id: string;
  name: string;
  /** The arguments as the model wrote them: a JSON string, not yet checked. */
  arguments: string;
}

export type ModelMessage =
  | { role: "user"; content: string }
  | { role: "assistant"; content: string }
  | { role: "assistant_tool_calls"; calls: ToolCall[] }
  | { role: "tool"; callId: string; content: string };

/**
 * How hard the model is asked to think before it answers. These are the values OpenAI's
 * Responses API reference lists. A given model accepts only some of them (see the table in
 * src/config.ts).
 */
export type ReasoningEffort = "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export interface ModelRequest {
  model: string;
  system: string;
  messages: ModelMessage[];
  tools: ToolSpec[];
  /** Left out, the provider's own default applies. */
  effort?: ReasoningEffort | undefined;
}

export interface ModelResponse {
  text?: string | undefined;
  toolCalls: ToolCall[];
  usage?: { inputTokens: number; outputTokens: number } | undefined;
}

export interface ModelClient {
  respond(request: ModelRequest): Promise<ModelResponse>;
}
