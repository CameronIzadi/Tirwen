// The tools for the things timers come from. Only types are imported from the agent's tool
// registry, which imports this file: a value imported back would make a cycle.

import { and, asc, eq, gt, isNull, or } from "drizzle-orm";
import { z } from "zod";
import { normaliseName } from "../agent/policy.js";
import type { ToolContext, ToolDef, ToolOutput } from "../agent/tools.js";
import { cleanLabel } from "../booking/clean.js";
import type { ConnectedBusinessRow } from "../booking/desk.js";
import { matchesService } from "../booking/search.js";
import type { OfferedService } from "../booking/types.js";
import type { Tx } from "../db/client.js";
import { lockCustomer } from "../db/queries.js";
import { connectedBusinesses, offers, upkeepItems, watches } from "../db/schema.js";
import { safeErrorText } from "../secrets/redact.js";
import { DEFAULT_TIMER_SETTINGS } from "./settings.js";
import { bookable, FULL_ANSWER, slotKey } from "./watch.js";

const stopUpkeep: ToolDef<{ upkeep_id: string }> = {
  name: "stop_upkeep",
  description:
    "Stop the nudges for one of her upkeep items, when she says she no longer wants them. Takes the upkeep_id from what you know.",
  args: z.object({ upkeep_id: z.uuid() }),
  // Only her own message stops a nudge. A report from outside or a timer cannot.
  trust: ["customer"],
  async run(ctx, args) {
    const stopped = await ctx.scope.run((tx) =>
      tx
        .update(upkeepItems)
        .set({ nextDueAt: null })
        .where(eq(upkeepItems.id, args.upkeep_id))
        .returning({ id: upkeepItems.id }),
    );
    return stopped.length > 0
      ? { ok: true }
      : { ok: false, error: "that is not one of her upkeep items" };
  },
};

const DAY_MS = 86_400_000;
/** The most services of one place a watch covers, as for a look. */
const MAX_SERVICES_WATCHED = 2;

const watchArgs = z.object({
  offer_id: z
    .uuid()
    .optional()
    .describe("An open time she was shown. Null when place and service are given."),
  place: z.string().trim().min(1).max(60).optional().describe("Null when offer_id is given."),
  service: z.string().trim().min(1).max(60).optional().describe("Null when offer_id is given."),
  from: z.iso.datetime({ offset: true }),
  to: z.iso.datetime({ offset: true }),
});

type WatchRow = typeof watches.$inferSelect;

/** The services of two watches, compared whatever order they were stored in. */
function sameServices(a: readonly string[], b: readonly string[]): boolean {
  return JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
}

function isLive(watch: WatchRow, now: Date): boolean {
  return watch.endedAt === null && watch.windowTo.getTime() > now.getTime();
}

const UNREACHABLE: ToolOutput = {
  ok: false,
  error:
    "that business's calendar could not be reached just now, so no watch was set. Try again later.",
};

interface WatchTarget {
  business: ConnectedBusinessRow;
  serviceIds: string[];
}

function isTarget(value: WatchTarget | ToolOutput): value is WatchTarget {
  return "business" in value && "serviceIds" in value;
}

/** The most calls of watch_open_times in one run that may reach a business's calendar. */
const MAX_CALLS_THAT_READ = 2;
/** How many calls in each run have reached a calendar. Kept here: the context has no field for it. */
const callsThatRead = new WeakMap<ToolContext, number>();

const SET_UP_ENOUGH: ToolOutput = {
  ok: false,
  error: "this run has already set up watches enough. Stop here.",
};

/**
 * Asked just before each calendar read of one call. The call is counted at its first read,
 * and the answer is no when the run has used up its calls that read.
 */
function readGate(ctx: ToolContext): () => boolean {
  let counted = false;
  return () => {
    if (counted) {
      return true;
    }
    const soFar = callsThatRead.get(ctx) ?? 0;
    if (soFar >= MAX_CALLS_THAT_READ) {
      return false;
    }
    callsThatRead.set(ctx, soFar + 1);
    counted = true;
    return true;
  };
}

type WatchSheHas =
  | { watch: WatchRow; status: "watching" | "already_watching" }
  | { tooMany: number };

/**
 * The watch that answers this request without a new one: the one this same event already
 * made, or a live one that covers what is asked. Failing those, whether she is at her cap.
 * Undefined means a new watch may be made.
 */
async function watchSheHas(
  tx: Tx,
  ctx: ToolContext,
  asked: { businessId: string; serviceIds: readonly string[]; from: Date; to: Date },
  now: Date,
  maxLive: number,
): Promise<WatchSheHas | undefined> {
  const hers = await tx
    .select()
    .from(watches)
    .where(
      or(
        eq(watches.createdByEventId, ctx.eventId),
        and(isNull(watches.endedAt), gt(watches.windowTo, now)),
      ),
    )
    .orderBy(asc(watches.createdAt))
    .limit(200);
  // A re-run of this event must not make a second watch. The watch an earlier try made
  // has the same end, and a start that is no later: a start in the past is moved up to
  // now, so a later try asks for a later one. A second call in one run that asks for an
  // earlier start is asking for more, and is not this watch.
  const mine = hers.find(
    (watch) =>
      watch.createdByEventId === ctx.eventId &&
      watch.connectedBusinessId === asked.businessId &&
      sameServices(watch.serviceIds, asked.serviceIds) &&
      watch.windowTo.getTime() === asked.to.getTime() &&
      watch.windowFrom.getTime() <= asked.from.getTime(),
  );
  if (mine) {
    return { watch: mine, status: "watching" };
  }
  const live = hers.filter((watch) => isLive(watch, now));
  // She already has one only if it covers everything asked for: the whole stretch and
  // every service. A watch for another day is a new watch.
  const standing = live.find(
    (watch) =>
      watch.connectedBusinessId === asked.businessId &&
      watch.windowFrom.getTime() <= asked.from.getTime() &&
      watch.windowTo.getTime() >= asked.to.getTime() &&
      asked.serviceIds.every((serviceId) => watch.serviceIds.includes(serviceId)),
  );
  if (standing) {
    return { watch: standing, status: "already_watching" };
  }
  return live.length >= maxLive ? { tooMany: live.length } : undefined;
}

/** What the model is told about the watch, or about the cap. */
function watchAnswer(made: WatchSheHas, openNow: number | undefined): ToolOutput {
  if ("tooMany" in made) {
    return {
      ok: false,
      error: `she already has ${made.tooMany} watches running, which is the most allowed. One must be stopped with stop_watch before another is set.`,
    };
  }
  return {
    ok: true,
    status: made.status,
    watch_id: made.watch.id,
    place: made.watch.businessName,
    until: made.watch.windowTo.toISOString(),
    // Left out when the business was not asked just now: an old count is not what is open.
    ...(openNow === undefined ? {} : { open_now: openNow }),
    note: [
      "Code will text her the numbered times if a new one opens. Tell her you are watching, and until when.",
      ...(openNow !== undefined && openNow > 0
        ? ["The times that are open now will not be reported as new. find_open_times shows them."]
        : []),
    ].join(" "),
  };
}

/**
 * What a watch is for: one connected business and the platform's own ids for the services.
 * Both come from stored rows and the platform's answer. The model's words only choose
 * among them, and none of them is kept.
 */
async function whatToWatch(
  ctx: ToolContext,
  args: z.infer<typeof watchArgs>,
  mayRead: () => boolean,
): Promise<WatchTarget | ToolOutput> {
  if (args.offer_id !== undefined) {
    const offerId = args.offer_id;
    const found = await ctx.scope.run(async (tx) => {
      const [offer] = await tx.select().from(offers).where(eq(offers.id, offerId)).limit(1);
      // Only a time she was really shown can stand for "more like this one".
      if (!offer || offer.shownSeq === null) {
        return undefined;
      }
      const [business] = await tx
        .select()
        .from(connectedBusinesses)
        .where(eq(connectedBusinesses.id, offer.connectedBusinessId))
        .limit(1);
      return business ? { business, serviceIds: [offer.serviceId] } : undefined;
    });
    return found ?? { ok: false, error: "that is not an open time she was shown" };
  }
  const wanted = normaliseName(args.place ?? "");
  if (wanted.length < 3) {
    return { ok: false, error: "give the business's name, at least three characters of it" };
  }
  const listed = await ctx.scope.run((tx) =>
    tx
      .select()
      .from(connectedBusinesses)
      .where(isNull(connectedBusinesses.disconnectedAt))
      .orderBy(asc(connectedBusinesses.name), asc(connectedBusinesses.id))
      .limit(500),
  );
  const same = listed.filter(
    (place) =>
      normaliseName(place.name) === wanted ||
      (place.alsoCalled !== null && normaliseName(place.alsoCalled) === wanted),
  );
  if (same.length === 0) {
    return {
      ok: false,
      error:
        "no business that takes bookings from Tirwen directly has that name, so it cannot be watched",
    };
  }
  const [business] = same;
  if (same.length > 1 || !business) {
    return {
      ok: false,
      error: "more than one connected business has that name, so it is not clear which to watch",
    };
  }
  if (!mayRead()) {
    return SET_UP_ENOUGH;
  }
  // Asked outside any transaction: a slow calendar must not hold one open.
  let services: OfferedService[];
  try {
    services = await ctx.booking.services(business);
  } catch (error) {
    ctx.toolErrors.push(`watch_open_times: ${business.id}: ${safeErrorText(error)}`);
    return UNREACHABLE;
  }
  const serviceIds = services
    .filter((service) => matchesService(args.service ?? "", service.name))
    .slice(0, MAX_SERVICES_WATCHED)
    .map((service) => service.serviceId);
  if (serviceIds.length === 0) {
    return {
      ok: false,
      error: "that business does not offer a service of that name",
      services_on_offer: services.slice(0, 12).map((service) => service.name),
    };
  }
  return { business, serviceIds };
}

const watchOpenTimes: ToolDef<z.infer<typeof watchArgs>> = {
  name: "watch_open_times",
  description:
    "Use this when she asks to be told if a time opens at a place: an earlier one than she has, or a particular one. Give the stretch of time to watch, as ISO 8601 times with an offset, and either offer_id (an open time she was shown, for more like it) or place and service (the name of a business that takes bookings from Tirwen directly, and the service). Code texts her the numbered times when one opens. It does not report times that are open now: find_open_times shows those.",
  args: watchArgs,
  // Only her own message sets up something that will text her later.
  trust: ["customer"],
  async run(ctx, args) {
    const settings = ctx.timerSettings ?? DEFAULT_TIMER_SETTINGS;
    const now = ctx.clock.now();
    if ((args.offer_id === undefined) === (args.place === undefined)) {
      return { ok: false, error: "give either offer_id or place, and not both" };
    }
    if (args.place !== undefined && args.service === undefined) {
      return { ok: false, error: "give the service to watch for along with the place" };
    }
    // Nothing in the past is watched, whatever stretch the model gave.
    const from = new Date(Math.max(Date.parse(args.from), now.getTime()));
    const to = new Date(args.to);
    if (to.getTime() <= from.getTime()) {
      return { ok: false, error: "that stretch has already passed, or ends before it starts" };
    }
    if (to.getTime() > now.getTime() + settings.watchMaxDays * DAY_MS) {
      return {
        ok: false,
        error: `a watch can end at most ${settings.watchMaxDays} days from now`,
      };
    }

    const mayRead = readGate(ctx);
    const target = await whatToWatch(ctx, args, mayRead);
    if (!isTarget(target)) {
      return target;
    }
    const { business, serviceIds } = target;
    const businessName = cleanLabel(business.name);
    if (!ctx.booking.canBook(business) || businessName === "") {
      return {
        ok: false,
        error: "that business cannot take bookings from Tirwen just now, so it cannot be watched",
      };
    }

    // Asked first with no calendar read at all: a request that makes no new watch must
    // not cost the business a look. The same checks are made again below, under her lock.
    const asked = { businessId: business.id, serviceIds, from, to };
    const early = await ctx.scope.run((tx) =>
      watchSheHas(tx, ctx, asked, now, settings.watchMaxLive),
    );
    if (early) {
      return watchAnswer(early, undefined);
    }
    if (!mayRead()) {
      return SET_UP_ENOUGH;
    }

    // The first snapshot. Times that are open at this moment are not news, so the watch
    // never repeats a list she has just been shown. Taken outside any transaction.
    const snapshot: string[] = [];
    try {
      for (const serviceId of serviceIds) {
        const slots = await ctx.booking.openTimes(business, { serviceId, from, to });
        if (slots.length >= FULL_ANSWER) {
          return {
            ok: false,
            error:
              "too many times are open in that stretch to watch it; use find_open_times, or watch a shorter stretch",
          };
        }
        snapshot.push(...slots.filter(bookable).map(slotKey));
      }
    } catch (error) {
      ctx.toolErrors.push(`watch_open_times: ${business.id}: ${safeErrorText(error)}`);
      return UNREACHABLE;
    }

    const made = await ctx.scope.run(async (tx) => {
      await lockCustomer(tx, ctx.scope.customerId);
      const has = await watchSheHas(tx, ctx, asked, now, settings.watchMaxLive);
      if (has) {
        return has;
      }
      const [watch] = await tx
        .insert(watches)
        .values({
          customerId: ctx.scope.customerId,
          connectedBusinessId: business.id,
          businessName,
          serviceIds,
          windowFrom: from,
          windowTo: to,
          createdByEventId: ctx.eventId,
          snapshot,
          nextPollAt: new Date(now.getTime() + settings.watchPollMinutes * 60_000),
          createdAt: now,
        })
        .returning();
      if (!watch) {
        throw new Error("the watch could not be written");
      }
      return { watch, status: "watching" as const };
    });
    return watchAnswer(
      made,
      "watch" in made && made.status === "watching" ? made.watch.snapshot.length : snapshot.length,
    );
  },
};

const stopWatch: ToolDef<{ watch_id: string }> = {
  name: "stop_watch",
  description:
    "Stop one of her watches for open times, when she says she no longer wants it. Takes the watch_id from what you know.",
  args: z.object({ watch_id: z.uuid() }),
  // Only her own message stops a watch. A report from outside or a timer cannot.
  trust: ["customer"],
  async run(ctx, args) {
    const now = ctx.clock.now();
    const stopped = await ctx.scope.run((tx) =>
      tx
        .update(watches)
        .set({ endedAt: now, endReason: "stopped" })
        .where(
          and(eq(watches.id, args.watch_id), isNull(watches.endedAt), gt(watches.windowTo, now)),
        )
        .returning({ id: watches.id }),
    );
    return stopped.length > 0
      ? { ok: true }
      : { ok: false, error: "that is not one of her live watches" };
  },
};

/** Every tool this folder adds. The agent's registry spreads this in, so a new one is added here only. */
// biome-ignore lint/suspicious/noExplicitAny: the list holds tools with different argument types.
export const TIMER_TOOLS: ToolDef<any>[] = [stopUpkeep, watchOpenTimes, stopWatch];
