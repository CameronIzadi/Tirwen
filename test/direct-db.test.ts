// What the database itself holds to for direct booking: the shared directory that runs may
// only read, and the offers and appointments that belong to one customer each.

import { randomUUID } from "node:crypto";
import { eq, type SQL, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Directory } from "../src/booking/directory.js";
import { ManualClock } from "../src/core/clock.js";
import type { Database, Tx } from "../src/db/client.js";
import {
  type ActionKind,
  type AppointmentStatus,
  actions,
  appointments,
  connectedBusinesses,
  customers,
  messages,
  offers,
} from "../src/db/schema.js";
import { customerScope, type Scope, systemRun } from "../src/db/scope.js";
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

/** Two customers, each set up by her own text, and one business both can be offered. */
async function twoCustomers() {
  const h = harness(database, { script: replyOnce("Hello.") });
  const [phoneA, phoneB] = [newPhone(), newPhone()];
  await h.text(phoneA, "hi");
  await h.text(phoneB, "hi");
  const salonId = await directory.connect({
    platform: "fake",
    externalRef: unique("salon"),
    name: "Luna Salon",
    alsoCalled: "Luna",
  });
  return { a: await h.scopeFor(phoneA), b: await h.scopeFor(phoneB), salonId };
}

/** An action of hers, as the options text or the booking itself would be recorded. */
async function addAction(scope: Scope, kind: ActionKind = "message.send"): Promise<string> {
  const [row] = await scope.run((tx) =>
    tx
      .insert(actions)
      .values({
        customerId: scope.customerId,
        kind,
        idempotencyKey: unique("key"),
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

function offerValues(scope: Scope, salonId: string, textActionId: string) {
  return {
    customerId: scope.customerId,
    connectedBusinessId: salonId,
    textActionId,
    optionNumber: 1,
    businessName: "Luna Salon",
    businessAlsoCalled: "Luna",
    serviceId: "haircut",
    serviceName: "Haircut",
    staffId: "dana",
    staffName: "Dana",
    startsAt: new Date("2026-11-14T16:00:00Z"),
    endsAt: new Date("2026-11-14T16:45:00Z"),
    timezone: "America/New_York",
    priceCents: 6500,
    line: "1. Luna Salon, Haircut with Dana, Sat 11:00 AM, $65",
    expiresAt: new Date("2026-11-14T15:00:00Z"),
  };
}

async function addOffer(scope: Scope, salonId: string): Promise<string> {
  const textActionId = await addAction(scope);
  const [row] = await scope.run((tx) =>
    tx
      .insert(offers)
      .values(offerValues(scope, salonId, textActionId))
      .returning({ id: offers.id }),
  );
  if (!row) {
    throw new Error("could not add the offer");
  }
  return row.id;
}

function appointmentValues(scope: Scope, salonId: string, actionId: string, offerId: string) {
  return {
    customerId: scope.customerId,
    actionId,
    offerId,
    connectedBusinessId: salonId,
    businessName: "Luna Salon",
    serviceId: "haircut",
    serviceName: "Haircut",
    staffId: "dana",
    staffName: "Dana",
    startsAt: new Date("2026-11-14T16:00:00Z"),
    endsAt: new Date("2026-11-14T16:45:00Z"),
    timezone: "America/New_York",
    priceCents: 6500,
  };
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

type Work = (tx: Tx) => Promise<unknown>;

/**
 * Runs the same check twice: as her run would, and as the table owner. The life of an
 * offer is guarded by a trigger, which must hold whoever writes.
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
  // The in-process database hands back an object with the rows in it. The driver for a
  // real server hands back the rows themselves.
  return Array.isArray(result)
    ? (result as Record<string, unknown>[])
    : (result as { rows: Record<string, unknown>[] }).rows;
}

/** Whether the run role holds a right on a table, as the database itself answers. */
async function runRoleMay(table: string, right: string): Promise<boolean> {
  const [row] = await ask(
    sql`select has_table_privilege('metis_app', ${`public.${table}`}, ${right}) as held`,
  );
  return row?.held === true;
}

/** The columns of a table the run role may update, whether by a table grant or a column grant. */
async function updatableByRunRole(table: string): Promise<string[]> {
  const rows = await ask(sql`
    select column_name::text as name,
           has_column_privilege('metis_app', ${`public.${table}`}, column_name::text, 'UPDATE') as held
    from information_schema.columns
    where table_schema = 'public' and table_name = ${table}
  `);
  expect(rows.length, table).toBeGreaterThan(5);
  return rows
    .filter((row) => row.held === true)
    .map((row) => String(row.name))
    .sort();
}

async function policiesOn(table: string): Promise<Record<string, unknown>[]> {
  return ask(sql`
    select policyname::text as name, cmd::text as cmd, roles::text as roles, permissive::text as permissive
    from pg_policies
    where schemaname = 'public' and tablename = ${table}
  `);
}

async function addAppointment(scope: Scope, salonId: string, offerId: string): Promise<string> {
  const actionId = await addAction(scope, "booking.make");
  const [row] = await scope.run((tx) =>
    tx
      .insert(appointments)
      .values(appointmentValues(scope, salonId, actionId, offerId))
      .returning({ id: appointments.id }),
  );
  if (!row) {
    throw new Error("could not add the appointment");
  }
  return row.id;
}

describe("the directory of connected businesses, shared and read-only for runs", () => {
  it("lets a run read the directory of connected businesses", async () => {
    const { a, salonId } = await twoCustomers();
    const seen = await a.run((tx) =>
      tx.select().from(connectedBusinesses).where(eq(connectedBusinesses.id, salonId)),
    );
    expect(seen.map((row) => row.name)).toEqual(["Luna Salon"]);
  });

  it("refuses a run that tries to add, change or remove a connected business", async () => {
    const { a, salonId } = await twoCustomers();
    const mine = eq(connectedBusinesses.id, salonId);
    expect(
      await refusal(
        a.run((tx) =>
          tx
            .insert(connectedBusinesses)
            .values({ platform: "fake", externalRef: unique("planted"), name: "Planted" }),
        ),
      ),
    ).toMatch(/permission denied/);
    expect(
      await refusal(
        a.run((tx) => tx.update(connectedBusinesses).set({ name: "Renamed" }).where(mine)),
      ),
    ).toMatch(/permission denied/);
    expect(
      await refusal(
        a.run((tx) =>
          tx.update(connectedBusinesses).set({ disconnectedAt: new Date() }).where(mine),
        ),
      ),
    ).toMatch(/permission denied/);
    expect(
      await refusal(
        a.run((tx) =>
          tx.update(connectedBusinesses).set({ sealedCredentials: "swapped" }).where(mine),
        ),
      ),
    ).toMatch(/permission denied/);
    expect(await refusal(a.run((tx) => tx.delete(connectedBusinesses).where(mine)))).toMatch(
      /permission denied/,
    );
    const [kept] = await systemRun(database.db, (tx) =>
      tx.select().from(connectedBusinesses).where(mine),
    );
    expect(kept).toMatchObject({ name: "Luna Salon", disconnectedAt: null });
  });

  it("shows the same directory from two customers' scopes", async () => {
    const { a, b } = await twoCustomers();
    const byId = (rows: { id: string }[]) => [...rows].sort((x, y) => x.id.localeCompare(y.id));
    const seenByA = byId(await a.run((tx) => tx.select().from(connectedBusinesses)));
    const seenByB = byId(await b.run((tx) => tx.select().from(connectedBusinesses)));
    const all = byId(await systemRun(database.db, (tx) => tx.select().from(connectedBusinesses)));
    expect(seenByA.length).toBeGreaterThan(0);
    expect(seenByA).toEqual(seenByB);
    expect(seenByA).toEqual(all);
  });
});

describe("offers and appointments, one customer's each", () => {
  it("shows a scope only its own offers and appointments, with no WHERE clause", async () => {
    const { a, b, salonId } = await twoCustomers();
    const offerA = await addOffer(a, salonId);
    const offerB = await addOffer(b, salonId);
    const appointmentA = await addAppointment(a, salonId, offerA);
    const appointmentB = await addAppointment(b, salonId, offerB);
    expect((await a.run((tx) => tx.select().from(offers))).map((row) => row.id)).toEqual([offerA]);
    expect((await b.run((tx) => tx.select().from(offers))).map((row) => row.id)).toEqual([offerB]);
    expect((await a.run((tx) => tx.select().from(appointments))).map((row) => row.id)).toEqual([
      appointmentA,
    ]);
    expect((await b.run((tx) => tx.select().from(appointments))).map((row) => row.id)).toEqual([
      appointmentB,
    ]);
  });

  it("cannot read or change another customer's offer or appointment even by id", async () => {
    const { a, b, salonId } = await twoCustomers();
    const offerB = await addOffer(b, salonId);
    const appointmentB = await addAppointment(b, salonId, offerB);
    expect(await a.run((tx) => tx.select().from(offers).where(eq(offers.id, offerB)))).toEqual([]);
    expect(
      await a.run((tx) => tx.select().from(appointments).where(eq(appointments.id, appointmentB))),
    ).toEqual([]);
    expect(
      await a.run((tx) =>
        tx
          .update(offers)
          .set({ retiredAt: new Date() })
          .where(eq(offers.id, offerB))
          .returning({ id: offers.id }),
      ),
    ).toEqual([]);
    expect(
      await a.run((tx) =>
        tx
          .update(appointments)
          .set({ status: "booked" })
          .where(eq(appointments.id, appointmentB))
          .returning({ id: appointments.id }),
      ),
    ).toEqual([]);
    const [offer] = await b.run((tx) => tx.select().from(offers));
    const [appointment] = await b.run((tx) => tx.select().from(appointments));
    expect(offer?.retiredAt).toBeNull();
    expect(appointment?.status).toBe("requested");
  });

  it("refuses to add an offer or an appointment for another customer", async () => {
    const { a, b, salonId } = await twoCustomers();
    const textOfB = await addAction(b);
    expect(
      await refusal(a.run((tx) => tx.insert(offers).values(offerValues(b, salonId, textOfB)))),
    ).toMatch(/row-level security/);
    const offerB = await addOffer(b, salonId);
    const bookingOfB = await addAction(b, "booking.make");
    expect(
      await refusal(
        a.run((tx) =>
          tx.insert(appointments).values(appointmentValues(b, salonId, bookingOfB, offerB)),
        ),
      ),
    ).toMatch(/row-level security/);
    expect(await b.run((tx) => tx.select().from(appointments))).toEqual([]);
  });

  it("refuses a row that links to another customer's action or offer, even with the right customer id on it", async () => {
    // A plain foreign key would accept each of these, because its check does not go
    // through row security.
    const { a, b, salonId } = await twoCustomers();
    const textOfB = await addAction(b);
    const bookingOfB = await addAction(b, "booking.make");
    const offerB = await addOffer(b, salonId);
    const offerA = await addOffer(a, salonId);
    const bookingOfA = await addAction(a, "booking.make");

    expect(
      await refusal(a.run((tx) => tx.insert(offers).values(offerValues(a, salonId, textOfB)))),
    ).toMatch(/foreign key constraint "offers_text_action_id_same_customer"/);
    expect(
      await refusal(
        a.run((tx) =>
          tx.insert(appointments).values(appointmentValues(a, salonId, bookingOfB, offerA)),
        ),
      ),
    ).toMatch(/foreign key constraint "appointments_action_id_same_customer"/);
    expect(
      await refusal(
        a.run((tx) =>
          tx.insert(appointments).values(appointmentValues(a, salonId, bookingOfA, offerB)),
        ),
      ),
    ).toMatch(/foreign key constraint "appointments_offer_id_same_customer"/);
    expect(await a.run((tx) => tx.select().from(appointments))).toEqual([]);
    expect((await a.run((tx) => tx.select().from(offers))).map((row) => row.id)).toEqual([offerA]);
  });

  it("lets a run mark an offer as shown or retired, and never rewrite what the offer says", async () => {
    const { a, b, salonId } = await twoCustomers();
    const offerId = await addOffer(a, salonId);
    const mine = eq(offers.id, offerId);
    const otherSalon = await directory.connect({
      platform: "fake",
      externalRef: unique("other"),
      name: "Studio Nine",
    });
    const rewrites: Partial<typeof offers.$inferInsert>[] = [
      { startsAt: new Date("2026-11-15T16:00:00Z") },
      { endsAt: new Date("2026-11-15T18:00:00Z") },
      { priceCents: 1 },
      { depositCents: 0 },
      { cancellationFeeCents: 0 },
      { line: "1. Somewhere else entirely" },
      { staffName: "Mallory" },
      { staffId: "mallory" },
      { serviceName: "Colour" },
      { serviceId: "colour" },
      { businessName: "Another Place" },
      { businessAlsoCalled: "Another" },
      { optionNumber: 2 },
      { timezone: "UTC" },
      { connectedBusinessId: otherSalon },
      { textActionId: await addAction(a) },
      { customerId: b.customerId },
    ];
    for (const change of rewrites) {
      expect(
        await refusal(a.run((tx) => tx.update(offers).set(change).where(mine))),
        JSON.stringify(change),
      ).toMatch(/permission denied/);
    }
    expect(await refusal(a.run((tx) => tx.delete(offers).where(mine)))).toMatch(
      /permission denied/,
    );

    // The path the code takes: when the options text is recorded as sent, the offer is
    // marked as shown against that stored text and its expiry is set afresh, here to the
    // latest it may be, the slot's own start. Later it is retired.
    const shownAt = new Date("2026-11-13T15:00:05Z");
    const retiredAt = new Date("2026-11-13T16:00:00Z");
    const expiresAt = new Date("2026-11-14T16:00:00Z");
    const shownSeq = await storedSeq(a, "out");
    await a.run((tx) => tx.update(offers).set({ shownAt, shownSeq, expiresAt }).where(mine));
    await a.run((tx) => tx.update(offers).set({ retiredAt }).where(mine));
    const [kept] = await a.run((tx) => tx.select().from(offers).where(mine));
    expect(kept).toMatchObject({
      shownAt,
      shownSeq,
      expiresAt,
      retiredAt,
      staffName: "Dana",
      priceCents: 6500,
      line: "1. Luna Salon, Haircut with Dana, Sat 11:00 AM, $65",
      connectedBusinessId: salonId,
      customerId: a.customerId,
    });
    expect(kept?.startsAt).toEqual(new Date("2026-11-14T16:00:00Z"));
  });

  it("lets a run move an appointment along, and never rewrite it", async () => {
    const { a, b, salonId } = await twoCustomers();
    const offerId = await addOffer(a, salonId);
    const otherOffer = await addOffer(a, salonId);
    const appointmentId = await addAppointment(a, salonId, offerId);
    const mine = eq(appointments.id, appointmentId);
    const otherSalon = await directory.connect({
      platform: "fake",
      externalRef: unique("other"),
      name: "Studio Nine",
    });
    const rewrites: Partial<typeof appointments.$inferInsert>[] = [
      { startsAt: new Date("2026-11-15T16:00:00Z") },
      { endsAt: new Date("2026-11-15T18:00:00Z") },
      { businessName: "Another Place" },
      { serviceName: "Colour" },
      { serviceId: "colour" },
      { staffName: "Mallory" },
      { staffId: "mallory" },
      { priceCents: 1 },
      { cancellationFeeCents: 0 },
      { timezone: "UTC" },
      { offerId: otherOffer },
      { actionId: await addAction(a, "booking.make") },
      { connectedBusinessId: otherSalon },
      { id: randomUUID() },
      { createdAt: new Date("2020-01-01T00:00:00Z") },
      { customerId: b.customerId },
    ];
    for (const change of rewrites) {
      expect(
        await refusal(a.run((tx) => tx.update(appointments).set(change).where(mine))),
        JSON.stringify(change),
      ).toMatch(/permission denied/);
    }
    expect(await refusal(a.run((tx) => tx.delete(appointments).where(mine)))).toMatch(
      /permission denied/,
    );

    await a.run((tx) =>
      tx.update(appointments).set({ status: "booked", providerRef: "appt_1" }).where(mine),
    );
    const [kept] = await a.run((tx) => tx.select().from(appointments).where(mine));
    expect(kept).toMatchObject({
      status: "booked",
      providerRef: "appt_1",
      businessName: "Luna Salon",
      offerId,
      customerId: a.customerId,
    });
    expect(kept?.startsAt).toEqual(new Date("2026-11-14T16:00:00Z"));
  });

  it("keeps one appointment per booking action and one offer per option number of a text", async () => {
    const { a, salonId } = await twoCustomers();
    const textActionId = await addAction(a);
    await a.run((tx) => tx.insert(offers).values(offerValues(a, salonId, textActionId)));
    expect(
      await refusal(a.run((tx) => tx.insert(offers).values(offerValues(a, salonId, textActionId)))),
    ).toMatch(/offers_text_option/);
    const [offer] = await a.run((tx) => tx.select().from(offers));
    const actionId = await addAction(a, "booking.make");
    const values = appointmentValues(a, salonId, actionId, offer?.id ?? "");
    await a.run((tx) => tx.insert(appointments).values(values));
    expect(await refusal(a.run((tx) => tx.insert(appointments).values(values)))).toMatch(
      /appointments_action/,
    );
  });

  it("refuses an appointment status, an option number, a deposit or a fee outside its check", async () => {
    const { a, salonId } = await twoCustomers();
    const offerId = await addOffer(a, salonId);
    const badOffers: [Partial<typeof offers.$inferInsert>, RegExp][] = [
      [{ optionNumber: 0 }, /offers_option_number_check/],
      [{ optionNumber: -1 }, /offers_option_number_check/],
      [{ depositCents: -1 }, /offers_deposit_cents_check/],
      [{ cancellationFeeCents: -1 }, /offers_cancellation_fee_cents_check/],
      [{ priceCents: -1 }, /offers_price_cents_check/],
      [{ endsAt: new Date("2026-11-14T16:00:00Z") }, /offers_ends_after_start_check/],
      [{ endsAt: new Date("2026-11-14T15:59:00Z") }, /offers_ends_after_start_check/],
      // An offer cannot still be live after the time it offers has begun.
      [{ expiresAt: new Date("2026-11-14T16:00:01Z") }, /offers_expires_by_start_check/],
      // "Shown" is a time and a place in her messages, both or neither.
      [{ shownAt: new Date("2026-11-13T15:00:00Z") }, /offers_shown_together_check/],
      [{ shownSeq: 1 }, /offers_shown_together_check/],
    ];
    for (const [change, said] of badOffers) {
      const textActionId = await addAction(a);
      expect(
        await refusal(
          a.run((tx) =>
            tx.insert(offers).values({ ...offerValues(a, salonId, textActionId), ...change }),
          ),
        ),
        JSON.stringify(change),
      ).toMatch(said);
    }
    const badAppointments: [Partial<typeof appointments.$inferInsert>, RegExp][] = [
      [{ status: "confirmed" as AppointmentStatus }, /appointments_status_check/],
      [{ cancellationFeeCents: -1 }, /appointments_cancellation_fee_cents_check/],
      [{ priceCents: -1 }, /appointments_price_cents_check/],
      [{ endsAt: new Date("2026-11-14T16:00:00Z") }, /appointments_ends_after_start_check/],
      [{ endsAt: new Date("2026-11-14T15:00:00Z") }, /appointments_ends_after_start_check/],
    ];
    // No price at all is allowed: some businesses do not publish one.
    const unpriced = await addAction(a);
    await a.run((tx) =>
      tx
        .insert(offers)
        .values({ ...offerValues(a, salonId, unpriced), priceCents: null, optionNumber: 2 }),
    );
    for (const [change, said] of badAppointments) {
      const actionId = await addAction(a, "booking.make");
      expect(
        await refusal(
          a.run((tx) =>
            tx
              .insert(appointments)
              .values({ ...appointmentValues(a, salonId, actionId, offerId), ...change }),
          ),
        ),
        JSON.stringify(change),
      ).toMatch(said);
    }
    const appointmentId = await addAppointment(a, salonId, offerId);
    expect(
      await refusal(
        a.run((tx) =>
          tx
            .update(appointments)
            .set({ status: "confirmed" as AppointmentStatus })
            .where(eq(appointments.id, appointmentId)),
        ),
      ),
    ).toMatch(/appointments_status_check/);
    for (const status of ["requested", "booked", "failed", "unknown"] as const) {
      await a.run((tx) =>
        tx.update(appointments).set({ status }).where(eq(appointments.id, appointmentId)),
      );
    }
  });

  it("keeps one confirmed booking per person and time at a business", async () => {
    const { a, b, salonId } = await twoCustomers();
    const offerId = await addOffer(a, salonId);
    const first = await addAppointment(a, salonId, offerId);
    const second = await addAppointment(a, salonId, offerId);
    const book = (id: string) =>
      a.run((tx) =>
        tx.update(appointments).set({ status: "booked" }).where(eq(appointments.id, id)),
      );
    await book(first);
    expect(await refusal(book(second))).toMatch(/appointments_one_booking_per_slot/);
    // A second row may also not arrive already booked.
    const actionId = await addAction(a, "booking.make");
    expect(
      await refusal(
        a.run((tx) =>
          tx.insert(appointments).values({
            ...appointmentValues(a, salonId, actionId, offerId),
            status: "booked",
          }),
        ),
      ),
    ).toMatch(/appointments_one_booking_per_slot/);
    // Attempts that failed or could not be confirmed do not count against the slot.
    await a.run((tx) =>
      tx.update(appointments).set({ status: "failed" }).where(eq(appointments.id, second)),
    );
    // Another person, another time and another customer are other bookings.
    for (const change of [
      { staffId: "priya" },
      {
        startsAt: new Date("2026-11-14T19:30:00Z"),
        endsAt: new Date("2026-11-14T20:15:00Z"),
      },
    ]) {
      const other = await addAction(a, "booking.make");
      await a.run((tx) =>
        tx.insert(appointments).values({
          ...appointmentValues(a, salonId, other, offerId),
          ...change,
          status: "booked",
        }),
      );
    }
    const offerB = await addOffer(b, salonId);
    const hers = await addAppointment(b, salonId, offerB);
    await b.run((tx) =>
      tx.update(appointments).set({ status: "booked" }).where(eq(appointments.id, hers)),
    );
  });

  it('records an action of kind "booking.make" and still no unknown kind', async () => {
    const { a } = await twoCustomers();
    const actionId = await addAction(a, "booking.make");
    const [kept] = await a.run((tx) => tx.select().from(actions).where(eq(actions.id, actionId)));
    expect(kept?.kind).toBe("booking.make");
    expect(await refusal(addAction(a, "booking.cancel" as ActionKind))).toMatch(
      /actions_kind_check/,
    );
    for (const kind of ["message.send", "call.place", "payment.make"] as const) {
      await addAction(a, kind);
    }
  });

  it("sees no offers and no appointments when the run role is set and no customer is", async () => {
    const { a, salonId } = await twoCustomers();
    const offerId = await addOffer(a, salonId);
    await addAppointment(a, salonId, offerId);
    const seen = await database.db.transaction(async (tx) => {
      await tx.execute(sql`set local role metis_app`);
      return {
        offers: await tx.select().from(offers),
        appointments: await tx.select().from(appointments),
        directory: await tx.select().from(connectedBusinesses),
      };
    });
    expect(seen.offers).toEqual([]);
    expect(seen.appointments).toEqual([]);
    // The directory is not hers or anyone's, so it is still there to read.
    expect(seen.directory.length).toBeGreaterThan(0);
  });
});

describe("the life of an offer, which runs one way whoever writes", () => {
  const LATEST = new Date("2026-11-14T16:00:00Z");
  const SHOWN_AT = new Date("2026-11-13T15:00:05Z");

  /** An offer of hers that was shown against a real text to her, with an early expiry. */
  async function shownOffer(scope: Scope, salonId: string): Promise<string> {
    const offerId = await addOffer(scope, salonId);
    const shownSeq = await storedSeq(scope, "out");
    await scope.run((tx) =>
      tx.update(offers).set({ shownAt: SHOWN_AT, shownSeq }).where(eq(offers.id, offerId)),
    );
    return offerId;
  }

  async function stored(offerId: string) {
    const [row] = await systemRun(database.db, (tx) =>
      tx.select().from(offers).where(eq(offers.id, offerId)),
    );
    if (!row) {
      throw new Error("no such offer");
    }
    return row;
  }

  it("keeps a retired offer retired, at the time it was retired", async () => {
    const { a, salonId } = await twoCustomers();
    await asRunAndAsOwner(a, async (write, who) => {
      const offerId = await addOffer(a, salonId);
      const mine = eq(offers.id, offerId);
      const retiredAt = new Date("2026-11-13T16:00:00Z");
      await write((tx) => tx.update(offers).set({ retiredAt }).where(mine));
      for (const change of [{ retiredAt: null }, { retiredAt: new Date("2026-11-13T18:00:00Z") }]) {
        expect(
          await refusal(write((tx) => tx.update(offers).set(change).where(mine))),
          `${who} ${JSON.stringify(change)}`,
        ).toMatch(/an offer that was retired stays retired/);
      }
      expect((await stored(offerId)).retiredAt, who).toEqual(retiredAt);
      // Writing the same time again changes nothing, so it is let through.
      await write((tx) => tx.update(offers).set({ retiredAt }).where(mine));
    });
  });

  it("records an offer as shown once, and does not let that record be rewritten or removed", async () => {
    const { a, salonId } = await twoCustomers();
    const shownSeq = await storedSeq(a, "out");
    await asRunAndAsOwner(a, async (write, who) => {
      const offerId = await shownOffer(a, salonId);
      const mine = eq(offers.id, offerId);
      for (const change of [
        { shownAt: new Date("2026-11-13T19:00:00Z") },
        { shownSeq: shownSeq + 1, shownAt: SHOWN_AT },
        { shownSeq: null, shownAt: null },
      ]) {
        expect(
          await refusal(write((tx) => tx.update(offers).set(change).where(mine))),
          `${who} ${JSON.stringify(change)}`,
        ).toMatch(/an offer is recorded as shown once/);
      }
      expect(await stored(offerId), who).toMatchObject({ shownAt: SHOWN_AT, shownSeq });
    });
  });

  it("lets a shown offer run out sooner and never later", async () => {
    const { a, salonId } = await twoCustomers();
    await asRunAndAsOwner(a, async (write, who) => {
      const offerId = await shownOffer(a, salonId);
      const mine = eq(offers.id, offerId);
      const before = (await stored(offerId)).expiresAt;
      for (const expiresAt of [new Date(before.getTime() + 1000), LATEST]) {
        expect(
          await refusal(write((tx) => tx.update(offers).set({ expiresAt }).where(mine))),
          `${who} ${expiresAt.toISOString()}`,
        ).toMatch(/an offer that was shown can only run out sooner/);
      }
      expect((await stored(offerId)).expiresAt, who).toEqual(before);
      const sooner = new Date(before.getTime() - 60_000);
      await write((tx) => tx.update(offers).set({ expiresAt: sooner }).where(mine));
      expect((await stored(offerId)).expiresAt, who).toEqual(sooner);
    });
  });

  it("marks an offer as shown only against a text to her that was stored", async () => {
    const { a, b, salonId } = await twoCustomers();
    const fromHer = await storedSeq(a, "in");
    const toSomeoneElse = await storedSeq(b, "out");
    await asRunAndAsOwner(a, async (write, who) => {
      const offerId = await addOffer(a, salonId);
      const mine = eq(offers.id, offerId);
      for (const shownSeq of [fromHer, toSomeoneElse, 2_000_000_000, 0, -1]) {
        expect(
          await refusal(
            write((tx) => tx.update(offers).set({ shownAt: SHOWN_AT, shownSeq }).where(mine)),
          ),
          `${who} ${shownSeq}`,
        ).toMatch(/marked as shown only against a text of hers that was stored as sent/);
      }
      expect(await stored(offerId), who).toMatchObject({ shownAt: null, shownSeq: null });
    });
  });

  it("still lets an unshown offer have its expiry set later, be shown and then be retired", async () => {
    const { a, salonId } = await twoCustomers();
    const shownSeq = await storedSeq(a, "out");
    await asRunAndAsOwner(a, async (write, who) => {
      const offerId = await addOffer(a, salonId);
      const mine = eq(offers.id, offerId);
      // Before it is shown its expiry may move either way, as long as it ends by the start.
      await write((tx) =>
        tx
          .update(offers)
          .set({ expiresAt: new Date("2026-11-14T15:30:00Z") })
          .where(mine),
      );
      expect(
        await refusal(
          write((tx) =>
            tx
              .update(offers)
              .set({ expiresAt: new Date(LATEST.getTime() + 1) })
              .where(mine),
          ),
        ),
        who,
      ).toMatch(/offers_expires_by_start_check/);
      // The moment of sending: shown and given its expiry afresh in one update.
      await write((tx) =>
        tx.update(offers).set({ shownAt: SHOWN_AT, shownSeq, expiresAt: LATEST }).where(mine),
      );
      const retiredAt = new Date("2026-11-13T16:00:00Z");
      await write((tx) => tx.update(offers).set({ retiredAt }).where(mine));
      expect(await stored(offerId), who).toMatchObject({
        shownAt: SHOWN_AT,
        shownSeq,
        expiresAt: LATEST,
        retiredAt,
      });
    });
  });

  it("lets an offer be retired without ever having been shown", async () => {
    const { a, salonId } = await twoCustomers();
    const offerId = await addOffer(a, salonId);
    const retiredAt = new Date("2026-11-13T16:00:00Z");
    await a.run((tx) => tx.update(offers).set({ retiredAt }).where(eq(offers.id, offerId)));
    expect(await stored(offerId)).toMatchObject({ retiredAt, shownAt: null, shownSeq: null });
  });
});

// The architecture test reads the migrations as text, and SQL can be spelled in ways a
// pattern misses. These ask a migrated database what is actually in force.
describe("the rights in force in a migrated database", () => {
  const WRITES = ["INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"];

  it("has row security switched on for the three booking tables", async () => {
    const rows = await ask(sql`
      select relname::text as name, relrowsecurity as enabled
      from pg_class
      where relnamespace = 'public'::regnamespace
        and relname in ('connected_businesses', 'offers', 'appointments')
      order by relname
    `);
    expect(rows).toEqual([
      { name: "appointments", enabled: true },
      { name: "connected_businesses", enabled: true },
      { name: "offers", enabled: true },
    ]);
  });

  it("gives the run role nothing on the directory but the right to read it", async () => {
    expect(await runRoleMay("connected_businesses", "SELECT")).toBe(true);
    for (const right of WRITES) {
      expect(await runRoleMay("connected_businesses", right), right).toBe(false);
    }
    expect(await updatableByRunRole("connected_businesses")).toEqual([]);
    const insertable = await ask(sql`
      select column_name::text as name
      from information_schema.columns
      where table_schema = 'public' and table_name = 'connected_businesses'
        and has_column_privilege('metis_app', 'public.connected_businesses', column_name::text, 'INSERT')
    `);
    expect(insertable).toEqual([]);
    expect(await policiesOn("connected_businesses")).toEqual([
      { name: "shared_read", cmd: "SELECT", roles: "{metis_app}", permissive: "PERMISSIVE" },
    ]);
  });

  it("lets the run role add and read offers, and update exactly four columns of one", async () => {
    for (const right of ["SELECT", "INSERT"]) {
      expect(await runRoleMay("offers", right), right).toBe(true);
    }
    for (const right of ["UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"]) {
      expect(await runRoleMay("offers", right), right).toBe(false);
    }
    expect(await updatableByRunRole("offers")).toEqual([
      "expires_at",
      "retired_at",
      "shown_at",
      "shown_seq",
    ]);
    expect(await policiesOn("offers")).toEqual([
      { name: "customer_scope", cmd: "ALL", roles: "{metis_app}", permissive: "PERMISSIVE" },
    ]);
  });

  it("lets the run role add and read appointments, and update exactly two columns of one", async () => {
    for (const right of ["SELECT", "INSERT"]) {
      expect(await runRoleMay("appointments", right), right).toBe(true);
    }
    for (const right of ["UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"]) {
      expect(await runRoleMay("appointments", right), right).toBe(false);
    }
    expect(await updatableByRunRole("appointments")).toEqual(["provider_ref", "status"]);
    expect(await policiesOn("appointments")).toEqual([
      { name: "customer_scope", cmd: "ALL", roles: "{metis_app}", permissive: "PERMISSIVE" },
    ]);
  });

  it("guards the life of an offer with a trigger that runs with the caller's rights", async () => {
    const triggers = await ask(sql`
      select t.tgname::text as name, p.proname::text as function, p.prosecdef as definer,
             (t.tgtype & 2) <> 0 as before, (t.tgtype & 16) <> 0 as on_update, (t.tgtype & 1) <> 0 as per_row,
             t.tgenabled::text as enabled
      from pg_trigger t join pg_proc p on p.oid = t.tgfoid
      where t.tgrelid = 'public.offers'::regclass and not t.tgisinternal
    `);
    expect(triggers).toEqual([
      {
        name: "offers_lifecycle",
        function: "offers_lifecycle",
        definer: false,
        before: true,
        on_update: true,
        per_row: true,
        enabled: "O",
      },
    ]);
  });
});

describe("a text reported as not delivered", () => {
  it("can be marked so by the owner and never by a run", async () => {
    const database = await freshDatabase();
    try {
      const [customer] = await systemRun(database.db, (tx) =>
        tx.insert(customers).values({}).returning({ id: customers.id }),
      );
      const scope = customerScope(database.db, customer?.id ?? "");
      const [text] = await scope.run((tx) =>
        tx
          .insert(actions)
          .values({
            customerId: scope.customerId,
            kind: "message.send",
            idempotencyKey: "undelivered-test",
            payload: { body: "hello" },
            status: "sent",
            policyReason: "a text, for the test",
          })
          .returning({ id: actions.id }),
      );
      const said = await refusal(
        scope.run((tx) =>
          tx
            .update(actions)
            .set({ undeliveredAt: new Date() })
            .where(eq(actions.id, text?.id ?? "")),
        ),
      );
      expect(said).toContain("permission denied");
      const [marked] = await systemRun(database.db, (tx) =>
        tx
          .update(actions)
          .set({ undeliveredAt: new Date() })
          .where(eq(actions.id, text?.id ?? ""))
          .returning({ status: actions.status, undeliveredAt: actions.undeliveredAt }),
      );
      expect(marked?.status).toBe("sent");
      expect(marked?.undeliveredAt).not.toBeNull();
    } finally {
      await database.close();
    }
  });
});
