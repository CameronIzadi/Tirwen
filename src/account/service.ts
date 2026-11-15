// Her account on the website: sign-ups, sign-in links and sessions.
//
// This is the one file that reaches the three tables behind the website. None of them
// has a grant for the run role, so every query here runs as the owner, through
// systemRun, and a link or a session is found by its hash before any customer is known.
// That is why this file is on the short list in test/architecture.test.ts. Nothing here is
// handed to a tool, and no tool can ask for a link.

import { timingSafeEqual } from "node:crypto";
import { and, count, desc, eq, gt, isNotNull, isNull, lt, or } from "drizzle-orm";
import type { Outbox } from "../actions/outbox.js";
import { allowSignInLink } from "../agent/policy.js";
import type { Clock } from "../core/clock.js";
import { idempotencyKey, newToken, sha256Hex } from "../core/ids.js";
import type { Db } from "../db/client.js";
import {
  customerPhone,
  ensureCustomerConversation,
  lockCustomer,
  lockKey,
  setImprovementUse,
} from "../db/queries.js";
import {
  actions,
  customerIdentities,
  customers,
  signinLinks,
  signups,
  webSessions,
} from "../db/schema.js";
import { customerScope, systemRun } from "../db/scope.js";
import type { Vault } from "../secrets/vault.js";
import { secretPlaceholder } from "../secrets/vault.js";
import { maskPhone } from "./phone.js";
import { cleanSignUpName, storeSignUp, sweepSignUps } from "./signups.js";

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

/** How long a sign-in link works, counted from when it was asked for. */
export const LINK_LIFE_MINUTES = 10;
/** A link's text that has not gone out this long after it was asked for is not sent. */
const LINK_SEND_WITHIN_MS = 2 * MINUTE_MS;
export const LINKS_PER_HOUR = 3;
export const LINKS_PER_DAY = 10;
export const SESSION_LIFE_MS = 30 * DAY_MS;
export const SESSION_IDLE_MS = 14 * DAY_MS;
/** How often a session's last use is written down. Not on every page, to spare the writes. */
const SESSION_TOUCH_MS = 5 * MINUTE_MS;
/** Sign-ups one network address may make in a day, and all addresses together. */
export const SIGNUPS_PER_ADDRESS = 10;
export const SIGNUPS_IN_ALL = 2000;

/** The words of the text that carries the link. Fixed, with the link put in at send time. */
export const SIGNIN_TEXT = `Your Tirwen sign-in link: ${secretPlaceholder("signin_link")} It works once and expires in ${LINK_LIFE_MINUTES} minutes. If you did not ask for it, ignore this text.`;

/**
 * Where a texted sign-in link points. A path of its own that no shop's address has, so
 * that the filter which removes a pasted sign-in link from her texts (src/secrets/redact.ts,
 * which spells this path out) can never take a shop's link for one.
 */
export const SIGNIN_LINK_PATH = "/sign-in-link";

/** A token or a session's secret as newToken makes it: 32 random bytes, base64url. */
const SECRET_SHAPE = /^[A-Za-z0-9_-]{43}$/;

export interface AccountDeps {
  db: Db;
  clock: Clock;
  vault: Vault;
  outbox: Outbox;
  /** Where the pages are served, such as https://tirwen.example. */
  baseUrl: string;
}

export interface Session {
  customerId: string;
  /** What every form on a signed-in page must carry back. */
  formToken: string;
}

export type SignUpResult = { ok: true; code: string } | { ok: false; reason: "name" | "limit" };

/** The token a signed-in form carries. Worked out from the session's secret, so nothing is stored. */
function formTokenFor(secret: string): string {
  return sha256Hex(`tirwen form token\u001f${secret}`);
}

export class Account {
  /** Requests for a link that are still being worked on. Tests wait for them. */
  private readonly pending = new Set<Promise<void>>();

  constructor(private readonly deps: AccountDeps) {}

  /**
   * Takes a sign-up. The limits are counted in the database, one request at a time, so
   * two that arrive together cannot both slip under one.
   */
  async signUp(typedName: unknown, address: string | undefined): Promise<SignUpResult> {
    const name = cleanSignUpName(typedName);
    if (!name) {
      return { ok: false, reason: "name" };
    }
    const now = this.deps.clock.now();
    const addressHash =
      address === undefined
        ? undefined
        : this.deps.vault.keyedHash("tirwen sign-up address", address);
    return systemRun(this.deps.db, async (tx): Promise<SignUpResult> => {
      await lockKey(tx, "tirwen sign-ups");
      await sweepSignUps(tx, now);
      const since = new Date(now.getTime() - DAY_MS);
      const [all] = await tx
        .select({ total: count() })
        .from(signups)
        .where(gt(signups.createdAt, since));
      if ((all?.total ?? 0) >= SIGNUPS_IN_ALL) {
        return { ok: false, reason: "limit" };
      }
      if (addressHash !== undefined) {
        const [own] = await tx
          .select({ total: count() })
          .from(signups)
          .where(and(eq(signups.addressHash, addressHash), gt(signups.createdAt, since)));
        if ((own?.total ?? 0) >= SIGNUPS_PER_ADDRESS) {
          return { ok: false, reason: "limit" };
        }
      }
      return { ok: true, code: await storeSignUp(tx, { name, addressHash, now }) };
    });
  }

  /**
   * Asks for a sign-in link for a number. Returns at once and says nothing: the work goes
   * on behind the answer, so that the page comes back the same, and as fast, whether or
   * not the number is a customer's. Nothing about the number is logged.
   */
  requestLink(phone: string): void {
    const work: Promise<void> = this.sendLink(phone)
      .catch((error: unknown) => {
        // The class only. A database error carries the values of its query, and one of
        // them here is the number.
        const kind = error instanceof Error ? error.constructor.name : typeof error;
        console.error(
          `account: a request for a sign-in link failed (${/^\w{1,60}$/.test(kind) ? kind : "Error"})`,
        );
      })
      .finally(() => {
        this.pending.delete(work);
      });
    this.pending.add(work);
  }

  /** Resolves when every request for a link made so far has been dealt with. For tests. */
  async settled(): Promise<void> {
    await Promise.all([...this.pending]);
  }

  private async sendLink(phone: string): Promise<void> {
    const [identity] = await systemRun(this.deps.db, (tx) =>
      tx
        .select({ customerId: customerIdentities.customerId })
        .from(customerIdentities)
        .where(
          and(
            eq(customerIdentities.kind, "phone"),
            eq(customerIdentities.value, phone),
            isNotNull(customerIdentities.verifiedAt),
          ),
        )
        .limit(1),
    );
    if (!identity) {
      // Not a customer's number. Tirwen never texts a number that has not texted it.
      return;
    }
    const customerId = identity.customerId;
    const scope = customerScope(this.deps.db, customerId);
    // Her thread is found inside her own scope: asked as the owner, the same question
    // would look across every customer's messages.
    const conversationId = await scope.run((tx) => ensureCustomerConversation(tx, customerId));
    const now = this.deps.clock.now();
    const actionId = await systemRun(this.deps.db, async (tx) => {
      // Requests for one customer take turns, so the limits cannot be raced.
      await lockCustomer(tx, customerId);
      const [inDay] = await tx
        .select({ total: count() })
        .from(signinLinks)
        .where(
          and(
            eq(signinLinks.customerId, customerId),
            gt(signinLinks.createdAt, new Date(now.getTime() - DAY_MS)),
          ),
        );
      const [inHour] = await tx
        .select({ total: count() })
        .from(signinLinks)
        .where(
          and(
            eq(signinLinks.customerId, customerId),
            gt(signinLinks.createdAt, new Date(now.getTime() - 60 * MINUTE_MS)),
          ),
        );
      if ((inDay?.total ?? 0) >= LINKS_PER_DAY || (inHour?.total ?? 0) >= LINKS_PER_HOUR) {
        return undefined;
      }
      // The provider said her last text did not reach her. This one would not either.
      const [last] = await tx
        .select({ undeliveredAt: actions.undeliveredAt })
        .from(actions)
        .where(
          and(
            eq(actions.customerId, customerId),
            eq(actions.kind, "message.send"),
            eq(actions.status, "sent"),
          ),
        )
        .orderBy(desc(actions.sentAt), desc(actions.createdAt))
        .limit(1);
      if (last?.undeliveredAt) {
        return undefined;
      }
      const token = newToken();
      const [link] = await tx
        .insert(signinLinks)
        .values({
          customerId,
          tokenHash: sha256Hex(token),
          expiresAt: new Date(now.getTime() + LINK_LIFE_MINUTES * MINUTE_MS),
          createdAt: now,
        })
        .returning({ id: signinLinks.id });
      if (!link) {
        throw new Error("could not store the sign-in link");
      }
      // The link and the text that carries it are written in one step, and the text is
      // on record before anything is sent. Only the sealed link is stored.
      const { action } = await this.deps.outbox.record(tx, {
        customerId,
        kind: "signin.link",
        idempotencyKey: idempotencyKey("signin-link", link.id),
        payload: {
          conversationId,
          body: SIGNIN_TEXT,
          sealed: {
            signin_link: this.deps.vault.seal(
              `${this.deps.baseUrl.replace(/\/$/, "")}${SIGNIN_LINK_PATH}/${token}`,
            ),
          },
          sendBy: new Date(now.getTime() + LINK_SEND_WITHIN_MS).toISOString(),
        },
        status: "approved",
        grant: allowSignInLink(),
      });
      return action.id;
    });
    if (actionId) {
      // If this send does not happen now, housekeeping finds the text too old and drops it.
      await this.deps.outbox.dispatch(scope, actionId);
    }
  }

  /** Whether a link could still be used. Changes nothing: a preview may fetch the page. */
  async linkIsLive(token: string): Promise<boolean> {
    if (!SECRET_SHAPE.test(token)) {
      return false;
    }
    const now = this.deps.clock.now();
    const [row] = await systemRun(this.deps.db, (tx) =>
      tx
        .select({ id: signinLinks.id })
        .from(signinLinks)
        .where(
          and(
            eq(signinLinks.tokenHash, sha256Hex(token)),
            isNull(signinLinks.usedAt),
            gt(signinLinks.expiresAt, now),
          ),
        )
        .limit(1),
    );
    return row !== undefined;
  }

  /**
   * The tap. Uses the link up and starts a session, both or neither. Returns the new
   * session's secret, which goes into the cookie and is stored only as a hash. A used,
   * expired and unknown link all return undefined.
   */
  async redeemLink(token: string): Promise<string | undefined> {
    if (!SECRET_SHAPE.test(token)) {
      return undefined;
    }
    const now = this.deps.clock.now();
    return systemRun(this.deps.db, async (tx) => {
      // Only one tap can win this update.
      const [used] = await tx
        .update(signinLinks)
        .set({ usedAt: now })
        .where(
          and(
            eq(signinLinks.tokenHash, sha256Hex(token)),
            isNull(signinLinks.usedAt),
            gt(signinLinks.expiresAt, now),
          ),
        )
        .returning({ customerId: signinLinks.customerId });
      if (!used) {
        return undefined;
      }
      const secret = newToken();
      await tx.insert(webSessions).values({
        customerId: used.customerId,
        secretHash: sha256Hex(secret),
        expiresAt: new Date(now.getTime() + SESSION_LIFE_MS),
        lastUsedAt: now,
        createdAt: now,
      });
      return secret;
    });
  }

  /** The session a cookie's value names, if it is still good. */
  async session(secret: string | undefined): Promise<Session | undefined> {
    if (secret === undefined || !SECRET_SHAPE.test(secret)) {
      return undefined;
    }
    const now = this.deps.clock.now();
    const row = await systemRun(this.deps.db, async (tx) => {
      const [found] = await tx
        .select({
          id: webSessions.id,
          customerId: webSessions.customerId,
          lastUsedAt: webSessions.lastUsedAt,
        })
        .from(webSessions)
        .where(
          and(
            eq(webSessions.secretHash, sha256Hex(secret)),
            isNull(webSessions.endedAt),
            gt(webSessions.expiresAt, now),
            gt(webSessions.lastUsedAt, new Date(now.getTime() - SESSION_IDLE_MS)),
          ),
        )
        .limit(1);
      if (found && now.getTime() - found.lastUsedAt.getTime() > SESSION_TOUCH_MS) {
        await tx.update(webSessions).set({ lastUsedAt: now }).where(eq(webSessions.id, found.id));
      }
      return found;
    });
    return row ? { customerId: row.customerId, formToken: formTokenFor(secret) } : undefined;
  }

  /** Whether a form carried the token of this session. Compared in constant time. */
  formTokenMatches(session: Session, given: unknown): boolean {
    if (typeof given !== "string") {
      return false;
    }
    const a = Buffer.from(sha256Hex(given), "hex");
    const b = Buffer.from(sha256Hex(session.formToken), "hex");
    return timingSafeEqual(a, b);
  }

  /** What her settings page shows. Read inside her own scope. */
  async settings(
    customerId: string,
  ): Promise<{ maskedPhone: string | undefined; improvementOn: boolean } | undefined> {
    return customerScope(this.deps.db, customerId).run(async (tx) => {
      const [her] = await tx
        .select({ offAt: customers.improvementOffAt })
        .from(customers)
        .where(eq(customers.id, customerId))
        .limit(1);
      if (!her) {
        return undefined;
      }
      const phone = await customerPhone(tx);
      return {
        maskedPhone: phone === undefined ? undefined : maskPhone(phone),
        improvementOn: her.offAt === null,
      };
    });
  }

  /**
   * Turns the use of her conversations to improve Tirwen off or on, as the owner role. The
   * customer id must come from the session and from nowhere else.
   */
  async setImprovement(customerId: string, on: boolean): Promise<boolean> {
    return systemRun(this.deps.db, (tx) =>
      setImprovementUse(tx, customerId, on, this.deps.clock.now()),
    );
  }

  /** Ends the one session a cookie's value names. Her other sessions go on. */
  async signOut(secret: string | undefined): Promise<void> {
    if (secret === undefined || !SECRET_SHAPE.test(secret)) {
      return;
    }
    await systemRun(this.deps.db, (tx) =>
      tx
        .update(webSessions)
        .set({ endedAt: this.deps.clock.now() })
        .where(and(eq(webSessions.secretHash, sha256Hex(secret)), isNull(webSessions.endedAt))),
    );
  }

  /** Removes what is over: old sign-ups, old links and sessions that have ended. */
  async sweep(): Promise<void> {
    const now = this.deps.clock.now();
    await systemRun(this.deps.db, async (tx) => {
      await sweepSignUps(tx, now);
      // A link is kept for two days after it was made, because the daily limit counts them.
      await tx
        .delete(signinLinks)
        .where(lt(signinLinks.createdAt, new Date(now.getTime() - 2 * DAY_MS)));
      await tx
        .delete(webSessions)
        .where(
          or(
            isNotNull(webSessions.endedAt),
            lt(webSessions.expiresAt, now),
            lt(webSessions.lastUsedAt, new Date(now.getTime() - SESSION_IDLE_MS)),
          ),
        );
    });
  }
}
