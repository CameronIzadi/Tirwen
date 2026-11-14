import type { ModelClient, ModelRequest, ModelResponse, ToolCall } from "../model.js";

let counter = 0;
function toolCall(name: string, args: Record<string, unknown>): ToolCall {
  counter += 1;
  return { id: `demo_${counter}`, name, arguments: JSON.stringify(args) };
}

/**
 * A stand-in for the language model, for the local demo only. It follows a few fixed
 * patterns so the plumbing can be seen working without an API key. It is not smart and it
 * is never used when OPENAI_API_KEY is set.
 */
export class DemoModel implements ModelClient {
  async respond(request: ModelRequest): Promise<ModelResponse> {
    const last = request.messages.at(-1);
    const offered = new Set(request.tools.map((tool) => tool.name));

    // After a tool result: decide the next step from what the tool said.
    if (last?.role === "tool") {
      const result = safeParse(last.content);
      const previous = findLastCalls(request);
      const added = previous.find((call) => call.name === "add_business");
      if (added && typeof result.business_id === "string") {
        const ask = lastUserText(request);
        return {
          toolCalls: [
            toolCall("book_by_phone", {
              business_id: result.business_id,
              service: /mani/i.test(ask) ? "gel manicure" : "an appointment",
              when: /after 5/i.test(ask) ? "this week, after 5 pm" : "this week",
              share_health_details: /doctor|dr\.|eye exam|physical|gyn/i.test(ask),
            }),
          ],
        };
      }
      const booked = previous.find((call) => call.name === "book_by_phone");
      if (booked && result.status === "calling") {
        return { toolCalls: [toolCall("reply_to_customer", { text: "On it. Calling now." })] };
      }
      return { toolCalls: [] };
    }

    const text = last?.role === "user" ? last.content : "";

    // A report from outside (a call that ended): tell her what happened.
    if (text.startsWith("[A booking call has ended")) {
      const outcome = safeParse(text.slice(text.indexOf("{")));
      const summary = typeof outcome.summary === "string" ? outcome.summary : "The call ended.";
      return { toolCalls: [toolCall("reply_to_customer", { text: summary })] };
    }

    // "book ... at <name> ... <phone>": add the business, then book (next turn).
    const booking = /\bat ([A-Z][\w' ]+?)(?: this| next| on|[?.,]|$)/.exec(text);
    const phone = /\+[1-9]\d{6,14}/.exec(text);
    if (offered.has("add_business") && booking?.[1] && phone) {
      return {
        toolCalls: [
          toolCall("add_business", {
            name: booking[1].trim(),
            kind: /doctor|dr\.|eye exam|physical|gyn/i.test(text) ? "medical" : "salon",
            phone: phone[0],
          }),
        ],
      };
    }

    if (offered.has("reply_to_customer")) {
      return {
        toolCalls: [
          toolCall("reply_to_customer", {
            text: "I can book that. Which place, and what is their phone number?",
          }),
        ],
      };
    }
    return { toolCalls: [] };
  }
}

function safeParse(text: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function findLastCalls(request: ModelRequest): ToolCall[] {
  for (let i = request.messages.length - 1; i >= 0; i -= 1) {
    const message = request.messages[i];
    if (message?.role === "assistant_tool_calls") {
      return message.calls;
    }
  }
  return [];
}

function lastUserText(request: ModelRequest): string {
  for (let i = request.messages.length - 1; i >= 0; i -= 1) {
    const message = request.messages[i];
    if (message?.role === "user") {
      return message.content;
    }
  }
  return "";
}
