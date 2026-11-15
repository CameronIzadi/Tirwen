// What is read and written in the database for products a search found. Every function
// here is called inside her scope, by a tool, by the context builder or by the outbox, so
// row security shows it one customer's rows only. docs/pictures.md explains the rules.

import { and, desc, eq, gt, inArray, isNull } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import { messages, products } from "../db/schema.js";
import type { CleanProduct } from "./types.js";

export type ProductRow = typeof products.$inferSelect;

/** How long a stored product can be shown. A price or a size is stale after a day. */
export const PRODUCT_LIFE_MS = 24 * 60 * 60_000;

/** Stores what one search found, as hers, in the order the desk returned it. */
export async function storeProducts(
  tx: Tx,
  customerId: string,
  found: readonly CleanProduct[],
  now: Date,
): Promise<ProductRow[]> {
  if (found.length === 0) {
    return [];
  }
  const expiresAt = new Date(now.getTime() + PRODUCT_LIFE_MS);
  return tx
    .insert(products)
    .values(
      found.map((product) => ({
        customerId,
        provider: product.provider,
        providerRef: product.ref,
        name: product.name,
        shop: product.shop,
        priceCents: product.priceCents,
        options: product.options,
        pageUrl: product.pageUrl,
        pictureUrl: product.pictureUrl,
        expiresAt,
        createdAt: now,
      })),
    )
    .returning();
}

/**
 * Her stored products with these ids that have not run out, in the order the ids were
 * given. An id that is another customer's, unknown or run out is simply not in the answer,
 * so the caller compares the lengths.
 */
export async function loadProducts(
  tx: Tx,
  ids: readonly string[],
  now: Date,
): Promise<ProductRow[]> {
  if (ids.length === 0) {
    return [];
  }
  const rows = await tx
    .select()
    .from(products)
    .where(and(inArray(products.id, [...ids]), gt(products.expiresAt, now)));
  return ids.flatMap((id) => rows.filter((row) => row.id === id));
}

/** Her stored products that have not run out, newest first. */
export async function recentProducts(tx: Tx, now: Date, limit: number): Promise<ProductRow[]> {
  return tx
    .select()
    .from(products)
    .where(gt(products.expiresAt, now))
    .orderBy(desc(products.createdAt), desc(products.id))
    .limit(limit);
}

/**
 * Called in the step that records a text as sent. Only now has she been shown these
 * products. The mark is written once: one that is already there is left as it is.
 */
export async function markProductsShown(tx: Tx, ids: readonly string[], now: Date): Promise<void> {
  if (ids.length === 0) {
    return;
  }
  await tx
    .update(products)
    .set({ shownAt: now })
    .where(and(inArray(products.id, [...ids]), isNull(products.shownAt)));
}

/**
 * Whether her thread holds a text of Tirwen's that is stored as sent. A text with pictures
 * or a web address is never the first one: Linq's guidance is that a first message holds
 * neither, and its API refuses a link in the first message of a new chat.
 */
export async function threadHasOurText(tx: Tx, conversationId: string): Promise<boolean> {
  const [earlier] = await tx
    .select({ seq: messages.seq })
    .from(messages)
    .where(and(eq(messages.conversationId, conversationId), eq(messages.direction, "out")))
    .limit(1);
  return earlier !== undefined;
}
