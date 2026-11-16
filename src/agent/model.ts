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
  /**
   * The note code writes for a run: the time and what is known, as JSON. It is the last
   * item of a run's context, after the conversation, and it is never her message. A
   * provider is sent it as a developer message, not a user one.
   */
  | { role: "state"; content: string }
  | { role: "assistant_tool_calls"; calls: ToolCall[] }
  | {
      role: "tool";
      callId: string;
      content: string;
      /**
       * Her pictures that this tool result hands the model to look at, each named by the
       * id of its row, as on a user message. Only look_at_pictures has any. The bytes
       * travel in ModelRequest.pictures and are never here.
       */
      pictures?: string[];
    };

/**
 * How hard the model is asked to think before it answers. These are the values OpenAI's
 * Responses API reference lists. A given model accepts only some of them (see the table in
 * src/config.ts).
 */
export type ReasoningEffort = "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export interface ModelRequest {
  model: string;
  /** The rules: the same for every customer and every run of one kind. */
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
  usage?:
    | {
        inputTokens: number;
        outputTokens: number;
        /** Input tokens read from the provider's prompt cache. A part of inputTokens. */
        cachedInputTokens?: number | undefined;
        /** Input tokens written to that cache. A part of inputTokens. */
        cacheWriteTokens?: number | undefined;
      }
    | undefined;
}

/** The note code wrote for the run this request belongs to, or "" when it holds none. */
export function stateNoteOf(request: Pick<ModelRequest, "messages">): string {
  for (const message of request.messages) {
    if (message.role === "state") {
      return message.content;
    }
  }
  return "";
}

/**
 * The last thing said in a request: its last item that is not the note code wrote. On a
 * run's first question that is usually the message, or the outside report, that started
 * the run. It is not guaranteed to be: the conversation shown is its newest messages, so
 * an older event that is run again after later messages were stored ends on those.
 */
export function lastSaid(
  request: Pick<ModelRequest, "messages">,
): Exclude<ModelMessage, { role: "state" }> | undefined {
  for (let at = request.messages.length - 1; at >= 0; at -= 1) {
    const message = request.messages[at];
    if (message && message.role !== "state") {
      return message;
    }
  }
  return undefined;
}

/**
 * Her message as the model is given it, without the line code put in front of it. For a
 * stand-in model or a test that wants her words: nothing that decides anything for her
 * reads the model's view, only the stored text.
 */
export function withoutSentLine(content: string): string {
  return content.replace(/^\[She sent this on [^\]\n]*\]\n/, "");
}

export interface ModelClient {
  respond(request: ModelRequest): Promise<ModelResponse>;
}
