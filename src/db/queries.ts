import { and, desc, eq, gt, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import type { Tx } from "./client.js";
import {
  actions,
  approvals,
  type Channel,
  conversations,
  customerIdentities,
  messages,
} from "./schema.js";

/** Ends every unused approval link for an action, so it can no longer be approved. */
export async function endApprovals(tx: Tx, actionId: string, now: Date): Promise<void> {
  await tx
    .update(approvals)
    .set({ expiresAt: now })
    .where(
      and(eq(approvals.actionId, actionId), isNull(approvals.usedAt), gt(approvals.expiresAt, now)),
    );
}

/**
 * Makes transactions that decide something for one customer take turns. The lock is held
 * until the transaction ends. Two requests that arrive together then see each other's
 * result, instead of both finding nothing and both going ahead. Taking it first, before
 * any row is touched, also keeps a tap on an approval link and a newer request that
 * replaces it from locking each other out.
 */
export async function lockCustomer(tx: Tx, customerId: string): Promise<void> {
  await lockKey(tx, customerId);
}

/** The same kind of lock on any name, held until the transaction ends. */
export async function lockKey(tx: Tx, key: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
}

/** Her verified phone number, or undefined if she has none on file. Call inside her scope. */
export async function customerPhone(tx: Tx): Promise<string | undefined> {
  const [row] = await tx
    .select({ value: customerIdentities.value })
    .from(customerIdentities)
    .where(and(eq(customerIdentities.kind, "phone"), isNotNull(customerIdentities.verifiedAt)))
    .limit(1);
  return row?.value;
}

/**
 * The thread between Metis and the customer on one channel. Created on first use.
 * With no channel given, the thread she used most recently, or iMessage for a new customer.
 */
export async function ensureCustomerConversation(
  tx: Tx,
  customerId: string,
  channel?: Channel,
): Promise<string> {
  if (!channel) {
    const [latest] = await tx
      .select({ conversationId: messages.conversationId })
      .from(messages)
      .where(eq(messages.direction, "in"))
      .orderBy(desc(messages.seq))
      .limit(1);
    if (latest) {
      return latest.conversationId;
    }
  }
  const wanted: Channel = channel ?? "imessage";
  const [existing] = await tx
    .select({ id: conversations.id })
    .from(conversations)
    .where(eq(conversations.channel, wanted))
    .limit(1);
  if (existing) {
    return existing.id;
  }
  const [created] = await tx
    .insert(conversations)
    .values({ customerId, channel: wanted })
    .onConflictDoNothing({ target: [conversations.customerId, conversations.channel] })
    .returning({ id: conversations.id });
  if (created) {
    return created.id;
  }
  const [raced] = await tx
    .select({ id: conversations.id })
    .from(conversations)
    .where(eq(conversations.channel, wanted))
    .limit(1);
  if (!raced) {
    throw new Error("could not create the customer conversation");
  }
  return raced.id;
}

/** A booking whose result has not reached her, with the stored words that say it. */
export interface UntoldBookingResult {
  bookingActionId: string;
  body: string;
}

/** The most recent bookings looked at when asking which results she has not been told. */
const BOOKINGS_LOOKED_AT = 20;

/**
 * The bookings that are over, one way or another, and that she has not been told about: no
 * text about the booking is recorded as sent, and none is on its way. Each comes with the
 * fixed words code wrote for it when it happened. This is not bounded by age: a result she
 * was never told stays here until a text carrying it has gone out. Call inside her scope.
 */
export async function untoldBookingResults(
  tx: Tx,
  onlyBookingActionId?: string,
): Promise<UntoldBookingResult[]> {
  const settled = await tx
    .select({ id: actions.id })
    .from(actions)
    .where(
      and(
        eq(actions.kind, "booking.make"),
        inArray(actions.status, ["sent", "unknown", "failed"]),
        ...(onlyBookingActionId ? [eq(actions.id, onlyBookingActionId)] : []),
      ),
    )
    .orderBy(desc(actions.updatedAt))
    .limit(BOOKINGS_LOOKED_AT);
  if (settled.length === 0) {
    return [];
  }
  const about = sql<string>`${actions.payload}->>'about'`;
  const texts = await tx
    .select({ about, status: actions.status, body: sql<string>`${actions.payload}->>'body'` })
    .from(actions)
    .where(
      and(
        eq(actions.kind, "message.send"),
        inArray(
          about,
          settled.map((row) => row.id),
        ),
      ),
    );
  const untold: UntoldBookingResult[] = [];
  for (const booking of settled) {
    const mine = texts.filter((text) => text.about === booking.id);
    const first = mine[0];
    const told = mine.some((text) => text.status === "sent");
    const onItsWay = mine.some((text) => text.status === "approved" || text.status === "sending");
    if (first && !told && !onItsWay) {
      untold.push({ bookingActionId: booking.id, body: first.body });
    }
  }
  return untold;
}
