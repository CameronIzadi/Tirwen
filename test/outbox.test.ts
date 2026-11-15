import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { allowMessageToCustomer } from "../src/agent/policy.js";
import type { Database } from "../src/db/client.js";
import { ensureCustomerConversation } from "../src/db/queries.js";
import { actions, businesses, calls } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import { callGrant, freshDatabase, type Harness, harness, newPhone } from "./helpers.js";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

/** A customer with one named salon, and a call action recorded for it but not yet sent. */
async function withRecordedCall(h: Harness) {
  const phone = newPhone();
  await h.text(phone, "hi");
  const scope = await h.scopeFor(phone);
  const businessId = await h.addNamedSalon(scope);
  const { action } = await scope.run((tx) =>
    h.tirwen.outbox.record(tx, {
      customerId: scope.customerId,
      kind: "call.place",
      businessId,
      idempotencyKey: `test-call-${phone}`,
      payload: {
        businessId,
        toNumber: "+15550100199",
        service: "gel manicure",
        when: "Thursday",
        shareHealth: false,
      },
      status: "approved",
      grant: callGrant(),
    }),
  );
  const status = async () => {
    const [row] = await scope.run((tx) =>
      tx.select().from(actions).where(eq(actions.id, action.id)),
    );
    return row?.status;
  };
  const allActions = () => scope.run((tx) => tx.select().from(actions).orderBy(actions.createdAt));
  return { phone, scope, action, status, allActions };
}

describe("the action record", () => {
  it("returns the first record when the same key is recorded twice", async () => {
    const h = harness(database);
    const { scope, action } = await withRecordedCall(h);
    const again = await scope.run((tx) =>
      h.tirwen.outbox.record(tx, {
        customerId: scope.customerId,
        kind: "call.place",
        idempotencyKey: action.idempotencyKey,
        payload: { different: true },
        status: "approved",
        grant: callGrant(),
      }),
    );
    expect(again.created).toBe(false);
    expect(again.action.id).toBe(action.id);
    expect(again.action.payload).toEqual(action.payload);
  });

  it("will not record an approved action without a grant from policy", async () => {
    const h = harness(database);
    const { scope } = await withRecordedCall(h);
    await expect(
      scope.run((tx) =>
        h.tirwen.outbox.record(tx, {
          customerId: scope.customerId,
          kind: "call.place",
          idempotencyKey: "no-grant",
          payload: {},
          status: "approved",
          // A caller that skipped policy has nothing to put here.
        } as never),
      ),
    ).rejects.toThrow(/only with a grant from policy/);
  });

  it("sends an action once, however many times it is dispatched", async () => {
    const h = harness(database);
    const { scope, action, status } = await withRecordedCall(h);
    const results = await Promise.all([
      h.tirwen.outbox.dispatch(scope, action.id),
      h.tirwen.outbox.dispatch(scope, action.id),
    ]);
    const third = await h.tirwen.outbox.dispatch(scope, action.id);
    expect(results.map((result) => result.status).sort()).toEqual(["sent", "skipped"]);
    expect(third.status).toBe("skipped");
    expect(h.voice.attempts).toBe(1);
    expect(h.voice.calls[0]?.idempotencyKey).toBe(action.idempotencyKey);
    expect(await status()).toBe("sent");
  });

  it("writes the call down before it is placed", async () => {
    const h = harness(database);
    const { scope, action } = await withRecordedCall(h);
    let seenWhilePlacing: string | undefined;
    h.voice.whilePlacing = async (brief) => {
      const [row] = await scope.run((tx) =>
        tx.select().from(calls).where(eq(calls.id, brief.callId)),
      );
      seenWhilePlacing = row?.status;
    };
    await h.tirwen.outbox.dispatch(scope, action.id);
    expect(seenWhilePlacing).toBe("queued");
  });

  it("does not try again when the outcome is unknown, and tells her", async () => {
    const h = harness(database);
    const { scope, action, status } = await withRecordedCall(h);
    h.voice.mode = "unknown";
    const result = await h.tirwen.outbox.dispatch(scope, action.id);
    expect(result.status).toBe("unknown");
    expect(await status()).toBe("unknown");
    expect(h.messaging.bodies()).toEqual([
      "I tried to call Halo Nails, but I could not confirm the call went through. I have not tried again.",
    ]);

    h.voice.mode = "ok";
    const retry = await h.tirwen.outbox.dispatch(scope, action.id);
    expect(retry.status).toBe("skipped");
    expect(h.voice.attempts).toBe(1);
  });

  it("marks a clear refusal as failed, and tells her", async () => {
    const h = harness(database);
    const { scope, action, status } = await withRecordedCall(h);
    h.voice.mode = "refuse";
    const result = await h.tirwen.outbox.dispatch(scope, action.id);
    expect(result.status).toBe("failed");
    expect(await status()).toBe("failed");
    expect(h.messaging.bodies()).toEqual(["I could not call Halo Nails. No call was placed."]);
    const [placed] = await scope.run((tx) => tx.select().from(calls));
    expect(placed?.status).toBe("failed");
  });

  it("treats a failure before the provider is reached as definite, not unknown", async () => {
    const h = harness(database);
    const { scope } = await withRecordedCall(h);
    const conversationId = await scope.run((tx) =>
      ensureCustomerConversation(tx, scope.customerId),
    );
    // A text whose secret is missing cannot be put together, so nothing can have gone out.
    const { action } = await scope.run((tx) =>
      h.tirwen.outbox.record(tx, {
        customerId: scope.customerId,
        kind: "message.send",
        idempotencyKey: `missing-secret-${scope.customerId}`,
        payload: { conversationId, body: "Approve here: {{secret:approval_link}}" },
        status: "approved",
        grant: allowMessageToCustomer(),
      }),
    );
    const result = await h.tirwen.outbox.dispatch(scope, action.id);
    expect(result.status).toBe("failed");
    expect(h.messaging.attempts).toBe(0);
  });

  it("will not place a call that shares health details with an office she has not approved", async () => {
    const h = harness(database);
    const { scope } = await withRecordedCall(h);
    const [salon] = await scope.run((tx) => tx.select().from(businesses));
    if (!salon) {
      throw new Error("expected a business");
    }
    // An action that got recorded as approved some other way. The send-time check still holds.
    const { action } = await scope.run((tx) =>
      h.tirwen.outbox.record(tx, {
        customerId: scope.customerId,
        kind: "call.place",
        businessId: salon.id,
        idempotencyKey: `health-without-approval-${scope.customerId}`,
        payload: {
          businessId: salon.id,
          toNumber: "+15550100199",
          service: "eye exam",
          when: "Friday",
          shareHealth: true,
        },
        status: "approved",
        grant: callGrant(),
      }),
    );
    const result = await h.tirwen.outbox.dispatch(scope, action.id);
    expect(result.status).toBe("failed");
    expect(h.voice.attempts).toBe(0);
    expect(h.messaging.bodies()).toEqual(["I could not call Halo Nails. No call was placed."]);
  });

  it("keeps the notice on the record even when the notice itself cannot be sent", async () => {
    const h = harness(database);
    const { scope, action, allActions } = await withRecordedCall(h);
    h.voice.mode = "unknown";
    h.messaging.mode = "unknown";
    await h.tirwen.outbox.dispatch(scope, action.id);
    const recorded = await allActions();
    expect(recorded.map((row) => `${row.kind} ${row.status}`).sort()).toEqual([
      "call.place unknown",
      "message.send unknown",
    ]);
    // A text that did not go through raises no further text.
    expect(recorded).toHaveLength(2);
  });

  it("sends a notice that was written but never sent, when housekeeping next runs", async () => {
    const h = harness(database);
    const { scope, action } = await withRecordedCall(h);
    // Pretend the process died right after marking the call unknown and writing the notice.
    const conversationId = await scope.run((tx) =>
      ensureCustomerConversation(tx, scope.customerId),
    );
    await scope.run(async (tx) => {
      await tx.update(actions).set({ status: "unknown" }).where(eq(actions.id, action.id));
      await h.tirwen.outbox.record(tx, {
        customerId: scope.customerId,
        kind: "message.send",
        idempotencyKey: `orphan-notice-${action.id}`,
        payload: { conversationId, body: "I could not confirm the call.", notice: true },
        status: "approved",
        grant: allowMessageToCustomer(),
      });
    });
    expect(h.messaging.sent).toHaveLength(0);
    h.clock.advanceMinutes(3);
    expect(await h.tirwen.outbox.sweepApproved(2)).toBeGreaterThanOrEqual(1);
    expect(h.messaging.bodies()).toEqual(["I could not confirm the call."]);
  });

  it("will not send an action that is still waiting for approval", async () => {
    const h = harness(database);
    const { scope, action } = await withRecordedCall(h);
    await scope.run((tx) =>
      tx.update(actions).set({ status: "awaiting_approval" }).where(eq(actions.id, action.id)),
    );
    const result = await h.tirwen.outbox.dispatch(scope, action.id);
    expect(result.status).toBe("skipped");
    h.clock.advanceMinutes(10);
    await h.tirwen.outbox.sweepApproved(2);
    expect(h.voice.attempts).toBe(0);
  });

  it("finds an action stuck mid-send after a crash, marks it unknown and tells her", async () => {
    const h = harness(database);
    const { action, status } = await withRecordedCall(h);
    // Pretend the process died right after claiming the action.
    await systemRun(h.tirwen.db, (tx) =>
      tx
        .update(actions)
        .set({ status: "sending", updatedAt: h.clock.now() })
        .where(eq(actions.id, action.id)),
    );
    expect(await h.tirwen.outbox.sweepStuck(10)).toBe(0);
    h.clock.advanceMinutes(11);
    expect(await h.tirwen.outbox.sweepStuck(10)).toBeGreaterThanOrEqual(1);
    expect(await status()).toBe("unknown");
    expect(h.voice.attempts).toBe(0);
    expect(h.messaging.bodies()).toContain(
      "I tried to call Halo Nails, but I could not confirm the call went through. I have not tried again.",
    );
  });

  it("will not call a number other than the one the action was recorded with", async () => {
    const h = harness(database);
    const { scope, action, status } = await withRecordedCall(h);
    // The business's number changes after the call was recorded and approved.
    await scope.run((tx) => tx.update(businesses).set({ phone: "+15550100200" }));
    const result = await h.tirwen.outbox.dispatch(scope, action.id);
    expect(result.status).toBe("failed");
    expect(await status()).toBe("failed");
    expect(h.voice.attempts).toBe(0);
    expect(h.messaging.bodies()).toEqual(["I could not call Halo Nails. No call was placed."]);
  });

  it("keeps secrets out of the stored error when a provider's error repeats what it was sent", async () => {
    const h = harness(database);
    const { scope, action } = await withRecordedCall(h);
    const conversationId = await scope.run((tx) =>
      ensureCustomerConversation(tx, scope.customerId),
    );
    const link = "https://tirwen.test/a/SECRETTOKEN0123456789abcdefghijklmnopqrstu";
    const { action: text } = await scope.run((tx) =>
      h.tirwen.outbox.record(tx, {
        customerId: scope.customerId,
        kind: "message.send",
        idempotencyKey: `echo-${action.id}`,
        payload: {
          conversationId,
          body: "Approve here: {{secret:approval_link}}",
          sealed: { approval_link: h.tirwen.vault.seal(link) },
        },
        status: "approved",
        grant: allowMessageToCustomer(),
      }),
    );
    h.messaging.send = async (message) => {
      throw new Error(`upstream rejected the message: ${message.body}`);
    };
    const result = await h.tirwen.outbox.dispatch(scope, text.id);
    expect(result.status).toBe("unknown");
    const [stored] = await scope.run((tx) =>
      tx.select().from(actions).where(eq(actions.id, text.id)),
    );
    expect(stored?.error).toContain("upstream rejected the message");
    expect(stored?.error).not.toContain("SECRETTOKEN");
    expect(JSON.stringify(result)).not.toContain("SECRETTOKEN");
  });

  it("treats a stored action that cannot be read as a definite failure", async () => {
    const h = harness(database);
    const { scope } = await withRecordedCall(h);
    const [salon] = await scope.run((tx) => tx.select().from(businesses));
    const { action } = await scope.run((tx) =>
      h.tirwen.outbox.record(tx, {
        customerId: scope.customerId,
        kind: "call.place",
        businessId: salon?.id,
        idempotencyKey: `malformed-${scope.customerId}`,
        payload: { businessId: salon?.id, service: "cut" },
        status: "approved",
        grant: callGrant(),
      }),
    );
    const result = await h.tirwen.outbox.dispatch(scope, action.id);
    expect(result.status).toBe("failed");
    expect(h.voice.attempts).toBe(0);
  });

  it("does not send an approved action that has waited for hours, and tells her", async () => {
    const h = harness(database);
    const { phone, scope, action, status } = await withRecordedCall(h);
    // Recorded as approved, then nothing ran for a day.
    h.clock.advanceMinutes(25 * 60);
    expect(await h.tirwen.outbox.sweepApproved(2)).toBeGreaterThanOrEqual(1);
    expect(await status()).toBe("failed");
    expect(h.voice.attempts).toBe(0);
    // The sweep works across customers, so look only at what went to her.
    expect(h.messaging.bodies(phone)).toEqual(["I could not call Halo Nails. No call was placed."]);
    // And it stays that way.
    expect((await h.tirwen.outbox.dispatch(scope, action.id)).status).toBe("skipped");
    expect(h.voice.attempts).toBe(0);
  });

  it("still sends an approved action that has waited only a few minutes", async () => {
    const h = harness(database);
    const { status } = await withRecordedCall(h);
    h.clock.advanceMinutes(5);
    await h.tirwen.outbox.sweepApproved(2);
    expect(await status()).toBe("sent");
    expect(h.voice.attempts).toBe(1);
  });

  it("will not send an action approved hours ago, whoever asks for it to be sent", async () => {
    const h = harness(database);
    const { phone, scope, action, status } = await withRecordedCall(h);
    // Approved, then its release sat in a queue for seven hours. No housekeeping ran.
    h.clock.advanceMinutes(7 * 60);
    const result = await h.tirwen.outbox.dispatch(scope, action.id);
    expect(result.status).toBe("failed");
    expect(await status()).toBe("failed");
    expect(h.voice.attempts).toBe(0);
    expect(h.messaging.bodies(phone)).toEqual(["I could not call Halo Nails. No call was placed."]);
  });

  it("keeps a link's token out of the stored error even when the provider repeats the token alone", async () => {
    const h = harness(database);
    const { scope, action } = await withRecordedCall(h);
    const conversationId = await scope.run((tx) =>
      ensureCustomerConversation(tx, scope.customerId),
    );
    const token = "SECRETTOKEN0123456789abcdefghijklmnopqrstu";
    const { action: text } = await scope.run((tx) =>
      h.tirwen.outbox.record(tx, {
        customerId: scope.customerId,
        kind: "message.send",
        idempotencyKey: `bare-token-${action.id}`,
        payload: {
          conversationId,
          body: "Approve here: {{secret:approval_link}}",
          sealed: { approval_link: h.tirwen.vault.seal(`https://tirwen.test/a/${token}`) },
        },
        status: "approved",
        grant: allowMessageToCustomer(),
      }),
    );
    h.messaging.send = async () => {
      throw new Error(`URL token rejected: ${token}`);
    };
    await h.tirwen.outbox.dispatch(scope, text.id);
    const [stored] = await scope.run((tx) =>
      tx.select().from(actions).where(eq(actions.id, text.id)),
    );
    expect(stored?.error).toContain("URL token rejected");
    expect(stored?.error).not.toContain("SECRETTOKEN");
  });

  it("says what became of the notice when a call could not be confirmed", async () => {
    const h = harness(database);
    const { scope, action } = await withRecordedCall(h);
    h.voice.mode = "unknown";
    h.messaging.mode = "unknown";
    const result = await h.tirwen.outbox.dispatch(scope, action.id);
    expect(result).toMatchObject({ status: "unknown", notice: "unknown" });
  });
});
