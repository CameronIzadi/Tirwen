// A sign-up: a name and a short code, kept for a day. The code is what joins the name she
// typed on the website to the number her first text comes from. Nothing here signs anyone
// in, and nothing here is reachable from a run: the table has no grant for the run role,
// so every function below needs a transaction of the owner role.

import { randomInt } from "node:crypto";
import { and, eq, gt, isNull, lt } from "drizzle-orm";
import { cleanLabel } from "../booking/clean.js";
import { sha256Hex } from "../core/ids.js";
import type { Tx } from "../db/client.js";
import { signups } from "../db/schema.js";

/** How long a sign-up waits for her first text. */
export const SIGNUP_LIFE_MS = 24 * 60 * 60_000;
/** The longest name kept. */
export const NAME_MAX = 40;

// No I, L or O and no 0 or 1: none of these letters and digits can be taken for another
// when she reads the code off the page and types it.
const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

/**
 * The one shape a code has: two groups of four from the alphabet above, joined by a dash.
 * Exported for the code that looks for a sign-up code in her first text, which must look
 * for this shape and nothing looser.
 */
export const SIGNUP_CODE_SHAPE = /[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}/;
const WHOLE_CODE = new RegExp(`^${SIGNUP_CODE_SHAPE.source}$`);

/** A new random code, such as "K7QM-2XHD". */
export function newSignUpCode(): string {
  let code = "";
  for (let i = 0; i < 8; i += 1) {
    code += ALPHABET[randomInt(ALPHABET.length)];
  }
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

/** The text the sign-up button prepares. Fixed wording that ends with the code. */
export function signUpText(code: string): string {
  return `Hi Tirwen! My sign-up code is ${code}`;
}

/** The name as it is kept: cleaned like any name that is later shown to someone, and cut. */
export function cleanSignUpName(value: unknown): string {
  return cleanLabel(value, NAME_MAX);
}

function hashOf(code: string): string {
  return sha256Hex(`tirwen sign-up code\u001f${code}`);
}

/** Stores a sign-up and returns its code, which is kept nowhere. Owner role only. */
export async function storeSignUp(
  tx: Tx,
  input: { name: string; addressHash: string | undefined; now: Date },
): Promise<string> {
  const code = newSignUpCode();
  await tx.insert(signups).values({
    codeHash: hashOf(code),
    name: input.name,
    addressHash: input.addressHash,
    expiresAt: new Date(input.now.getTime() + SIGNUP_LIFE_MS),
    createdAt: input.now,
  });
  return code;
}

/**
 * Takes a sign-up code as it was written in a text. If it is live and unused, marks it
 * used and returns the name it was signed up with. Otherwise changes nothing and returns
 * undefined: a wrong, used and stale code are not told apart.
 *
 * It works in the caller's transaction, so the name can be put on her card in the same
 * step, both or neither. That transaction must be the owner role's: the run role has no
 * right on this table. Letters may arrive in either case. Anything that is not exactly one
 * code is refused without a lookup.
 */
/** What makes a code one that can still be used. Claiming and asking both rest on it. */
const liveCode = (code: string, now: Date) =>
  and(eq(signups.codeHash, hashOf(code)), isNull(signups.usedAt), gt(signups.expiresAt, now));

/**
 * Whether these characters are a sign-up code that could be claimed at this moment.
 * Changes nothing. The router asks this before a text's pictures are fetched, so that
 * nothing is fetched for a number that would be turned away. Owner role only.
 */
export async function isLiveSignUpCode(tx: Tx, codeAsWritten: string, now: Date): Promise<boolean> {
  const code = codeAsWritten.trim().toUpperCase();
  if (!WHOLE_CODE.test(code)) {
    return false;
  }
  const [found] = await tx
    .select({ id: signups.id })
    .from(signups)
    .where(liveCode(code, now))
    .limit(1);
  return found !== undefined;
}

export async function claimSignUp(
  tx: Tx,
  codeAsWritten: string,
  now: Date,
): Promise<{ name: string } | undefined> {
  const code = codeAsWritten.trim().toUpperCase();
  if (!WHOLE_CODE.test(code)) {
    return undefined;
  }
  // Only one text can win this update.
  const [claimed] = await tx
    .update(signups)
    .set({ usedAt: now })
    .where(liveCode(code, now))
    .returning({ name: signups.name });
  return claimed ? { name: claimed.name } : undefined;
}

/**
 * Whether these characters are a sign-up code that is on record: live, used, or stale and
 * not yet swept. Changes nothing. The router asks this to know which code-shaped words in
 * a text are codes, so that it stores none of them. Owner role only.
 */
export async function isSignUpCode(tx: Tx, codeAsWritten: string): Promise<boolean> {
  const code = codeAsWritten.trim().toUpperCase();
  if (!WHOLE_CODE.test(code)) {
    return false;
  }
  const [found] = await tx
    .select({ id: signups.id })
    .from(signups)
    .where(eq(signups.codeHash, hashOf(code)))
    .limit(1);
  return found !== undefined;
}

/** Removes sign-ups whose day is over. Owner role only. */
export async function sweepSignUps(tx: Tx, now: Date): Promise<void> {
  await tx.delete(signups).where(lt(signups.expiresAt, now));
}
