// What a run is told about her watches. Read in her scope, like the rest of its context.

import { and, asc, gt, isNull } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import { watches } from "../db/schema.js";

const MAX_WATCHES_SHOWN = 10;

export interface WatchForModel {
  watch_id: string;
  /** The directory's name for the business, cleaned when the watch was made. */
  place: string;
  from: string;
  to: string;
}

/** Her live watches: not ended, and with some of their stretch of time still ahead. */
export async function liveWatches(tx: Tx, now: Date): Promise<WatchForModel[]> {
  const rows = await tx
    .select()
    .from(watches)
    .where(and(isNull(watches.endedAt), gt(watches.windowTo, now)))
    .orderBy(asc(watches.createdAt))
    .limit(MAX_WATCHES_SHOWN);
  return rows.map((watch) => ({
    watch_id: watch.id,
    place: watch.businessName,
    from: watch.windowFrom.toISOString(),
    to: watch.windowTo.toISOString(),
  }));
}
