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

export interface ModelRequest {
  model: string;
  system: string;
  messages: ModelMessage[];
  tools: ToolSpec[];
}

export interface ModelResponse {
  text?: string | undefined;
  toolCalls: ToolCall[];
  usage?: { inputTokens: number; outputTokens: number } | undefined;
}

export interface ModelClient {
  respond(request: ModelRequest): Promise<ModelResponse>;
}
