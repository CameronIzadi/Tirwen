import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { call } from "../src/agent/models/scripted.js";
import type { Database } from "../src/db/client.js";
import { customerCards, events, messages, observations, runs, tasks } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import {
  everythingTheModelSaw,
  freshDatabase,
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
