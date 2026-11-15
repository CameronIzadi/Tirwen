import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Database } from "../src/db/client.js";
import { lockCustomer } from "../src/db/queries.js";
import {
  businesses,
  customerIdentities,
  customers,
  events,
  messages,
  runs,
} from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import { freshDatabase, harness, newPhone, replyOnce } from "./helpers.js";

// What only a real Postgres server can show: several connections at the same moment.
// PGlite has one connection, so there every transaction already waits for the one before.
// Skipped unless TEST_DATABASE_URL names a server (see freshDatabase in helpers.ts).
const onServer = Boolean(process.env.TEST_DATABASE_URL);

let database: Database;
beforeAll(async () => {
  if (onServer) {
    database = await freshDatabase();
  }
});
afterAll(async () => {
  await database?.close();
});

/** A promise and the function that settles it, so a test can hold a transaction open. */
function gate(): { opened: Promise<void>; open(): void } {
  let open = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

/** Rows of a raw query. The postgres driver hands back the rows themselves. */
async function rows<T>(query: ReturnType<typeof sql>): Promise<T[]> {
  return (await database.db.execute(query)) as unknown as T[];
}

/** How many sessions in this database are waiting for an advisory lock right now. */
async function waitingForLock(): Promise<number> {
  const [row] = await rows<{ waiting: number }>(sql`
    select count(*)::int as waiting from pg_locks
    where locktype = 'advisory' and not granted
      and database = (select oid from pg_database where datname = current_database())`);
  return row?.waiting ?? 0;
}

async function until(condition: () => Promise<boolean>, what: string): Promise<void> {
  for (let tries = 0; tries < 200; tries += 1) {
    if (await condition()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting until ${what}`);
}

describe.skipIf(!onServer)("on a real Postgres server", () => {
  it("applies the migrations a second time as a no-op, without printing anything", async () => {
    const applied = () =>
      rows<{ count: number }>(sql`select count(*)::int as count from drizzle.__drizzle_migrations`);
    const before = await applied();
    const printed = [vi.spyOn(console, "log"), vi.spyOn(console, "warn")];
    try {
      await database.migrate();
      for (const spy of printed) {
        expect(spy.mock.calls).toEqual([]);
      }
    } finally {
      for (const spy of printed) {
        spy.mockRestore();
      }
    }
    expect(await applied()).toEqual(before);
    expect(before[0]?.count).toBeGreaterThanOrEqual(2);
  });

  it("makes two simultaneous transactions for one customer take turns", async () => {
    const h = harness(database, { script: replyOnce("Hi.") });
    const phone = newPhone();
    await h.text(phone, "hello");
    const scope = await h.scopeFor(phone);

    const order: string[] = [];
    const firstHolds = gate();
    const letFirstFinish = gate();
    const first = scope.run(async (tx) => {
      await lockCustomer(tx, scope.customerId);
      order.push("first has the lock");
      firstHolds.open();
      await letFirstFinish.opened;
      order.push("first commits");
    });
    await firstHolds.opened;
    const second = scope.run(async (tx) => {
      await lockCustomer(tx, scope.customerId);
      order.push("second has the lock");
    });
    // The server itself says the second transaction is waiting, so this is not a guess
    // from timing.
    await until(async () => (await waitingForLock()) === 1, "the second transaction waits");
    expect(order).toEqual(["first has the lock"]);
    letFirstFinish.open();
    await Promise.all([first, second]);
    expect(order).toEqual(["first has the lock", "first commits", "second has the lock"]);
    expect(await waitingForLock()).toBe(0);
  });

  it("does not make transactions for different customers wait for each other", async () => {
    const h = harness(database, { script: replyOnce("Hi.") });
    const [phoneA, phoneB] = [newPhone(), newPhone()];
    await h.text(phoneA, "hello");
    await h.text(phoneB, "hello");
    const [a, b] = [await h.scopeFor(phoneA), await h.scopeFor(phoneB)];

    const aHolds = gate();
    const letAFinish = gate();
    const first = a.run(async (tx) => {
      await lockCustomer(tx, a.customerId);
      aHolds.open();
      await letAFinish.opened;
    });
    await aHolds.opened;
    // Customer B's whole transaction finishes while A still holds A's lock.
    await b.run((tx) => lockCustomer(tx, b.customerId));
    expect(await waitingForLock()).toBe(0);
    letAFinish.open();
    await first;
  });

  it("lets exactly one of several simultaneous workers run an event", async () => {
    const h = harness(database, { queueMode: "manual", script: replyOnce("Got it.") });
    const result = await h.text(newPhone(), "hello");
    if (result.status !== "accepted") {
      throw new Error("expected the text to be accepted");
    }
    const outcomes = await Promise.all(
      Array.from({ length: 6 }, () => h.tirwen.runner.processEvent(result.eventId)),
    );
    expect(outcomes.map((outcome) => outcome.status).sort()).toEqual([
      "done",
      "skipped",
      "skipped",
      "skipped",
      "skipped",
      "skipped",
    ]);
    expect(h.messaging.sent).toHaveLength(1);
    const [event] = await systemRun(h.tirwen.db, (tx) =>
      tx.select().from(events).where(eq(events.id, result.eventId)),
    );
    expect(event?.status).toBe("done");
    expect(event?.attempts).toBe(1);
    const started = await systemRun(h.tirwen.db, (tx) =>
      tx.select({ id: runs.id }).from(runs).where(eq(runs.eventId, result.eventId)),
    );
    expect(started).toHaveLength(1);
  });

  it("stores one event when a provider delivers the same text twice at once", async () => {
    const h = harness(database, { script: replyOnce("Got it.") });
    const phone = newPhone();
    const results = await Promise.all(
      Array.from({ length: 4 }, () => h.text(phone, "hello", { externalId: "delivered-twice" })),
    );
    expect(results.map((result) => result.status).sort()).toEqual([
      "accepted",
      "duplicate",
      "duplicate",
      "duplicate",
    ]);
    expect(h.messaging.sent).toHaveLength(1);
  });

  it("makes one customer when a new number's first two texts arrive together", async () => {
    const h = harness(database, { script: replyOnce("Got it.") });
    const phone = newPhone();
    const results = await Promise.all([h.text(phone, "first"), h.text(phone, "second")]);
    expect(results.map((result) => result.status)).toEqual(["accepted", "accepted"]);
    const owners = await systemRun(h.tirwen.db, (tx) =>
      tx
        .select({ customerId: customerIdentities.customerId })
        .from(customerIdentities)
        .where(eq(customerIdentities.value, phone)),
    );
    expect(owners).toHaveLength(1);
    const scope = await h.scopeFor(phone);
    const kept = await scope.run((tx) =>
      tx.select({ body: messages.body }).from(messages).where(eq(messages.direction, "in")),
    );
    expect(kept.map((row) => row.body).sort()).toEqual(["first", "second"]);
  });

  it("keeps the run role and the customer on one pooled connection, and leaves neither behind", async () => {
    // The driver keeps several connections. SET LOCAL must stay on the one connection its
    // transaction uses, and must be gone when that connection is handed to the next caller.
    const h = harness(database, { script: replyOnce("Hi.") });
    const phones = [newPhone(), newPhone(), newPhone()];
    for (const phone of phones) {
      await h.text(phone, "hello");
    }
    const scopes = await Promise.all(phones.map((phone) => h.scopeFor(phone)));
    for (const scope of scopes) {
      await scope.run((tx) =>
        tx.insert(businesses).values({ customerId: scope.customerId, name: scope.customerId }),
      );
    }
    const [owner] = await rows<{ name: string }>(sql`select current_user as name`);
    const asScope = (index: number) => {
      const scope = scopes[index % scopes.length];
      if (!scope) {
        throw new Error("no scope");
      }
      return scope.run(async (tx) => {
        const who = (await tx.execute(
          sql`select current_user as name, current_setting('app.customer_id', true) as customer`,
        )) as unknown as { name: string; customer: string }[];
        const seen = await tx.select({ name: businesses.name }).from(businesses);
        return { expected: scope.customerId, who: who[0], seen: seen.map((row) => row.name) };
      });
    };
    const asOwner = () =>
      systemRun(h.tirwen.db, async (tx) => {
        const who = (await tx.execute(
          sql`select current_user as name, current_setting('app.customer_id', true) as customer`,
        )) as unknown as { name: string; customer: string | null }[];
        const seen = await tx.select({ id: customers.id }).from(customers);
        return { who: who[0], seen: seen.length };
      });
    for (let round = 0; round < 3; round += 1) {
      const [scoped, owned] = await Promise.all([
        Promise.all(Array.from({ length: 30 }, (_, index) => asScope(index))),
        Promise.all(Array.from({ length: 30 }, asOwner)),
      ]);
      for (const result of scoped) {
        expect(result.who).toEqual({ name: "tirwen_app", customer: result.expected });
        expect(result.seen).toEqual([result.expected]);
      }
      for (const result of owned) {
        expect(result.who?.name).toBe(owner?.name);
        // A connection that has carried a scope reports '' here afterwards, never an id.
        expect(result.who?.customer ?? "").toBe("");
        expect(result.seen).toBeGreaterThanOrEqual(3);
      }
    }
  });

  it("lets the owner connection see every customer's rows, because row security is not forced", async () => {
    const h = harness(database, { script: replyOnce("Hi.") });
    await h.text(newPhone(), "hello");
    await h.text(newPhone(), "hello");
    const seen = await systemRun(h.tirwen.db, (tx) =>
      tx.select({ id: customers.id }).from(customers),
    );
    expect(seen.length).toBeGreaterThanOrEqual(2);
    const forced = await rows<{ name: string }>(sql`
      select c.relname as name from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind = 'r'
        and (c.relforcerowsecurity or not c.relrowsecurity)`);
    expect(forced).toEqual([]);
  });

  it("gets dates, JSON and message numbers back from the driver in the shapes the code expects", async () => {
    const h = harness(database, { script: replyOnce("Hi.") });
    const phone = newPhone();
    const result = await h.text(phone, "hello");
    if (result.status !== "accepted") {
      throw new Error("expected the text to be accepted");
    }
    const at = new Date("2026-03-04T05:06:07.891Z");
    await systemRun(h.tirwen.db, (tx) =>
      tx.update(events).set({ claimedAt: at }).where(eq(events.id, result.eventId)),
    );
    const [event] = await systemRun(h.tirwen.db, (tx) =>
      tx.select().from(events).where(eq(events.id, result.eventId)),
    );
    expect(event?.claimedAt).toBeInstanceOf(Date);
    expect(event?.claimedAt?.toISOString()).toBe(at.toISOString());
    expect(event?.payload).toMatchObject({ type: "message.received", body: "hello" });
    const scope = await h.scopeFor(phone);
    const kept = await scope.run((tx) => tx.select().from(messages));
    expect(kept.length).toBeGreaterThan(0);
    for (const message of kept) {
      expect(typeof message.seq).toBe("number");
    }
  });
});
