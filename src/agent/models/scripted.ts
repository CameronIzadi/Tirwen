import type { ModelClient, ModelRequest, ModelResponse } from "../model.js";

/**
 * A list of answers in order, a function, or a list per model name. With a list per model,
 * each model has its own place in its own list, so a test can say what the first model
 * answers and what the acting model answers to the same step.
 */
export type Script =
  | ModelResponse[]
  | { [model: string]: ModelResponse[] }
  | ((request: ModelRequest, turn: number) => ModelResponse | Promise<ModelResponse>);

/**
 * A model that says what a test tells it to. It records every request, so a test can also
 * check what the model was shown.
 */
export class ScriptedModel implements ModelClient {
  readonly requests: ModelRequest[] = [];

  constructor(private readonly script: Script) {}

  async respond(request: ModelRequest): Promise<ModelResponse> {
    // Copy the request: the runner keeps adding to the same messages array.
    this.requests.push(structuredClone(request));
    const turn = this.requests.length - 1;
    if (typeof this.script === "function") {
      return this.script(request, turn);
    }
    if (Array.isArray(this.script)) {
      return this.script[turn] ?? { toolCalls: [] };
    }
    const asked = this.requests.filter((earlier) => earlier.model === request.model).length - 1;
    return this.script[request.model]?.[asked] ?? { toolCalls: [] };
  }
}

/** Shorthand for a tool call in a script. */
export function call(name: string, args: Record<string, unknown>, id?: string) {
  return {
    id: id ?? `call_${name}_${Math.random().toString(36).slice(2, 8)}`,
    name,
    arguments: JSON.stringify(args),
  };
}
