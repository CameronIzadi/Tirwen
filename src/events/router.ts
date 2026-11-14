import { and, eq, inArray, lt, or } from "drizzle-orm";
import type { Clock } from "../core/clock.js";
import type { Db, Tx } from "../db/client.js";
import { lockKey } from "../db/queries.js";
import {
  calls,
  customerCards,
  customerIdentities,
  customers,
  events,
  sensitiveDetails,
  type Trust,
} from "../db/schema.js";
import { systemRun } from "../db/scope.js";
import { redactInbound, scrubValues } from "../secrets/redact.js";
import type { Vault } from "../secrets/vault.js";
import type { EventQueue } from "../workflows/queue.js";
import { ExternalEvent, type InboundEvent } from "./types.js";

export type IngestResult =
  | { status: "accepted"; eventId: string; customerId: string }
  | { status: "duplicate" }
  | { status: "dropped"; reason: string };

export interface RouterDeps {
  db: Db;
  queue: EventQueue;
  clock: Clock;
  /** Opens a customer's sealed details, only to remove them from a call report. */
  vault: Vault;
}

/** How many times one event may be run before it is given up on. */
export const MAX_ATTEMPTS = 3;
/** A run that has held an event this long without renewing its hold is taken to have died. */
export const STALE_CLAIM_MINUTES = 10;

/** What a call report's words are replaced with when they cannot be checked. */
export const REPORT_WITHHELD =
  "[The report's words were withheld, because they could not be checked for her private details.]";

const TRUST: Record<InboundEvent["type"], Trust> = {
  "message.received": "customer",
  "call.ended": "third_party",
  "timer.fired": "system",
  "approval.granted": "system",
};

/**
 * The front door for every event. It stores the event once, works out which customer it
 * belongs to and how far its content can be trusted, and queues one run for it.
 *
 * This is one of the few places that works across customers, because the customer is not
 * known until the sender has been matched.
 *
 * It does not check that an event is genuine. Each provider's webhook route must verify
 * the provider's signature before calling ingestExternal. No such route exists yet.
 */
export class Router {
  constructor(private readonly deps: RouterDeps) {}

  /** For webhooks. Accepts only the event types an outside party may deliver. */
  async ingestExternal(raw: unknown): Promise<IngestResult> {
    const parsed = ExternalEvent.safeParse(raw);
    if (!parsed.success) {
      return { status: "dropped", reason: "the event did not match a known shape" };
    }
    return this.ingest(parsed.data);
  }

  async ingest(input: InboundEvent): Promise<IngestResult> {
    const now = this.deps.clock.now();
    const dedupeKey = `${input.type}:${input.source}:${input.externalId}`;
    const result = await systemRun(this.deps.db, async (tx): Promise<IngestResult> => {
      // Cleaned before anything is written, so the stored event never holds these.
      const event = await this.cleaned(tx, input);
      const [stored] = await tx
        .insert(events)
        .values({
          type: event.type,
          source: event.source,
          dedupeKey,
          trust: TRUST[event.type],
          payload: event,
          receivedAt: now,
        })
        .onConflictDoNothing({ target: events.dedupeKey })
        .returning({ id: events.id });
      if (!stored) {
        return { status: "duplicate" };
      }
      const customerId = await this.resolveCustomer(tx, event);
      if (!customerId) {
        const reason = "no customer matched this event";
        await tx
          .update(events)
          .set({ status: "dropped", error: reason, processedAt: now })
          .where(eq(events.id, stored.id));
        return { status: "dropped", reason };
      }
      await tx.update(events).set({ customerId }).where(eq(events.id, stored.id));
      return { status: "accepted", eventId: stored.id, customerId };
    });
    if (result.status === "accepted") {
      await this.deps.queue.enqueue({ eventId: result.eventId, customerId: result.customerId });
    }
    return result;
  }

  /**
   * Queues again any event that was stored but did not finish: one that never ran, one
   * whose run died, or one whose run failed. Running an event twice is safe, because its
   * actions keep the same keys.
   *
   * There is no limit on attempts here on purpose. The runner counts them when it claims
   * the event, and it is the runner that gives up and tells her. An event left out here
   * after its last run died would sit unfinished for ever, and she would never hear.
   */
  async requeueStale(olderThanMinutes = 5): Promise<number> {
    const now = this.deps.clock.now().getTime();
    const cutoff = new Date(now - olderThanMinutes * 60_000);
    const deadClaim = new Date(now - STALE_CLAIM_MINUTES * 60_000);
    const stale = await systemRun(this.deps.db, (tx) =>
      tx
        .select({ id: events.id, customerId: events.customerId })
        .from(events)
        .where(
          or(
            and(eq(events.status, "received"), lt(events.receivedAt, cutoff)),
            and(inArray(events.status, ["processing", "failed"]), lt(events.claimedAt, deadClaim)),
          ),
        ),
    );
    let queued = 0;
    for (const row of stale) {
      if (row.customerId) {
        await this.deps.queue.enqueue({ eventId: row.id, customerId: row.customerId });
        queued += 1;
      }
    }
    return queued;
  }

  /**
   * Removes what must not be stored from outside text: card numbers and approval links
   * from any text, and from a call report also the details that were given to that office
   * (her date of birth and insurance), which a report may repeat back.
   */
  private async cleaned(tx: Tx, event: InboundEvent): Promise<InboundEvent> {
    if (event.type === "message.received") {
      return { ...event, body: redactInbound(event.body) };
    }
    if (event.type === "call.ended") {
      const [call] = await tx
        .select({ customerId: calls.customerId, sharedSealed: calls.sharedSealed })
        .from(calls)
        .where(eq(calls.id, event.callId))
        .limit(1);
      const secrets: string[] = [];
      let unreadable = false;
      if (call) {
        // What this call gave out, which is what its report can repeat, even if she has
        // changed a detail since. Her current details are removed as well.
        const current = await tx
          .select({ ciphertext: sensitiveDetails.ciphertext })
          .from(sensitiveDetails)
          .where(eq(sensitiveDetails.customerId, call.customerId));
        for (const sealed of [...call.sharedSealed, ...current.map((row) => row.ciphertext)]) {
          try {
            secrets.push(this.deps.vault.open(sealed));
          } catch {
            // Sealed with a key this process does not have, so it cannot be looked for.
            unreadable = true;
          }
        }
      }
      // If a detail cannot be read, the report cannot be checked for it. The words are
      // then withheld altogether, and only the outcome is kept.
      const summary = unreadable
        ? REPORT_WITHHELD
        : scrubValues(redactInbound(event.outcome.summary), secrets);
      return { ...event, outcome: { ...event.outcome, summary } };
    }
    return event;
  }

  private async resolveCustomer(tx: Tx, event: InboundEvent): Promise<string | undefined> {
    switch (event.type) {
      case "message.received": {
        const [known] = await tx
          .select({ customerId: customerIdentities.customerId })
          .from(customerIdentities)
          .where(
            and(eq(customerIdentities.kind, "phone"), eq(customerIdentities.value, event.from)),
          )
          .limit(1);
        if (known) {
          return known.customerId;
        }
        // Two first texts from one number can arrive together. They take turns here, so
        // the second finds the account the first one made.
        await lockKey(tx, `phone:${event.from}`);
        const [made] = await tx
          .select({ customerId: customerIdentities.customerId })
          .from(customerIdentities)
          .where(
            and(eq(customerIdentities.kind, "phone"), eq(customerIdentities.value, event.from)),
          )
          .limit(1);
        if (made) {
          return made.customerId;
        }
        // Her first text is her agreement to be texted. It creates her account.
        const now = this.deps.clock.now();
        const [customer] = await tx.insert(customers).values({ createdAt: now }).returning();
        if (!customer) {
          return undefined;
        }
        await tx.insert(customerIdentities).values({
          customerId: customer.id,
          kind: "phone",
          value: event.from,
          verifiedAt: now,
        });
        await tx.insert(customerCards).values({ customerId: customer.id, data: {} });
        return customer.id;
      }
      case "call.ended": {
        // Matched by our own call id, which is stored before the call is placed.
        const [call] = await tx
          .select({ customerId: calls.customerId })
          .from(calls)
          .where(eq(calls.id, event.callId))
          .limit(1);
        return call?.customerId;
      }
      case "timer.fired":
      case "approval.granted": {
        const [customer] = await tx
          .select({ id: customers.id })
          .from(customers)
          .where(eq(customers.id, event.customerId))
          .limit(1);
        return customer?.id;
      }
    }
  }
}
