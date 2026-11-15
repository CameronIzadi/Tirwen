import { and, eq, gt, isNull } from "drizzle-orm";
import { BookingPayload, CallPayload, CancelPayload } from "../actions/payloads.js";
import type { Clock } from "../core/clock.js";
import { actionDigest, newToken, sha256Hex } from "../core/ids.js";
import type { Db, Tx } from "../db/client.js";
import { endApprovals, listIsTaken, lockCustomer } from "../db/queries.js";
import { actions, appointments, approvals, businesses, offers } from "../db/schema.js";
import { customerScope, systemRun } from "../db/scope.js";
import { approvePickAtTap } from "../places/store.js";
import type { Vault } from "../secrets/vault.js";

type ActionRow = typeof actions.$inferSelect;

export interface ApprovalSummary {
  title: string;
  lines: string[];
  amountCents?: number;
}

export interface ApprovalView {
  state: "pending" | "used" | "expired";
  summary: ApprovalSummary;
  expiresAt: Date;
}

export type RedeemResult =
  | { ok: true; approvalId: string; actionId: string; customerId: string }
  // A second tap on a used link. The ids let the caller make sure the release was queued.
  | { ok: false; reason: "used"; approvalId: string; actionId: string; customerId: string }
  | { ok: false; reason: "not_found" | "expired" | "no_longer_waiting" | "changed" };

export interface ApprovalsDeps {
  db: Db;
  clock: Clock;
  vault: Vault;
  /** Where the approval pages are served, such as https://tirwen.example. */
  baseUrl: string;
  ttlMinutes: number;
}

class Refused extends Error {
  constructor(readonly reason: "no_longer_waiting" | "changed") {
    super(reason);
  }
}

/** Whether one of her appointments is still booked with its time ahead. Call inside her scope. */
async function stillBooked(tx: Tx, appointmentId: string, now: Date): Promise<boolean> {
  const [row] = await tx
    .select({ status: appointments.status, startsAt: appointments.startsAt })
    .from(appointments)
    .where(eq(appointments.id, appointmentId))
    .limit(1);
  return row !== undefined && row.status === "booked" && row.startsAt > now;
}

/**
 * One approval releases one stored action.
 *
 * The link's token is random and is never stored: only its hash is. The link itself is
 * sealed by the vault and put into the text by code at send time, so it never enters the
 * message history or the model's context. A link works once and expires. It is tied to a
 * fingerprint of the action, so it cannot release an action that has changed since.
 *
 * Whoever holds a live link can approve. That is the limit of this design.
 */
export class Approvals {
  constructor(private readonly deps: ApprovalsDeps) {}

  /** Stores an approval for an action that is waiting. Call inside the customer's scope. */
  async create(
    tx: Tx,
    input: { action: ActionRow; summary: ApprovalSummary },
  ): Promise<{ approvalId: string; sealedLink: string; ttlMinutes: number }> {
    const token = newToken();
    const now = this.deps.clock.now();
    const [row] = await tx
      .insert(approvals)
      .values({
        customerId: input.action.customerId,
        actionId: input.action.id,
        tokenHash: sha256Hex(token),
        actionDigest: actionDigest(input.action.kind, input.action.payload),
        summary: input.summary,
        expiresAt: new Date(now.getTime() + this.deps.ttlMinutes * 60_000),
        createdAt: now,
      })
      .returning({ id: approvals.id });
    if (!row) {
      throw new Error("could not store the approval");
    }
    const link = `${this.deps.baseUrl.replace(/\/$/, "")}/a/${token}`;
    return {
      approvalId: row.id,
      sealedLink: this.deps.vault.seal(link),
      ttlMinutes: this.deps.ttlMinutes,
    };
  }

  /** The link she can still use for this action, if there is one. Call inside her scope. */
  async liveApproval(tx: Tx, actionId: string): Promise<{ id: string } | undefined> {
    const [row] = await tx
      .select({ id: approvals.id })
      .from(approvals)
      .where(
        and(
          eq(approvals.actionId, actionId),
          isNull(approvals.usedAt),
          gt(approvals.expiresAt, this.deps.clock.now()),
        ),
      )
      .limit(1);
    return row;
  }

  /** Whether this one link is unused and has time left. Call inside her scope. */
  async isLive(tx: Tx, approvalId: string): Promise<boolean> {
    const [row] = await tx
      .select({ id: approvals.id })
      .from(approvals)
      .where(
        and(
          eq(approvals.id, approvalId),
          isNull(approvals.usedAt),
          gt(approvals.expiresAt, this.deps.clock.now()),
        ),
      )
      .limit(1);
    return row !== undefined;
  }

  /** Ends every unused link for an action, so a withdrawn request can no longer be approved. */
  async voidFor(tx: Tx, actionId: string): Promise<void> {
    await endApprovals(tx, actionId, this.deps.clock.now());
  }

  /** What the approval page shows. It comes from the stored approval. */
  async view(token: string): Promise<ApprovalView | undefined> {
    const row = await this.find(token);
    if (!row) {
      return undefined;
    }
    const now = this.deps.clock.now();
    const state = row.usedAt ? "used" : row.expiresAt <= now ? "expired" : "pending";
    return { state, summary: row.summary, expiresAt: row.expiresAt };
  }

  /** The tap. Marks the approval used and the action approved, both or neither. */
  async redeem(token: string): Promise<RedeemResult> {
    const found = await this.find(token);
    if (!found) {
      return { ok: false, reason: "not_found" };
    }
    const now = this.deps.clock.now();
    const scope = customerScope(this.deps.db, found.customerId);
    try {
      return await scope.run(async (tx): Promise<RedeemResult> => {
        // Take turns with anything else deciding for this customer, such as a newer
        // request that is replacing this one.
        await lockCustomer(tx, found.customerId);
        // Only one tap can win this update.
        const [used] = await tx
          .update(approvals)
          .set({ usedAt: now })
          .where(
            and(eq(approvals.id, found.id), isNull(approvals.usedAt), gt(approvals.expiresAt, now)),
          )
          .returning();
        if (!used) {
          // Read it again: another tap may have used it since it was looked up.
          const [current] = await tx
            .select({ usedAt: approvals.usedAt })
            .from(approvals)
            .where(eq(approvals.id, found.id))
            .limit(1);
          if (current?.usedAt) {
            return {
              ok: false,
              reason: "used",
              approvalId: found.id,
              actionId: found.actionId,
              customerId: found.customerId,
            };
          }
          return { ok: false, reason: "expired" };
        }
        const [action] = await tx
          .update(actions)
          .set({ status: "approved", updatedAt: now })
          .where(and(eq(actions.id, used.actionId), eq(actions.status, "awaiting_approval")))
          .returning();
        if (!action) {
          throw new Refused("no_longer_waiting");
        }
        // The page showed one action. Release it only if it is still exactly that action.
        if (actionDigest(action.kind, action.payload) !== used.actionDigest) {
          throw new Refused("changed");
        }
        if (action.kind === "call.place") {
          const payload = CallPayload.parse(action.payload);
          // A call to a place a search found: her tap is her pick of that place. It is
          // still exactly the place the page named, or nothing is approved. Only now is
          // the place's number written to her list.
          if (payload.placeId !== undefined) {
            const pick = await approvePickAtTap(
              tx,
              {
                placeId: payload.placeId,
                toNumber: payload.toNumber,
                businessId: payload.businessId,
                phoneOnFileWas: payload.phoneOnFileWas,
              },
              now,
            );
            if (pick !== "picked") {
              throw new Refused(pick === "changed" ? "changed" : "no_longer_waiting");
            }
          }
          // The page named one number. If the business's number has changed since, her tap
          // does not cover the new one, and nothing is approved.
          const [business] = await tx
            .select({ phone: businesses.phone })
            .from(businesses)
            .where(eq(businesses.id, payload.businessId))
            .limit(1);
          if (business?.phone !== payload.toNumber) {
            throw new Refused("changed");
          }
          // Approval to share health details with an office is granted here and nowhere else.
          if (payload.shareHealth) {
            await tx
              .update(businesses)
              .set({ healthSharingApprovedAt: now })
              .where(
                and(
                  eq(businesses.id, payload.businessId),
                  isNull(businesses.healthSharingApprovedAt),
                ),
              );
          }
        }
        if (action.kind === "booking.make") {
          const payload = BookingPayload.parse(action.payload);
          // The page named one time. Once that time has passed there is nothing left for
          // her tap to release. The outbox checks this again when the booking is sent.
          if (new Date(payload.startsAt) <= now) {
            throw new Refused("no_longer_waiting");
          }
          // Nor is there once the offer has been retired or has run out: she has since
          // booked another time from that list, been sent a newer list, or the day the
          // offer stood for is over. A link never outlives the offer it was made for.
          const [offer] = await tx
            .select({ retiredAt: offers.retiredAt, expiresAt: offers.expiresAt })
            .from(offers)
            .where(eq(offers.id, payload.offerId))
            .limit(1);
          if (!offer || offer.retiredAt || offer.expiresAt <= now) {
            throw new Refused("no_longer_waiting");
          }
          // Nor while another time from the same list is being booked, or may have been.
          if (await listIsTaken(tx, payload.offerId)) {
            throw new Refused("no_longer_waiting");
          }
          // A move's page named the booking to be moved. Once that booking no longer
          // stands there is nothing to move, and the new time is not booked beside it.
          if (payload.moves && !(await stillBooked(tx, payload.moves.appointmentId, now))) {
            throw new Refused("no_longer_waiting");
          }
        }
        if (action.kind === "booking.cancel") {
          const payload = CancelPayload.parse(action.payload);
          // The page named one booking. If it was cancelled another way since, or its time
          // has passed, her tap releases nothing. The outbox checks again when it is sent.
          if (!(await stillBooked(tx, payload.appointmentId, now))) {
            throw new Refused("no_longer_waiting");
          }
        }
        return {
          ok: true,
          approvalId: used.id,
          actionId: action.id,
          customerId: found.customerId,
        };
      });
    } catch (error) {
      if (error instanceof Refused) {
        // The transaction rolled back, so the link is not used up.
        return { ok: false, reason: error.reason };
      }
      throw error;
    }
  }

  /** Looks an approval up by its token. The customer is not known yet, so this is a system read. */
  private async find(token: string) {
    if (!/^[A-Za-z0-9_-]{20,100}$/.test(token)) {
      return undefined;
    }
    const [row] = await systemRun(this.deps.db, (tx) =>
      tx
        .select()
        .from(approvals)
        .where(eq(approvals.tokenHash, sha256Hex(token)))
        .limit(1),
    );
    return row;
  }
}
