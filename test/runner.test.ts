import { asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { call, type Script } from "../src/agent/models/scripted.js";
import { RETRY_TOO_SOON } from "../src/agent/runner.js";
import type { Database } from "../src/db/client.js";
import { customerCards, events, messages, observations, runs, tasks } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import {
  everythingTheModelSaw,
  freshDatabase,
  type Harness,
  harness,
  newPhone,
  replyOnce,
  toolOutputs,
} from "./helpers.js";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

describe("one run per event", () => {
  it("sends the model's reply and keeps both messages as stored", async () => {
    const h = harness(database, {
      script: [{ toolCalls: [call("reply_to_customer", { text: "Which salon?" })] }],
    });
    const phone = newPhone();
    await h.text(phone, "Can you book my nails?");

    expect(h.messaging.sent.map((entry) => entry.message)).toEqual([
      { to: phone, channel: "imessage", body: "Which salon?" },
    ]);
    const scope = await h.scopeFor(phone);
    const kept = await scope.run((tx) => tx.select().from(messages).orderBy(messages.seq));
    expect(kept.map((row) => [row.direction, row.body])).toEqual([
      ["in", "Can you book my nails?"],
      ["out", "Which salon?"],
    ]);
    const [run] = await scope.run((tx) => tx.select().from(runs));
    expect(run?.outcome).toBe("reply_to_customer");
    expect(run?.model).toBe("gpt-6.1-sol");
  });

  it("answers on the channel she wrote on", async () => {
    const h = harness(database, { script: replyOnce("hello") });
    const phone = newPhone();
    await h.text(phone, "hi", { channel: "sms" });
    expect(h.messaging.sent[0]?.message.channel).toBe("sms");
  });

  it("sends plain text from the model when it forgets the reply tool", async () => {
    const h = harness(database, { script: [{ toolCalls: [], text: "Sure, one moment." }] });
    await h.text(newPhone(), "hello");
    expect(h.messaging.bodies()).toEqual(["Sure, one moment."]);
  });

  it("ends the run when a later turn has no text and no tool calls, and sends her nothing more", async () => {
    // The live API closes a run this way: a message whose text is empty.
    for (const closing of [
      { toolCalls: [], text: "" },
      { toolCalls: [] },
      { toolCalls: [], text: "   " },
    ]) {
      const h = harness(database, {
        script: [{ toolCalls: [call("reply_to_customer", { text: "Which salon?" })] }, closing],
      });
      const result = await h.text(newPhone(), "Can you book my nails?");
      if (result.status !== "accepted") {
        throw new Error("the text was not accepted");
      }
      expect(h.model.requests).toHaveLength(2);
      expect(h.messaging.bodies()).toEqual(["Which salon?"]);
      expect(h.messaging.sent).toHaveLength(1);
      const [event] = await systemRun(h.metis.db, (tx) =>
        tx
          .select({ status: events.status, attempts: events.attempts })
          .from(events)
          .where(eq(events.id, result.eventId)),
      );
      expect(event).toEqual({ status: "done", attempts: 1 });
    }
  });

  it("shows the model her own history and card, and nothing of another customer's", async () => {
    const h = harness(database, {
      script: (request) => {
        const last = request.messages.at(-1);
        if (last?.role === "user" && last.content.startsWith("My name is")) {
          return { toolCalls: [call("update_card", { field: "name", value: "Priya" })] };
        }
        return { toolCalls: [] };
      },
    });
    const [phoneA, phoneB] = [newPhone(), newPhone()];
    await h.text(phoneA, "My name is Priya");
    await h.text(phoneB, "Something only B said: pineapple");
    await h.text(phoneA, "What do you know about me?");

    const shown = JSON.stringify(h.model.requests.at(-1));
    expect(shown).toContain("Priya");
    expect(shown).toContain("My name is Priya");
    expect(shown).not.toContain("pineapple");

    const scope = await h.scopeFor(phoneA);
    const [card] = await scope.run((tx) => tx.select().from(customerCards));
    expect(card?.data).toEqual({ name: "Priya" });
  });

  it("will not put a date of birth, insurance or card details in her card", async () => {
    const h = harness(database, {
      script: [
        { toolCalls: [call("update_card", { field: "date_of_birth", value: "1999-04-02" })] },
        { toolCalls: [call("update_card", { field: "insurance number", value: "ACME-12345" })] },
        { toolCalls: [] },
      ],
    });
    const phone = newPhone();
    await h.text(phone, "here are my details");
    const scope = await h.scopeFor(phone);
    const [card] = await scope.run((tx) => tx.select().from(customerCards));
    expect(card?.data).toEqual({});
    expect(everythingTheModelSaw(h.model)).toContain("health and payment details are not kept");
  });

  it("never offers a customer id as a tool argument", async () => {
    const h = harness(database, { script: [{ toolCalls: [] }] });
    await h.text(newPhone(), "hello");
    const tools = h.model.requests[0]?.tools ?? [];
    expect(tools.length).toBeGreaterThan(0);
    for (const tool of tools) {
      expect(JSON.stringify(tool.parameters).toLowerCase()).not.toContain("customer");
    }
  });

  it("turns bad arguments into an error for the model, not a crash", async () => {
    const h = harness(database, {
      script: [
        { toolCalls: [call("set_upkeep", { label: "nails", cadence_days: "often" })] },
        { toolCalls: [call("reply_to_customer", { text: "How often do you go?" })] },
      ],
    });
    await h.text(newPhone(), "remember my nails");
    expect(h.messaging.bodies()).toEqual(["How often do you go?"]);
    expect(everythingTheModelSaw(h.model)).toContain("invalid arguments");
  });

  it("stops after a fixed number of model turns", async () => {
    const h = harness(database, {
      script: () => ({ toolCalls: [call("remember_observation", { content: "loop" })] }),
    });
    const phone = newPhone();
    await h.text(phone, "go");
    expect(h.model.requests).toHaveLength(6);
    const scope = await h.scopeFor(phone);
    const [run] = await scope.run((tx) => tx.select().from(runs));
    expect(run?.steps).toBe(6);
  });

  it("stops after a fixed number of tool calls, however many the model asks for at once", async () => {
    const five = Array.from({ length: 5 }, (_, i) =>
      call("remember_observation", { content: `note ${i}` }),
    );
    const h = harness(database, { script: () => ({ toolCalls: five }) });
    const phone = newPhone();
    await h.text(phone, "go");
    const scope = await h.scopeFor(phone);
    expect(await scope.run((tx) => tx.select().from(observations))).toHaveLength(12);
    expect(everythingTheModelSaw(h.model)).toContain("used all its tool calls");
  });

  it("stops a run from sending her more than a few texts", async () => {
    const h = harness(database, {
      script: () => ({ toolCalls: [call("reply_to_customer", { text: "And another thing." })] }),
    });
    await h.text(newPhone(), "hello");
    expect(h.messaging.sent).toHaveLength(3);
    expect(everythingTheModelSaw(h.model)).toContain("already sent her enough texts");
  });

  it("does not send twice when the same event is run again", async () => {
    const h = harness(database, { script: replyOnce("Got it.") });
    const result = await h.text(newPhone(), "hello");
    if (result.status !== "accepted") {
      throw new Error("expected the text to be accepted");
    }
    expect(h.messaging.sent).toHaveLength(1);

    // Pretend the run crashed before it was marked done, and the queue retried it.
    await systemRun(h.metis.db, (tx) =>
      tx.update(events).set({ status: "received" }).where(eq(events.id, result.eventId)),
    );
    await h.metis.runner.processEvent(result.eventId);
    expect(h.messaging.sent).toHaveLength(1);
    // The second run is told she already has the reply, so it has no reason to send another.
    expect(everythingTheModelSaw(h.model)).toContain("already_sent");
  });

  it("lets only one of two workers run the same event", async () => {
    const h = harness(database, { queueMode: "manual", script: replyOnce("Got it.") });
    const result = await h.text(newPhone(), "hello");
    if (result.status !== "accepted") {
      throw new Error("expected the text to be accepted");
    }
    const outcomes = await Promise.all([
      h.metis.runner.processEvent(result.eventId),
      h.metis.runner.processEvent(result.eventId),
    ]);
    expect(outcomes.map((outcome) => outcome.status).sort()).toEqual(["done", "skipped"]);
    expect(h.messaging.sent).toHaveLength(1);
  });

  it("gives up on a message after three failed runs, and tells her", async () => {
    const h = harness(database, {
      script: () => {
        throw new Error("the model is down");
      },
    });
    const phone = newPhone();
    const result = await h.text(phone, "hello");
    if (result.status !== "accepted") {
      throw new Error("expected the text to be accepted");
    }
    // The first run failed inside the queue. It is kept for another try.
    expect(await h.eventStatus(result.eventId)).toBe("failed");
    expect(h.messaging.sent).toHaveLength(0);

    await expect(h.metis.runner.processEvent(result.eventId)).rejects.toThrow("the model is down");
    expect(await h.eventStatus(result.eventId)).toBe("failed");
    await expect(h.metis.runner.processEvent(result.eventId)).rejects.toThrow("the model is down");
    expect(await h.eventStatus(result.eventId)).toBe("dropped");
    expect(h.messaging.bodies()).toEqual([
      "Sorry, I hit a problem with your last message. Could you send it again?",
    ]);

    // Nothing more happens to a dropped event.
    expect((await h.metis.runner.processEvent(result.eventId)).status).toBe("skipped");
  });

  it("tells the next run about a text to her that did not go through", async () => {
    const h = harness(database, { script: replyOnce("Your appointment is confirmed.") });
    const phone = newPhone();
    h.messaging.mode = "unknown";
    await h.text(phone, "is it confirmed?");
    expect(h.messaging.sent).toHaveLength(0);

    h.messaging.mode = "ok";
    await h.text(phone, "hello?");
    const shown = h.model.requests.at(-1)?.system ?? "";
    expect(shown).toContain("texts_to_her_that_did_not_go_through");
    expect(shown).toContain("Your appointment is confirmed.");
  });

  it("sends no more texts for an event once one could not be confirmed", async () => {
    // The model ignores "do not send it again" and keeps trying.
    const h = harness(database, {
      script: () => ({ toolCalls: [call("reply_to_customer", { text: "Are you there?" })] }),
    });
    h.messaging.mode = "unknown";
    await h.text(newPhone(), "hello");
    expect(h.messaging.attempts).toBe(1);
    expect(everythingTheModelSaw(h.model)).toContain("no more are sent for this event");
  });

  it("stops trying to text her after a few tries, even when every try is refused", async () => {
    const h = harness(database, {
      script: () => ({ toolCalls: [call("reply_to_customer", { text: "Hello?" })] }),
    });
    h.messaging.mode = "refuse";
    await h.text(newPhone(), "hello");
    expect(h.messaging.attempts).toBe(3);
  });

  it("hides a tool's failure from the model and keeps it on the run's record", async () => {
    const h = harness(database, { script: replyOnce("Got it.") });
    h.metis.outbox.dispatch = async () => {
      throw new Error("connection lost to db-internal-7");
    };
    const phone = newPhone();
    await h.text(phone, "hello");
    expect(everythingTheModelSaw(h.model)).toContain("the tool failed");
    expect(everythingTheModelSaw(h.model)).not.toContain("db-internal-7");
    const scope = await h.scopeFor(phone);
    const [run] = await scope.run((tx) => tx.select().from(runs));
    expect(run?.outcome).toContain("error in reply_to_customer: connection lost to db-internal-7");
  });

  it("still tells her an event was given up on when the process dies before that text is sent", async () => {
    const h = harness(database, {
      script: () => {
        throw new Error("the model is down");
      },
    });
    const phone = newPhone();
    const result = await h.text(phone, "hello");
    if (result.status !== "accepted") {
      throw new Error("expected the text to be accepted");
    }
    await expect(h.metis.runner.processEvent(result.eventId)).rejects.toThrow("the model is down");
    // On the third try the event is given up on, and the process dies before the text goes out.
    const dispatch = h.metis.outbox.dispatch.bind(h.metis.outbox);
    h.metis.outbox.dispatch = async () => {
      throw new Error("the process died");
    };
    await expect(h.metis.runner.processEvent(result.eventId)).rejects.toThrow("the process died");
    h.metis.outbox.dispatch = dispatch;
    expect(await h.eventStatus(result.eventId)).toBe("dropped");
    expect(h.messaging.sent).toHaveLength(0);

    // Dropping the event and writing the text down were one step, so the text is still there.
    h.clock.advanceMinutes(3);
    await h.metis.housekeeping();
    expect(h.messaging.bodies(phone)).toEqual([
      "Sorry, I hit a problem with your last message. Could you send it again?",
    ]);
  });

  it("stops a run that has been replaced from writing anything more", async () => {
    let release: () => void = () => {};
    const hang = new Promise<void>((resolve) => {
      release = resolve;
    });
    let firstRun = true;
    const h = harness(database, {
      queueMode: "manual",
      script: async (request) => {
        if (toolOutputs(request).length > 0) {
          return { toolCalls: [] };
        }
        if (firstRun) {
          firstRun = false;
          // The first run hangs here, as if the model never answered.
          await hang;
        }
        return { toolCalls: [call("create_task", { title: "Buy shampoo" })] };
      },
    });
    const phone = newPhone();
    const result = await h.text(phone, "remind me to buy shampoo");
    if (result.status !== "accepted") {
      throw new Error("expected the text to be accepted");
    }
    h.metis.inlineQueue?.pending.splice(0);

    const stuck = h.metis.runner.processEvent(result.eventId);
    while (h.model.requests.length === 0) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }

    // Its hold on the event goes stale. A second worker takes the event over and finishes it.
    h.clock.advanceMinutes(11);
    const second = await h.metis.runner.processEvent(result.eventId);
    expect(second.status).toBe("done");

    // The first run wakes up, finds its hold gone at its first write, and stops.
    release();
    expect((await stuck).status).toBe("skipped");
    const scope = await h.scopeFor(phone);
    expect(await scope.run((tx) => tx.select().from(tasks))).toHaveLength(1);
    expect(await h.eventStatus(result.eventId)).toBe("done");
  });

  it("does not let a working run be replaced, because each write renews its hold", async () => {
    const secondWorker: string[] = [];
    let eventId = "";
    const h = harness(database, {
      queueMode: "manual",
      script: async (request) => {
        // Each model turn takes four minutes, and the run writes between turns.
        h.clock.advanceMinutes(4);
        // A second worker tries to take the event over at every turn.
        secondWorker.push((await h.metis.runner.processEvent(eventId)).status);
        return toolOutputs(request).length < 4
          ? { toolCalls: [call("remember_observation", { content: "still working" })] }
          : { toolCalls: [] };
      },
    });
    const result = await h.text(newPhone(), "do a long job");
    if (result.status !== "accepted") {
      throw new Error("expected the text to be accepted");
    }
    eventId = result.eventId;
    h.metis.inlineQueue?.pending.splice(0);

    const done = await h.metis.runner.processEvent(eventId);
    expect(done.status).toBe("done");
    // Twenty minutes passed on the clock, twice what a silent run is allowed.
    expect(secondWorker).toEqual(["skipped", "skipped", "skipped", "skipped", "skipped"]);
  });
});

/** Her own texts in the order runs stored them, which is the order they were handled in. */
async function handledOrder(h: Harness, phone: string): Promise<string[]> {
  const scope = await h.scopeFor(phone);
  const kept = await scope.run((tx) =>
    tx.select().from(messages).where(eq(messages.direction, "in")).orderBy(asc(messages.seq)),
  );
  return kept.map((row) => row.body);
}

/** Each of her events, oldest first: its state and how many runs were started for it. */
async function herEvents(h: Harness, phone: string) {
  const scope = await h.scopeFor(phone);
  const rows = await scope.run((tx) => tx.select().from(events).orderBy(asc(events.arrival)));
  return rows.map((row) => [row.status, row.attempts]);
}

function accepted(result: Awaited<ReturnType<Harness["text"]>>) {
  if (result.status !== "accepted") {
    throw new Error("expected the text to be accepted");
  }
  return result;
}

/** In minutes, for the test clock: just past the wait before a failed event is tried again. */
const ELEVEN_SECONDS = 11 / 60;

/** A model that fails every request until the test brings it back, then replies "ok". */
function modelThatCanBeDown() {
  const state = { down: true };
  const reply = replyOnce("ok");
  const script: Script = (request, turn) => {
    if (state.down || typeof reply !== "function") {
      throw new Error("the model is down");
    }
    return reply(request, turn);
  };
  return { state, script };
}

describe("one customer's events in the order they arrived", () => {
  it("runs three texts stored in the same instant in arrival order, whatever order the jobs come in", async () => {
    const h = harness(database, { queueMode: "manual", script: replyOnce("ok") });
    const phone = newPhone();
    // The clock does not move, so all three carry the same time of arrival.
    await h.text(phone, "can you book me a haircut");
    await h.text(phone, "saturday");
    await h.text(phone, "after 2 if possible");
    // The queue hands the jobs over backwards, as Inngest's dev server did.
    h.metis.inlineQueue?.pending.reverse();
    await h.metis.inlineQueue?.drain();

    expect(h.metis.inlineQueue?.failures).toEqual([]);
    expect(await handledOrder(h, phone)).toEqual([
      "can you book me a haircut",
      "saturday",
      "after 2 if possible",
    ]);
    // One run each: the two jobs that found nothing left did nothing.
    expect(await herEvents(h, phone)).toEqual([
      ["done", 1],
      ["done", 1],
      ["done", 1],
    ]);
    expect(h.messaging.bodies(phone)).toEqual(["ok", "ok", "ok"]);
  });

  it("does nothing for a job that finds nothing waiting", async () => {
    const h = harness(database, { script: replyOnce("ok") });
    const phone = newPhone();
    const first = accepted(await h.text(phone, "hello"));
    const asked = h.model.requests.length;

    expect(await h.metis.runner.processWaiting(first.customerId)).toEqual({ ran: 0 });
    expect(h.model.requests).toHaveLength(asked);
    expect(h.messaging.bodies(phone)).toEqual(["ok"]);
    expect(await herEvents(h, phone)).toEqual([["done", 1]]);
  });

  it("runs an earlier text that is waiting for another try before a later one", async () => {
    const { state, script } = modelThatCanBeDown();
    const h = harness(database, { script });
    const phone = newPhone();
    const first = accepted(await h.text(phone, "book me a haircut"));
    expect(await h.eventStatus(first.eventId)).toBe("failed");

    state.down = false;
    h.clock.advanceMinutes(ELEVEN_SECONDS);
    await h.text(phone, "saturday");
    // The later text's job ran the earlier text first, then its own.
    expect(await handledOrder(h, phone)).toEqual(["book me a haircut", "saturday"]);
    expect(await herEvents(h, phone)).toEqual([
      ["done", 2],
      ["done", 1],
    ]);
  });

  it("does not let later jobs use up a failed text's tries at once", async () => {
    const { script } = modelThatCanBeDown();
    const h = harness(database, { script });
    const phone = newPhone();
    const first = accepted(await h.text(phone, "one"));
    await h.text(phone, "two");
    await h.text(phone, "three");
    // The clock stood still: the two later jobs neither ran the first text again nor
    // stepped over it.
    expect(await herEvents(h, phone)).toEqual([
      ["failed", 1],
      ["received", 0],
      ["received", 0],
    ]);
    // They failed in fixed words, so the queue brings them back after its own delay.
    const said = h.metis.inlineQueue?.failures.map((failure) => (failure.error as Error).message);
    expect(said).toEqual(["the model is down", RETRY_TOO_SOON, RETRY_TOO_SOON]);

    // Just inside the wait it is still held back.
    h.clock.advanceMinutes(9 / 60);
    await expect(h.metis.runner.processWaiting(first.customerId)).rejects.toThrow(RETRY_TOO_SOON);
    expect(await herEvents(h, phone)).toEqual([
      ["failed", 1],
      ["received", 0],
      ["received", 0],
    ]);

    // Past it, the next job runs it. The wait is then counted from that try.
    h.clock.advanceMinutes(2 / 60);
    await expect(h.metis.runner.processWaiting(first.customerId)).rejects.toThrow(
      "the model is down",
    );
    await expect(h.metis.runner.processWaiting(first.customerId)).rejects.toThrow(RETRY_TOO_SOON);
    expect(await herEvents(h, phone)).toEqual([
      ["failed", 2],
      ["received", 0],
      ["received", 0],
    ]);
  });

  it("never holds back a text that has not been tried, whatever its hold says", async () => {
    const h = harness(database, { queueMode: "manual", script: replyOnce("ok") });
    const phone = newPhone();
    const first = accepted(await h.text(phone, "hello"));
    h.metis.inlineQueue?.pending.splice(0);
    // A hold written this instant, on an event no run has failed.
    await systemRun(h.metis.db, (tx) =>
      tx.update(events).set({ claimedAt: h.clock.now() }).where(eq(events.id, first.eventId)),
    );
    expect(await h.metis.runner.processWaiting(first.customerId)).toEqual({ ran: 1 });
    expect(await herEvents(h, phone)).toEqual([["done", 1]]);
  });

  it("gives up on a text after three tries made by three jobs, tells her once, and goes on to her later texts", async () => {
    // The model fails three times and then answers.
    let failuresLeft = 3;
    const reply = replyOnce("ok");
    const h = harness(database, {
      script: (request, turn) => {
        if (failuresLeft > 0 || typeof reply !== "function") {
          failuresLeft -= 1;
          throw new Error("the model is down");
        }
        return reply(request, turn);
      },
    });
    const phone = newPhone();
    await h.text(phone, "one");
    h.clock.advanceMinutes(ELEVEN_SECONDS);
    await h.text(phone, "two");
    // Two jobs, two tries, both spent on the oldest. The later text has not been started.
    expect(await herEvents(h, phone)).toEqual([
      ["failed", 2],
      ["received", 0],
    ]);

    h.clock.advanceMinutes(ELEVEN_SECONDS);
    await h.text(phone, "three");
    // The third try was the last: the oldest is given up on and she is told, once. The
    // same job then carries on with the texts that waited behind it, in order.
    expect(await herEvents(h, phone)).toEqual([
      ["dropped", 3],
      ["done", 1],
      ["done", 1],
    ]);
    expect(h.messaging.bodies(phone)).toEqual([
      "Sorry, I hit a problem with your last message. Could you send it again?",
      "ok",
      "ok",
    ]);
    // The first text was stored before its run failed, so it is on record too.
    expect(await handledOrder(h, phone)).toEqual(["one", "two", "three"]);
    // The job that gave up did all its work, so it is not reported as failed.
    expect(h.metis.inlineQueue?.failures).toHaveLength(2);
  });

  it("does not start a later text while another run holds an earlier one, and handles another customer meanwhile", async () => {
    const h = harness(database, { queueMode: "manual", script: replyOnce("ok") });
    const held = newPhone();
    const other = newPhone();
    const first = accepted(await h.text(held, "first"));
    h.metis.inlineQueue?.pending.splice(0);
    // Pretend a run on another worker is in the middle of her first text.
    await systemRun(h.metis.db, (tx) =>
      tx
        .update(events)
        .set({ status: "processing", claimedAt: h.clock.now(), attempts: 1 })
        .where(eq(events.id, first.eventId)),
    );
    await h.text(held, "second");
    await h.text(other, "hello from someone else");
    await h.metis.inlineQueue?.drain();

    expect(await herEvents(h, held)).toEqual([
      ["processing", 1],
      ["received", 0],
    ]);
    expect(await herEvents(h, other)).toEqual([["done", 1]]);
    expect(h.messaging.bodies(other)).toEqual(["ok"]);
    expect(h.messaging.bodies(held)).toEqual([]);

    // That run died. Housekeeping has the first text taken over, and the second follows it.
    h.clock.advanceMinutes(11);
    await h.metis.housekeeping();
    await h.metis.inlineQueue?.drain();
    expect(await herEvents(h, held)).toEqual([
      ["done", 2],
      ["done", 1],
    ]);
    expect(await handledOrder(h, held)).toEqual(["first", "second"]);
  });

  it("runs each event once when two workers take the same customer's jobs together", async () => {
    const h = harness(database, { queueMode: "manual", script: replyOnce("ok") });
    const phone = newPhone();
    const first = accepted(await h.text(phone, "one"));
    await h.text(phone, "two");
    await h.text(phone, "three");
    h.metis.inlineQueue?.pending.splice(0);

    const outcomes = await Promise.all([
      h.metis.runner.processWaiting(first.customerId),
      h.metis.runner.processWaiting(first.customerId),
    ]);
    expect(outcomes.reduce((sum, outcome) => sum + outcome.ran, 0)).toBe(3);
    expect(await herEvents(h, phone)).toEqual([
      ["done", 1],
      ["done", 1],
      ["done", 1],
    ]);
    expect(await handledOrder(h, phone)).toEqual(["one", "two", "three"]);
    expect(h.messaging.bodies(phone)).toEqual(["ok", "ok", "ok"]);
  });
});
