import { and, desc, eq, gt, isNotNull, isNull, sql } from "drizzle-orm";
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

/** The most untold results handed back at once. Nothing is cut before they are worked out. */
const UNTOLD_RETURNED = 50;

/**
 * The bookings that are over, one way or another, and that she has not been told about: a
 * text about the booking exists, none is recorded as sent, and none is on its way. Each
 * comes with the fixed words code wrote for it when it happened, oldest first. This is not
 * bounded by age or by how much history she has: which bookings are untold is worked out
 * in the database over every text about a booking, and only that answer is cut to a size.
 * Call inside her scope.
 */
export async function untoldBookingResults(
  tx: Tx,
  onlyBookingActionId?: string,
): Promise<UntoldBookingResult[]> {
  // One row per text and booking it is about. A text can be about several bookings.
  const each = tx
    .select({
      about:
        sql<string>`jsonb_array_elements_text(case jsonb_typeof(${actions.payload}->'about') when 'array' then ${actions.payload}->'about' else jsonb_build_array(${actions.payload}->'about') end)`.as(
          "about",
        ),
      status: sql<string>`${actions.status}`.as("text_status"),
      body: sql<string>`${actions.payload}->>'body'`.as("body"),
      // The words to send again are code's own: a reply of the model's that carried the
      // result is about the booking too, and is not what gets repeated.
      byCode: sql<boolean>`coalesce((${actions.payload}->>'notice')::boolean, false)`.as("by_code"),
      createdAt: sql<Date>`${actions.createdAt}`.as("text_created_at"),
    })
    .from(actions)
    .where(and(eq(actions.kind, "message.send"), sql`${actions.payload}->'about' is not null`))
    .as("each");
  const rows = await tx
    .select({
      about: each.about,
      body: sql<
        string | null
      >`(array_agg(${each.body} order by ${each.createdAt}) filter (where ${each.byCode}))[1]`,
    })
    .from(each)
    .where(onlyBookingActionId ? eq(each.about, onlyBookingActionId) : undefined)
    .groupBy(each.about)
    // Told is "a text about it is recorded as sent". On its way is "one is written down or
    // being sent". Either way it is not sent again now.
    .having(sql`not bool_or(${each.status} in ('sent', 'approved', 'sending'))`)
    .orderBy(sql`min(${each.createdAt})`)
    .limit(UNTOLD_RETURNED);
  return rows.flatMap((row) =>
    row.body === null ? [] : [{ bookingActionId: row.about, body: row.body }],
  );
}
