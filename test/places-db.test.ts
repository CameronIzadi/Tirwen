// What the database itself holds to for finding a place: the places that belong to one
// customer each, and the phone number the shared directory gained.

import { randomUUID } from "node:crypto";
import { eq, type SQL, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Directory } from "../src/booking/directory.js";
import { ManualClock } from "../src/core/clock.js";
import type { Database, Tx } from "../src/db/client.js";
import { actions, connectedBusinesses, messages, places } from "../src/db/schema.js";
import { type Scope, systemRun } from "../src/db/scope.js";
import { Vault } from "../src/secrets/vault.js";
import { freshDatabase, harness, newPhone, refusal, replyOnce } from "./helpers.js";

let database: Database;
let directory: Directory;
beforeAll(async () => {
  database = await freshDatabase();
  directory = new Directory({
    db: database.db,
    vault: Vault.ephemeral(),
    clock: new ManualClock(),
  });
});
afterAll(async () => {
  await database.close();
});

let counter = 0;
function unique(prefix: string): string {
  counter += 1;
  return `${prefix}-${counter}`;
}

/** Two customers, each set up by her own text and answered once. */
async function twoCustomers() {
  const h = harness(database, { script: replyOnce("Hello.") });
  const [phoneA, phoneB] = [newPhone(), newPhone()];
  await h.text(phoneA, "hi");
  await h.text(phoneB, "hi");
  return { a: await h.scopeFor(phoneA), b: await h.scopeFor(phoneB) };
}

/** An action of hers, as the text that shows a list would be recorded. */
async function addAction(scope: Scope): Promise<string> {
  const [row] = await scope.run((tx) =>
    tx
      .insert(actions)
      .values({
        customerId: scope.customerId,
        kind: "message.send",
        idempotencyKey: unique("places-key"),
        payload: {},
        status: "sent",
        policyReason: "for a test",
      })
      .returning({ id: actions.id }),
  );
  if (!row) {
    throw new Error("could not add the action");
  }
  return row.id;
}

const EXPIRES_AT = new Date("2026-11-16T17:00:00Z");
const SHOWN_AT = new Date("2026-11-15T17:00:05Z");
const LINE = "1. Halo Nails, 45 Grove St, Hoboken, NJ, (201) 555-0142";

function placeValues(scope: Scope, textActionId: string) {
  return {
    customerId: scope.customerId,
    textActionId,
    optionNumber: 1,
    provider: "fake",
    providerRef: unique("ref"),
    name: "Halo Nails",
    address: "45 Grove St, Hoboken, NJ",
    phone: "+12015550142" as string | null,
    line: LINE,
    expiresAt: EXPIRES_AT,
  };
}

async function addPlace(scope: Scope): Promise<string> {
  const textActionId = await addAction(scope);
  const [row] = await scope.run((tx) =>
    tx.insert(places).values(placeValues(scope, textActionId)).returning({ id: places.id }),
  );
  if (!row) {
    throw new Error("could not add the place");
  }
  return row.id;
}

/** Where one of her stored messages sits in the stored order: a text to her, or one from her. */
async function storedSeq(scope: Scope, direction: "in" | "out"): Promise<number> {
  const [row] = await scope.run((tx) =>
    tx.select({ seq: messages.seq }).from(messages).where(eq(messages.direction, direction)),
  );
  if (!row) {
    throw new Error(`she has no stored message going ${direction}`);
  }
  return row.seq;
}

async function stored(placeId: string) {
  const [row] = await systemRun(database.db, (tx) =>
    tx.select().from(places).where(eq(places.id, placeId)),
  );
  if (!row) {
    throw new Error("no such place");
  }
  return row;
}

type Work = (tx: Tx) => Promise<unknown>;

/**
 * Runs the same check twice: as her run would, and as the table owner. The life of a
 * place is guarded by a trigger, which must hold whoever writes.
 */
async function asRunAndAsOwner(
  scope: Scope,
  check: (write: (work: Work) => Promise<unknown>, who: string) => Promise<void>,
): Promise<void> {
  await check((work) => scope.run(work), "as her run");
  await check((work) => systemRun(database.db, work), "as the owner");
}

/** One row per line of a catalog query, whichever driver is underneath. */
async function ask(query: SQL): Promise<Record<string, unknown>[]> {
  const result: unknown = await systemRun(database.db, (tx) => tx.execute(query));
  return Array.isArray(result)
    ? (result as Record<string, unknown>[])
    : (result as { rows: Record<string, unknown>[] }).rows;
}

/** Whether the run role holds a right on a table, as the database itself answers. */
async function runRoleMay(table: string, right: string): Promise<boolean> {
  const [row] = await ask(
    sql`select has_table_privilege('tirwen_app', ${`public.${table}`}, ${right}) as held`,
  );
  return row?.held === true;
}

/** The columns of a table on which the run role holds a right, by a table or a column grant. */
async function columnsRunRoleMay(table: string, right: string): Promise<string[]> {
  const rows = await ask(sql`
    select column_name::text as name,
           has_column_privilege('tirwen_app', ${`public.${table}`}, column_name::text, ${right}) as held
    from information_schema.columns
    where table_schema = 'public' and table_name = ${table}
  `);
  expect(rows.length, table).toBeGreaterThan(5);
  return rows
    .filter((row) => row.held === true)
    .map((row) => String(row.name))
    .sort();
}

describe("places, one customer's each", () => {
  it("shows a scope only its own places, with no WHERE clause", async () => {
    const { a, b } = await twoCustomers();
    const placeA = await addPlace(a);
    const placeB = await addPlace(b);
    expect((await a.run((tx) => tx.select().from(places))).map((row) => row.id)).toEqual([placeA]);
    expect((await b.run((tx) => tx.select().from(places))).map((row) => row.id)).toEqual([placeB]);
  });

  it("cannot read or change another customer's place even by id", async () => {
    const { a, b } = await twoCustomers();
    const placeB = await addPlace(b);
    const hers = eq(places.id, placeB);
    expect(await a.run((tx) => tx.select().from(places).where(hers))).toEqual([]);
    const outSeq = await storedSeq(a, "out");
    const changes: Partial<typeof places.$inferInsert>[] = [
      { retiredAt: new Date("2026-11-15T18:00:00Z") },
      { expiresAt: new Date("2026-11-15T17:00:00Z") },
      { shownAt: SHOWN_AT, shownSeq: outSeq },
    ];
    for (const change of changes) {
      expect(
        await a.run((tx) => tx.update(places).set(change).where(hers).returning({ id: places.id })),
        JSON.stringify(change),
      ).toEqual([]);
    }
    expect(await stored(placeB)).toMatchObject({
      retiredAt: null,
      shownAt: null,
      shownSeq: null,
      expiresAt: EXPIRES_AT,
    });
  });

  it("refuses to add a place for another customer", async () => {
    const { a, b } = await twoCustomers();
    const textOfB = await addAction(b);
    expect(await refusal(a.run((tx) => tx.insert(places).values(placeValues(b, textOfB))))).toMatch(
      /row-level security/,
    );
    expect(await b.run((tx) => tx.select().from(places))).toEqual([]);
  });

  it("sees no places when the run role is set and no customer is", async () => {
    const { a } = await twoCustomers();
    await addPlace(a);
    const seen = await database.db.transaction(async (tx) => {
      await tx.execute(sql`set local role tirwen_app`);
      return tx.select().from(places);
    });
    expect(seen).toEqual([]);
  });

  it("refuses a place that points at another customer's text, as her run and as the owner", async () => {
    // The plain foreign key would accept it, because its check does not go through row
    // security, and the owner is not held by row security at all.
    const { a, b } = await twoCustomers();
    const textOfB = await addAction(b);
    await asRunAndAsOwner(a, async (write, who) => {
      expect(
        await refusal(write((tx) => tx.insert(places).values(placeValues(a, textOfB)))),
        who,
      ).toMatch(/foreign key constraint "places_text_action_id_same_customer"/);
    });
    expect(await a.run((tx) => tx.select().from(places))).toEqual([]);
    // The same link with the right customer on it is taken.
    const textOfA = await addAction(a);
    await systemRun(database.db, (tx) => tx.insert(places).values(placeValues(a, textOfA)));
  });

  it("keeps one place per option number of a text", async () => {
    const { a } = await twoCustomers();
    const textActionId = await addAction(a);
    await a.run((tx) => tx.insert(places).values(placeValues(a, textActionId)));
    expect(
      await refusal(a.run((tx) => tx.insert(places).values(placeValues(a, textActionId)))),
    ).toMatch(/places_text_option/);
    await a.run((tx) =>
      tx.insert(places).values({ ...placeValues(a, textActionId), optionNumber: 2 }),
    );
  });

  it("lets a run mark a place as shown or retired, and never rewrite what the place says", async () => {
    const { a, b } = await twoCustomers();
    const placeId = await addPlace(a);
    const mine = eq(places.id, placeId);
    const salonId = await directory.connect({
      platform: "fake",
      externalRef: unique("salon"),
      name: "Halo Nails",
      phone: "+12015550142",
    });
    const rewrites: Partial<typeof places.$inferInsert>[] = [
      { name: "Another Place" },
      { address: "1 Other St, Hoboken, NJ" },
      { phone: "+12015550199" },
      { phone: null },
      { line: "1. Somewhere else entirely" },
      { optionNumber: 2 },
      { provider: "google" },
      { providerRef: "swapped" },
      { connectedBusinessId: salonId },
      { textActionId: await addAction(a) },
      { customerId: b.customerId },
      { id: randomUUID() },
      { createdAt: new Date("2020-01-01T00:00:00Z") },
    ];
    for (const change of rewrites) {
      expect(
        await refusal(a.run((tx) => tx.update(places).set(change).where(mine))),
        JSON.stringify(change),
      ).toMatch(/permission denied/);
    }
    expect(await refusal(a.run((tx) => tx.delete(places).where(mine)))).toMatch(
      /permission denied/,
    );
    expect(await refusal(a.run((tx) => tx.delete(places)))).toMatch(/permission denied/);

    // The path the code takes: shown against the stored text, later retired.
    const shownSeq = await storedSeq(a, "out");
    const expiresAt = new Date(SHOWN_AT.getTime() + 24 * 60 * 60_000);
    const retiredAt = new Date("2026-11-15T18:00:00Z");
    await a.run((tx) =>
      tx.update(places).set({ shownAt: SHOWN_AT, shownSeq, expiresAt }).where(mine),
    );
    await a.run((tx) => tx.update(places).set({ retiredAt }).where(mine));
    expect(await stored(placeId)).toMatchObject({
      shownAt: SHOWN_AT,
      shownSeq,
      expiresAt,
      retiredAt,
      name: "Halo Nails",
      address: "45 Grove St, Hoboken, NJ",
      phone: "+12015550142",
      line: LINE,
      optionNumber: 1,
      provider: "fake",
      connectedBusinessId: null,
      customerId: a.customerId,
    });
  });

  it("refuses an option number, a phone number or a half-made record of showing outside its check", async () => {
    const { a } = await twoCustomers();
    const bad: [Partial<typeof places.$inferInsert>, RegExp][] = [
      [{ optionNumber: 0 }, /places_option_number_check/],
      [{ optionNumber: -1 }, /places_option_number_check/],
      [{ phone: "2015550142" }, /places_phone_check/],
      [{ phone: "+442079460958" }, /places_phone_check/],
      [{ phone: "+1 201 555 0142" }, /places_phone_check/],
      [{ phone: "+11015550142" }, /places_phone_check/],
      [{ phone: "" }, /places_phone_check/],
      [{ phone: "12015550142" }, /places_phone_check/],
      [{ phone: "+1201555014" }, /places_phone_check/],
      [{ phone: "+120155501422" }, /places_phone_check/],
      [{ phone: "+12015550142 x5" }, /places_phone_check/],
      [{ phone: "+10015550142" }, /places_phone_check/],
      [{ phone: "(201) 555-0142" }, /places_phone_check/],
      // A place is written down before it is shown, and not retired: nothing can be
      // inserted as already shown, against a made-up place among her messages, or as
      // already retired.
      [{ shownAt: SHOWN_AT }, /written down before it is shown/],
      [{ shownSeq: 1 }, /written down before it is shown/],
      [{ shownAt: SHOWN_AT, shownSeq: 987654321 }, /written down before it is shown/],
      [{ retiredAt: SHOWN_AT }, /written down before it is shown/],
    ];
    await asRunAndAsOwner(a, async (write, who) => {
      for (const [change, said] of bad) {
        const textActionId = await addAction(a);
        expect(
          await refusal(
            write((tx) => tx.insert(places).values({ ...placeValues(a, textActionId), ...change })),
          ),
          `${who} ${JSON.stringify(change)}`,
        ).toMatch(said);
      }
    });
    // A listing with no usable number is stored with none.
    const textActionId = await addAction(a);
    await a.run((tx) => tx.insert(places).values({ ...placeValues(a, textActionId), phone: null }));
    // A shown place cannot lose half of that record by an update either.
    const placeId = await addPlace(a);
    const shownSeq = await storedSeq(a, "out");
    expect(
      await refusal(
        a.run((tx) => tx.update(places).set({ shownSeq }).where(eq(places.id, placeId))),
      ),
    ).toMatch(/places_shown_together_check/);
    expect(
      await refusal(
        a.run((tx) => tx.update(places).set({ shownAt: SHOWN_AT }).where(eq(places.id, placeId))),
      ),
    ).toMatch(/places_shown_together_check/);
  });
});

describe("the life of a place, which runs one way whoever writes", () => {
  /** A place of hers that was shown against a real text to her. */
  async function shownPlace(scope: Scope): Promise<string> {
    const placeId = await addPlace(scope);
    const shownSeq = await storedSeq(scope, "out");
    await scope.run((tx) =>
      tx.update(places).set({ shownAt: SHOWN_AT, shownSeq }).where(eq(places.id, placeId)),
    );
    return placeId;
  }

  it("keeps a retired place retired, at the time it was retired", async () => {
    const { a } = await twoCustomers();
    await asRunAndAsOwner(a, async (write, who) => {
      const placeId = await addPlace(a);
      const mine = eq(places.id, placeId);
      const retiredAt = new Date("2026-11-15T18:00:00Z");
      await write((tx) => tx.update(places).set({ retiredAt }).where(mine));
      for (const change of [
        { retiredAt: null },
        { retiredAt: new Date("2026-11-15T20:00:00Z") },
        { retiredAt: new Date("2026-11-15T17:00:00Z") },
      ]) {
        expect(
          await refusal(write((tx) => tx.update(places).set(change).where(mine))),
          `${who} ${JSON.stringify(change)}`,
        ).toMatch(/a place that was retired stays retired/);
      }
      expect((await stored(placeId)).retiredAt, who).toEqual(retiredAt);
      // Writing the same time again changes nothing, so it is let through.
      await write((tx) => tx.update(places).set({ retiredAt }).where(mine));
    });
  });

  it("keeps a shown and retired place retired too", async () => {
    const { a } = await twoCustomers();
    await asRunAndAsOwner(a, async (write, who) => {
      const placeId = await shownPlace(a);
      const mine = eq(places.id, placeId);
      const retiredAt = new Date("2026-11-15T18:00:00Z");
      await write((tx) => tx.update(places).set({ retiredAt }).where(mine));
      expect(
        await refusal(write((tx) => tx.update(places).set({ retiredAt: null }).where(mine))),
        who,
      ).toMatch(/a place that was retired stays retired/);
      expect((await stored(placeId)).retiredAt, who).toEqual(retiredAt);
    });
  });

  it("records a place as shown once, and does not let that record be rewritten or removed", async () => {
    const { a } = await twoCustomers();
    const shownSeq = await storedSeq(a, "out");
    await asRunAndAsOwner(a, async (write, who) => {
      const placeId = await shownPlace(a);
      const mine = eq(places.id, placeId);
      for (const change of [
        { shownAt: new Date("2026-11-15T19:00:00Z") },
        { shownSeq: shownSeq + 1, shownAt: SHOWN_AT },
        { shownSeq: shownSeq + 1 },
        { shownSeq: null, shownAt: null },
      ]) {
        expect(
          await refusal(write((tx) => tx.update(places).set(change).where(mine))),
          `${who} ${JSON.stringify(change)}`,
        ).toMatch(/a place is recorded as shown once/);
      }
      expect(await stored(placeId), who).toMatchObject({ shownAt: SHOWN_AT, shownSeq });
    });
  });

  it("lets a shown place run out sooner and never later", async () => {
    const { a } = await twoCustomers();
    await asRunAndAsOwner(a, async (write, who) => {
      const placeId = await shownPlace(a);
      const mine = eq(places.id, placeId);
      const before = (await stored(placeId)).expiresAt;
      for (const expiresAt of [
        new Date(before.getTime() + 1000),
        new Date("2027-01-01T00:00:00Z"),
      ]) {
        expect(
          await refusal(write((tx) => tx.update(places).set({ expiresAt }).where(mine))),
          `${who} ${expiresAt.toISOString()}`,
        ).toMatch(/a place that was shown can only run out sooner/);
      }
      expect((await stored(placeId)).expiresAt, who).toEqual(before);
      const sooner = new Date(before.getTime() - 60_000);
      await write((tx) => tx.update(places).set({ expiresAt: sooner }).where(mine));
      expect((await stored(placeId)).expiresAt, who).toEqual(sooner);
    });
  });

  it("marks a place as shown only against a text to her that was stored", async () => {
    const { a, b } = await twoCustomers();
    const fromHer = await storedSeq(a, "in");
    const toSomeoneElse = await storedSeq(b, "out");
    const fromSomeoneElse = await storedSeq(b, "in");
    await asRunAndAsOwner(a, async (write, who) => {
      const placeId = await addPlace(a);
      const mine = eq(places.id, placeId);
      for (const shownSeq of [fromHer, toSomeoneElse, fromSomeoneElse, 2_000_000_000, 0, -1]) {
        expect(
          await refusal(
            write((tx) => tx.update(places).set({ shownAt: SHOWN_AT, shownSeq }).where(mine)),
          ),
          `${who} ${shownSeq}`,
        ).toMatch(/marked as shown only against a text of hers that was stored as sent/);
      }
      expect(await stored(placeId), who).toMatchObject({ shownAt: null, shownSeq: null });
    });
  });

  it("still lets an unshown place have its expiry moved, be shown and then be retired", async () => {
    const { a } = await twoCustomers();
    const shownSeq = await storedSeq(a, "out");
    await asRunAndAsOwner(a, async (write, who) => {
      const placeId = await addPlace(a);
      const mine = eq(places.id, placeId);
      const later = new Date("2026-11-17T00:00:00Z");
      await write((tx) => tx.update(places).set({ expiresAt: later }).where(mine));
      // The moment of sending: shown and given its expiry afresh in one update.
      const expiresAt = new Date(SHOWN_AT.getTime() + 24 * 60 * 60_000);
      await write((tx) =>
        tx.update(places).set({ shownAt: SHOWN_AT, shownSeq, expiresAt }).where(mine),
      );
      const retiredAt = new Date("2026-11-15T18:00:00Z");
      await write((tx) => tx.update(places).set({ retiredAt }).where(mine));
      expect(await stored(placeId), who).toMatchObject({
        shownAt: SHOWN_AT,
        shownSeq,
        expiresAt,
        retiredAt,
      });
    });
  });

  it("lets a place be retired without ever having been shown", async () => {
    const { a } = await twoCustomers();
    const placeId = await addPlace(a);
    const retiredAt = new Date("2026-11-15T18:00:00Z");
    await a.run((tx) => tx.update(places).set({ retiredAt }).where(eq(places.id, placeId)));
    expect(await stored(placeId)).toMatchObject({ retiredAt, shownAt: null, shownSeq: null });
  });
});

describe("the phone number of a connected business", () => {
  const connect = (phone?: string) =>
    directory.connect({
      platform: "fake",
      externalRef: unique("phone"),
      name: "Halo Nails",
      ...(phone === undefined ? {} : { phone }),
    });
  const phoneOf = async (id: string) => {
    const [row] = await systemRun(database.db, (tx) =>
      tx
        .select({ phone: connectedBusinesses.phone })
        .from(connectedBusinesses)
        .where(eq(connectedBusinesses.id, id)),
    );
    return row?.phone;
  };
  const MALFORMED = [
    "2015550142",
    "+1 201 555 0142",
    "(201) 555-0142",
    "+123456",
    "+1234567890123456",
    "+0123456789",
    "+1201555014x",
    "+12015550142 ",
    "+12015550142\n",
    "tel:+12015550142",
    "",
  ];

  it("is held to one form by the table's check, whoever writes", async () => {
    for (const phone of MALFORMED) {
      expect(
        await refusal(
          systemRun(database.db, (tx) =>
            tx.insert(connectedBusinesses).values({
              platform: "fake",
              externalRef: unique("bad-phone"),
              name: "Halo Nails",
              phone,
            }),
          ),
        ),
        JSON.stringify(phone),
      ).toMatch(/connected_businesses_phone_check/);
    }
    const id = await connect("+12015550142");
    expect(
      await refusal(
        systemRun(database.db, (tx) =>
          tx
            .update(connectedBusinesses)
            .set({ phone: "2015550142" })
            .where(eq(connectedBusinesses.id, id)),
        ),
      ),
    ).toMatch(/connected_businesses_phone_check/);
    // Seven digits and fifteen are the ends of what is taken, and none at all is fine.
    for (const phone of ["+1234567", "+123456789012345", "+442079460958", null]) {
      await systemRun(database.db, (tx) =>
        tx.insert(connectedBusinesses).values({
          platform: "fake",
          externalRef: unique("good-phone"),
          name: "Halo Nails",
          phone,
        }),
      );
    }
  });

  it("is refused by Directory.connect when malformed, and nothing is stored", async () => {
    for (const phone of MALFORMED) {
      const externalRef = unique("refused");
      await expect(
        directory.connect({ platform: "fake", externalRef, name: "Halo Nails", phone }),
        JSON.stringify(phone),
      ).rejects.toThrow(/phone number must be in the form \+12015550199/);
      expect(
        await systemRun(database.db, (tx) =>
          tx
            .select()
            .from(connectedBusinesses)
            .where(eq(connectedBusinesses.externalRef, externalRef)),
        ),
        JSON.stringify(phone),
      ).toEqual([]);
    }
  });

  it("is stored by Directory.connect when good, and goes back to none when left out", async () => {
    const externalRef = unique("kept");
    const id = await directory.connect({
      platform: "fake",
      externalRef,
      name: "Halo Nails",
      phone: "+12015550142",
    });
    expect(await phoneOf(id)).toBe("+12015550142");
    // A malformed number on a second connect leaves the first in place.
    await expect(
      directory.connect({ platform: "fake", externalRef, name: "Halo Nails", phone: "2015550142" }),
    ).rejects.toThrow(/phone number/);
    expect(await phoneOf(id)).toBe("+12015550142");
    // Each connect states the whole connection.
    expect(await directory.connect({ platform: "fake", externalRef, name: "Halo Nails" })).toBe(id);
    expect(await phoneOf(id)).toBeNull();
    expect(await phoneOf(await connect())).toBeNull();
  });

  it("can be read by a run and never written by one", async () => {
    const { a } = await twoCustomers();
    const id = await connect("+12015550142");
    const mine = eq(connectedBusinesses.id, id);
    const seen = await a.run((tx) =>
      tx.select({ phone: connectedBusinesses.phone }).from(connectedBusinesses).where(mine),
    );
    expect(seen).toEqual([{ phone: "+12015550142" }]);
    expect(
      await refusal(
        a.run((tx) =>
          tx.insert(connectedBusinesses).values({
            platform: "fake",
            externalRef: unique("planted"),
            name: "Planted",
            phone: "+12015550177",
          }),
        ),
      ),
    ).toMatch(/permission denied/);
    for (const phone of ["+12015550177", null]) {
      expect(
        await refusal(a.run((tx) => tx.update(connectedBusinesses).set({ phone }).where(mine))),
        String(phone),
      ).toMatch(/permission denied/);
    }
    expect(await refusal(a.run((tx) => tx.delete(connectedBusinesses).where(mine)))).toMatch(
      /permission denied/,
    );
    expect(await phoneOf(id)).toBe("+12015550142");
  });
});

// The architecture test reads the migrations as text, and SQL can be spelled in ways a
// pattern misses. These ask a migrated database what is actually in force.
describe("the rights in force on places in a migrated database", () => {
  it("has row security switched on for places", async () => {
    const rows = await ask(sql`
      select relname::text as name, relrowsecurity as enabled
      from pg_class
      where relnamespace = 'public'::regnamespace and relname = 'places'
    `);
    expect(rows).toEqual([{ name: "places", enabled: true }]);
  });

  it("has one policy on places, which holds every command of the run role to her own rows", async () => {
    const policies = await ask(sql`
      select policyname::text as name, cmd::text as cmd, roles::text as roles,
             permissive::text as permissive, qual::text as reading, with_check::text as writing
      from pg_policies
      where schemaname = 'public' and tablename = 'places'
    `);
    expect(policies).toHaveLength(1);
    expect(policies[0]).toMatchObject({
      name: "customer_scope",
      cmd: "ALL",
      roles: "{tirwen_app}",
      permissive: "PERMISSIVE",
    });
    for (const side of [policies[0]?.reading, policies[0]?.writing]) {
      expect(String(side)).toMatch(/customer_id = app_customer_id\(\)/);
    }
  });

  it("lets the run role add and read places, and update exactly four columns of one", async () => {
    for (const right of ["SELECT", "INSERT"]) {
      expect(await runRoleMay("places", right), right).toBe(true);
    }
    for (const right of ["UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"]) {
      expect(await runRoleMay("places", right), right).toBe(false);
    }
    expect(await columnsRunRoleMay("places", "UPDATE")).toEqual([
      "expires_at",
      "retired_at",
      "shown_at",
      "shown_seq",
    ]);
  });

  it("still gives the run role nothing on the directory but the right to read it, phone included", async () => {
    expect(await runRoleMay("connected_businesses", "SELECT")).toBe(true);
    for (const right of ["INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"]) {
      expect(await runRoleMay("connected_businesses", right), right).toBe(false);
    }
    expect(await columnsRunRoleMay("connected_businesses", "UPDATE")).toEqual([]);
    expect(await columnsRunRoleMay("connected_businesses", "INSERT")).toEqual([]);
    expect(await columnsRunRoleMay("connected_businesses", "SELECT")).toContain("phone");
  });

  it("guards the life of a place with a trigger that runs with the caller's rights", async () => {
    const triggers = await ask(sql`
      select t.tgname::text as name, p.proname::text as function, p.prosecdef as definer,
             (t.tgtype & 2) <> 0 as before, (t.tgtype & 16) <> 0 as on_update, (t.tgtype & 1) <> 0 as per_row,
             t.tgenabled::text as enabled
      from pg_trigger t join pg_proc p on p.oid = t.tgfoid
      where t.tgrelid = 'public.places'::regclass and not t.tgisinternal
    `);
    expect(triggers).toEqual([
      {
        name: "places_lifecycle",
        function: "places_lifecycle",
        definer: false,
        before: true,
        on_update: true,
        per_row: true,
        enabled: "O",
      },
    ]);
  });
});
