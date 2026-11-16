import { asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { declareForStrictMode, readArguments } from "../src/agent/arguments.js";
import { lastSaid, type ModelRequest, type ModelResponse } from "../src/agent/model.js";
import { call } from "../src/agent/models/scripted.js";
import { DONE_TEXT, NOTHING_SAID_TEXT } from "../src/agent/runner.js";
import { toolsFor } from "../src/agent/tools.js";
import type { Database } from "../src/db/client.js";
import { customerCards, runSteps, runs } from "../src/db/schema.js";
import { freshDatabase, type Harness, harness, newPhone, toolOutputs } from "./helpers.js";

// A run ends when its reply has gone and the model said it was finished. Before this the
// model was always asked once more, only to answer with nothing.

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

const reply = (text: string, finished: boolean) => call("reply_to_customer", { text, finished });

/** A script that gives these answers in turn, by how many tool results the model has seen. */
function inTurn(...answers: ((request: ModelRequest) => ModelResponse)[]) {
  let asked = -1;
  return (request: ModelRequest): ModelResponse => {
    asked += 1;
    return answers[asked]?.(request) ?? { toolCalls: [] };
  };
}

async function runOf(h: Harness, phone: string) {
  const scope = await h.scopeFor(phone);
  return scope.run(async (tx) => ({
    runs: await tx.select().from(runs).orderBy(asc(runs.startedAt)),
    steps: await tx.select().from(runSteps).orderBy(asc(runSteps.createdAt), asc(runSteps.step)),
    card: (await tx.select().from(customerCards).limit(1))[0]?.data ?? {},
  }));
}

describe("a reply that says it is finished", () => {
  it("ends the run after one model call when it was the only call and it was sent", async () => {
    const h = harness(database, {
      nothingSaidLine: true,
      script: inTurn(() => ({
        toolCalls: [reply("Which salon?", true)],
        usage: { inputTokens: 10, outputTokens: 3 },
      })),
    });
    const phone = newPhone();
    await h.text(phone, "Can you book my nails?");

    expect(h.model.requests).toHaveLength(1);
    expect(h.messaging.bodies(phone)).toEqual(["Which salon?"]);
    const stored = await runOf(h, phone);
    expect(stored.runs).toHaveLength(1);
    expect(stored.runs[0]).toMatchObject({
      steps: 1,
      outcome: "reply_to_customer",
      usage: { inputTokens: 10, outputTokens: 3 },
    });
    expect(stored.runs[0]?.finishedAt).not.toBeNull();
    // The answer and the result of its reply are both on record, and nothing after them.
    expect(stored.steps.map((step) => [step.kind, step.toolName])).toEqual([
      ["context", null],
      ["model", null],
      ["tool_result", "reply_to_customer"],
    ]);
    expect(stored.steps[2]?.content.output).toEqual({ ok: true, status: "sent" });
  });

  it("asks again when the reply says more work follows, and carries out the tools that come next", async () => {
    const h = harness(database, {
      script: inTurn(
        () => ({ toolCalls: [reply("Let me save that.", false)] }),
        () => ({ toolCalls: [call("update_card", { field: "shoe size", value: "8" })] }),
        () => ({ toolCalls: [reply("Saved.", true)] }),
      ),
    });
    const phone = newPhone();
    await h.text(phone, "My shoe size is 8");

    expect(h.model.requests).toHaveLength(3);
    expect(h.messaging.bodies(phone)).toEqual(["Let me save that.", "Saved."]);
    const stored = await runOf(h, phone);
    expect(stored.card).toMatchObject({ "shoe size": "8" });
    expect(stored.runs[0]?.outcome).toBe("reply_to_customer, update_card, reply_to_customer");
  });

  for (const finished of [true, false]) {
    it(`asks again after a reply beside another tool in one answer, with finished ${finished}`, async () => {
      const h = harness(database, {
        script: inTurn(() => ({
          toolCalls: [
            call("update_card", { field: "shade", value: "rose" }),
            reply("Saved your shade.", finished),
          ],
        })),
      });
      const phone = newPhone();
      await h.text(phone, "My shade is rose");
      expect(h.model.requests).toHaveLength(2);
      // The model is shown both results.
      expect(toolOutputs(h.model.requests[1] as ModelRequest)).toEqual([
        { ok: true },
        { ok: true, status: "sent" },
      ]);
      expect(h.messaging.bodies(phone)).toEqual(["Saved your shade."]);
    });
  }

  it("asks again after a reply beside another tool even when the reply comes first", async () => {
    const h = harness(database, {
      script: inTurn(() => ({
        toolCalls: [
          reply("Saving it.", true),
          call("update_card", { field: "shade", value: "plum" }),
        ],
      })),
    });
    await h.text(newPhone(), "My shade is plum");
    expect(h.model.requests).toHaveLength(2);
  });

  it("ends the run after two replies in one answer when both were sent and the last says finished", async () => {
    const h = harness(database, {
      script: inTurn(() => ({ toolCalls: [reply("One.", false), reply("Two.", true)] })),
    });
    const phone = newPhone();
    await h.text(phone, "hello");
    expect(h.model.requests).toHaveLength(1);
    expect(h.messaging.bodies(phone)).toEqual(["One.", "Two."]);
  });

  it("asks again after two replies in one answer when the last says more work follows", async () => {
    const h = harness(database, {
      script: inTurn(() => ({ toolCalls: [reply("One.", true), reply("Two.", false)] })),
    });
    const phone = newPhone();
    await h.text(phone, "hello");
    expect(h.model.requests).toHaveLength(2);
    expect(h.messaging.bodies(phone)).toEqual(["One.", "Two."]);
  });

  it("asks again when the reply did not go out, though it said finished", async () => {
    const h = harness(database, {
      script: inTurn(() => ({ toolCalls: [reply("Which salon?", true)] })),
    });
    h.messaging.mode = "refuse";
    const phone = newPhone();
    await h.text(phone, "Can you book my nails?");
    expect(h.model.requests).toHaveLength(2);
    expect(toolOutputs(h.model.requests[1] as ModelRequest)).toEqual([
      { ok: false, status: "failed", note: "It did not go out." },
    ]);
    expect(h.messaging.sent).toHaveLength(0);
  });

  it("asks again when the reply could not be confirmed, and then sends nothing more for the event", async () => {
    const h = harness(database, {
      nothingSaidLine: true,
      script: inTurn(
        () => ({ toolCalls: [reply("Which salon?", true)] }),
        () => ({ toolCalls: [reply("Are you there?", true)] }),
      ),
    });
    h.messaging.mode = "unknown";
    const phone = newPhone();
    await h.text(phone, "Can you book my nails?");
    // Asked again after the unknown outcome, and again after the reply that was refused.
    expect(h.model.requests).toHaveLength(3);
    expect(toolOutputs(h.model.requests[2] as ModelRequest)).toMatchObject([
      { ok: false, status: "unknown" },
      { ok: false },
    ]);
    // One attempt only: no second text and no fixed line follow an unknown outcome.
    expect(h.messaging.attempts).toBe(1);
  });

  it("asks again when the reply was refused for being over the run's cap on texts", async () => {
    const h = harness(database, {
      script: () => ({ toolCalls: [reply("And another thing.", false)] }),
    });
    const capped = harness(database, {
      script: inTurn(
        () => ({ toolCalls: [reply("One.", false), reply("Two.", false), reply("Three.", false)] }),
        () => ({ toolCalls: [reply("Four.", true)] }),
      ),
    });
    await h.text(newPhone(), "hello");
    expect(h.messaging.sent).toHaveLength(3);
    const phone = newPhone();
    await capped.text(phone, "hello");
    // The fourth reply said finished and was refused, so the model was asked once more.
    expect(capped.model.requests).toHaveLength(3);
    expect(capped.messaging.bodies(phone)).toEqual(["One.", "Two.", "Three."]);
  });

  it("refuses a reply with no finished, or one that is not true or false, sends nothing and asks again", async () => {
    for (const args of [
      { text: "Hi." },
      { text: "Hi.", finished: null },
      { text: "Hi.", finished: "true" },
      { text: "Hi.", finished: 1 },
    ]) {
      const h = harness(database, {
        nothingSaidLine: true,
        script: inTurn(() => ({ toolCalls: [call("reply_to_customer", args)] })),
      });
      const phone = newPhone();
      await h.text(phone, "hello");
      expect(h.model.requests).toHaveLength(2);
      const [output] = toolOutputs(h.model.requests[1] as ModelRequest);
      expect(output?.ok).toBe(false);
      expect(String(output?.error)).toContain("invalid arguments");
      // Nothing the model wrote went out, and she is not left with silence.
      expect(h.messaging.bodies(phone)).toEqual([NOTHING_SAID_TEXT]);
    }
  });

  it("ends a run started by a call's report too", async () => {
    const h = harness(database, {
      script: (request) => {
        const outputs = toolOutputs(request);
        const report = request.messages.some(
          (message) => message.role === "user" && message.content.startsWith("[A booking call"),
        );
        if (report) {
          return { toolCalls: [reply("They say Thursday at 5:30.", true)] };
        }
        if (outputs.length === 0) {
          return {
            toolCalls: [
              call("add_business", { name: "Halo Nails", kind: "salon", phone: "+15550100199" }),
            ],
          };
        }
        return outputs.length === 1
          ? {
              toolCalls: [
                call("book_by_phone", {
                  business_id: outputs[0]?.business_id,
                  service: "gel manicure",
                  when: "Thursday",
                  share_health_details: false,
                }),
              ],
            }
          : { toolCalls: [] };
      },
    });
    const phone = newPhone();
    await h.text(phone, "Book a gel mani at Halo Nails +1 555 010 0199 on Thursday");
    const callId = h.voice.calls.at(-1)?.brief.callId ?? "";
    const before = h.model.requests.length;
    await h.tirwen.router.ingestExternal({
      type: "call.ended",
      source: "finished-test",
      externalId: `ended-${callId}`,
      callId,
      outcome: { result: "booked", summary: "Thursday at 5:30 with Kim." },
    });
    expect(h.model.requests.slice(before)).toHaveLength(1);
    expect(h.model.requests.at(-1)?.system).toContain("started by a report from outside");
    expect(h.messaging.bodies(phone).at(-1)).toBe("They say Thursday at 5:30.");
  });
});

describe("what finished does not change", () => {
  it("ends a run whose reply an earlier run of the same event had already sent, with nothing sent twice", async () => {
    const h = harness(database, {
      script: () => ({ toolCalls: [reply("Got it.", true)] }),
    });
    const phone = newPhone();
    const taken = await h.text(phone, "hello");
    if (taken.status !== "accepted") {
      throw new Error("expected the text to be accepted");
    }
    const { events } = await import("../src/db/schema.js");
    const { systemRun } = await import("../src/db/scope.js");
    await systemRun(h.tirwen.db, (tx) =>
      tx.update(events).set({ status: "received" }).where(eq(events.id, taken.eventId)),
    );
    await h.tirwen.runner.processEvent(taken.eventId);
    // One call for each run of the event, and one text in all.
    expect(h.model.requests).toHaveLength(2);
    expect(h.messaging.sent).toHaveLength(1);
    const stored = await runOf(h, phone);
    expect(stored.steps.at(-1)?.content.output).toMatchObject({ ok: true, status: "already_sent" });
  });

  it("sends the runner's own plain-text answer as before, in one model call", async () => {
    const h = harness(database, { script: [{ text: "Hello there.", toolCalls: [] }] });
    const phone = newPhone();
    await h.text(phone, "hi");
    expect(h.model.requests).toHaveLength(1);
    expect(h.messaging.bodies(phone)).toEqual(["Hello there."]);
    expect((await runOf(h, phone)).runs[0]?.outcome).toBe("reply_to_customer");
  });

  it("still sends the fixed line for a run whose tools worked and that said nothing", async () => {
    const h = harness(database, {
      nothingSaidLine: true,
      script: inTurn(() => ({ toolCalls: [call("update_card", { field: "size", value: "M" })] })),
    });
    const phone = newPhone();
    await h.text(phone, "I am a medium");
    expect(h.messaging.bodies(phone)).toEqual([DONE_TEXT]);
  });

  it("shares the contact card after a run that a finished reply ended, once, after the reply", async () => {
    const h = harness(database, {
      contactCard: true,
      script: () => ({ toolCalls: [reply("Welcome!", true)] }),
    });
    const phone = newPhone();
    await h.text(phone, "hi", { chatId: "7d1c2a34-5b6e-4f80-9a1b-2c3d4e5f6a7b" });
    expect(h.model.requests).toHaveLength(1);
    expect(h.messaging.bodies(phone)[0]).toBe("Welcome!");
    expect(h.messaging.cardsShared).toHaveLength(1);
  });

  it("sets aside a first answer that acts beside a finished reply, sends none of it, and ends on the acting model's reply", async () => {
    const TERRA = "gpt-6.1-terra";
    const SOL = "gpt-6.1-sol";
    const h = harness(database, {
      settings: { MODEL_TALK: TERRA, MODEL_ACT: SOL },
      script: {
        [TERRA]: [
          {
            toolCalls: [
              reply("TERRA says booked.", true),
              call("book_offer", { offer_id: "5b0f8f0e-7d0a-4a52-9d6e-0d7f6f3a2b11" }),
            ],
          },
        ],
        [SOL]: [{ toolCalls: [reply("Which time would you like?", true)] }],
      },
    });
    const phone = newPhone();
    await h.text(phone, "2");
    expect(h.model.requests.map((request) => request.model)).toEqual([TERRA, SOL]);
    expect(h.messaging.bodies(phone)).toEqual(["Which time would you like?"]);
    const stored = await runOf(h, phone);
    expect(stored.runs[0]?.model).toBe(SOL);
    expect(stored.steps.map((step) => step.kind)).toEqual([
      "context",
      "model_set_aside",
      "model",
      "tool_result",
    ]);
  });
});

describe("the reply tool's arguments", () => {
  const spec = toolsFor("customer").find((tool) => tool.name === "reply_to_customer");

  it("declares finished as a required true or false, to every kind of run, and says what it does", () => {
    for (const trust of ["customer", "third_party", "system"] as const) {
      const offered = toolsFor(trust).find((tool) => tool.name === "reply_to_customer");
      const declared = declareForStrictMode(offered?.parameters ?? {}) as {
        required?: string[];
        properties?: Record<string, { type?: unknown; description?: string }>;
      };
      expect(declared.required).toEqual(["text", "finished"]);
      // Required, and not allowed to be null: there is no reply without it.
      expect(declared.properties?.finished?.type).toBe("boolean");
      expect(declared.properties?.finished?.description).toContain("you are not asked again");
    }
    expect(spec?.description).toContain("finished true ends the work on this message at once");
  });

  it("reads what the real model sends for it unchanged", () => {
    for (const given of [
      { text: "Hi.", finished: true },
      { text: "Hi.", finished: false },
    ]) {
      expect(readArguments(spec?.parameters ?? {}, given)).toEqual({ ok: true, value: given });
    }
  });

  it("tells the model in its rules to do the work before or with the reply", async () => {
    const h = harness(database, { script: () => ({ toolCalls: [reply("Hi.", true)] }) });
    await h.text(newPhone(), "hey");
    const rules = h.model.requests[0]?.system ?? "";
    expect(rules).toContain("Do the work before the reply, or with it.");
    expect(rules).toContain(
      'Never tell her you are about to do something in a reply with "finished" true',
    );
    expect(lastSaid(h.model.requests[0] as ModelRequest)?.role).toBe("user");
  });
});
