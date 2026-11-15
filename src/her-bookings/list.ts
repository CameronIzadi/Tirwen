// Her list: what she has coming up, read from stored rows. Three kinds of thing can be on
// it, and each keeps the mark of where it came from, in the text she gets and in what the
// model is shown.

import { and, asc, desc, eq, gt, inArray } from "drizzle-orm";
import { CallPayload } from "../actions/payloads.js";
import { cleanLabel } from "../booking/clean.js";
import type { Tx } from "../db/client.js";
import { actions, appointments, businesses, calls, ownEntries } from "../db/schema.js";
import { redactInbound } from "../secrets/redact.js";
import {
  type DirectWords,
  type EntryWords,
  listText,
  listWhen,
  type PhoneWords,
} from "./wording.js";

/** The most rows of each kind one list reads. */
export const MAX_ROWS = 50;
/** How long a phone booking stays on her list after the call ended. Code cannot know when it is over. */
const PHONE_BOOKING_SHOWN_MS = 30 * 86_400_000;
/** The most ended calls looked through for ones that ended as booked. */
const MAX_CALLS_READ = 200;

export interface DirectItem extends DirectWords {
  kind: "direct";
  appointmentId: string;
}

export interface OwnItem extends EntryWords {
  kind: "own";
  entryId: string;
  callId: string | null;
}

export interface PhoneItem extends PhoneWords {
  kind: "phone";
  callId: string;
}

export interface HerList {
  /** Direct bookings and her own entries, in order of time. */
  timed: (DirectItem | OwnItem)[];
  /** Phone bookings, newest call first. They have no time of their own. */
  phone: PhoneItem[];
}

/**
 * The name of one of her businesses, as her list shows it. The name is the model's word for
 * what she wrote, so it is held to the same rule as any other name that is shown.
 */
export function businessLabel(name: string | null | undefined): string {
  return cleanLabel(name, 120) || "the business";
}

// A clock time standing as a word of its own, such as "5:30", "5:30pm" or "17:05,".
const CLOCK_TIME = /^\d{1,2}:\d\d(?:am|pm)?[.,)]?$/i;

/**
 * What someone said in a sentence, made safe to show: the report of a call, and what she
 * asked the call for. It is cleaned word by word like any name from outside. The one
 * difference is that a clock time keeps its colon: a name has no use for a colon, but a
 * report is mostly about a time, and "5 30" reads badly. Only a whole word made of nothing
 * but one or two digits, a colon and two digits is kept that way, so no link, placeholder
 * or markup can ride on it.
 */
export function cleanSaid(value: unknown, max: number): string {
  if (typeof value !== "string") {
    return "";
  }
  const words = value
    .split(/\s+/)
    .map((word) => (CLOCK_TIME.test(word) ? word : cleanLabel(word, max)))
    .filter((word) => word !== "");
  return Array.from(words.join(" ")).slice(0, Math.max(0, max)).join("").trim();
}

/** The names of the businesses these calls went to, by call id. Call inside her scope. */
export async function callBusinessNames(
  tx: Tx,
  callIds: readonly string[],
): Promise<Map<string, string>> {
  if (callIds.length === 0) {
    return new Map();
  }
  const rows = await tx
    .select({ id: calls.id, name: businesses.name })
    .from(calls)
    .innerJoin(businesses, eq(calls.businessId, businesses.id))
    .where(inArray(calls.id, [...callIds]));
  return new Map(rows.map((row) => [row.id, businessLabel(row.name)]));
}

/** Everything on her list at this moment. Call inside her scope: row security keeps it to her rows. */
export async function loadHerList(tx: Tx, now: Date): Promise<HerList> {
  const booked = await tx
    .select()
    .from(appointments)
    .where(
      and(
        inArray(appointments.status, ["booked", "unknown", "cancel_unknown"]),
        gt(appointments.startsAt, now),
      ),
    )
    .orderBy(asc(appointments.startsAt), asc(appointments.id))
    .limit(MAX_ROWS);
  const direct: DirectItem[] = booked.map((row) => ({
    kind: "direct",
    appointmentId: row.id,
    businessName: row.businessName,
    serviceName: row.serviceName,
    staffName: row.staffName,
    startsAt: row.startsAt,
    timezone: row.timezone,
    status: row.status === "unknown" || row.status === "cancel_unknown" ? row.status : "booked",
  }));

  const entries = await tx
    .select()
    .from(ownEntries)
    .where(and(eq(ownEntries.status, "confirmed"), gt(ownEntries.startsAt, now)))
    .orderBy(asc(ownEntries.startsAt), asc(ownEntries.id))
    .limit(MAX_ROWS);
  const phonedAt = await callBusinessNames(
    tx,
    entries.flatMap((entry) => (entry.callId ? [entry.callId] : [])),
  );
  const own: OwnItem[] = entries.map((entry) => ({
    kind: "own",
    entryId: entry.id,
    callId: entry.callId,
    title: entry.title,
    place: entry.place,
    startsAt: entry.startsAt,
    timezone: entry.timezone,
    phoneBusiness: entry.callId ? (phonedAt.get(entry.callId) ?? "the business") : null,
  }));

  const ended = await tx
    .select({
      id: calls.id,
      outcome: calls.outcome,
      business: businesses.name,
      payload: actions.payload,
    })
    .from(calls)
    .innerJoin(businesses, eq(calls.businessId, businesses.id))
    .innerJoin(actions, eq(calls.actionId, actions.id))
    .where(
      and(
        eq(calls.status, "ended"),
        gt(calls.endedAt, new Date(now.getTime() - PHONE_BOOKING_SHOWN_MS)),
      ),
    )
    .orderBy(desc(calls.endedAt), desc(calls.id))
    .limit(MAX_CALLS_READ);
  const reportedBooked = ended.filter((call) => call.outcome?.result === "booked");
  // An entry she put on her list for a call stands in for the call's own line, and goes on
  // doing so after she corrects or removes it. One that was never read back to her does not.
  const linked =
    reportedBooked.length === 0
      ? []
      : await tx
          .select({ callId: ownEntries.callId })
          .from(ownEntries)
          .where(
            and(
              inArray(
                ownEntries.callId,
                reportedBooked.map((call) => call.id),
              ),
              inArray(ownEntries.status, ["confirmed", "replaced", "removed"]),
            ),
          );
  const hidden = new Set(linked.map((row) => row.callId));
  const phone: PhoneItem[] = [];
  for (const call of reportedBooked) {
    const asked = CallPayload.safeParse(call.payload);
    if (hidden.has(call.id) || !asked.success || phone.length >= MAX_ROWS) {
      continue;
    }
    phone.push({
      kind: "phone",
      callId: call.id,
      business: businessLabel(call.business),
      // What she asked for is the model's wording of her request, and the report is the
      // voice provider's wording of what a business said. Both are cleaned like any name
      // from outside before they are shown.
      service: cleanSaid(asked.data.service, 80) || "an appointment",
      askedFor: cleanSaid(asked.data.when, 80) || "a time that was not written down",
      report: cleanSaid(call.outcome?.summary, 160),
    });
  }

  const timed = [...direct, ...own].sort(
    (a, b) => a.startsAt.getTime() - b.startsAt.getTime() || a.kind.localeCompare(b.kind),
  );
  return { timed, phone };
}

/** The list text she is sent, in fixed wording. */
export function herListText(list: HerList, now: Date): string {
  return listText(list.timed, list.phone, now);
}

/** A phone booking as the model is shown it: a claim from outside, with the call it came from. */
export function phoneForModel(item: PhoneItem): Record<string, unknown> {
  return {
    call_id: item.callId,
    business: item.business,
    asked_for: { service: item.service, when: item.askedFor },
    report: redactInbound(item.report),
  };
}

/** The same list, shaped for the model, with the id of each thing and where it came from. */
export function herListForModel(list: HerList, now: Date): Record<string, unknown>[] {
  return [
    ...list.timed.map((item) =>
      item.kind === "direct"
        ? {
            source: "booked_by_tirwen",
            appointment_id: item.appointmentId,
            business: item.businessName,
            service: item.serviceName,
            person: item.staffName,
            starts_at: item.startsAt.toISOString(),
            when: listWhen(item.startsAt, item.timezone, now),
            status:
              item.status === "booked"
                ? "booked"
                : item.status === "unknown"
                  ? "not_confirmed"
                  : "cancellation_not_confirmed",
          }
        : {
            source: "her_own_entry",
            entry_id: item.entryId,
            title: item.title,
            place: item.place,
            starts_at: item.startsAt.toISOString(),
            when: listWhen(item.startsAt, item.timezone, now),
            ...(item.phoneBusiness
              ? {
                  booked_by_phone_at: item.phoneBusiness,
                  call_id: item.callId,
                  time_is: "the business's report, not checked",
                }
              : {}),
          },
    ),
    ...list.phone.map((item) => ({ source: "phone_call_report", ...phoneForModel(item) })),
  ];
}
