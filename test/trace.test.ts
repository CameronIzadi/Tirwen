// The trace of a run (run_steps), her switch for the use of her conversations, and the
// development pages that show both.

import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { asc, eq } from "drizzle-orm";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ModelRequest, ModelResponse } from "../src/agent/model.js";
import { call, ScriptedModel } from "../src/agent/models/scripted.js";
import { toolsFor } from "../src/agent/tools.js";
import {
  fitToStore,
  MAX_CONTEXT_CHARS,
  MAX_STEP_CHARS,
  TOO_LONG_MARKER,
  Trace,
} from "../src/agent/trace.js";
import { createTirwen } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { ManualClock } from "../src/core/clock.js";
import { createDatabase, type Database } from "../src/db/client.js";
import { setImprovementUse } from "../src/db/queries.js";
import {
  businesses,
  customerIdentities,
  customers,
  events,
  messages,
  runSteps,
  runs,
  sensitiveDetails,
} from "../src/db/schema.js";
import { ClaimLost, customerScope, type Scope, systemRun } from "../src/db/scope.js";
import { maskPhone, registerDevViewer, runLabel, toolsOfRun } from "../src/http/dev-viewer.js";
import { Vault } from "../src/secrets/vault.js";
import {
  freshDatabase,
  harness,
  knownBusinessId,
  newPhone,
  refusal,
  replyOnce,
} from "./helpers.js";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

const NUL = String.fromCharCode(0);
const LONE = String.fromCharCode(0xd83d);
const FFFD = String.fromCharCode(0xfffd);

function stepsOf(scope: Scope) {
  return scope.run((tx) =>
    tx.select().from(runSteps).orderBy(asc(runSteps.createdAt), asc(runSteps.step)),
  );
}

/** Saves a size, then replies, then stops. */
function cardThenReply(value = "8", reply = "Saved."): (request: ModelRequest) => ModelResponse {
  return (request) => {
    const done = request.messages.filter((message) => message.role === "tool").length;
    if (done === 0) {
      return { toolCalls: [call("update_card", { field: "shoe size", value }, "call_card")] };
    }
    if (done === 1) {
      return {
        toolCalls: [call("reply_to_customer", { text: reply, finished: false }, "call_reply")],
      };
    }
    return { text: "", toolCalls: [] };
  };
}

describe("the trace of a run", () => {
  it("keeps what the model was given, each answer and each tool result, in order", async () => {
    const h = harness(database, { script: cardThenReply() });
    const phone = newPhone();
    await h.text(phone, "My shoe size is 8");
    const scope = await h.scopeFor(phone);
    const steps = await stepsOf(scope);

    expect(steps.map((step) => [step.step, step.kind, step.toolName])).toEqual([
      [1, "context", null],
      [2, "model", null],
      [3, "tool_result", "update_card"],
      [4, "model", null],
      [5, "tool_result", "reply_to_customer"],
      [6, "model", null],
    ]);
    // The context is exactly what the model was passed, not a rebuilt copy of it.
    const first = h.model.requests[0];
    expect(steps[0]?.content).toEqual({ system: first?.system, messages: first?.messages });
    expect(steps[1]?.content).toEqual({
      text: null,
      toolCalls: [
        {
          id: "call_card",
          name: "update_card",
          arguments: JSON.stringify({ field: "shoe size", value: "8" }),
        },
      ],
      // Which model gave the answer, set by code.
      model: "gpt-6.1-sol",
    });
    expect(steps[2]?.content).toEqual({ callId: "call_card", output: { ok: true } });
    expect(steps[4]?.content).toEqual({
      callId: "call_reply",
      output: { ok: true, status: "sent" },
    });
    // Every step belongs to the one run of that event.
    const [run] = await scope.run((tx) => tx.select().from(runs));
    expect(new Set(steps.map((step) => step.runId))).toEqual(new Set([run?.id]));
    expect(run?.outcome).toBe("update_card, reply_to_customer");
  });

  it("changes nothing in what the run does or says", async () => {
    const h = harness(database, { script: cardThenReply("9", "Got it, 9.") });
    const phone = newPhone();
    await h.text(phone, "Size 9 now");
    expect(h.messaging.bodies()).toEqual(["Got it, 9."]);
    // The model was shown the same tool outputs it always was.
    expect(h.model.requests.at(-1)?.messages.slice(-1)).toEqual([
      { role: "tool", callId: "call_reply", content: JSON.stringify({ ok: true, status: "sent" }) },
    ]);
  });

  it("keeps the model's plain text when it answers without a tool", async () => {
    const h = harness(database, { script: [{ text: "Hello there.", toolCalls: [] }] });
    const phone = newPhone();
    await h.text(phone, "hi");
    const steps = await stepsOf(await h.scopeFor(phone));
    expect(steps.map((step) => step.kind)).toEqual(["context", "model"]);
    expect(steps[1]?.content).toEqual({
      text: "Hello there.",
      toolCalls: [],
      model: "gpt-6.1-sol",
    });
    expect(h.messaging.bodies()).toEqual(["Hello there."]);
  });

  it("leaves no approval link, no token and no sealed detail in the trace", async () => {
    const script = (request: ModelRequest): ModelResponse => {
      const id = knownBusinessId(request);
      const done = request.messages.filter((message) => message.role === "tool").length;
      if (!id || done > 0) {
        return { toolCalls: [] };
      }
      return {
        toolCalls: [
          call("book_by_phone", {
            business_id: id,
            service: "annual physical",
            when: "next week",
            share_health_details: true,
          }),
        ],
      };
    };
    const h = harness(database, { script });
    const phone = newPhone();
    await h.text(phone, "hi");
    const scope = await h.scopeFor(phone);
    await scope.run(async (tx) => {
      await tx.insert(businesses).values({
        customerId: scope.customerId,
        name: "Park Medical",
        kind: "medical",
        phone: "+15550100199",
        namedByCustomerAt: h.clock.now(),
      });
      await tx.insert(sensitiveDetails).values([
        {
          customerId: scope.customerId,
          kind: "date_of_birth",
          ciphertext: h.tirwen.vault.seal("1999-04-02"),
        },
        {
          customerId: scope.customerId,
          kind: "insurance",
          ciphertext: h.tirwen.vault.seal("Acme Health 12345"),
        },
        {
          customerId: scope.customerId,
          kind: "payment",
          ciphertext: h.tirwen.vault.seal("card-on-file-7781"),
        },
      ]);
    });
    await h.text(phone, "Book my physical at Park Medical, +15550100199. Give them my details.");

    // She was sent a link, so the test is looking at a run that made one.
    const token = h.lastApprovalToken();
    const steps = await stepsOf(scope);
    expect(steps.some((step) => step.toolName === "book_by_phone")).toBe(true);
    const kept = JSON.stringify(steps);
    expect(kept).not.toContain(token);
    expect(kept).not.toContain("/a/");
    expect(kept).not.toContain("tirwen.test");
    expect(kept).not.toContain("1999-04-02");
    expect(kept).not.toContain("Acme Health 12345");
    expect(kept).not.toContain("card-on-file-7781");
    // Nor the sealed forms of any of them.
    const sealed = await scope.run((tx) =>
      tx.select({ ciphertext: sensitiveDetails.ciphertext }).from(sensitiveDetails),
    );
    for (const row of sealed) {
      expect(kept).not.toContain(row.ciphertext);
    }
  });

  it("stores a character the database cannot hold as U+FFFD", async () => {
    const h = harness(database, {
      script: [{ text: `fine${NUL}and${LONE}done`, toolCalls: [] }],
    });
    const phone = newPhone();
    await h.text(phone, "hello");
    const steps = await stepsOf(await h.scopeFor(phone));
    expect(steps[1]?.content.text).toBe(`fine${FFFD}and${FFFD}done`);
  });

  it("makes content fit to store, keys included, and leaves a whole pair alone", () => {
    const whole = String.fromCodePoint(0x1f600);
    expect(fitToStore({ [`k${NUL}`]: [`a${LONE}`, { deep: `${NUL}${whole}` }], n: 3 })).toEqual({
      [`k${FFFD}`]: [`a${FFFD}`, { deep: `${FFFD}${whole}` }],
      n: 3,
    });
  });

  it("replaces a step over the cap with a marker and its length, never a cut piece", async () => {
    const big = { text: "x".repeat(MAX_STEP_CHARS) };
    const fitted = fitToStore(big);
    expect(fitted).toEqual({ omitted: TOO_LONG_MARKER, length: JSON.stringify(big).length });
    expect(JSON.stringify(fitted)).not.toContain("xxx");
    // Just under the cap is kept whole.
    const small = { text: "x".repeat(MAX_STEP_CHARS - 20) };
    expect(fitToStore(small)).toEqual(small);

    // The step that holds what the model was given has a larger limit of its own.
    const wide = { text: "x".repeat(MAX_STEP_CHARS) };
    expect(fitToStore(wide, MAX_CONTEXT_CHARS)).toEqual(wide);
    const tooWide = { text: "x".repeat(MAX_CONTEXT_CHARS) };
    expect(fitToStore(tooWide, MAX_CONTEXT_CHARS)).toEqual({
      omitted: TOO_LONG_MARKER,
      length: JSON.stringify(tooWide).length,
    });

    // And in a run: three long texts are past an ordinary step's limit, and the context
    // that holds them is still kept whole.
    const h = harness(database, { script: replyOnce("ok") });
    const phone = newPhone();
    await h.text(phone, "y".repeat(9_000));
    await h.text(phone, "z".repeat(9_000));
    await h.text(phone, "w".repeat(9_000));
    const steps = await stepsOf(await h.scopeFor(phone));
    // The three runs share one instant on the test clock, so pick the third run's context
    // by what it holds and not by its place in the list.
    const third = steps
      .filter((step) => step.kind === "context")
      .find((step) => JSON.stringify(step.content).includes("www"));
    expect(third).toBeDefined();
    expect(third?.content.omitted).toBeUndefined();
    expect(JSON.stringify(third?.content).length).toBeGreaterThan(MAX_STEP_CHARS);
  });

  it("lets a failed write pass without stopping the run, and writes nothing more", async () => {
    let tries = 0;
    const broken: Scope = {
      customerId: "00000000-0000-4000-8000-000000000000",
      run: async () => {
        tries += 1;
        throw new Error("the database is away");
      },
    };
    const trace = new Trace(
      broken,
      "00000000-0000-4000-8000-000000000001",
      new ManualClock(),
      true,
    );
    await expect(trace.record("model", { text: "a" })).resolves.toBeUndefined();
    await trace.record("model", { text: "b" });
    expect(trace.failed).toBe(true);
    expect(tries).toBe(1);
  });

  it("does not let a run that was replaced write a step", async () => {
    const h = harness(database, { script: replyOnce("ok") });
    const phone = newPhone();
    const result = await h.text(phone, "hi");
    const scope = await h.scopeFor(phone);
    const [run] = await scope.run((tx) => tx.select().from(runs));
    const [event] = await systemRun(h.tirwen.db, (tx) =>
      tx.select().from(events).where(eq(events.customerId, scope.customerId)),
    );
    expect(result.status).toBe("accepted");
    // The event is finished, so no run holds it: a scope that claims to is refused.
    const stale = customerScope(h.tirwen.db, scope.customerId, {
      eventId: event?.id ?? "",
      attempt: 1,
      now: () => h.clock.now(),
    });
    const before = (await stepsOf(scope)).length;
    const trace = new Trace(stale, run?.id ?? "", h.clock, true);
    await expect(trace.record("model", { text: "late" })).rejects.toBeInstanceOf(ClaimLost);
    expect((await stepsOf(scope)).length).toBe(before);
  });
});

describe("the trace in the database", () => {
  it("lets a run add and read its customer's steps and never change or delete them", async () => {
    const h = harness(database, { script: replyOnce("ok") });
    const phone = newPhone();
    await h.text(phone, "hi");
    const scope = await h.scopeFor(phone);
    expect((await stepsOf(scope)).length).toBeGreaterThan(0);
    expect(
      await refusal(scope.run((tx) => tx.update(runSteps).set({ content: { text: "other" } }))),
    ).toContain("permission denied");
    expect(await refusal(scope.run((tx) => tx.delete(runSteps)))).toContain("permission denied");
  });

  it("shows a run no other customer's steps, and takes no step for another customer's run", async () => {
    const h = harness(database, { script: replyOnce("ok") });
    const [one, two] = [newPhone(), newPhone()];
    await h.text(one, "hi");
    await h.text(two, "hi");
    const [hers, other] = [await h.scopeFor(one), await h.scopeFor(two)];
    const mine = await stepsOf(hers);
    expect(mine.length).toBeGreaterThan(0);
    expect(mine.every((step) => step.customerId === hers.customerId)).toBe(true);

    const [othersRun] = await other.run((tx) => tx.select().from(runs));
    const said = await refusal(
      hers.run((tx) =>
        tx.insert(runSteps).values({
          customerId: hers.customerId,
          runId: othersRun?.id ?? "",
          step: 99,
          kind: "model",
          content: {},
        }),
      ),
    );
    expect(said).toContain("run_steps_run_id_same_customer");
    const asOther = await refusal(
      hers.run((tx) =>
        tx.insert(runSteps).values({
          customerId: other.customerId,
          runId: othersRun?.id ?? "",
          step: 99,
          kind: "model",
          content: {},
        }),
      ),
    );
    expect(asOther).toContain("row-level security");
  });

  it("refuses a kind it does not know", async () => {
    const h = harness(database, { script: replyOnce("ok") });
    const phone = newPhone();
    await h.text(phone, "hi");
    const scope = await h.scopeFor(phone);
    const [run] = await scope.run((tx) => tx.select().from(runs));
    const said = await refusal(
      scope.run((tx) =>
        tx.insert(runSteps).values({
          customerId: scope.customerId,
          runId: run?.id ?? "",
          step: 50,
          kind: "reasoning" as "model",
          content: {},
        }),
      ),
    );
    expect(said).toContain("run_steps_kind_check");
  });
});

describe("her switch for the use of her conversations", () => {
  const offAt = (scope: Scope) =>
    scope
      .run((tx) => tx.select({ at: customers.improvementOffAt }).from(customers))
      .then((rows) => rows[0]?.at ?? null);

  it("is on by default, goes off and on again, and keeps the first time it went off", async () => {
    const h = harness(database, { script: replyOnce("ok") });
    const phone = newPhone();
    await h.text(phone, "hi");
    const scope = await h.scopeFor(phone);
    expect(await offAt(scope)).toBeNull();

    const first = h.clock.now();
    expect(
      await systemRun(h.tirwen.db, (tx) => setImprovementUse(tx, scope.customerId, false, first)),
    ).toBe(true);
    expect(await offAt(scope)).toEqual(first);
    h.clock.advanceMinutes(5);
    await systemRun(h.tirwen.db, (tx) =>
      setImprovementUse(tx, scope.customerId, false, h.clock.now()),
    );
    expect(await offAt(scope)).toEqual(first);

    await systemRun(h.tirwen.db, (tx) =>
      setImprovementUse(tx, scope.customerId, true, h.clock.now()),
    );
    expect(await offAt(scope)).toBeNull();
    // No such customer: nothing changes and the caller is told.
    expect(
      await systemRun(h.tirwen.db, (tx) =>
        setImprovementUse(tx, "00000000-0000-4000-8000-00000000abcd", false, h.clock.now()),
      ),
    ).toBe(false);
  });

  it("stops the trace while it is off, keeps her messages, and starts again when it is on", async () => {
    const h = harness(database, { script: replyOnce("ok") });
    const phone = newPhone();
    await h.text(phone, "first");
    const scope = await h.scopeFor(phone);
    const before = await stepsOf(scope);
    expect(before.length).toBeGreaterThan(0);

    await systemRun(h.tirwen.db, (tx) =>
      setImprovementUse(tx, scope.customerId, false, h.clock.now()),
    );
    await h.text(phone, "second");
    // Her conversation is still stored and still answered. Only the trace stops.
    const thread = await scope.run((tx) => tx.select().from(messages).orderBy(asc(messages.seq)));
    expect(thread.map((message) => message.body)).toEqual(["first", "ok", "second", "ok"]);
    const allRuns = await scope.run((tx) => tx.select().from(runs));
    expect(allRuns).toHaveLength(2);
    // The rows from before are kept as they were, and none was added.
    expect(await stepsOf(scope)).toEqual(before);

    await systemRun(h.tirwen.db, (tx) =>
      setImprovementUse(tx, scope.customerId, true, h.clock.now()),
    );
    await h.text(phone, "third");
    const after = await stepsOf(scope);
    expect(after.length).toBeGreaterThan(before.length);
    expect(new Set(after.map((step) => step.runId)).size).toBe(2);
  });

  it("cannot be changed by a run", async () => {
    const h = harness(database, { script: replyOnce("ok") });
    const phone = newPhone();
    await h.text(phone, "hi");
    const scope = await h.scopeFor(phone);
    expect(
      await refusal(scope.run((tx) => tx.update(customers).set({ improvementOffAt: new Date() }))),
    ).toContain("permission denied");
    expect(
      await refusal(scope.run((tx) => setImprovementUse(tx, scope.customerId, false, new Date()))),
    ).toContain("permission denied");
    await systemRun(h.tirwen.db, (tx) =>
      setImprovementUse(tx, scope.customerId, false, h.clock.now()),
    );
    expect(
      await refusal(scope.run((tx) => tx.update(customers).set({ improvementOffAt: null }))),
    ).toContain("permission denied");
    expect(await offAt(scope)).not.toBeNull();
  });

  it("offers no run a tool that changes it, and tells the model where the setting is", async () => {
    const h = harness(database, { script: replyOnce("ok") });
    const phone = newPhone();
    await h.text(phone, "Stop using my conversations to improve Tirwen");
    const request = h.model.requests[0];
    expect(request?.tools.map((tool) => tool.name).join(" ")).not.toMatch(/improv|trace|data/);
    expect(request?.system).toContain("a setting on the Tirwen website");
    expect(request?.system).not.toMatch(/https?:\/\//);
  });
});

describe("what a run was for", () => {
  it("reads a label from the tools a run used", () => {
    expect(runLabel([])).toBe("talk only");
    expect(runLabel(["reply_to_customer"])).toBe("talk only");
    expect(runLabel(["find_open_times", "reply_to_customer"])).toBe("booking");
    expect(runLabel(["book_offer"])).toBe("booking");
    expect(runLabel(["book_by_phone", "add_business"])).toBe("booking");
    expect(runLabel(["propose_payment"])).toBe("shopping");
    expect(runLabel(["create_task"])).toBe("tracking");
    expect(runLabel(["set_upkeep", "update_card"])).toBe("tracking");
    expect(runLabel(["update_card"])).toBe("remembering");
    expect(runLabel(["add_business"])).toBe("remembering");
    expect(runLabel(["remember_observation", "reply_to_customer"])).toBe("remembering");
    expect(runLabel(["a_tool_from_next_year"])).toBe("talk only");
    expect(runLabel(["cancel_booking", "reply_to_customer"])).toBe("booking");
    expect(runLabel(["her_bookings"])).toBe("tracking");
    expect(runLabel(["add_own_entry"])).toBe("tracking");
    expect(runLabel(["change_own_entry"])).toBe("tracking");
    expect(runLabel(["remove_own_entry", "update_card"])).toBe("tracking");
    expect(runLabel(["watch_open_times"])).toBe("tracking");
    expect(runLabel(["stop_watch", "update_card"])).toBe("tracking");
    expect(runLabel(["stop_upkeep"])).toBe("tracking");
    // Looking first and then asking to be told of a later opening is still booking.
    expect(runLabel(["find_open_times", "watch_open_times"])).toBe("booking");
    // Looking at her list on the way to cancelling or moving one is still booking.
    expect(runLabel(["her_bookings", "cancel_booking"])).toBe("booking");
    expect(runLabel(["her_bookings", "find_open_times", "book_offer"])).toBe("booking");
    // Finding a place to book at, and phoning the one she picked, is booking.
    expect(runLabel(["find_places"])).toBe("booking");
    expect(runLabel(["call_place", "update_card"])).toBe("booking");
  });

  it("has a label for every tool a run can be offered, so a new one is not left as talk", () => {
    const names = toolsFor("customer").map((tool) => tool.name);
    expect(names.length).toBeGreaterThan(10);
    for (const name of names) {
      if (name !== "reply_to_customer") {
        expect(runLabel([name]), name).not.toBe("talk only");
      }
    }
  });

  it("falls back to the run's own record when it has no steps", () => {
    expect(toolsOfRun("update_card, reply_to_customer | error in x: <b>", [])).toEqual([
      "update_card",
      "reply_to_customer",
    ]);
    expect(toolsOfRun("no action", [])).toEqual([]);
    expect(toolsOfRun(null, [])).toEqual([]);
  });

  it("masks all but the last three digits of a number", () => {
    expect(maskPhone("+15551234567")).toBe("+********567");
    expect(maskPhone("12")).toBe("12");
  });
});

describe("the development pages for reading conversations", () => {
  const devEnv = {
    TIRWEN_ENV: "development",
    PUBLIC_BASE_URL: "https://tirwen.test",
    SIGNUP_REQUIRED: "off",
  };
  function devApp(script: ConstructorParameters<typeof ScriptedModel>[0], env = devEnv) {
    const clock = new ManualClock();
    const tirwen = createTirwen(loadConfig(env as NodeJS.ProcessEnv), {
      database,
      model: new ScriptedModel(script),
      clock,
      vault: Vault.ephemeral(),
    });
    return { tirwen, clock };
  }
  async function devText(tirwen: ReturnType<typeof devApp>["tirwen"], from: string, body: string) {
    const response = await tirwen.http.request("/dev/text", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ from, body }),
    });
    expect(response.status).toBe(200);
  }
  // Asked of the database, not read off the list: the list shows three digits of a
  // number, which two customers in one test database can share.
  async function customerIdOf(tirwen: ReturnType<typeof devApp>["tirwen"], phone: string) {
    const [identity] = await systemRun(tirwen.db, (tx) =>
      tx
        .select({ customerId: customerIdentities.customerId })
        .from(customerIdentities)
        .where(eq(customerIdentities.value, phone)),
    );
    return identity?.customerId ?? "";
  }

  it("lists customers with the number masked, and shows a conversation with its runs", async () => {
    const { tirwen } = devApp(cardThenReply("7", "Saved your size."));
    const phone = `+1555${String(Date.now()).slice(-7)}`;
    await devText(tirwen, phone, "My shoe size is 7");

    const list = await tirwen.http.request("/dev/conversations");
    expect(list.status).toBe(200);
    expect(list.headers.get("content-security-policy")).toBe(
      "default-src 'none'; style-src 'unsafe-inline'",
    );
    expect(list.headers.get("x-content-type-options")).toBe("nosniff");
    expect(list.headers.get("cache-control")).toBe("no-store");
    const listed = await list.text();
    const id = await customerIdOf(tirwen, phone);
    expect(listed).toContain(`<a href="/dev/conversations/${id}">${maskPhone(phone)}</a>`);
    expect(listed).not.toContain(phone);
    expect(listed).not.toContain(phone.slice(1));

    const page = await tirwen.http.request(`/dev/conversations/${id}`);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-security-policy")).toBe(
      "default-src 'none'; style-src 'unsafe-inline'",
    );
    expect(page.headers.get("x-content-type-options")).toBe("nosniff");
    expect(page.headers.get("cache-control")).toBe("no-store");
    const html = await page.text();
    expect(html).toContain("My shoe size is 7");
    expect(html).toContain("Saved your size.");
    expect(html).toContain('<span class="label">remembering</span>');
    expect(html).toContain("<details><summary>Context given to the model</summary>");
    expect(html).toContain("tool call: update_card");
    expect(html).toContain("step 3: tool_result (update_card)");
    expect(html).toContain("outcome: update_card, reply_to_customer");
    expect(html).toContain("3 model turns");
    expect(html).not.toContain("<script");
    // The run sits under her message and before the reply.
    expect(html.indexOf("My shoe size is 7")).toBeLessThan(html.indexOf('class="run"'));
  });

  it("escapes her words, a tool's arguments and the model's words", async () => {
    const nasty = `<script>alert("x")</script> it's <b>`;
    const { tirwen } = devApp((request) => {
      const done = request.messages.filter((message) => message.role === "tool").length;
      return done === 0
        ? { toolCalls: [call("update_card", { field: "note", value: `<img src=x onerror="1">` })] }
        : { text: `<i>fine</i> & "done"`, toolCalls: [] };
    });
    const phone = `+1556${String(Date.now()).slice(-7)}`;
    await devText(tirwen, phone, nasty);
    const html = await (
      await tirwen.http.request(`/dev/conversations/${await customerIdOf(tirwen, phone)}`)
    ).text();
    expect(html).not.toContain("<script");
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<i>");
    expect(html).not.toContain("<b>");
    expect(html).not.toContain('alert("x")');
    expect(html).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; it&#39;s &lt;b&gt;");
    expect(html).toContain("&lt;i&gt;fine&lt;/i&gt; &amp; &quot;done&quot;");
    expect(html).toContain("&lt;img src=x");
  });

  it("does not list a customer who switched the use off, and answers 404 for her page", async () => {
    const { tirwen, clock } = devApp(replyOnce("ok"));
    const phone = `+1557${String(Date.now()).slice(-7)}`;
    await devText(tirwen, phone, "hello");
    const id = await customerIdOf(tirwen, phone);
    expect(id).not.toBe("");
    await systemRun(tirwen.db, (tx) => setImprovementUse(tx, id, false, clock.now()));

    expect(await (await tirwen.http.request("/dev/conversations")).text()).not.toContain(id);
    const page = await tirwen.http.request(`/dev/conversations/${id}`);
    expect(page.status).toBe(404);
    expect(page.headers.get("cache-control")).toBe("no-store");
    expect(await page.text()).not.toContain("hello");

    await systemRun(tirwen.db, (tx) => setImprovementUse(tx, id, true, clock.now()));
    expect((await tirwen.http.request(`/dev/conversations/${id}`)).status).toBe(200);
  });

  it("answers 404 for an id that is not one, or is nobody's", async () => {
    const { tirwen } = devApp(replyOnce("ok"));
    expect((await tirwen.http.request("/dev/conversations/not-an-id")).status).toBe(404);
    expect(
      (await tirwen.http.request("/dev/conversations/00000000-0000-4000-8000-000000000000")).status,
    ).toBe(404);
  });

  it("is there in development with Linq connected, where /dev/text is not", async () => {
    const { tirwen } = devApp(replyOnce("ok"), {
      ...devEnv,
      LINQ_API_KEY: "linq-test-key",
      LINQ_WEBHOOK_SECRET: `whsec_${Buffer.alloc(24, 3).toString("base64")}`,
      LINQ_FROM_NUMBER: "+15550100100",
    } as typeof devEnv);
    expect((await tirwen.http.request("/dev/conversations")).status).toBe(200);
    expect((await tirwen.http.request("/dev/text", { method: "POST", body: "{}" })).status).toBe(
      404,
    );
  });

  it("is not registered in production or in the test setting", async () => {
    const production = createTirwen(
      loadConfig({
        TIRWEN_ENV: "production",
        DATABASE_URL: "postgres://unused",
        TIRWEN_VAULT_KEY: Buffer.alloc(32, 7).toString("base64"),
        OPENAI_API_KEY: "unused",
        PUBLIC_BASE_URL: "https://tirwen.test",
      } as NodeJS.ProcessEnv),
      {
        database,
        model: new ScriptedModel([]),
        adapters: harness(database).tirwen.fakes as never,
      },
    );
    const id = "00000000-0000-4000-8000-000000000000";
    for (const tirwen of [production, harness(database).tirwen]) {
      expect((await tirwen.http.request("/dev/conversations")).status).toBe(404);
      const page = await tirwen.http.request(`/dev/conversations/${id}`);
      expect(page.status).toBe(404);
      // Hono's own "not found", not this file's page.
      expect(page.headers.get("content-security-policy")).toBeNull();
    }
  });
});

describe("the folder for the in-process database", () => {
  it("is made, with the folders above it, when PGLITE_DATA_DIR names one that is not there", async () => {
    const base = mkdtempSync(join(tmpdir(), "tirwen-pglite-"));
    const dir = join(base, ".data", "pglite");
    try {
      expect(existsSync(join(base, ".data"))).toBe(false);
      const made = createDatabase({ pgliteDataDir: dir });
      await made.migrate();
      const rows = await systemRun(made.db, (tx) => tx.select().from(customers));
      expect(rows).toEqual([]);
      await made.close();
      expect(existsSync(dir)).toBe(true);
    } finally {
      rmSync(base, { recursive: true, force: true, maxRetries: 5 });
    }
  }, 60_000);
});

describe("the development pages when the database fails", () => {
  it("still sends the three headers on the error answer", async () => {
    const app = new Hono();
    app.onError((_error, c) => c.json({ error: "internal error" }, 500));
    const broken = {
      transaction: () => Promise.reject(new Error("the database is down")),
    } as unknown as Database["db"];
    registerDevViewer(app, broken);
    for (const path of [
      "/dev/conversations",
      "/dev/conversations/00000000-0000-4000-8000-000000000000",
    ]) {
      const answer = await app.request(path);
      expect(answer.status).toBe(500);
      expect(answer.headers.get("content-security-policy")).toBe(
        "default-src 'none'; style-src 'unsafe-inline'",
      );
      expect(answer.headers.get("x-content-type-options")).toBe("nosniff");
      expect(answer.headers.get("cache-control")).toBe("no-store");
      expect(await answer.text()).not.toContain("the database is down");
    }
  });
});

describe("an answer that was set aside", () => {
  const ASK = "Can you get me a gel mani at Halo Nails this week? Their number is +1 555 010 0199";
  // Terra saves the business and asks for the call. Sol is asked the same step and declines.
  const script = (request: ModelRequest): ModelResponse => {
    const outputs = request.messages.filter((message) => message.role === "tool");
    if (request.model === "gpt-6.1-sol") {
      return outputs.length === 1
        ? {
            toolCalls: [
              call("reply_to_customer", { text: "Which day suits you?", finished: true }),
            ],
          }
        : { toolCalls: [] };
    }
    if (outputs.length === 0) {
      return {
        toolCalls: [
          call("add_business", { name: "Halo Nails", kind: "salon", phone: "+15550100199" }),
        ],
        usage: { inputTokens: 11, outputTokens: 2 },
      };
    }
    return {
      text: "Calling them now.",
      toolCalls: [
        call("book_by_phone", {
          business_id: knownBusinessId(request),
          service: "gel manicure",
          when: "this week",
        }),
      ],
      usage: { inputTokens: 13, outputTokens: 3 },
    };
  };

  it("is a kind of step the run role may add, and other kinds are still refused", async () => {
    const h = harness(database, { script: replyOnce("hello") });
    const phone = newPhone();
    await h.text(phone, "hi");
    const scope = await h.scopeFor(phone);
    const [run] = await scope.run((tx) => tx.select().from(runs));
    const add = (kind: string, step: number) =>
      scope.run((tx) =>
        tx.insert(runSteps).values({
          customerId: scope.customerId,
          runId: run?.id ?? "",
          step,
          kind: kind as "model",
          content: {},
        }),
      );
    await add("model_set_aside", 60);
    expect(await refusal(add("set_aside", 61))).toContain("run_steps_kind_check");
  });

  it("is not counted among the tools a run used", () => {
    const step = (kind: string, name: string) =>
      ({ kind, content: { toolCalls: [{ name, arguments: "{}" }] } }) as never;
    expect(
      toolsOfRun("reply_to_customer", [
        step("model_set_aside", "book_by_phone"),
        step("model", "reply_to_customer"),
      ]),
    ).toEqual(["reply_to_customer"]);
    expect(runLabel(toolsOfRun(null, [step("model_set_aside", "book_by_phone")]))).toBe(
      "talk only",
    );
  });

  it("is shown on the development page with the model that gave each answer", async () => {
    const tirwen = createTirwen(
      loadConfig({
        TIRWEN_ENV: "development",
        PUBLIC_BASE_URL: "https://tirwen.test",
        // Her number has not signed up on the website: this test is about the page.
        SIGNUP_REQUIRED: "off",
      } as NodeJS.ProcessEnv),
      {
        database,
        model: new ScriptedModel(script),
        clock: new ManualClock(),
        vault: Vault.ephemeral(),
      },
    );
    const phone = newPhone();
    const sent = await tirwen.http.request("/dev/text", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ from: phone, body: ASK }),
    });
    expect(sent.status).toBe(200);
    const [identity] = await systemRun(tirwen.db, (tx) =>
      tx
        .select({ customerId: customerIdentities.customerId })
        .from(customerIdentities)
        .where(eq(customerIdentities.value, phone)),
    );
    const page = await tirwen.http.request(`/dev/conversations/${identity?.customerId}`);
    const html = await page.text();

    expect(html).toContain("step 2: model by gpt-6.1-terra");
    expect(html).toContain("step 4: answer set aside by gpt-6.1-terra");
    expect(html).toContain("<strong>Not carried out and not sent.</strong>");
    expect(html).toContain("tool call asked for, not made: book_by_phone");
    expect(html).toContain("Calling them now.");
    expect(html).toContain("step 5: model by gpt-6.1-sol");
    expect(html).toContain("tool call: reply_to_customer");
    // The run is headed by the model it ended on, with each model's tokens beside it.
    expect(html).toContain("model gpt-6.1-sol |");
    expect(html).toContain("gpt-6.1-terra: 24 in, 5 out");
    expect(html).toContain("gpt-6.1-sol: 0 in, 0 out");
    // The call was asked for and never made, so the run is not labelled as a booking.
    expect(html).not.toContain("tool call: book_by_phone");
    expect(tirwen.fakes?.voice.calls).toHaveLength(0);
    expect(tirwen.fakes?.messaging.bodies()).toEqual(["Which day suits you?"]);
  });
});
