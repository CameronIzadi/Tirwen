// The contract of docs/discovery.md, asked of the two pure functions behind it: which
// place her words pick, and whether a call to a place she was shown may go ahead.

import { describe, expect, it } from "vitest";
import {
  decidePlaceCall,
  type Earlier,
  PLACE_LIFE_MS,
  type PlaceFacts,
  type PlaceWords,
  readHerPlacePick,
} from "../src/agent/policy.js";
import type { ActionStatus } from "../src/db/schema.js";

type PlaceCall = Parameters<typeof decidePlaceCall>[0];

const HOUR = 60 * 60_000;
const SHOWN_AT = new Date("2026-11-15T17:00:00.000Z");
const HER_MESSAGE_AT = new Date("2026-11-15T17:30:00.000Z");
const NOW = new Date("2026-11-15T18:00:00.000Z");
const HER_PHONE = "+12015550100";

function shownPlace(
  optionNumber: number,
  name: string,
  more: Partial<PlaceFacts> = {},
): PlaceFacts {
  return {
    id: `place-${optionNumber}`,
    optionNumber,
    name,
    address: `${40 + optionNumber} Grove St, Hoboken, NJ`,
    phone: `+1201555014${optionNumber}`,
    expiresAt: new Date(SHOWN_AT.getTime() + PLACE_LIFE_MS),
    retiredAt: null,
    shownSeq: 10,
    shownAt: SHOWN_AT,
    ...more,
  };
}

/**
 * A call that is allowed: her "1" picks the first of three places she was shown an hour
 * ago. `place` changes the place the model named, on the list as well, and `more` changes
 * anything else.
 */
function call(more: Partial<PlaceCall> = {}, place: Partial<PlaceFacts> = {}): PlaceCall {
  const named = shownPlace(1, "Halo Nails", { phone: "+12015550142", ...place });
  return {
    trust: "customer",
    place: named,
    shownWith: [named, shownPlace(2, "Polish Bar Hoboken"), shownPlace(3, "Mile Square Nails")],
    textStatus: "sent",
    textUndelivered: false,
    newerList: false,
    herMessageSeq: 12,
    herMessageAt: HER_MESSAGE_AT,
    herAnswer: "1",
    herPhone: HER_PHONE,
    now: NOW,
    earlierCall: "none",
    sheWroteLater: false,
    ...more,
  };
}

function expectDecision(
  input: PlaceCall,
  decision: "allow" | "needs_approval" | "deny",
  reason: RegExp,
  label = "",
): void {
  const verdict = decidePlaceCall(input);
  expect(verdict.decision, `${label} ${verdict.reason}`).toBe(decision);
  expect(verdict.reason, label).toMatch(reason);
}

describe("deciding a call to a place she was shown", () => {
  it("allows the call when her own words pick a live place from the list", () => {
    const verdict = decidePlaceCall(call());
    expect(verdict.decision, verdict.reason).toBe("allow");
    expect(verdict.reason).toMatch(/she picked this place/);
    expect(verdict.decision === "allow" && verdict.grant.reason).toBe(verdict.reason);
  });

  it("the valid call rests on the phone number the brief names", () => {
    expect(call().place?.phone).toBe("+12015550142");
    expect(call().shownWith).toHaveLength(3);
  });

  it("denies a run that a business's words started", () => {
    expectDecision(call({ trust: "third_party" }), "deny", /only her own message/);
  });

  it("denies a run that a timer started", () => {
    expectDecision(call({ trust: "system" }), "deny", /only her own message/);
  });

  it("denies a place that is not one of hers", () => {
    expectDecision(call({ place: undefined }), "deny", /not one of hers/);
  });

  it("denies a place with no id", () => {
    expectDecision(call({}, { id: "" }), "deny", /not one of hers/);
  });

  it("denies a place that was retired", () => {
    expectDecision(
      call({}, { retiredAt: new Date("2026-11-15T17:10:00.000Z") }),
      "deny",
      /picked already|newer list replaced/,
    );
  });

  it("denies a list whose text is not recorded as sent, whatever else became of it", () => {
    const others: (ActionStatus | undefined)[] = [
      "awaiting_approval",
      "approved",
      "sending",
      "unknown",
      "failed",
      "cancelled",
      undefined,
    ];
    for (const textStatus of others) {
      expectDecision(call({ textStatus }), "deny", /not recorded as sent/, String(textStatus));
    }
  });

  it("denies a place with no record of where its text sits in her messages", () => {
    expectDecision(call({}, { shownSeq: null }), "deny", /not recorded as sent/);
  });

  it("denies a place whose stored expiry has passed", () => {
    expectDecision(call({}, { expiresAt: new Date(NOW.getTime() - 1) }), "deny", /run out/);
    // The end itself is not inside the life of a list.
    expectDecision(call({}, { expiresAt: NOW }), "deny", /run out/, "at the end");
    expect(decidePlaceCall(call({}, { expiresAt: new Date(NOW.getTime() + 1) })).decision).toBe(
      "allow",
    );
  });

  it("denies a place shown more than 24 hours ago, even if its stored expiry is later", () => {
    const shownAt = new Date(NOW.getTime() - PLACE_LIFE_MS - 1);
    const later = { expiresAt: new Date(NOW.getTime() + 48 * HOUR) };
    const herMessageAt = new Date(NOW.getTime() - HOUR);
    expectDecision(call({ herMessageAt }, { shownAt, ...later }), "deny", /run out/);
    expectDecision(
      call({ herMessageAt }, { shownAt: new Date(NOW.getTime() - PLACE_LIFE_MS), ...later }),
      "deny",
      /run out/,
      "exactly 24 hours",
    );
    // One millisecond inside the day it still stands.
    expect(
      decidePlaceCall(
        call({ herMessageAt }, { shownAt: new Date(NOW.getTime() - PLACE_LIFE_MS + 1), ...later }),
      ).decision,
    ).toBe("allow");
    expect(PLACE_LIFE_MS).toBe(24 * HOUR);
  });

  it("denies a place with no phone number", () => {
    expectDecision(call({}, { phone: null }), "deny", /no phone number/);
  });

  it("denies a place whose number is not a US number", () => {
    expectDecision(call({}, { phone: "+442079460958" }), "deny", /no phone number/);
  });

  it("denies a place whose area code starts with 1", () => {
    expectDecision(call({}, { phone: "+11015550142" }), "deny", /no phone number/);
  });

  it("denies a number in any other form", () => {
    for (const phone of [
      "2015550142",
      "12015550142",
      "+1 201 555 0142",
      "+1201555014",
      "+120155501422",
      "+12015550142 x5",
      "+12015550142\n",
      "+10015550142",
      "",
    ]) {
      expectDecision(call({}, { phone }), "deny", /no phone number/, JSON.stringify(phone));
    }
  });

  it("denies a place whose number is her own", () => {
    expectDecision(call({}, { phone: HER_PHONE }), "deny", /her own number/);
  });

  it("denies when her message is not stored after the list", () => {
    expectDecision(call({ herMessageSeq: 10 }), "deny", /has not answered/, "same seq");
    expectDecision(call({ herMessageSeq: 9 }), "deny", /has not answered/, "earlier seq");
    expectDecision(call({ herMessageSeq: undefined }), "deny", /has not answered/, "no seq");
  });

  it("denies when her message arrived in the instant the list was sent, or before", () => {
    expectDecision(call({ herMessageAt: SHOWN_AT }), "deny", /has not answered/, "same instant");
    expectDecision(
      call({ herMessageAt: new Date(SHOWN_AT.getTime() - 1) }),
      "deny",
      /has not answered/,
      "before",
    );
    expectDecision(call({ herMessageAt: undefined }), "deny", /has not answered/, "no time");
  });

  it("denies when her message is dated after now", () => {
    expectDecision(call({ herMessageAt: new Date(NOW.getTime() + 1) }), "deny", /has not answered/);
    // Arriving at this very moment is not the future.
    expect(decidePlaceCall(call({ herMessageAt: NOW })).decision).toBe("allow");
  });

  it("denies when she has written again since", () => {
    expectDecision(call({ sheWroteLater: true }), "deny", /newer message/);
  });

  it("denies while a call to the place is under way", () => {
    expectDecision(call({ earlierCall: "in_flight" }), "deny", /already under way/);
  });

  it("denies a second try in the same event after an unconfirmed call", () => {
    expectDecision(
      call({ earlierCall: "unknown_this_event" }),
      "deny",
      /could not be confirmed.*not tried again/,
    );
  });

  it("asks for her tap after a recent unconfirmed call to the place", () => {
    expectDecision(
      call({ earlierCall: "unknown_recently" }),
      "needs_approval",
      /could not be confirmed/,
    );
  });

  it("asks for her tap when the list's text was reported as not delivered", () => {
    expectDecision(call({ textUndelivered: true }), "needs_approval", /not delivered/);
  });

  it("asks for her tap when a newer list was written since", () => {
    expectDecision(call({ newerList: true }), "needs_approval", /newer list/);
  });

  it("asks for her tap when the place is not on the list her answer is read against", () => {
    const input = call();
    expectDecision(
      { ...input, shownWith: input.shownWith.slice(1) },
      "needs_approval",
      /not on the list/,
    );
    expectDecision({ ...input, shownWith: [] }, "needs_approval", /not on the list/, "empty");
  });

  it("asks for her tap when the place is on the list twice", () => {
    const input = call();
    const named = input.place as PlaceFacts;
    expectDecision(
      { ...input, shownWith: [named, ...input.shownWith] },
      "needs_approval",
      /not on the list/,
    );
  });

  it("asks for her tap when the list holds the place under another name, address, number or option", () => {
    const input = call();
    const named = input.place as PlaceFacts;
    const changes: Partial<PlaceFacts>[] = [
      { name: "Halo Nails Two" },
      { address: "1 Other St, Hoboken, NJ" },
      { phone: "+12015550199" },
      { phone: null },
      { optionNumber: 9 },
    ];
    for (const change of changes) {
      expectDecision(
        { ...input, shownWith: [{ ...named, ...change }, ...input.shownWith.slice(1)] },
        "needs_approval",
        /not on the list/,
        JSON.stringify(change),
      );
    }
  });

  it("asks for her tap when there are no words of hers to read", () => {
    expectDecision(call({ herAnswer: undefined }), "needs_approval", /do not single out/);
  });

  it("asks for her tap when her words pick another place, or none", () => {
    for (const herAnswer of [
      "2",
      "Polish Bar Hoboken",
      "yes",
      "the first one",
      "Halo Nails?",
      "",
    ]) {
      expectDecision(call({ herAnswer }), "needs_approval", /do not single out/, herAnswer);
    }
  });

  it("allows a pick by the place's name as well as by its number", () => {
    for (const herAnswer of ["Halo Nails", "#1", "option 1", "Halo Nails please"]) {
      expect(decidePlaceCall(call({ herAnswer })).decision, herAnswer).toBe("allow");
    }
  });

  it("never reads the place's number as her pick of it", () => {
    for (const herAnswer of ["+12015550142", "2015550142", "(201) 555-0142", "41 Grove St"]) {
      expectDecision(call({ herAnswer }), "needs_approval", /do not single out/, herAnswer);
    }
  });
});

describe("values that cannot be read never allow a call", () => {
  const broken = new Date(Number.NaN);
  const cases: [string, PlaceCall][] = [
    ["shownAt", call({}, { shownAt: broken })],
    ["shownAt null", call({}, { shownAt: null })],
    ["expiresAt", call({}, { expiresAt: broken })],
    ["herMessageAt", call({ herMessageAt: broken })],
    ["now", call({ now: broken })],
    ["a date that is a string", call({ now: "2026-11-15T18:00:00.000Z" as unknown as Date })],
    ["shownAt as a number", call({}, { shownAt: SHOWN_AT.getTime() as unknown as Date })],
    ...[Number.NaN, -1, 1.5, Number.POSITIVE_INFINITY].flatMap((value): [string, PlaceCall][] => [
      [`shownSeq ${value}`, call({}, { shownSeq: value })],
      [`herMessageSeq ${value}`, call({ herMessageSeq: value })],
    ]),
    ["shownSeq as a string", call({}, { shownSeq: "10" as unknown as number })],
    ["herMessageSeq as a string", call({ herMessageSeq: "12" as unknown as number })],
    ["sheWroteLater", call({ sheWroteLater: undefined as unknown as boolean })],
    ["newerList", call({ newerList: undefined as unknown as boolean })],
    ["textUndelivered", call({ textUndelivered: undefined as unknown as boolean })],
    ["earlierCall unknown word", call({ earlierCall: "who_knows" as unknown as Earlier })],
    ["earlierCall missing", call({ earlierCall: undefined as unknown as Earlier })],
    ["earlierCall already_booked", call({ earlierCall: "already_booked" as unknown as Earlier })],
    ["textStatus unknown word", call({ textStatus: "delivered" as unknown as ActionStatus })],
    ["trust unknown word", call({ trust: "owner" as unknown as PlaceCall["trust"] })],
    ["phone as a number", call({}, { phone: 12015550142 as unknown as string })],
    ["herAnswer as a number", call({ herAnswer: 1 as unknown as string })],
  ];
  for (const [label, input] of cases) {
    it(`does not allow with ${label} unreadable`, () => {
      const verdict = decidePlaceCall(input);
      expect(verdict.decision, verdict.reason).not.toBe("allow");
      expect("grant" in verdict).toBe(false);
    });
  }

  it("denies, and does not offer a tap, for an earlier call it cannot read", () => {
    expectDecision(
      call({ earlierCall: "who_knows" as unknown as Earlier }),
      "deny",
      /could not be read/,
    );
  });
});

function listed(optionNumber: number, name: string): PlaceWords {
  return { id: `place-${optionNumber}`, optionNumber, name };
}

/** The list of the brief: three nail places, numbered on from an earlier list. */
const three: PlaceWords[] = [
  listed(4, "Halo Nails"),
  listed(5, "Polish Bar Hoboken"),
  listed(6, "Mile Square Nails"),
];
const one: PlaceWords[] = [listed(4, "Halo Nails")];

const pick = (message: string, places: readonly PlaceWords[] = three) =>
  readHerPlacePick(message, places);

/** Kept out of the source as a character: built from its code point. */
const eAcute = String.fromCodePoint(0xe9);

describe("reading which place she picked", () => {
  it("takes the option's number when it is the whole message", () => {
    for (const message of [
      "5",
      "#5",
      "option 5",
      "5 please",
      " 5 ",
      "Option 5.",
      "number 5 thanks",
    ]) {
      expect(pick(message), JSON.stringify(message)).toBe("place-5");
    }
    expect(pick("4")).toBe("place-4");
    expect(pick("6")).toBe("place-6");
  });

  it("takes the place's name with nothing round it but a joining word", () => {
    for (const message of [
      "Halo Nails",
      "halo nails",
      "HALO NAILS",
      "Halo Nails please",
      "I'll take Halo Nails",
      "book Halo Nails",
      "Halo Nails.",
    ]) {
      expect(pick(message), JSON.stringify(message)).toBe("place-4");
    }
    expect(pick("Polish Bar Hoboken")).toBe("place-5");
    expect(pick("Mile Square Nails please")).toBe("place-6");
  });

  it("takes a plain yes only when the list held one place", () => {
    for (const message of ["yes", "ok", "book it", "Yes", "OK.", "yes please"]) {
      expect(pick(message, one), JSON.stringify(message)).toBe("place-4");
      expect(pick(message, three), JSON.stringify(message)).toBeUndefined();
      expect(pick(message, three.slice(0, 2)), JSON.stringify(message)).toBeUndefined();
    }
  });

  it("picks nothing for a number that is not on the list", () => {
    for (const message of ["2", "1", "3", "7", "#2", "option 45", "0", "55"]) {
      expect(pick(message), JSON.stringify(message)).toBeUndefined();
    }
  });

  it("picks nothing for a number inside a sentence", () => {
    for (const message of [
      "call number 5 for me",
      "5 is closest",
      "the 5",
      "5 or 6",
      "5 6",
      "5th",
      "maybe 5",
    ]) {
      expect(pick(message), JSON.stringify(message)).toBeUndefined();
    }
  });

  it("picks nothing for a question", () => {
    for (const message of ["Halo Nails?", "5?", "is Halo Nails open?", "yes?"]) {
      expect(pick(message), JSON.stringify(message)).toBeUndefined();
      expect(pick(message, one), JSON.stringify(message)).toBeUndefined();
    }
  });

  it("picks nothing for a refusal", () => {
    for (const message of ["not Halo Nails", "no", "maybe Halo Nails", "no Halo Nails", "nope"]) {
      expect(pick(message), JSON.stringify(message)).toBeUndefined();
      expect(pick(message, one), JSON.stringify(message)).toBeUndefined();
    }
  });

  it("picks nothing when two places are named", () => {
    for (const message of [
      "Halo Nails or Polish Bar Hoboken",
      "Halo Nails Polish Bar Hoboken",
      "Halo Nails, Polish Bar Hoboken",
      "Halo Nails and Mile Square Nails",
    ]) {
      expect(pick(message), JSON.stringify(message)).toBeUndefined();
    }
  });

  it("picks nothing for part of a name", () => {
    for (const message of [
      "Halo",
      "Nails",
      "Polish Bar",
      "Hoboken",
      "Mile Square",
      "Square Nails",
    ]) {
      expect(pick(message), JSON.stringify(message)).toBeUndefined();
    }
  });

  it("picks nothing for a name with other words round it", () => {
    for (const message of [
      "Halo Nails at 5",
      "Halo Nails on Saturday",
      "Halo Nails tomorrow",
      "the one on Grove St",
      "Halo Nails for a gel mani",
      "call Halo Nails",
      "Halo Nails looks good",
    ]) {
      expect(pick(message), JSON.stringify(message)).toBeUndefined();
      expect(pick(message, one), JSON.stringify(message)).toBeUndefined();
    }
  });

  it("picks nothing for an address or a phone number", () => {
    for (const message of [
      "45 Grove St",
      "2015550142",
      "(201) 555-0142",
      "+12015550142",
      "201-555-0142",
      "the one at 201 555 0142",
    ]) {
      expect(pick(message), JSON.stringify(message)).toBeUndefined();
      expect(pick(message, one), JSON.stringify(message)).toBeUndefined();
    }
  });

  it("picks nothing from an empty list", () => {
    for (const message of ["yes", "1", "5", "Halo Nails", ""]) {
      expect(pick(message, []), JSON.stringify(message)).toBeUndefined();
    }
  });

  it("picks nothing by a name two places share, and still picks by number", () => {
    const twins = [
      listed(4, "Halo Nails"),
      listed(5, "Halo Nails"),
      listed(6, "Mile Square Nails"),
    ];
    for (const message of ["Halo Nails", "Halo Nails please", "book Halo Nails"]) {
      expect(pick(message, twins), message).toBeUndefined();
    }
    expect(pick("4", twins)).toBe("place-4");
    expect(pick("5", twins)).toBe("place-5");
    expect(pick("Mile Square Nails", twins)).toBe("place-6");
  });

  it("picks nothing when two places share an id", () => {
    const sameId = [listed(4, "Halo Nails"), { ...listed(5, "Polish Bar Hoboken"), id: "place-4" }];
    for (const message of ["4", "5", "Halo Nails", "Polish Bar Hoboken"]) {
      expect(pick(message, sameId), message).toBeUndefined();
    }
  });

  it("lets no bare number pick anything when a place's name looks like an option", () => {
    for (const name of ["2", "Option 5", "Number 4", "#6", "5 please"]) {
      const places = [listed(4, "Halo Nails"), listed(5, name), listed(6, "Mile Square Nails")];
      for (const message of ["4", "5", "6", "2", "#5", "option 4", "number 6", "5 please"]) {
        expect(pick(message, places), `${name}: ${message}`).toBeUndefined();
      }
      // The place's own words pick nothing either.
      expect(pick(name, places), name).toBeUndefined();
      // Her words for another place still do.
      expect(pick("Halo Nails", places), name).toBe("place-4");
    }
  });

  it('does not take "yes" for a place called "Yes" on a list of two', () => {
    const places = [listed(4, "Yes"), listed(5, "Halo Nails")];
    for (const message of ["yes", "Yes", "yes please", "ok"]) {
      expect(pick(message, places), message).toBeUndefined();
    }
    expect(pick("4", places)).toBe("place-4");
  });

  it("picks a place whose name cannot be matched by its number and never by its name", () => {
    const accented = `Caf${eAcute} Luna`;
    const names = ["Salon 21", accented, "Sunday Nails", "May Spa"];
    for (const name of names) {
      const places = [listed(4, "Halo Nails"), listed(5, name)];
      expect(pick("5", places), name).toBe("place-5");
      expect(pick("#5", places), name).toBe("place-5");
      for (const message of [name, `${name} please`, `book ${name}`, name.toLowerCase()]) {
        expect(pick(message, places), JSON.stringify(message)).toBeUndefined();
      }
      // Alone on a list as well.
      expect(pick(name, [listed(5, name)]), name).toBeUndefined();
      expect(pick("5", [listed(5, name)]), name).toBe("place-5");
    }
    // Typed without its accent it is still not a pick.
    expect(pick("Cafe Luna", [listed(4, "Halo Nails"), listed(5, accented)])).toBeUndefined();
    expect(eAcute.codePointAt(0)).toBe(0xe9);
  });

  it("never reads a time", () => {
    const lists = [three, one, [listed(11, "Halo Nails"), listed(12, "Polish Bar Hoboken")]];
    for (const places of lists) {
      for (const message of [
        "Halo Nails at 11",
        "Halo Nails 11am",
        "Halo Nails Saturday",
        "Halo Nails at 11 am",
        "Halo Nails Sat",
        "Halo Nails Nov 14",
        "Halo Nails at noon",
        "Halo Nails 11:00",
      ]) {
        expect(pick(message, places), JSON.stringify(message)).toBeUndefined();
      }
    }
  });
});

/** A small random generator with a fixed seed (mulberry32), so the same cases run every time. */
function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("generated lists and answers", () => {
  /** Plain made-up names. Two pairs are one name inside another. */
  const POOL = [
    "Halo Nails",
    "Polish Bar Hoboken",
    "Mile Square Nails",
    "Luna Salon",
    "Studio Nine",
    "Glow Lounge",
    "Velvet Brow",
    "Halo Nails Studio",
    "Pearl Spa",
    "Ember Wax",
    "Juniper Skin",
    "Luna",
  ];
  const YESES = ["yes", "ok", "book it", "sure", "Yes please"];
  const REFUSING = ["not", "no", "maybe", "instead", "cancel", "or"];
  const YES_WORDS = new Set(["yes", "ok", "book it", "sure", "yes please"]);

  const words = (text: string): string[] =>
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .trim()
      .split(" ")
      .filter((word) => word !== "");
  const holds = (message: string, name: string): boolean => {
    const all = words(message);
    const wanted = words(name);
    for (let at = 0; at + wanted.length <= all.length; at += 1) {
      if (wanted.every((word, i) => all[at + i] === word)) {
        return true;
      }
    }
    return false;
  };
  /** The number a message refers to, when the whole message is an option reference. */
  const optionAlone = (message: string): number | undefined => {
    const match =
      /^(?:(?:option|number) +|# ?)?([0-9]{1,2})(?: +(?:please|pls|thanks))?[.!]*$/i.exec(
        message.trim(),
      );
    return match ? Number(match[1]) : undefined;
  };

  it("picks only what her words plainly pick, across 600 cases", () => {
    const random = seededRandom(20261115);
    const upTo = (n: number) => Math.floor(random() * n);
    const from = <T>(items: readonly T[]): T => items[upTo(items.length)] as T;
    const cased = (name: string) => from([name, name, name.toLowerCase(), name.toUpperCase()]);

    const messages = new Set<string>();
    const sizes = new Set<number>();
    const firsts = new Set<number>();
    const kinds = new Map<string, number>();
    let picked = 0;
    let unpicked = 0;

    for (let i = 0; i < 600; i += 1) {
      const size = 1 + upTo(5);
      const first = 1 + upTo(90);
      const names: string[] = [];
      while (names.length < size) {
        const name = from(POOL);
        if (!names.includes(name)) {
          names.push(name);
        }
      }
      const places = names.map((name, at) => listed(first + at, name));
      const offList = POOL.filter((name) => !names.includes(name));
      const onNumbers = places.map((place) => place.optionNumber);
      let offNumber = 1 + upTo(99);
      while (onNumbers.includes(offNumber)) {
        offNumber = 1 + upTo(99);
      }
      const target = from(places);
      const number = (n: number) =>
        from([`${n}`, `${n}`, `#${n}`, `option ${n}`, `${n} please`, `Number ${n}.`]);

      const kind = from([
        "number on the list",
        "number off the list",
        "name on the list",
        "name off the list",
        "name with a joining word",
        "name with a refusing word",
        "name with an extra word",
        "plain yes",
        "question",
        "two names",
      ] as const);
      let message: string;
      switch (kind) {
        case "number on the list":
          message = number(target.optionNumber);
          break;
        case "number off the list":
          message = number(offNumber);
          break;
        case "name on the list":
          message = cased(target.name);
          break;
        case "name off the list":
          message = cased(from(offList));
          break;
        case "name with a joining word":
          message = from([
            `${target.name} please`,
            `book ${target.name}`,
            `I'll take ${target.name}`,
            `the ${target.name} thanks`,
            `I want ${target.name}`,
          ]);
          break;
        case "name with a refusing word": {
          const word = from(REFUSING);
          message = from([`${word} ${target.name}`, `${target.name} ${word}`]);
          break;
        }
        case "name with an extra word":
          message = from([
            `${target.name} tomorrow`,
            `${target.name} at 5`,
            `${target.name} on Saturday`,
            `${target.name} near me`,
            `call ${target.name}`,
            `${target.name} 11am`,
          ]);
          break;
        case "plain yes":
          message = from(YESES);
          break;
        case "question":
          message = from([`${target.name}?`, `is ${target.name} open?`, `${target.optionNumber}?`]);
          break;
        case "two names": {
          const others = places.filter((place) => place.id !== target.id).map((p) => p.name);
          const second = from(others.length > 0 ? others : offList);
          message = from([
            `${target.name} ${second}`,
            `${target.name} and ${second}`,
            `${target.name}, ${second}`,
          ]);
          break;
        }
      }

      messages.add(message);
      sizes.add(size);
      firsts.add(first);
      kinds.set(kind, (kinds.get(kind) ?? 0) + 1);
      const label = `${JSON.stringify(message)} on ${JSON.stringify(places)}`;
      const got = readHerPlacePick(message, places);

      if (got === undefined) {
        unpicked += 1;
      } else {
        picked += 1;
        const place = places.find((candidate) => candidate.id === got);
        expect(place, label).toBeDefined();
        if (!place) {
          continue;
        }
        const byNumber = optionAlone(message) === place.optionNumber;
        const byYes = places.length === 1 && YES_WORDS.has(words(message).join(" "));
        const byName =
          holds(message, place.name) &&
          !places.some((other) => other.id !== place.id && holds(message, other.name)) &&
          !words(message).some((word) => REFUSING.includes(word));
        expect(byNumber || byYes || byName, label).toBe(true);
        expect(message.includes("?"), label).toBe(false);
      }

      // The reverse, for the simplest answers. No name in the pool looks like an option.
      if (kind === "number on the list") {
        expect(got, label).toBe(target.id);
      }
      if (kind === "number off the list") {
        expect(got, label).toBeUndefined();
      }
      if (kind === "name on the list") {
        const tangled = places.some(
          (other) =>
            other.id !== target.id &&
            (holds(other.name, target.name) || holds(target.name, other.name)),
        );
        if (!tangled) {
          expect(got, label).toBe(target.id);
        }
      }
    }

    // The generator really varied what it made.
    expect(messages.size).toBeGreaterThanOrEqual(20);
    expect(sizes.size).toBeGreaterThanOrEqual(3);
    expect(messages.size).toBeGreaterThan(250);
    expect([...sizes].sort()).toEqual([1, 2, 3, 4, 5]);
    expect(firsts.size).toBeGreaterThan(60);
    expect(kinds.size).toBe(10);
    for (const [kind, count] of kinds) {
      expect(count, kind).toBeGreaterThan(30);
    }
    expect(picked).toBeGreaterThan(100);
    expect(unpicked).toBeGreaterThan(100);
  });
});
