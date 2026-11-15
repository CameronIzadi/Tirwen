// The two tools for finding a place: find_places searches, stores what came back and texts
// her a numbered list that code wrote, and call_place phones one stored place she picked.
// docs/discovery.md is the contract.
//
// They are built from the same parts as every other tool that reaches outside, handed in
// by src/agent/tools.ts: `propose` decides and records, `carryOut` sends. Nothing here
// imports that file's code, only its types, so the two files do not load each other.

import { and, asc, desc, eq, gt, inArray, isNotNull, isNull } from "drizzle-orm";
import { z } from "zod";
import type { ActionRow } from "../actions/outbox.js";
import { decidePlaceCall, type Earlier, PLACE_LIFE_MS } from "../agent/policy.js";
import type {
  EarlierActions,
  Proposal,
  Subject,
  TextStatus,
  ToolContext,
  ToolDef,
  ToolOutput,
} from "../agent/tools.js";
import { cleanLabel } from "../booking/clean.js";
import { idempotencyKey } from "../core/ids.js";
import type { Tx } from "../db/client.js";
import { customerPhone, lockCustomer, sheWroteAfter } from "../db/queries.js";
import {
  actions,
  type businesses,
  connectedBusinesses,
  customerCards,
  offers,
  places,
} from "../db/schema.js";
import { safeErrorText } from "../secrets/redact.js";
import { businessForPlace, businessLike, newerListWritten, settlePick } from "./store.js";
import type { CleanPlace } from "./types.js";
import { placeForModel, placeLine, placesText } from "./wording.js";

type BusinessRow = typeof businesses.$inferSelect;

/** The parts of src/agent/tools.ts that these tools are built from. */
export interface PlaceToolKit {
  propose(
    ctx: ToolContext,
    input: {
      kind: "call.place";
      key: string;
      load(tx: Tx, now: Date): Promise<Subject>;
    },
  ): Promise<Proposal>;
  carryOut(ctx: ToolContext, proposal: Proposal): Promise<ToolOutput>;
  recordText(
    ctx: ToolContext,
    tx: Tx,
    key: string,
    body: string,
    extra: { places: { retires: string[]; retiresOffers: string[] } },
  ): Promise<{ action: ActionRow; created: boolean }>;
  dispatchText(ctx: ToolContext, action: ActionRow): Promise<TextStatus>;
  mayText(ctx: ToolContext): boolean;
  earlierActions(
    tx: Tx,
    kind: "call.place",
    business: BusinessRow,
    now: Date,
    eventId: string,
  ): Promise<EarlierActions>;
  startingMessage(
    tx: Tx,
    eventId: string,
  ): Promise<{ seq: number; body: string; receivedAt: Date } | undefined>;
}

/** The most places one list shows her. */
export const MAX_PLACES = 5;
/** The most searches one run may make. Each one costs money at a real provider. */
export const MAX_SEARCHES_PER_RUN = 2;
/** Option numbers stay at two digits. Past this they start again at 1. */
const MAX_OPTION_NUMBER = 99;
/** The field of her card that holds the area she usually wants places in. */
export const HOME_AREA_FIELD = "home_area";

const shortText = (max: number) => z.string().trim().min(1).max(max);

/**
 * What the model is told after a list of places. It reads the stored places, so a re-run
 * of the event says the same as the first run did.
 */
async function reportPlaces(
  ctx: ToolContext,
  text: ActionRow,
  status: TextStatus,
): Promise<ToolOutput> {
  if (status === "failed") {
    return {
      ok: false,
      status: "not_sent",
      note: "The text with the places did not go out, so she has not seen them and none can be called. Do not describe the places yourself.",
    };
  }
  if (status === "unknown") {
    return {
      ok: false,
      status: "unknown",
      note: "The text with the places could not be confirmed. She may not have it, so none of these places can be called. Do not send it again.",
    };
  }
  if (status === "in_progress") {
    return {
      ok: false,
      status: "pending",
      note: "The text with the places is still going out. Do not describe the places yourself, and do not search again in this run.",
    };
  }
  const shown = await ctx.scope.run((tx) =>
    tx
      .select()
      .from(places)
      .where(eq(places.textActionId, text.id))
      .orderBy(asc(places.optionNumber)),
  );
  return {
    ok: true,
    status: "shown",
    places: shown.map(placeForModel),
    note: "Code has texted her these numbered places, with each one's address and phone number. Do not repeat them. Stop here and wait for her answer. When it comes, do what 'next' says for the place she chose.",
  };
}

/**
 * Why a list of places cannot be written right now, if there is a reason.
 *  - on_its_way: a list, of places or of open times, is written down and unsent or being
 *    sent. A newer one could overtake it, and she would get the older list last.
 *  - times_just_shown: this same run has just shown her open times, which are waiting for
 *    her answer. A list of places sent on top of them would retire them before she replied.
 */
async function whyNoList(
  ctx: ToolContext,
  tx: Tx,
): Promise<"on_its_way" | "times_just_shown" | undefined> {
  const unsent = await tx
    .select({ payload: actions.payload })
    .from(actions)
    .where(and(eq(actions.kind, "message.send"), inArray(actions.status, ["approved", "sending"])));
  if (unsent.some((row) => row.payload.places !== undefined || row.payload.options !== undefined)) {
    return "on_its_way";
  }
  const justShown = await tx
    .select({ id: offers.id })
    .from(offers)
    .innerJoin(actions, eq(offers.textActionId, actions.id))
    .where(and(isNull(offers.retiredAt), eq(actions.runId, ctx.runId)))
    .limit(1);
  return justShown.length > 0 ? "times_just_shown" : undefined;
}

/** What the model is told when a list cannot be written right now. */
function noListNow(reason: "on_its_way" | "times_just_shown"): ToolOutput {
  return reason === "times_just_shown"
    ? {
        ok: false,
        status: "pending",
        note: "She was just shown open times in this run. Wait for her answer before searching for other places.",
      }
    : {
        ok: false,
        status: "pending",
        note: "A list is already on its way to her. Do not search again in this run.",
      };
}

/** Loads everything the decision about one place rests on, inside the deciding transaction. */
async function placeSubject(
  kit: PlaceToolKit,
  ctx: ToolContext,
  tx: Tx,
  args: { place_id: string; service: string; when: string; notes?: string | undefined },
  now: Date,
): Promise<Subject> {
  const nothingBefore: EarlierActions = { state: "none", waiting: [], askedThisEvent: undefined };
  // Row security shows only her own places, so an id from anywhere else finds nothing.
  const [place] = await tx.select().from(places).where(eq(places.id, args.place_id)).limit(1);
  const [text] = place
    ? await tx
        .select({
          id: actions.id,
          status: actions.status,
          undeliveredAt: actions.undeliveredAt,
          createdAt: actions.createdAt,
        })
        .from(actions)
        .where(eq(actions.id, place.textActionId))
        .limit(1)
    : [];
  if (!place || !text) {
    return {
      before: nothingBefore,
      decide: async () =>
        decidePlaceCall({
          trust: ctx.trust,
          place: undefined,
          shownWith: [],
          textStatus: undefined,
          textUndelivered: false,
          newerList: false,
          herMessageSeq: undefined,
          herMessageAt: undefined,
          herAnswer: undefined,
          herPhone: undefined,
          now,
          earlierCall: "none",
          sheWroteLater: false,
        }),
      missing: "that place is not one of hers",
      payload: () => ({}),
    };
  }
  const shownWith = await tx
    .select()
    .from(places)
    .where(eq(places.textActionId, place.textActionId))
    .orderBy(asc(places.optionNumber));
  const newerList = await newerListWritten(tx, text);
  const sheWroteLater = await sheWroteAfter(tx, ctx.eventId);
  // Her answer is the one message that started this run, and only if it came after the
  // list. What she wrote before she saw the places cannot pick one of them.
  const started = await kit.startingMessage(tx, ctx.eventId);
  const herAnswer =
    started !== undefined &&
    place.shownSeq !== null &&
    place.shownAt !== null &&
    started.seq > place.shownSeq &&
    started.receivedAt.getTime() > place.shownAt.getTime()
      ? started.body
      : undefined;
  const herPhone = await customerPhone(tx);

  // What happened before is asked of the place's own name and number, whether or not her
  // list holds a business for it yet. An earlier call counts by either.
  const existing = await businessLike(tx, place);
  const asBusiness: BusinessRow = {
    id: existing?.id ?? place.id,
    customerId: ctx.scope.customerId,
    name: place.name,
    kind: existing?.kind ?? "other",
    phone: place.phone,
    notes: null,
    namedByCustomerAt: null,
    healthSharingApprovedAt: null,
    createdAt: place.createdAt,
  };
  const before =
    place.phone === null
      ? nothingBefore
      : await kit.earlierActions(tx, "call.place", asBusiness, now, ctx.eventId);

  let businessId: string | undefined = existing?.id;
  // What her list holds for that business now, before any pick is settled.
  let phoneOnFile: string | null = existing?.phone ?? null;
  return {
    // Read by `propose` after `decide` has run, which is where the business is made.
    get businessId() {
      return businessId;
    },
    before,
    decide: async (earlier: Earlier) => {
      const verdict = decidePlaceCall({
        trust: ctx.trust,
        place,
        shownWith,
        textStatus: text.status,
        // A text that cannot be read counts as one that did not arrive.
        textUndelivered: text.undeliveredAt !== null,
        newerList,
        herMessageSeq: started?.seq,
        herMessageAt: started?.receivedAt,
        herAnswer,
        herPhone,
        now,
        earlierCall: earlier,
        sheWroteLater,
      });
      if (verdict.decision === "deny" || place.phone === null) {
        return verdict;
      }
      // A call hangs on a business in her list. The row is found or made here without the
      // place's number. The number is written, and the place retired, only once the pick
      // is approved: now if her own words picked it, or at her tap.
      const business = await businessForPlace(tx, ctx.scope.customerId, place);
      businessId = business.id;
      phoneOnFile = business.phone;
      if (verdict.decision === "allow") {
        await settlePick(tx, {
          placeId: place.id,
          phone: place.phone,
          businessId: business.id,
          now,
        });
      }
      return verdict;
    },
    // The number, the place and its address are copied from the stored place. The model
    // named the place and said what to ask for, and nothing else.
    payload: (repeat: boolean) => ({
      businessId,
      toNumber: place.phone ?? "",
      service: args.service,
      when: args.when,
      ...(args.notes ? { notes: args.notes } : {}),
      shareHealth: false,
      placeId: place.id,
      placeAddress: place.address,
      placeName: place.name,
      phoneOnFileWas: phoneOnFile,
      ...(repeat ? { repeatAfterUnknown: true } : {}),
    }),
  };
}

/** The tools for finding a place, built from the parts every outside action goes through. */
// biome-ignore lint/suspicious/noExplicitAny: the registry holds tools with different argument types.
export function placeTools(kit: PlaceToolKit): ToolDef<any>[] {
  const findPlaces: ToolDef<{ what: string; near?: string | undefined }> = {
    name: "find_places",
    description:
      "Search for businesses near her: a kind of place such as 'nail salon', or a business she named whose phone number she did not give. Give what to look for and, if her message says where, the neighbourhood, town or zip code. Code texts her a numbered list with each place's address and phone number, so do not repeat it. Wait for her answer. Each place in the answer says under 'next' which tool to use for it.",
    args: z.strictObject({
      what: shortText(80),
      near: shortText(80)
        .optional()
        .describe("Where, from her message. Null if it does not say: her card is used."),
    }),
    trust: ["customer"],
    async run(ctx, args) {
      if (!ctx.places.connected) {
        return {
          ok: false,
          error:
            "place search is not connected. Ask her for the name and phone number of the place she wants.",
        };
      }
      // The places are shown to her by a text from code. A run that may send no more texts
      // cannot show her anything, so it does not search.
      if (!kit.mayText(ctx)) {
        return {
          ok: false,
          error:
            "no more texts can go to her in this run, so she cannot be shown any places. Stop here.",
        };
      }
      const key = ctx.nextKey("places");
      // A re-run of this event: the places were found and written down the first time.
      const before = await ctx.scope.run((tx) => ctx.outbox.findByKey(tx, key));
      if (before) {
        return reportPlaces(ctx, before, await kit.dispatchText(ctx, before));
      }
      if ((ctx.searchesTried ?? 0) >= MAX_SEARCHES_PER_RUN) {
        return { ok: false, error: "this run has already searched for places enough. Stop here." };
      }
      const known = await ctx.scope.run(async (tx) => {
        const [card] = await tx
          .select()
          .from(customerCards)
          .where(eq(customerCards.customerId, ctx.scope.customerId))
          .limit(1);
        return {
          home: card?.data[HOME_AREA_FIELD],
          herPhone: await customerPhone(tx),
          // Asked here as well as under the lock below, so that a search whose list could
          // not be sent anyway is never made: each search costs money.
          blocked: await whyNoList(ctx, tx),
        };
      });
      if (known.blocked) {
        return noListNow(known.blocked);
      }
      // Where to look: her message, as the model read it, or else the area on her card.
      // Either way it is held to the rule for any words that leave this system.
      const near = cleanLabel(args.near ?? known.home, 80);
      if (near === "") {
        return {
          ok: false,
          error: `where to look is not known. Ask her which neighbourhood, town or zip code. If that is where she usually goes, save it with update_card under the field ${HOME_AREA_FIELD}.`,
        };
      }
      const what = cleanLabel(args.what, 80);
      if (what === "") {
        return { ok: false, error: "say in plain words what to look for" };
      }
      // Every search that reaches the provider counts, whether or not it finds anything.
      ctx.searchesTried = (ctx.searchesTried ?? 0) + 1;

      // The provider is asked outside any transaction: a slow one must not hold one open.
      let found: CleanPlace[];
      try {
        found = await ctx.places.search(
          { what, near, limit: MAX_PLACES },
          known.herPhone === undefined ? {} : { herOwnPhone: known.herPhone },
        );
      } catch (error) {
        ctx.toolErrors.push(`find_places: ${safeErrorText(error)}`);
        return {
          ok: false,
          status: "search_failed",
          note: "The search did not work, so she was not texted. Tell her, and ask for the place's name and phone number if she has them.",
        };
      }
      if (found.length === 0) {
        return {
          ok: true,
          status: "nothing_found",
          note: "No place was found, so she was not texted. Tell her, or search with other words or another area.",
        };
      }
      const credit = ctx.places.credit;
      const now = ctx.clock.now();

      const { action, reason } = await ctx.scope.run(async (tx) => {
        await lockCustomer(tx, ctx.scope.customerId);
        // Another run of this event wrote the text already, and its places with it.
        const raced = await ctx.outbox.findByKey(tx, key);
        if (raced) {
          return { action: raced, reason: undefined };
        }
        // Asked again under the lock: another run may have written a list meanwhile.
        const blocked = await whyNoList(ctx, tx);
        if (blocked) {
          return { action: undefined, reason: blocked };
        }
        // A found place is a connected business only when the directory holds one with the
        // same phone number. A name alone never makes the match. Those come first.
        const numbers = found.flatMap((place) => (place.phone === null ? [] : [place.phone]));
        const connected =
          numbers.length === 0
            ? []
            : await tx
                .select({ id: connectedBusinesses.id, phone: connectedBusinesses.phone })
                .from(connectedBusinesses)
                .where(
                  and(
                    isNull(connectedBusinesses.disconnectedAt),
                    isNotNull(connectedBusinesses.phone),
                    inArray(connectedBusinesses.phone, numbers),
                  ),
                );
        // Two connected businesses with one number say nothing about which one this is.
        const connectedFor = (phone: string | null): string | null => {
          const same = connected.filter((row) => phone !== null && row.phone === phone);
          return same.length === 1 ? (same[0]?.id ?? null) : null;
        };
        const ordered = found
          .map((place, index) => ({
            place,
            index,
            connectedBusinessId: connectedFor(place.phone),
          }))
          .sort(
            (a, b) =>
              Number(b.connectedBusinessId !== null) - Number(a.connectedBusinessId !== null) ||
              a.index - b.index,
          );
        // The numbers carry on from her last list, of places or of open times, so a number
        // belongs to one line only and "2" is never read against the wrong list.
        const since = new Date(now.getTime() - 2 * PLACE_LIFE_MS);
        const [lastPlace] = await tx
          .select({ optionNumber: places.optionNumber, createdAt: places.createdAt })
          .from(places)
          .where(gt(places.createdAt, since))
          .orderBy(desc(places.createdAt), desc(places.optionNumber))
          .limit(1);
        const [lastOffer] = await tx
          .select({ optionNumber: offers.optionNumber, createdAt: offers.createdAt })
          .from(offers)
          .where(gt(offers.createdAt, since))
          .orderBy(desc(offers.createdAt), desc(offers.optionNumber))
          .limit(1);
        const newest =
          lastPlace && lastOffer
            ? lastPlace.createdAt.getTime() >= lastOffer.createdAt.getTime()
              ? lastPlace
              : lastOffer
            : (lastPlace ?? lastOffer);
        const highest = newest?.optionNumber ?? 0;
        const first = highest + ordered.length > MAX_OPTION_NUMBER ? 1 : highest + 1;
        const rows = ordered.map((entry, index) => {
          const optionNumber = first + index;
          return {
            customerId: ctx.scope.customerId,
            optionNumber,
            provider: entry.place.provider,
            providerRef: entry.place.ref,
            connectedBusinessId: entry.connectedBusinessId,
            name: entry.place.name,
            address: entry.place.address,
            phone: entry.place.phone,
            line: placeLine(optionNumber, {
              name: entry.place.name,
              address: entry.place.address,
              phone: entry.place.phone,
              booksDirectly: entry.connectedBusinessId !== null,
            }),
            // Until the text is recorded as sent these cannot be picked at all. The day
            // they last is counted again from the moment it is.
            expiresAt: new Date(now.getTime() + PLACE_LIFE_MS),
            createdAt: now,
          };
        });
        // Code writes the text from the rows it is about to store, one numbered line each.
        // The model's words are not in it: not what it searched for and not where.
        const body = placesText(
          rows.map((row) => row.line),
          rows.some((row) => row.phone !== null || row.connectedBusinessId !== null),
          credit,
        );
        // A newer list retires the older ones, of both kinds, when it is recorded as sent
        // and not before. What to retire is fixed here, under the lock.
        const standingPlaces = await tx
          .select({ id: places.id })
          .from(places)
          .where(isNull(places.retiredAt))
          .limit(500);
        const standingOffers = await tx
          .select({ id: offers.id })
          .from(offers)
          .where(isNull(offers.retiredAt))
          .limit(500);
        const recorded = await kit.recordText(ctx, tx, key, body, {
          places: {
            retires: standingPlaces.map((row) => row.id),
            retiresOffers: standingOffers.map((row) => row.id),
          },
        });
        await tx
          .insert(places)
          .values(rows.map((row) => ({ ...row, textActionId: recorded.action.id })));
        return { action: recorded.action, reason: undefined };
      });
      if (!action) {
        return noListNow(reason ?? "on_its_way");
      }
      return reportPlaces(ctx, action, await kit.dispatchText(ctx, action));
    },
  };

  const callPlace: ToolDef<{
    place_id: string;
    service: string;
    when: string;
    notes?: string | undefined;
  }> = {
    name: "call_place",
    description:
      "Phone one of the places she was texted, to book an appointment. Give the place_id of the place she chose in her own reply, the service and the time she asked for. The call goes to the number stored with that place and opens by saying it is an AI. Code checks her words against the place.",
    // Strict: the model names one stored place. It cannot give a name, an address or a number.
    args: z.strictObject({
      place_id: z.uuid(),
      service: shortText(160),
      when: shortText(160),
      notes: shortText(300).optional().describe("Null when there is nothing to add."),
    }),
    trust: ["customer"],
    acts: true,
    async run(ctx, args) {
      const proposal = await kit.propose(ctx, {
        kind: "call.place",
        // One key per place per event, not per position in the run. A re-run that asks
        // for a different place must not be handed the record of the first one.
        key: idempotencyKey("event", ctx.eventId, "place-call", args.place_id),
        load: (tx, now) => placeSubject(kit, ctx, tx, args, now),
      });
      return kit.carryOut(ctx, proposal);
    },
  };

  return [findPlaces, callPlace];
}
