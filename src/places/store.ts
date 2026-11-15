// What is read and written in the database for places a search found. Every function here
// is called inside her scope, by a tool, by the outbox or by the approval tap, so row
// security shows it one customer's rows only. docs/discovery.md explains the rules.

import { and, eq, gte, inArray, isNull, ne, notInArray, sql } from "drizzle-orm";
import { normaliseName, PLACE_LIFE_MS } from "../agent/policy.js";
import type { Tx } from "../db/client.js";
import { actions, businesses, offers, places } from "../db/schema.js";

export type PlaceRow = typeof places.$inferSelect;
type BusinessRow = typeof businesses.$inferSelect;

/**
 * Whether a list of places is still worth sending: at least one place on it has not been
 * retired. A list that a newer list has already replaced is not sent late.
 */
export async function placesStillStand(tx: Tx, textActionId: string): Promise<boolean> {
  const [live] = await tx
    .select({ id: places.id })
    .from(places)
    .where(and(eq(places.textActionId, textActionId), isNull(places.retiredAt)))
    .limit(1);
  return live !== undefined;
}

/**
 * Called in the step that records a list of places as sent. Only now has she been shown
 * these places: each is marked with where the text sits among her messages, and its day
 * starts now, however late the text went out. The lists before it, of places and of open
 * times, are done with, so her answer is read against one list.
 */
export async function markPlacesShown(
  tx: Tx,
  input: {
    textActionId: string;
    seq: number;
    now: Date;
    retires: { places: readonly string[]; offers: readonly string[] };
  },
): Promise<void> {
  await tx
    .update(places)
    .set({
      shownAt: input.now,
      shownSeq: input.seq,
      expiresAt: new Date(input.now.getTime() + PLACE_LIFE_MS),
    })
    .where(eq(places.textActionId, input.textActionId));
  if (input.retires.places.length > 0) {
    await tx
      .update(places)
      .set({ retiredAt: input.now })
      .where(and(inArray(places.id, [...input.retires.places]), isNull(places.retiredAt)));
  }
  if (input.retires.offers.length > 0) {
    await tx
      .update(offers)
      .set({ retiredAt: input.now })
      .where(and(inArray(offers.id, [...input.retires.offers]), isNull(offers.retiredAt)));
  }
}

/**
 * Whether another list, of places or of open times, was written after this one and may
 * have reached her. A list whose text clearly failed never did. Two lists written in the
 * same instant each count as newer than the other, to be on the safe side.
 */
export async function newerListWritten(
  tx: Tx,
  text: { id: string; createdAt: Date },
): Promise<boolean> {
  const [newer] = await tx
    .select({ id: actions.id })
    .from(actions)
    .where(
      and(
        eq(actions.kind, "message.send"),
        ne(actions.id, text.id),
        gte(actions.createdAt, text.createdAt),
        notInArray(actions.status, ["failed", "cancelled"]),
        sql`(${actions.payload}->'places' is not null or ${actions.payload}->'options' is not null)`,
      ),
    )
    .limit(1);
  return newer !== undefined;
}

/**
 * The business in her own list that a call to this place hangs on: the one with the same
 * number, or else the one of the same name. Undefined when her list holds neither.
 */
export async function businessLike(
  tx: Tx,
  place: { name: string; phone: string | null },
): Promise<BusinessRow | undefined> {
  const listed = await tx.select().from(businesses).limit(500);
  const name = normaliseName(place.name);
  return (
    listed.find((row) => place.phone !== null && row.phone === place.phone) ??
    listed.find((row) => normaliseName(row.name) === name)
  );
}

/**
 * Makes sure her list holds a business for this place, and returns it. The row is found or
 * made WITHOUT the place's number: a number from a search reaches her list only when her
 * pick is approved (see `settlePick`). So a call she never picked leaves nothing behind
 * that a later call could use.
 */
export async function businessForPlace(
  tx: Tx,
  customerId: string,
  place: { name: string; address: string; phone: string | null },
): Promise<BusinessRow> {
  const existing = await businessLike(tx, place);
  if (existing) {
    return existing;
  }
  const [created] = await tx
    .insert(businesses)
    .values({ customerId, name: place.name, kind: "other", phone: null, notes: place.address })
    .returning();
  if (!created) {
    throw new Error("the business for this place could not be recorded");
  }
  return created;
}

/**
 * Her pick of a place has been approved, by her words or by her tap. Two things follow in
 * the same step. The place's number becomes the number on file for that business in her
 * list, and an approval to share health details with the old number is withdrawn, as when
 * she gives a new number herself. And the place is retired: one pick covers one call.
 */
export async function settlePick(
  tx: Tx,
  input: { placeId: string; phone: string; businessId: string; now: Date },
): Promise<void> {
  const [business] = await tx
    .select({ phone: businesses.phone })
    .from(businesses)
    .where(eq(businesses.id, input.businessId))
    .limit(1);
  if (!business) {
    throw new Error("the business for this place is not in her list");
  }
  if (business.phone !== input.phone) {
    await tx
      .update(businesses)
      .set({ phone: input.phone, healthSharingApprovedAt: null })
      .where(eq(businesses.id, input.businessId));
  }
  await tx
    .update(places)
    .set({ retiredAt: input.now })
    .where(and(eq(places.id, input.placeId), isNull(places.retiredAt)));
}

/**
 * The tap on a call to a place she was shown. The page named one place and one number.
 * Her tap picks that place if it is still exactly that: hers, shown to her, not picked or
 * replaced since, not run out, and holding the number the call was recorded with. Changes
 * nothing unless it says "picked".
 *
 * "changed" is the case where she has given that business another number since the call
 * was recorded. Her newer word stands: the tap does not put the place's number back.
 */
export async function approvePickAtTap(
  tx: Tx,
  payload: {
    placeId: string;
    toNumber: string;
    businessId: string;
    phoneOnFileWas?: string | null | undefined;
  },
  now: Date,
): Promise<"picked" | "gone" | "changed"> {
  const [place] = await tx.select().from(places).where(eq(places.id, payload.placeId)).limit(1);
  if (
    !place ||
    place.phone !== payload.toNumber ||
    place.retiredAt !== null ||
    place.shownSeq === null ||
    !(place.expiresAt.getTime() > now.getTime())
  ) {
    return "gone";
  }
  const [business] = await tx
    .select({ phone: businesses.phone })
    .from(businesses)
    .where(eq(businesses.id, payload.businessId))
    .limit(1);
  if (
    !business ||
    (business.phone !== payload.toNumber && business.phone !== (payload.phoneOnFileWas ?? null))
  ) {
    return "changed";
  }
  await settlePick(tx, {
    placeId: place.id,
    phone: payload.toNumber,
    businessId: payload.businessId,
    now,
  });
  return "picked";
}

/**
 * Asked at the moment a call is sent, of a business she has not named in her own words:
 * was this call recorded from a place she was shown and has picked? The place must be
 * hers, shown, retired by a pick or by a newer list, and hold the number the call was
 * recorded with. The call's own record, approved by policy or by her tap, is what says she
 * picked it. This is the check that the record still points at a real stored place.
 */
export async function pickCoversCall(
  tx: Tx,
  payload: { placeId?: string | undefined; toNumber: string },
): Promise<boolean> {
  if (payload.placeId === undefined) {
    return false;
  }
  const [place] = await tx
    .select({ phone: places.phone, shownSeq: places.shownSeq, retiredAt: places.retiredAt })
    .from(places)
    .where(eq(places.id, payload.placeId))
    .limit(1);
  return (
    place !== undefined &&
    place.phone === payload.toNumber &&
    place.shownSeq !== null &&
    place.retiredAt !== null
  );
}
