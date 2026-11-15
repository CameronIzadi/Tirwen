// What code reads from the database before a direct booking is cancelled or moved: the
// appointment as stored, the cancellations already recorded for it, and her whole list as
// the reader of her words needs it. Everything here runs inside her scope, so row security
// keeps it to her own rows.

import { and, eq, inArray, sql } from "drizzle-orm";
import type { AppointmentCopy } from "../actions/payloads.js";
import type { AppointmentFacts, EarlierCancel } from "../agent/policy.js";
import type { Tx } from "../db/client.js";
import { actions, appointments, offers } from "../db/schema.js";
import type { CancellableBooking } from "./her-words.js";
import { loadHerList, MAX_ROWS } from "./list.js";

export type AppointmentRow = typeof appointments.$inferSelect;
type ActionRow = typeof actions.$inferSelect;

/** One of her appointments, or nothing: an id from anywhere else finds no row. */
export async function loadAppointment(
  tx: Tx,
  appointmentId: string,
): Promise<AppointmentRow | undefined> {
  const [row] = await tx
    .select()
    .from(appointments)
    .where(eq(appointments.id, appointmentId))
    .limit(1);
  return row;
}

/** What policy is told about a stored appointment. */
export function factsOf(row: AppointmentRow | undefined): AppointmentFacts | undefined {
  return row
    ? {
        id: row.id,
        status: row.status,
        startsAt: row.startsAt,
        hasProviderRef: typeof row.providerRef === "string" && row.providerRef !== "",
        cancellationFeeCents: row.cancellationFeeCents,
      }
    : undefined;
}

/** The ids and words of a stored appointment, as a cancellation or a move carries them. */
export function copyOf(row: AppointmentRow): AppointmentCopy {
  return {
    appointmentId: row.id,
    connectedBusinessId: row.connectedBusinessId,
    businessName: row.businessName,
    serviceName: row.serviceName,
    staffName: row.staffName,
    startsAt: row.startsAt.toISOString(),
    endsAt: row.endsAt.toISOString(),
    timezone: row.timezone,
    priceCents: row.priceCents,
    cancellationFeeCents: row.cancellationFeeCents,
  };
}

/** Every cancellation ever recorded for one appointment, of any age and in any state. */
export async function cancellationsOf(tx: Tx, appointmentId: string): Promise<ActionRow[]> {
  return tx
    .select()
    .from(actions)
    .where(
      and(
        eq(actions.kind, "booking.cancel"),
        sql`${actions.payload}->>'appointmentId' = ${appointmentId}`,
      ),
    );
}

/**
 * What those cancellations mean for a new one. One that is approved or being sent is under
 * way. One of unknown outcome counts however old it is: it is never tried again.
 */
export function cancelState(rows: readonly ActionRow[]): EarlierCancel {
  if (rows.some((row) => row.status === "approved" || row.status === "sending")) {
    return "in_flight";
  }
  return rows.some((row) => row.status === "unknown") ? "unknown" : "none";
}

/**
 * Her whole list, as the reader of her words needs it: the direct bookings that stand, each
 * with its names, and one string of names for every other thing on the list. `whole` is
 * false when the list was too long to be read to its end, and then nothing may be read
 * against it: a name could fit something that was not loaded.
 */
export async function loadForHerCancel(
  tx: Tx,
  now: Date,
): Promise<{ bookings: CancellableBooking[]; others: string[]; whole: boolean }> {
  const list = await loadHerList(tx, now);
  const direct = list.timed.filter((item) => item.kind === "direct");
  const own = list.timed.filter((item) => item.kind === "own");
  const standing = direct.filter((item) => item.status === "booked");
  // The short name is the one the offer carried when she was shown the time.
  const short =
    standing.length === 0
      ? []
      : await tx
          .select({ id: appointments.id, alsoCalled: offers.businessAlsoCalled })
          .from(appointments)
          .innerJoin(offers, eq(appointments.offerId, offers.id))
          .where(
            inArray(
              appointments.id,
              standing.map((item) => item.appointmentId),
            ),
          );
  const shortOf = new Map(short.map((row) => [row.id, row.alsoCalled]));
  const bookings = standing.map((item) => ({
    id: item.appointmentId,
    businessName: item.businessName,
    businessAlsoCalled: shortOf.get(item.appointmentId) ?? null,
    serviceName: item.serviceName,
  }));
  const names = (...parts: (string | null | undefined)[]) =>
    parts
      .filter((part): part is string => typeof part === "string" && part !== "")
      .join("\n")
      .toLowerCase();
  const others = [
    ...direct
      .filter((item) => item.status !== "booked")
      .map((item) => names(item.businessName, item.serviceName)),
    ...own.map((item) => names(item.title, item.place, item.phoneBusiness)),
    ...list.phone.map((item) => names(item.business, item.service)),
  ];
  const whole = direct.length < MAX_ROWS && own.length < MAX_ROWS && list.phone.length < MAX_ROWS;
  return { bookings, others, whole };
}
