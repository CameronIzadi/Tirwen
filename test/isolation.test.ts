import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { lastSaid, withoutSentLine } from "../src/agent/model.js";
import { call } from "../src/agent/models/scripted.js";
import { allowMessageToCustomer } from "../src/agent/policy.js";
import type { Database } from "../src/db/client.js";
import { ensureCustomerConversation } from "../src/db/queries.js";
import {
  actions,
  agreements,
  businesses,
  events,
  messages,
  upkeepItems,
} from "../src/db/schema.js";
import { customerScope } from "../src/db/scope.js";
import {
  everythingTheModelSaw,
  freshDatabase,
  harness,
  newPhone,
  refusal,
  toolOutputs,
} from "./helpers.js";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

/** Two customers, each with one business, set up by their own texts. */
async function twoCustomers() {
  const h = harness(database, {
    script: (request) => {
      const last = lastSaid(request);
      if (last?.role !== "user") {
        return { toolCalls: [] };
      }
      return {
        toolCalls: [call("add_business", { name: withoutSentLine(last.content), kind: "salon" })],
      };
    },
  });
  const [phoneA, phoneB] = [newPhone(), newPhone()];
  await h.text(phoneA, "Salon Of A");
  await h.text(phoneB, "Salon Of B");
  return { h, phoneA, phoneB, a: await h.scopeFor(phoneA), b: await h.scopeFor(phoneB) };
}

describe("per-customer isolation, enforced by the database", () => {
  it("shows a scope only its own customer's rows, with no WHERE clause", async () => {
    const { a, b } = await twoCustomers();
    const seenByA = await a.run((tx) => tx.select().from(businesses));
    const seenByB = await b.run((tx) => tx.select().from(businesses));
    expect(seenByA.map((row) => row.name)).toEqual(["Salon Of A"]);
    expect(seenByB.map((row) => row.name)).toEqual(["Salon Of B"]);
  });

  it("refuses to insert a row for another customer", async () => {
    const { a, b } = await twoCustomers();
    expect(
      await refusal(
        a.run((tx) => tx.insert(businesses).values({ customerId: b.customerId, name: "Planted" })),
      ),
    ).toMatch(/row-level security/);
    const seenByB = await b.run((tx) => tx.select().from(businesses));
    expect(seenByB.map((row) => row.name)).toEqual(["Salon Of B"]);
  });

  it("cannot change or read another customer's rows even when asked for by id", async () => {
    const { a, b } = await twoCustomers();
    const [theirs] = await b.run((tx) => tx.select().from(businesses));
    if (!theirs) {
      throw new Error("expected customer B to have a business");
    }
    const read = await a.run((tx) =>
      tx.select().from(businesses).where(eq(businesses.id, theirs.id)),
    );
    expect(read).toEqual([]);
    const changed = await a.run((tx) =>
      tx
        .update(businesses)
        .set({ name: "Renamed" })
        .where(eq(businesses.id, theirs.id))
        .returning(),
    );
    expect(changed).toEqual([]);
    const [still] = await b.run((tx) => tx.select().from(businesses));
    expect(still?.name).toBe("Salon Of B");
  });

  it("cannot move its own row to another customer", async () => {
    // The run role may not write the customer_id column of any table.
    const { a, b } = await twoCustomers();
    expect(
      await refusal(a.run((tx) => tx.update(businesses).set({ customerId: b.customerId }))),
    ).toMatch(/permission denied/);
    const stillA = await a.run((tx) => tx.select().from(businesses));
    expect(stillA).toHaveLength(1);
    const seenByB = await b.run((tx) => tx.select().from(businesses));
    expect(seenByB.map((row) => row.name)).toEqual(["Salon Of B"]);
  });

  it("cannot rewrite an action after it is recorded, only move it along", async () => {
    const { h, a } = await twoCustomers();
    const { action } = await a.run(async (tx) =>
      h.tirwen.outbox.record(tx, {
        customerId: a.customerId,
        kind: "message.send",
        idempotencyKey: `fixed-${a.customerId}`,
        payload: {
          conversationId: await ensureCustomerConversation(tx, a.customerId),
          body: "as recorded",
        },
        status: "approved",
        grant: allowMessageToCustomer(),
      }),
    );
    const mine = eq(actions.id, action.id);
    expect(
      await refusal(
        a.run((tx) =>
          tx
            .update(actions)
            .set({ payload: { body: "changed" } })
            .where(mine),
        ),
      ),
    ).toMatch(/permission denied/);
    expect(
      await refusal(a.run((tx) => tx.update(actions).set({ kind: "payment.make" }).where(mine))),
    ).toMatch(/permission denied/);
    expect(await refusal(a.run((tx) => tx.delete(actions).where(mine)))).toMatch(
      /permission denied/,
    );
    // Its progress is the one thing a run may change.
    await a.run((tx) => tx.update(actions).set({ status: "cancelled" }).where(mine));
    const [kept] = await a.run((tx) => tx.select().from(actions).where(mine));
    expect(kept?.payload).toMatchObject({ body: "as recorded" });
    expect(kept?.status).toBe("cancelled");
  });

  it("cannot raise how far an event is trusted", async () => {
    const { a } = await twoCustomers();
    expect(await refusal(a.run((tx) => tx.update(events).set({ trust: "customer" })))).toMatch(
      /permission denied/,
    );
    expect(
      await refusal(a.run((tx) => tx.update(events).set({ type: "approval.granted" }))),
    ).toMatch(/permission denied/);
    expect(
      await refusal(a.run((tx) => tx.update(events).set({ payload: { type: "forged" } }))),
    ).toMatch(/permission denied/);
  });

  it("refuses a row that links to another customer's row, even with the right customer id on it", async () => {
    // A plain foreign key would accept this, because its check does not go through row security.
    const { a, b } = await twoCustomers();
    const [theirs] = await b.run((tx) => tx.select().from(businesses));
    expect(
      await refusal(
        a.run((tx) =>
          tx.insert(upkeepItems).values({
            customerId: a.customerId,
            businessId: theirs?.id,
            label: "nails",
            cadenceDays: 21,
          }),
        ),
      ),
    ).toMatch(/foreign key constraint/);
  });

  it("can read its standing permissions and never write one", async () => {
    const { a } = await twoCustomers();
    const [salon] = await a.run((tx) => tx.select().from(businesses));
    expect(await a.run((tx) => tx.select().from(agreements))).toEqual([]);
    expect(
      await refusal(
        a.run((tx) =>
          tx.insert(agreements).values({
            customerId: a.customerId,
            businessId: salon?.id ?? "",
            actionKind: "payment.make",
            capCents: 100_000,
            expiresAt: new Date("2030-01-01T00:00:00Z"),
          }),
        ),
      ),
    ).toMatch(/permission denied/);
  });

  it("sees nothing when the run role is set and no customer is", async () => {
    await twoCustomers();
    const seen = await database.db.transaction(async (tx) => {
      await tx.execute(sql`set local role tirwen_app`);
      return tx.select().from(businesses);
    });
    expect(seen).toEqual([]);
  });

  it("cannot edit or delete messages, which are kept as stored", async () => {
    const { a } = await twoCustomers();
    expect(await refusal(a.run((tx) => tx.update(messages).set({ body: "rewritten" })))).toMatch(
      /permission denied/,
    );
    expect(await refusal(a.run((tx) => tx.delete(messages)))).toMatch(/permission denied/);
    const kept = await a.run((tx) => tx.select().from(messages));
    expect(kept.map((row) => row.body)).toEqual(["Salon Of A"]);
  });

  it("will not link her upkeep to another customer's business", async () => {
    const { h, phoneA, a, b } = await twoCustomers();
    const [theirs] = await b.run((tx) => tx.select().from(businesses));
    const attacker = harness(database, {
      script: (request) =>
        toolOutputs(request).length > 0
          ? { toolCalls: [] }
          : {
              toolCalls: [
                call("set_upkeep", { label: "nails", cadence_days: 21, business_id: theirs?.id }),
              ],
            },
    });
    await attacker.text(phoneA, "remember my nails");
    expect(everythingTheModelSaw(attacker.model)).toContain("that business is not in her list");
    expect(await a.run((tx) => tx.select().from(upkeepItems))).toEqual([]);
    expect(h.voice.attempts).toBe(0);
  });

  it("rejects a scope for anything that is not a customer id", () => {
    expect(() => customerScope(database.db, "'; drop table customers; --")).toThrow();
  });
});
