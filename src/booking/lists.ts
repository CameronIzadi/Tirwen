// Writing down a list of open times for her: the offers and the text that shows them, in
// one transaction. A time she can pick is always a stored offer in a text code wrote
// (rule 10), whoever found it: a look she asked for, or a watch.
//
// find_open_times in src/agent/tools.ts holds the same steps in its own body and was left
// as it is, because three branches were editing that file when this was written. The two
// must stay in step: numbers that carry on from her last list, one list on its way at a
// time, and a newer list that retires the older ones only once it is recorded as sent.
// test/watches.test.ts checks them against each other.

import { and, desc, eq, gt, inArray, isNull } from "drizzle-orm";
import type { ActionRow, Outbox } from "../actions/outbox.js";
import { allowMessageToCustomer, OFFER_LIFE_MS } from "../agent/policy.js";
import type { Tx } from "../db/client.js";
import { actions, offers, places } from "../db/schema.js";
import type { OpenSlot } from "./types.js";
import { offerLine } from "./wording.js";

/** Option numbers stay at two digits. Past this they start again at 1. */
const MAX_OPTION_NUMBER = 99;

/** One open time to show her, with the business as the directory names it. */
export interface ListEntry {
  connectedBusinessId: string;
  /** Cleaned by the caller, as every name that is stored and shown is. */
  businessName: string;
  businessAlsoCalled: string | null;
  /** The business's own timezone: the line is written on its clock. */
  timezone: string;
  /** As the desk returned it, so its names are already cleaned. */
  slot: OpenSlot;
}

export interface NewList {
  outbox: Outbox;
  customerId: string;
  conversationId: string;
  /** The run that wrote it, when a model run did. A timer's run has none. */
  runId?: string | undefined;
  /** The key of the options text. Writing the same key twice returns the first text. */
  key: string;
  now: Date;
  /** The times to show, in the order they are to be numbered. At least one. */
  entries: readonly ListEntry[];
  /** The whole text, built by code from the numbered lines. */
  text(lines: readonly string[], anyBookable: boolean): string;
  /** Why this text may go to her, for the action's record. */
  reason: string;
}

/**
 * Stores the offers and records the text that shows them. Call inside her scope, in a
 * transaction that already holds her lock (lockCustomer), so that two lists cannot be
 * numbered or retired against each other.
 *
 * Returns "another_list_on_its_way" and writes nothing while an earlier list is written
 * down and not yet sent, or is being sent: a newer one could overtake it, and she would
 * get the older list last.
 */
export async function writeOptionsList(
  tx: Tx,
  input: NewList,
): Promise<{ action: ActionRow; created: boolean } | "another_list_on_its_way"> {
  if (input.entries.length === 0) {
    throw new Error("a list of open times needs at least one time");
  }
  // An earlier try with this key wrote the text already, and its offers with it.
  const before = await input.outbox.findByKey(tx, input.key);
  if (before) {
    return { action: before, created: false };
  }
  const unsent = await tx
    .select({ payload: actions.payload })
    .from(actions)
    .where(and(eq(actions.kind, "message.send"), inArray(actions.status, ["approved", "sending"])));
  // A list of places counts as a list here, as it does in find_open_times.
  if (unsent.some((row) => row.payload.options !== undefined || row.payload.places !== undefined)) {
    return "another_list_on_its_way";
  }

  const { now } = input;
  const words = (entry: ListEntry) => ({
    businessName: entry.businessName,
    serviceName: entry.slot.serviceName,
    staffName: entry.slot.staffName,
    startsAt: entry.slot.startsAt,
    endsAt: entry.slot.endsAt,
    timezone: entry.timezone,
    priceCents: entry.slot.priceCents,
    depositCents: entry.slot.terms.depositCents,
    cancellationFeeCents: entry.slot.terms.cancellationFeeCents,
  });
  // The numbers carry on from her newest list, so a number belongs to one offer only and
  // "2" can never be read against the wrong list. Newest is by when it was written, not by
  // the highest number: after the numbers have started again, the highest stays 99.
  const [last] = await tx
    .select({ optionNumber: offers.optionNumber, createdAt: offers.createdAt })
    .from(offers)
    .where(gt(offers.createdAt, new Date(now.getTime() - 2 * OFFER_LIFE_MS)))
    .orderBy(desc(offers.createdAt), desc(offers.optionNumber))
    .limit(1);
  // A list of places is numbered in the same run of numbers, so the newest list of either
  // kind is the one to carry on from.
  const [lastPlace] = await tx
    .select({ optionNumber: places.optionNumber, createdAt: places.createdAt })
    .from(places)
    .where(gt(places.createdAt, new Date(now.getTime() - 2 * OFFER_LIFE_MS)))
    .orderBy(desc(places.createdAt), desc(places.optionNumber))
    .limit(1);
  const highest =
    lastPlace && (!last || lastPlace.createdAt.getTime() >= last.createdAt.getTime())
      ? lastPlace.optionNumber
      : (last?.optionNumber ?? 0);
  const first = highest + input.entries.length > MAX_OPTION_NUMBER ? 1 : highest + 1;
  const rows = input.entries.map((entry, index) => {
    const optionNumber = first + index;
    const slot = words(entry);
    // Where another line would read the same without it, the line says how long it is.
    const twins = input.entries.filter(
      (other) => offerLine(0, words(other)) === offerLine(0, slot),
    ).length;
    return {
      customerId: input.customerId,
      connectedBusinessId: entry.connectedBusinessId,
      optionNumber,
      businessName: entry.businessName,
      businessAlsoCalled: entry.businessAlsoCalled,
      serviceId: entry.slot.serviceId,
      serviceName: entry.slot.serviceName,
      staffId: entry.slot.staffId,
      staffName: entry.slot.staffName,
      startsAt: entry.slot.startsAt,
      endsAt: entry.slot.endsAt,
      timezone: entry.timezone,
      priceCents: entry.slot.priceCents,
      depositCents: entry.slot.terms.depositCents,
      cancellationFeeCents: entry.slot.terms.cancellationFeeCents,
      line: offerLine(optionNumber, slot, twins > 1),
      // Until the text is recorded as sent these cannot be booked at all. The day they
      // last is counted again from the moment it is.
      expiresAt: new Date(Math.min(entry.slot.startsAt.getTime(), now.getTime() + OFFER_LIFE_MS)),
      createdAt: now,
    };
  });
  const body = input.text(
    rows.map((row) => row.line),
    rows.some((row) => row.depositCents === 0),
  );
  // A newer list retires the older ones when it is recorded as sent, not before: if this
  // text never reaches her, the list she did get must stay good. The offers to retire
  // are fixed here, under the lock, so two lists can never retire each other.
  const standing = await tx
    .select({ id: offers.id })
    .from(offers)
    .where(isNull(offers.retiredAt))
    .limit(500);
  const recorded = await input.outbox.record(tx, {
    customerId: input.customerId,
    runId: input.runId,
    kind: "message.send",
    idempotencyKey: input.key,
    payload: {
      conversationId: input.conversationId,
      body,
      options: { retires: standing.map((row) => row.id) },
    },
    status: "approved",
    grant: allowMessageToCustomer(input.reason),
  });
  await tx.insert(offers).values(rows.map((row) => ({ ...row, textActionId: recorded.action.id })));
  return recorded;
}
