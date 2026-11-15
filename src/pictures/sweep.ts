// The housekeeping pass for pictures whose time has run out (docs/pictures.md, "For how
// long"). A run of hers deletes them at her next text. This is for the customer who
// never texts again: without it her picture's row would never be marked, and the texting
// provider would never be asked to delete its copy.
//
// This is the one file in src/pictures/ that may use systemRun: it has to find, across
// customers, whose pictures are due. The deleting itself is the keeper's, in her own scope.

import { and, isNull, lte } from "drizzle-orm";
import type { Clock } from "../core/clock.js";
import type { Db } from "../db/client.js";
import { pictures } from "../db/schema.js";
import { customerScope, systemRun } from "../db/scope.js";
import type { PictureKeeper } from "./keeper.js";

/** The most customers one pass does. The rest are done by the passes after it. */
const MOST_CUSTOMERS = 200;

/**
 * Deletes the pictures that have run out, customer by customer, and returns how many
 * customers it did. Never throws: one customer's failure is logged in fixed words and
 * the others are still done, and a pass that could not look at all is tried again next time.
 */
export async function sweepExpiredPictures(deps: {
  db: Db;
  clock: Clock;
  keeper: PictureKeeper;
}): Promise<number> {
  let due: { customerId: string }[];
  try {
    const now = deps.clock.now();
    due = await systemRun(deps.db, (tx) =>
      tx
        .selectDistinct({ customerId: pictures.customerId })
        .from(pictures)
        .where(and(isNull(pictures.deletedAt), lte(pictures.expiresAt, now)))
        .limit(MOST_CUSTOMERS),
    );
  } catch {
    console.warn("pictures: the pictures that have run out could not be looked for in this pass");
    return 0;
  }
  let done = 0;
  for (const { customerId } of due) {
    try {
      await deps.keeper.expire(customerScope(deps.db, customerId));
      done += 1;
    } catch {
      console.warn("pictures: one customer's pictures past their time could not be deleted");
    }
  }
  return done;
}
