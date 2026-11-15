// The small decisions of a watch, as plain functions: how one open time is named in a
// snapshot, which times count, and which are new. Code compares snapshots with these, so
// that nothing runs for her unless something moved. See docs/timers.md.

import { MOST_RETURNED } from "../booking/desk.js";
import type { OpenSlot } from "../booking/types.js";

/**
 * An answer of this many times is as many as the desk ever returns. More may be open than
 * it shows, so such an answer cannot be compared with a snapshot.
 */
export const FULL_ANSWER = MOST_RETURNED;

// Platform ids cannot hold control characters (cleanRef refuses them), so this one can
// stand between the parts of a key and never inside one.
const SEP = "\u001f";

/** One open time as a snapshot holds it: the service, the person and the start. */
export function slotKey(slot: Pick<OpenSlot, "serviceId" | "staffId" | "startsAt">): string {
  return [slot.serviceId, slot.staffId, slot.startsAt.toISOString()].join(SEP);
}

function parts(key: string): [string, string, string] | undefined {
  const [serviceId, staffId, start, ...more] = key.split(SEP);
  if (serviceId === undefined || staffId === undefined || start === undefined || more.length > 0) {
    return undefined;
  }
  return [serviceId, staffId, start];
}

/** The start instant of a key, or undefined if it cannot be read. */
export function keyStart(key: string): Date | undefined {
  const start = parts(key)?.[2];
  if (start === undefined) {
    return undefined;
  }
  const at = new Date(start);
  // Only the form slotKey writes is taken, so a key reads back to exactly one instant.
  return Number.isNaN(at.getTime()) || at.toISOString() !== start ? undefined : at;
}

/** The service a key is for, or undefined if the key cannot be read. */
export function keyService(key: string): string | undefined {
  return keyStart(key) === undefined ? undefined : parts(key)?.[0];
}

/** Whether she could book this time. One that needs a deposit she could not: payments are not built. */
export function bookable(slot: Pick<OpenSlot, "terms">): boolean {
  return slot.terms.depositCents === 0;
}

/**
 * The keys in `current` that are not in `snapshot`, earliest start first. A key that
 * cannot be read is left out: there would be no time to show her.
 */
export function newKeys(current: readonly string[], snapshot: readonly string[]): string[] {
  const seen = new Set(snapshot);
  const fresh: { key: string; at: number }[] = [];
  for (const key of new Set(current)) {
    const start = keyStart(key);
    if (!seen.has(key) && start !== undefined) {
      fresh.push({ key, at: start.getTime() });
    }
  }
  return fresh
    .sort((a, b) => a.at - b.at || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .map((entry) => entry.key);
}
