import { and, desc, eq, gt, gte, inArray, isNotNull, isNull, ne, sql } from "drizzle-orm";
import type { Tx } from "./client.js";
import {
  actions,
  appointments,
  approvals,
  type Channel,
  conversations,
  customerIdentities,
  customers,
  events,
  messages,
  offers,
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
 * The thread between Tirwen and the customer on one channel. Created on first use.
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
      // "Sent" here means sent and not later reported as undelivered.
      status:
        sql<string>`case when ${actions.status} = 'sent' and ${actions.undeliveredAt} is not null then 'undelivered' else ${actions.status} end`.as(
          "text_status",
        ),
      body: sql<string>`${actions.payload}->>'body'`.as("body"),
      // The words to send again are code's own: a reply of the model's that carried the
      // result is about the booking too, and is not what gets repeated.
      // Only the JSON value true counts. A cast of whatever is there would throw on a
      // value that is not a boolean, and stop every lookup of hers.
      byCode: sql<boolean>`coalesce(${actions.payload}->'notice' = 'true'::jsonb, false)`.as(
        "by_code",
      ),
      createdAt: sql<Date>`${actions.createdAt}`.as("text_created_at"),
    })
    .from(actions)
    // A booking is named by a string, or by an array of them. Anything else, a JSON null
    // included, names no booking.
    .where(
      and(
        eq(actions.kind, "message.send"),
        sql`jsonb_typeof(${actions.payload}->'about') in ('string', 'array')`,
      ),
    )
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
    // And there must be words of code's to send: a booking only the model ever wrote
    // about has none, and must not take a place among the fifty.
    .having(
      sql`not bool_or(${each.status} in ('sent', 'approved', 'sending')) and bool_or(${each.byCode})`,
    )
    .orderBy(sql`min(${each.createdAt})`)
    .limit(UNTOLD_RETURNED);
  return rows.flatMap((row) =>
    row.body === null ? [] : [{ bookingActionId: row.about, body: row.body }],
  );
}

/**
 * Whether another time from the same list is being booked, is booked, or may be: an
 * appointment from one of that list's offers that is requested, booked or of unknown
 * outcome. The times on one list are alternatives, so the first booking to reach this
 * point holds the list, and it lets go only if it clearly fails. A booking writes its own
 * appointment after it has asked, in the same step, so it never meets its own. Call inside
 * her scope, under her lock.
 */
export async function listIsTaken(tx: Tx, offerId: string): Promise<boolean> {
  const [offer] = await tx
    .select({ textActionId: offers.textActionId })
    .from(offers)
    .where(eq(offers.id, offerId))
    .limit(1);
  if (!offer) {
    return false;
  }
  const [holding] = await tx
    .select({ actionId: appointments.actionId })
    .from(appointments)
    .innerJoin(offers, eq(appointments.offerId, offers.id))
    .where(
      and(
        eq(offers.textActionId, offer.textActionId),
        inArray(appointments.status, ["requested", "booked", "unknown"]),
      ),
    )
    .limit(1);
  return holding !== undefined;
}

/**
 * Whether she has written again since the message this event carries. Asked of when each
 * message ARRIVED, which the router writes down, and not of the order messages were stored
 * in: a queue can run a later message first, and that is the very case this is for. Two
 * messages that arrived in the same instant count as "later", to be on the safe side.
 */
export async function sheWroteAfter(tx: Tx, eventId: string): Promise<boolean> {
  const [event] = await tx
    .select({ receivedAt: events.receivedAt, customerId: events.customerId })
    .from(events)
    .where(eq(events.id, eventId))
    .limit(1);
  if (!event?.customerId) {
    // An event that cannot be read, or is nobody's, settles nothing. The caller treats
    // "cannot say" as "she did".
    return true;
  }
  const [later] = await tx
    .select({ id: events.id })
    .from(events)
    .where(
      and(
        // Hers only, whatever role is asking.
        eq(events.customerId, event.customerId),
        eq(events.type, "message.received"),
        ne(events.id, eventId),
        gte(events.receivedAt, event.receivedAt),
      ),
    )
    .limit(1);
  return later !== undefined;
}

/**
 * Turns the use of one customer's conversations to improve Tirwen off or on. While it is
 * off, no run_steps rows are written for her runs. Her messages are still stored: they
 * are her conversation and what Tirwen remembers.
 *
 * Call it in a transaction of the owner role, from the settings page she signs in to. The
 * run role has no right to write this column, so nothing a model does can change it.
 * Returns false when there is no such customer.
 */
export async function setImprovementUse(
  tx: Tx,
  customerId: string,
  on: boolean,
  now: Date,
): Promise<boolean> {
  const [her] = await tx
    .select({ offAt: customers.improvementOffAt })
    .from(customers)
    .where(eq(customers.id, customerId))
    .for("update");
  if (!her) {
    return false;
  }
  // Asked twice to switch it off, the first time stays on record.
  const offAt = on ? null : (her.offAt ?? now);
  await tx.update(customers).set({ improvementOffAt: offAt }).where(eq(customers.id, customerId));
  return true;
}
