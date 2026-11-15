import { and, eq, sql } from "drizzle-orm";
import type { Db, Tx } from "./client.js";
import { events } from "./schema.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Access to one customer's data and nothing else.
 *
 * Each call to run() opens a short transaction as the role tirwen_app with app.customer_id
 * set. Row security in the database then limits every query to that customer, whatever the
 * query says. Code decides which customer a scope is for. The model never does.
 */
export interface Scope {
  readonly customerId: string;
  run<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
}

/**
 * A run's hold on the event it is handling. A scope made with one renews the hold at the
 * start of every transaction, and refuses to go on if the hold is gone.
 */
export interface Claim {
  eventId: string;
  /** The attempt number the run was given when it claimed the event. */
  attempt: number;
  now(): Date;
}

/** Thrown when a run finds that another run has taken over its event. It must stop. */
export class ClaimLost extends Error {
  override readonly name = "ClaimLost";
}

export function customerScope(db: Db, customerId: string, claim?: Claim): Scope {
  if (!UUID.test(customerId)) {
    throw new Error("customerScope needs a customer id in UUID form");
  }
  return {
    customerId,
    run: (fn) =>
      db.transaction(async (tx) => {
        await tx.execute(sql`set local role tirwen_app`);
        await tx.execute(sql`select set_config('app.customer_id', ${customerId}, true)`);
        if (claim) {
          // A run that went quiet for too long may have been replaced. Then a second run
          // owns the event, and this one must not write another thing. Renewing the hold
          // here also keeps a run that is still working from being replaced.
          const held = await tx
            .update(events)
            .set({ claimedAt: claim.now() })
            .where(
              and(
                eq(events.id, claim.eventId),
                eq(events.attempts, claim.attempt),
                eq(events.status, "processing"),
              ),
            )
            .returning({ id: events.id });
          if (held.length === 0) {
            throw new ClaimLost("another run has taken over this event");
          }
        }
        return fn(tx);
      }),
  };
}

/**
 * Access across customers, as the table owner. Row security does not apply here.
 *
 * Use it only where the customer is not known yet or the job spans customers: the event
 * router, the approval-link lookup, the sweeps for unfinished work, and the runner's claim
 * of an event. Never pass it to a tool. test/architecture.test.ts holds the list of files
 * that may use it, and fails when another file does.
 */
export function systemRun<T>(db: Db, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return db.transaction(fn);
}
