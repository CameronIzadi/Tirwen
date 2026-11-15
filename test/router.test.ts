import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { call } from "../src/agent/models/scripted.js";
import type { Database } from "../src/db/client.js";
import { customerCards, customerIdentities, events, messages } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import {
  everythingTheModelSaw,
  freshDatabase,
  harness,
  knownBusinessId,
  newPhone,
  refusal,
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

async function storedEvent(h: ReturnType<typeof harness>, eventId: string) {
  const [row] = await systemRun(h.tirwen.db, (tx) =>
    tx.select().from(events).where(eq(events.id, eventId)),
  );
  return row;
}

describe("event router", () => {
  it("creates the customer on her first text and reuses her on the next", async () => {
    const h = harness(database);
    const phone = newPhone();
    const first = await h.text(phone, "hi");
    const second = await h.text(phone, "hi again");
    if (first.status !== "accepted" || second.status !== "accepted") {
      throw new Error("both texts should be accepted");
    }
    expect(second.customerId).toBe(first.customerId);

    const scope = await h.scopeFor(phone);
    const identities = await scope.run((tx) => tx.select().from(customerIdentities));
    expect(identities).toHaveLength(1);
    expect(identities[0]?.verifiedAt).not.toBeNull();
    const cards = await scope.run((tx) => tx.select().from(customerCards));
    expect(cards).toHaveLength(1);
  });

  it("drops a repeated delivery of the same message, so it runs once", async () => {
    const h = harness(database, { script: replyOnce("hello") });
    const phone = newPhone();
    const first = await h.text(phone, "hi", { externalId: "provider-id-1" });
    const again = await h.text(phone, "hi", { externalId: "provider-id-1" });
    expect(first.status).toBe("accepted");
    expect(again.status).toBe("duplicate");
    expect(h.messaging.sent).toHaveLength(1);
  });

  it("marks her own text as trusted and a call report as outside content", async () => {
    const h = harness(database, {
      script: (request) => {
        const id = knownBusinessId(request);
        return toolOutputs(request).length === 0 && id && request.tools.length > 3
          ? {
              toolCalls: [call("book_by_phone", { business_id: id, service: "cut", when: "soon" })],
            }
          : { toolCalls: [] };
      },
    });
    const phone = newPhone();
    await h.text(phone, "hi");
    await h.addNamedSalon(await h.scopeFor(phone));
    const text = await h.text(phone, "book me a cut");
    const report = await h.tirwen.router.ingestExternal({
      type: "call.ended",
      source: "test",
      externalId: "ended-1",
      callId: h.voice.calls[0]?.brief.callId,
      outcome: { result: "booked", summary: "Booked for Thursday." },
    });
    if (text.status !== "accepted" || report.status !== "accepted") {
      throw new Error("both events should be accepted");
    }
    expect((await storedEvent(h, text.eventId))?.trust).toBe("customer");
    expect((await storedEvent(h, report.eventId))?.trust).toBe("third_party");
  });

  it("does not let a webhook deliver a timer or an approval", async () => {
    const h = harness(database);
    const forged = await h.tirwen.router.ingestExternal({
      type: "approval.granted",
      source: "approval",
      externalId: "forged",
      customerId: randomUUID(),
      actionId: randomUUID(),
    });
    expect(forged.status).toBe("dropped");
  });

  it("drops a text from something that is not a phone number", async () => {
    const h = harness(database);
    const result = await h.text("not-a-number", "hi");
    expect(result.status).toBe("dropped");
  });

  it("drops a call report for a call it never placed", async () => {
    const h = harness(database);
    const result = await h.tirwen.router.ingestExternal({
      type: "call.ended",
      source: "test",
      externalId: "ended-unknown",
      callId: randomUUID(),
      outcome: { result: "booked", summary: "Booked for Thursday." },
    });
    expect(result.status).toBe("dropped");
  });

  it("removes a card number and an approval link from her text before anything is stored", async () => {
    const h = harness(database, { script: replyOnce("Got it.") });
    const phone = newPhone();
    const result = await h.text(
      phone,
      "my card is 4111 1111 1111 1111 and here https://tirwen.test/a/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA call me on 555 010 0199",
    );
    if (result.status !== "accepted") {
      throw new Error("expected the text to be accepted");
    }
    const scope = await h.scopeFor(phone);
    const [kept] = await scope.run((tx) => tx.select().from(messages).orderBy(messages.seq));
    expect(kept?.body).toBe(
      "my card is [card number removed] and here https://tirwen.test/a/[link removed] call me on 555 010 0199",
    );
    const everywhere =
      JSON.stringify(await storedEvent(h, result.eventId)) + everythingTheModelSaw(h.model);
    expect(everywhere).not.toContain("4111");
    expect(everywhere).not.toContain("AAAAAAAAAAAAAAAAAAAA");
  });

  it("queues again an event that was stored but never ran", async () => {
    const h = harness(database, { queueMode: "manual" });
    await h.text(newPhone(), "hi");
    // Pretend the process died after storing the event and before running it.
    h.tirwen.inlineQueue?.pending.splice(0);
    expect(await h.tirwen.router.requeueStale(5)).toBe(0);
    h.clock.advanceMinutes(6);
    expect(await h.tirwen.router.requeueStale(5)).toBeGreaterThanOrEqual(1);
  });

  it("queues again an event whose run died part-way", async () => {
    const h = harness(database, { queueMode: "manual", script: replyOnce("hello") });
    const phone = newPhone();
    const result = await h.text(phone, "hi");
    if (result.status !== "accepted") {
      throw new Error("expected the text to be accepted");
    }
    h.tirwen.inlineQueue?.pending.splice(0);
    // Pretend a run claimed the event and the process then died.
    await systemRun(h.tirwen.db, (tx) =>
      tx
        .update(events)
        .set({ status: "processing", claimedAt: h.clock.now(), attempts: 1 })
        .where(eq(events.id, result.eventId)),
    );
    h.clock.advanceMinutes(5);
    await h.tirwen.router.requeueStale(5);
    expect(h.tirwen.inlineQueue?.pending.map((job) => job.eventId)).not.toContain(result.eventId);

    h.clock.advanceMinutes(6);
    await h.tirwen.router.requeueStale(5);
    expect(h.tirwen.inlineQueue?.pending.map((job) => job.eventId)).toContain(result.eventId);
    await h.tirwen.inlineQueue?.drain();
    expect(await h.eventStatus(result.eventId)).toBe("done");
    // The sweep works across customers, so look only at what went to her.
    expect(h.messaging.bodies(phone)).toEqual(["hello"]);
  });

  it("gives up on a message whose runs kept dying, and tells her", async () => {
    const h = harness(database, { queueMode: "manual", script: replyOnce("hello") });
    const phone = newPhone();
    const result = await h.text(phone, "hi");
    if (result.status !== "accepted") {
      throw new Error("expected the text to be accepted");
    }
    h.tirwen.inlineQueue?.pending.splice(0);
    // Pretend three runs each claimed the event, and the process died every time.
    await systemRun(h.tirwen.db, (tx) =>
      tx
        .update(events)
        .set({ status: "processing", claimedAt: h.clock.now(), attempts: 3 })
        .where(eq(events.id, result.eventId)),
    );
    h.clock.advanceMinutes(11);
    await h.tirwen.router.requeueStale(5);
    await h.tirwen.inlineQueue?.drain();
    expect(await h.eventStatus(result.eventId)).toBe("dropped");
    expect(h.messaging.bodies(phone)).toEqual([
      "Sorry, I hit a problem with your last message. Could you send it again?",
    ]);
  });

  it("keeps both messages when two providers hand out the same message id", async () => {
    const h = harness(database, { script: replyOnce("Got it.") });
    const phone = newPhone();
    const send = (source: string, body: string) =>
      h.tirwen.router.ingestExternal({
        type: "message.received",
        source,
        externalId: "1",
        channel: "imessage",
        from: phone,
        body,
      });
    expect((await send("provider-a", "first request")).status).toBe("accepted");
    expect((await send("provider-b", "second request")).status).toBe("accepted");
    // The same provider sending the same id again is a repeat, and is dropped.
    expect((await send("provider-a", "first request")).status).toBe("duplicate");

    const scope = await h.scopeFor(phone);
    const kept = await scope.run((tx) => tx.select().from(messages).orderBy(messages.seq));
    expect(kept.filter((row) => row.direction === "in").map((row) => row.body)).toEqual([
      "first request",
      "second request",
    ]);
    expect(everythingTheModelSaw(h.model)).toContain("second request");
  });

  it("numbers events in the order they were stored, and lets no run change the number", async () => {
    const h = harness(database, { script: replyOnce("ok") });
    const phone = newPhone();
    const first = await h.text(phone, "one");
    const second = await h.text(phone, "two");
    if (first.status !== "accepted" || second.status !== "accepted") {
      throw new Error("both texts should be accepted");
    }
    const one = await storedEvent(h, first.eventId);
    const two = await storedEvent(h, second.eventId);
    // The clock did not move between them, so the time of arrival cannot tell them apart.
    expect(two?.receivedAt).toEqual(one?.receivedAt);
    expect(two?.arrival).toBeGreaterThan(one?.arrival ?? Number.NaN);

    const scope = await h.scopeFor(phone);
    const said = await refusal(
      scope.run((tx) => tx.execute(sql`update events set arrival = default`)),
    );
    expect(said).toMatch(/permission denied/);
    expect((await storedEvent(h, first.eventId))?.arrival).toBe(one?.arrival);
  });
});
