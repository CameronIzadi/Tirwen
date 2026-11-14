// The small decisions made while looking for open times: which of a business's services is
// the one she asked for, and which of the times found are shown. Plain functions, so each
// can be tested by itself.

/** A name as lower-case words. The same rule policy uses for business names. */
function words(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(" ")
    .filter((word) => word.length > 0);
}

/**
 * Whether a service on a business's list is the one asked for: every word of the request
 * must be a whole word of the service's name. "haircut" finds "Haircut" and "Women's
 * Haircut", and does not find "Hair Color".
 */
export function matchesService(wanted: string, serviceName: string): boolean {
  const asked = words(wanted);
  if (asked.length === 0) {
    return false;
  }
  const offered = new Set(words(serviceName));
  return asked.every((word) => offered.has(word));
}

export interface FoundSlot {
  /** The connected business's id in the directory. */
  businessId: string;
  businessName: string;
  serviceId: string;
  staffId: string;
  staffName: string;
  startsAt: Date;
}

/**
 * Picks the times to show her: the earliest first, no time twice, at most `perBusiness`
 * from one place and `most` in all. The order is fixed by the values themselves, so the
 * same times always come out in the same order however the businesses answered.
 */
export function chooseSlots<T extends FoundSlot>(
  found: readonly T[],
  most: number,
  perBusiness: number,
): T[] {
  const ordered = [...found].sort(
    (a, b) =>
      a.startsAt.getTime() - b.startsAt.getTime() ||
      a.businessName.localeCompare(b.businessName, "en") ||
      a.businessId.localeCompare(b.businessId, "en") ||
      a.staffName.localeCompare(b.staffName, "en") ||
      a.staffId.localeCompare(b.staffId, "en") ||
      a.serviceId.localeCompare(b.serviceId, "en"),
  );
  const seen = new Set<string>();
  const taken = new Map<string, number>();
  const chosen: T[] = [];
  for (const slot of ordered) {
    if (chosen.length >= most) {
      break;
    }
    // The same person at the same start for the same service is one time. Two services
    // at that time are two offers: they differ in what she gets and what it costs.
    const key = [slot.businessId, slot.staffId, slot.serviceId, slot.startsAt.getTime()].join(
      "\u001f",
    );
    const count = taken.get(slot.businessId) ?? 0;
    if (seen.has(key) || count >= perBusiness) {
      continue;
    }
    seen.add(key);
    taken.set(slot.businessId, count + 1);
    chosen.push(slot);
  }
  return chosen;
}
