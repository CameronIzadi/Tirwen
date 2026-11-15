// Her own entries: the step that puts one on her list or takes one off, and the loaders
// the tools need. An entry's words never change after it is written. Only its progress does.

import { and, desc, eq, gt, inArray, sql } from "drizzle-orm";
import { MessagePayload } from "../actions/payloads.js";
import type { Tx } from "../db/client.js";
import { actions, calls, customers, ownEntries } from "../db/schema.js";
import { callBusinessNames, MAX_ROWS } from "./list.js";
import { listWhen } from "./wording.js";

export type OwnEntryRow = typeof ownEntries.$inferSelect;

/**
 * The most confirmed entries she may have ahead of her at once. It is the number of rows
 * her list reads, so an entry she was allowed to add is never missing from her list.
 */
export const MAX_ENTRIES_AHEAD = MAX_ROWS;
/** How far ahead an entry's time may be. */
export const MAX_AHEAD_MS = 730 * 86_400_000;
const DAY_MS = 86_400_000;

/**
 * Runs in the step that records an entry's read-back text as sent, and nowhere else. Only
 * now has she been told, so only now does her list change: the new entry goes on it and the
 * one it corrects, or the one being removed, leaves it. A text that failed or could not be
 * confirmed never reaches this, and her list stays as it was.
 */
export async function applyEntryReadBack(
  tx: Tx,
  entry: NonNullable<MessagePayload["entry"]>,
  seq: number,
  now: Date,
): Promise<void> {
  if (entry.ends) {
    const ended = await tx
      .update(ownEntries)
      .set({ status: entry.ends.as, endedAt: now })
      .where(and(eq(ownEntries.id, entry.ends.id), eq(ownEntries.status, "confirmed")))
      .returning({ id: ownEntries.id });
    // A correction of an entry that no longer stands puts nothing on her list: she would
    // have the same thing on it twice, once in each version.
    if (ended.length === 0) {
      return;
    }
  }
  if (entry.confirms) {
    await tx
      .update(ownEntries)
      .set({ status: "confirmed", confirmedAt: now, readBackSeq: seq })
      .where(and(eq(ownEntries.id, entry.confirms), eq(ownEntries.status, "pending")));
  }
}

/** One of her entries. Row security shows only hers, so an id from anywhere else finds nothing. */
export async function loadEntry(tx: Tx, entryId: string): Promise<OwnEntryRow | undefined> {
  const [row] = await tx.select().from(ownEntries).where(eq(ownEntries.id, entryId)).limit(1);
  return row;
}

/** Her timezone. Her entries are written and read back on her own clock. */
export async function herTimezone(tx: Tx): Promise<string> {
  const [customer] = await tx.select({ timezone: customers.timezone }).from(customers).limit(1);
  return customer?.timezone ?? "America/New_York";
}

/**
 * The business a phone call went to, if the call is hers and ended with the result
 * "booked". Nothing otherwise: an entry can record only such a call.
 */
export async function bookedCallBusiness(tx: Tx, callId: string): Promise<string | undefined> {
  const [call] = await tx
    .select({ outcome: calls.outcome })
    .from(calls)
    .where(and(eq(calls.id, callId), eq(calls.status, "ended")))
    .limit(1);
  if (call?.outcome?.result !== "booked") {
    return undefined;
  }
  return (await callBusinessNames(tx, [callId])).get(callId);
}

/** How many confirmed entries she has ahead of her. */
export async function entriesAhead(tx: Tx, now: Date): Promise<number> {
  const [row] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(ownEntries)
    .where(and(eq(ownEntries.status, "confirmed"), gt(ownEntries.startsAt, now)));
  return row?.n ?? 0;
}

/**
 * Whether a text that would replace or remove this entry is written down and not yet sent.
 * Two such texts for one entry must not both be on their way to her.
 */
export async function endingOnItsWay(tx: Tx, entryId: string): Promise<boolean> {
  const [row] = await tx
    .select({ id: actions.id })
    .from(actions)
    .where(
      and(
        eq(actions.kind, "message.send"),
        inArray(actions.status, ["approved", "sending"]),
        sql`${actions.payload}->'entry'->'ends'->>'id' = ${entryId}`,
      ),
    )
    .limit(1);
  return row !== undefined;
}

/**
 * Entries written in the last day whose read-back text did not go through. They are not on
 * her list, and the model is told so, so that it does not speak as if they were.
 */
export async function entriesNotReadBack(
  tx: Tx,
  now: Date,
): Promise<{ title: string; when: string }[]> {
  const since = new Date(now.getTime() - DAY_MS);
  const pending = await tx
    .select()
    .from(ownEntries)
    .where(and(eq(ownEntries.status, "pending"), gt(ownEntries.createdAt, since)))
    .orderBy(desc(ownEntries.createdAt))
    .limit(10);
  if (pending.length === 0) {
    return [];
  }
  const texts = await tx
    .select({ payload: actions.payload })
    .from(actions)
    .where(
      and(
        eq(actions.kind, "message.send"),
        inArray(actions.status, ["failed", "unknown", "cancelled"]),
        gt(actions.createdAt, since),
        sql`${actions.payload}->'entry' is not null`,
      ),
    )
    .limit(100);
  const notSent = new Set(
    texts.flatMap((text) => {
      const payload = MessagePayload.safeParse(text.payload);
      return payload.success && payload.data.entry?.confirms ? [payload.data.entry.confirms] : [];
    }),
  );
  return pending
    .filter((entry) => notSent.has(entry.id))
    .map((entry) => ({
      title: entry.title,
      when: listWhen(entry.startsAt, entry.timezone, now),
    }));
}
