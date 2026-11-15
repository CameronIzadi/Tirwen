// Shared by test/timers.test.ts and test/reminders.test.ts. The timer pass looks across
// customers, so each test in those files has a database of its own.

import { randomUUID } from "node:crypto";
import { asc, eq } from "drizzle-orm";
import type { Tirwen } from "../src/app.js";
import {
  type AppointmentStatus,
  actions,
  appointments,
  events,
  offers,
  timers,
  upkeepItems,
} from "../src/db/schema.js";
import { type Scope, systemRun } from "../src/db/scope.js";
import type { Harness } from "./helpers.js";
import { newPhone } from "./helpers.js";

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

/** Moves the test clock forward to an instant. */
export function advanceTo(h: Harness, when: Date | string): void {
  h.clock.advanceMinutes((new Date(when).getTime() - h.clock.now().getTime()) / MINUTE);
}

/** A customer who has texted once. No script answers "hi", so she has been sent nothing. */
export async function newCustomer(h: Harness): Promise<{ phone: string; scope: Scope }> {
  const phone = newPhone();
  await h.text(phone, "hi");
  await h.tirwen.inlineQueue?.drain();
  return { phone, scope: await h.scopeFor(phone) };
}

const salons = new WeakMap<Tirwen, Promise<string>>();
/** The one connected business these tests book at, connected once per harness. */
export function lunaSalon(h: Harness): Promise<string> {
  let id = salons.get(h.tirwen);
  if (!id) {
    id = h.tirwen.directory.connect({
      platform: "fake",
      externalRef: "luna-salon",
      name: "Luna Salon",
      alsoCalled: "Luna",
    });
    salons.set(h.tirwen, id);
  }
  return id;
}

/**
 * An appointment written straight into the database, as the owner role, with the rows a
 * real booking leaves behind it: the options text, the offer and the booking's own action.
 */
export async function addAppointment(
  h: Harness,
  scope: Scope,
  input: { startsAt: Date | string; status?: AppointmentStatus; staffName?: string },
): Promise<string> {
  const connectedBusinessId = await lunaSalon(h);
  const startsAt = new Date(input.startsAt);
  const endsAt = new Date(startsAt.getTime() + 45 * MINUTE);
  const staffName = input.staffName ?? "Dana";
  const words = {
    customerId: scope.customerId,
    connectedBusinessId,
    businessName: "Luna Salon",
    serviceId: "haircut",
    serviceName: "Haircut",
    staffId: staffName.toLowerCase(),
    staffName,
    startsAt,
    endsAt,
    timezone: "America/New_York",
    priceCents: 6500,
  };
  return systemRun(h.tirwen.db, async (tx) => {
    const action = async (kind: "message.send" | "booking.make") => {
      const [row] = await tx
        .insert(actions)
        .values({
          customerId: scope.customerId,
          kind,
          idempotencyKey: `test-${randomUUID()}`,
          payload: {},
          status: "sent",
          policyReason: "written by a test",
        })
        .returning({ id: actions.id });
      if (!row) {
        throw new Error("could not write the action");
      }
      return row.id;
    };
    const [offer] = await tx
      .insert(offers)
      .values({
        ...words,
        textActionId: await action("message.send"),
        optionNumber: 1,
        line: "written by a test",
        expiresAt: startsAt,
      })
      .returning({ id: offers.id });
    const [appointment] = await tx
      .insert(appointments)
      .values({
        ...words,
        actionId: await action("booking.make"),
        offerId: offer?.id ?? "",
        status: input.status ?? "booked",
      })
      .returning({ id: appointments.id });
    if (!appointment) {
      throw new Error("could not write the appointment");
    }
    return appointment.id;
  });
}

/** Something she does regularly, written in her own scope as set_upkeep would. */
export async function addUpkeep(
  scope: Scope,
  input: { label: string; nextDueAt: Date | null; cadenceDays?: number },
): Promise<string> {
  const [row] = await scope.run((tx) =>
    tx
      .insert(upkeepItems)
      .values({
        customerId: scope.customerId,
        label: input.label,
        cadenceDays: input.cadenceDays ?? 30,
        nextDueAt: input.nextDueAt,
      })
      .returning({ id: upkeepItems.id }),
  );
  if (!row) {
    throw new Error("could not write the upkeep item");
  }
  return row.id;
}

/** Every timer in the database, oldest due first. */
export const allTimers = (h: Harness) =>
  systemRun(h.tirwen.db, (tx) =>
    tx.select().from(timers).orderBy(asc(timers.dueAt), asc(timers.createdAt)),
  );

/** Every timer.fired event in the database. */
export const timerEvents = (h: Harness) =>
  systemRun(h.tirwen.db, (tx) => tx.select().from(events).where(eq(events.type, "timer.fired")));

/** The words of the nudge for an upkeep item. */
export const nudge = (label: string) =>
  `It is about time for your next ${label}. Want me to look for a time? Tell me when suits you.`;
