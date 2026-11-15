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
  | {
      role: "user";
      content: string;
      /**
       * Her pictures that came with this message, each named by the id of its row in
       * `pictures`, in order. A picture is never carried here: these messages are also
       * what the trace of a run records, and the trace must never hold a picture's bytes.
       * The bytes travel beside the messages, in ModelRequest.pictures, for the length of
       * one request.
       */
      pictures?: string[];
    }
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
  /**
   * The bytes of the pictures the messages name, by picture id. Held in memory for this
   * request only and never stored or logged. A picture a message names that is not here
   * is given to the model as a fixed line of text saying it is no longer kept.
   */
  pictures?: ReadonlyMap<string, { bytes: Uint8Array; mediaType: string }> | undefined;
}

export interface ModelResponse {
  text?: string | undefined;
  toolCalls: ToolCall[];
  usage?: { inputTokens: number; outputTokens: number } | undefined;
}

export interface ModelClient {
  respond(request: ModelRequest): Promise<ModelResponse>;
}
