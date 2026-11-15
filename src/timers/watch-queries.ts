// What a watch asks the database, in whichever transaction it is given: the housekeeping
// pass asks as the owner role, and a timer's run asks in her scope. See docs/timers.md.

import { and, eq, gt, inArray } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import { appointments, type watches } from "../db/schema.js";

type WatchRow = typeof watches.$inferSelect;

/**
 * Whether she booked at the watch's business, for one of its services, after the watch was
 * made. She then has what she was waiting for.
 */
export async function bookedSince(
  tx: Tx,
  watch: Pick<WatchRow, "customerId" | "connectedBusinessId" | "serviceIds" | "createdAt">,
): Promise<boolean> {
  const [hers] = await tx
    .select({ id: appointments.id })
    .from(appointments)
    .where(
      and(
        eq(appointments.customerId, watch.customerId),
        eq(appointments.connectedBusinessId, watch.connectedBusinessId),
        eq(appointments.status, "booked"),
        inArray(appointments.serviceId, watch.serviceIds),
        gt(appointments.createdAt, watch.createdAt),
      ),
    )
    .limit(1);
  return hers !== undefined;
}
