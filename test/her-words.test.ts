// The reader of her words for a cancellation, against the contract in docs/booking.md
// ("Her words, or her tap"). It compares whole messages and parses nothing, so these tests
// write the messages out again by themselves and compare what the reader takes with that.

import { describe, expect, it } from "vitest";
import { type CancellableBooking, readHerCancel } from "../src/her-bookings/her-words.js";

const LUNA: CancellableBooking = {
  id: "luna",
  businessName: "Luna Salon",
  businessAlsoCalled: "Luna",
  serviceName: "Haircut",
};
const STUDIO: CancellableBooking = {
  id: "studio",
  businessName: "Studio Nine",
  businessAlsoCalled: null,
  serviceName: "Gel Manicure",
};

// Characters outside plain ASCII are built from their numbers, so this file stays ASCII.
const E_ACUTE = String.fromCharCode(0xe9);
const NO_BREAK_SPACE = String.fromCharCode(0xa0);
const CURLY_APOSTROPHE = String.fromCharCode(0x2019);
const WIDE_A = String.fromCharCode(0xff41);
const ZERO_WIDTH_SPACE = String.fromCharCode(0x200b);

describe("rule 1: the message as it is compared", () => {
  it("ignores case, outer spaces, runs of spaces and one closing mark", () => {
    expect(readHerCancel("cancel my appointment", [LUNA], [])).toBe("luna");
    expect(readHerCancel("  Cancel   MY appointment!  ", [LUNA], [])).toBe("luna");
    expect(readHerCancel("Cancel my appointment.", [LUNA], [])).toBe("luna");
    expect(readHerCancel("cancel my appointment?", [LUNA], [])).toBe("luna");
  });

  it("drops one closing mark only, and no other punctuation", () => {
    expect(readHerCancel("cancel my appointment!!", [LUNA], [])).toBeUndefined();
    expect(readHerCancel("cancel my appointment...", [LUNA], [])).toBeUndefined();
    expect(readHerCancel("cancel, my appointment", [LUNA], [])).toBeUndefined();
    expect(readHerCancel("cancel my appointment .", [LUNA], [])).toBeUndefined();
  });

  it("picks nothing from a message with any character outside printable ASCII", () => {
    for (const odd of [E_ACUTE, NO_BREAK_SPACE, CURLY_APOSTROPHE, WIDE_A, ZERO_WIDTH_SPACE]) {
      expect(readHerCancel(`cancel my appointment${odd}`, [LUNA], [])).toBeUndefined();
      expect(readHerCancel(`cancel${odd}my appointment`, [LUNA], [])).toBeUndefined();
    }
    expect(readHerCancel("cancel my\tappointment", [LUNA], [])).toBeUndefined();
    expect(readHerCancel("cancel my appointment\n", [LUNA], [])).toBeUndefined();
    expect(readHerCancel(undefined, [LUNA], [])).toBeUndefined();
    expect(readHerCancel("", [LUNA], [])).toBeUndefined();
  });
});

describe("rule 2: one lead-in and one ending", () => {
  it("takes each lead-in and each ending from the fixed lists", () => {
    for (const leadIn of [
      "please ",
      "pls ",
      "can you ",
      "could you ",
      "can you please ",
      "could you please ",
    ]) {
      expect(readHerCancel(`${leadIn}cancel it`, [LUNA], []), leadIn).toBe("luna");
    }
    for (const ending of [" please", " pls", " thanks", " thank you"]) {
      expect(readHerCancel(`cancel it${ending}`, [LUNA], []), ending).toBe("luna");
    }
    expect(readHerCancel("Could you please cancel my Luna appointment, thanks", [LUNA], [])).toBe(
      undefined,
    );
    expect(readHerCancel("Could you please cancel my Luna appointment thanks!", [LUNA], [])).toBe(
      "luna",
    );
  });

  it("takes no second lead-in, no second ending and no other words round the message", () => {
    expect(readHerCancel("please please cancel it", [LUNA], [])).toBeUndefined();
    expect(readHerCancel("cancel it thanks thanks", [LUNA], [])).toBeUndefined();
    expect(readHerCancel("cancel it please thanks", [LUNA], [])).toBeUndefined();
    expect(readHerCancel("hey cancel it", [LUNA], [])).toBeUndefined();
    expect(readHerCancel("do not cancel it", [LUNA], [])).toBeUndefined();
    expect(readHerCancel("cancel it tomorrow", [LUNA], [])).toBeUndefined();
    expect(readHerCancel("should I cancel it", [LUNA], [])).toBeUndefined();
    expect(readHerCancel("cancel", [LUNA], [])).toBeUndefined();
  });
});

describe("rule 3: a message that names no booking", () => {
  const NO_NAME = [
    "cancel it",
    "cancel that",
    "cancel my appointment",
    "cancel my booking",
    "cancel the appointment",
    "cancel the booking",
    "cancel that appointment",
    "cancel that booking",
  ];

  it("means the one booking that is the only thing on her whole list", () => {
    for (const message of NO_NAME) {
      expect(readHerCancel(message, [LUNA], []), message).toBe("luna");
    }
  });

  it("picks nothing when anything else is on her list, or nothing is", () => {
    for (const message of NO_NAME) {
      expect(readHerCancel(message, [LUNA, STUDIO], []), message).toBeUndefined();
      expect(readHerCancel(message, [LUNA], ["concert\nbeacon theatre"]), message).toBeUndefined();
      expect(readHerCancel(message, [], []), message).toBeUndefined();
      expect(readHerCancel(message, [], ["concert"]), message).toBeUndefined();
    }
  });

  it("is settled there, and never read as a name", () => {
    // A business whose name is itself one of those messages' endings.
    const odd: CancellableBooking = {
      id: "odd",
      businessName: "That Appointment",
      businessAlsoCalled: null,
      serviceName: "Facial",
    };
    // "cancel that appointment" would be "cancel <business>" by the name rules.
    expect(readHerCancel("cancel that appointment", [odd], ["concert"])).toBeUndefined();
    expect(readHerCancel("cancel that appointment", [odd, LUNA], [])).toBeUndefined();
    // Such a name is made of the messages' own words, so no other message is written from
    // it either. The booking is still named by its service.
    expect(readHerCancel("cancel my that appointment booking", [odd, LUNA], [])).toBeUndefined();
    expect(readHerCancel("cancel my facial", [odd, LUNA], [])).toBe("odd");
  });
});

describe("rule 4: the messages written out for each booking", () => {
  it("takes every form that names the business, by its name or its short name", () => {
    for (const x of ["luna salon", "luna"]) {
      for (const message of [
        `cancel ${x}`,
        `cancel my ${x} appointment`,
        `cancel my ${x} booking`,
        `cancel the ${x} appointment`,
        `cancel the ${x} booking`,
        `cancel my appointment at ${x}`,
        `cancel my booking at ${x}`,
        `cancel the appointment at ${x}`,
        `cancel the booking at ${x}`,
      ]) {
        expect(readHerCancel(message, [LUNA, STUDIO], ["concert"]), message).toBe("luna");
      }
    }
  });

  it("takes every form that names the service, alone or with the business", () => {
    for (const message of [
      "cancel my haircut",
      "cancel the haircut",
      "cancel my haircut appointment",
      "cancel the haircut appointment",
      "cancel my haircut booking",
      "cancel the haircut booking",
      "cancel my haircut at luna",
      "cancel the haircut at luna",
      "cancel my haircut at luna salon",
      "cancel the haircut at luna salon",
    ]) {
      expect(readHerCancel(message, [LUNA, STUDIO], ["concert"]), message).toBe("luna");
    }
    expect(readHerCancel("Cancel my gel  manicure at Studio Nine.", [LUNA, STUDIO], [])).toBe(
      "studio",
    );
  });

  it("takes no form that is not on the list", () => {
    for (const message of [
      "cancel haircut",
      "cancel a haircut",
      "cancel my haircut with dana",
      "cancel luna salon haircut",
      "cancel my haircut at luna on saturday",
      "cancel my luna",
      "cancel at luna",
      "cancel my haircut at studio nine",
      "cancel my haircuts",
      "cancel lun",
      "cancel my appointment at luna salon and studio nine",
    ]) {
      expect(readHerCancel(message, [LUNA, STUDIO], []), message).toBeUndefined();
    }
  });

  it("writes nothing out for a name that is too short, not plain ASCII, or a word of the messages", () => {
    const jo: CancellableBooking = {
      id: "jo",
      businessName: "Jo",
      businessAlsoCalled: "It",
      serviceName: "Booking",
    };
    for (const message of ["cancel jo", "cancel my jo appointment", "cancel my booking"]) {
      expect(readHerCancel(message, [jo, STUDIO], []), message).toBeUndefined();
    }
    const cafe: CancellableBooking = {
      id: "cafe",
      businessName: `Caf${E_ACUTE} Luna`,
      businessAlsoCalled: "Luna",
      serviceName: "Brunch",
    };
    expect(readHerCancel("cancel cafe luna", [cafe, STUDIO], [])).toBeUndefined();
    expect(readHerCancel(`cancel caf${E_ACUTE} luna`, [cafe, STUDIO], [])).toBeUndefined();
    // Its plain short name still names it.
    expect(readHerCancel("cancel luna", [cafe, STUDIO], [])).toBe("cafe");
  });

  it("writes nothing out for a name that holds a word of the messages, so no message reads two ways", () => {
    // "cancel my haircut appointment" is this service by name, and it is also the fixed
    // message about the other thing on her list, which is called "Haircut".
    const direct: CancellableBooking = {
      id: "direct",
      businessName: "Luna Salon",
      businessAlsoCalled: "Luna",
      serviceName: "Haircut Appointment",
    };
    const others = ["Haircut\nStudio Nine"];
    expect(readHerCancel("cancel my haircut appointment", [direct], others)).toBeUndefined();
    expect(readHerCancel("cancel the haircut appointment booking", [direct], [])).toBeUndefined();
    // Its other names still name it.
    expect(readHerCancel("cancel luna", [direct], others)).toBe("direct");

    const glow: CancellableBooking = {
      id: "glow",
      businessName: "The Glow Room",
      businessAlsoCalled: "Glow",
      serviceName: "Thank You Facial",
    };
    for (const message of [
      "cancel the glow room",
      "cancel my appointment at the glow room",
      "cancel my thank you facial",
    ]) {
      expect(readHerCancel(message, [glow, STUDIO], []), message).toBeUndefined();
    }
    expect(readHerCancel("cancel my glow appointment", [glow, STUDIO], [])).toBe("glow");
  });

  it("compares a name with its closing mark dropped, as her message is", () => {
    const brow: CancellableBooking = {
      id: "brow",
      businessName: "Brow Bar!",
      businessAlsoCalled: null,
      serviceName: "Brow Tint",
    };
    expect(readHerCancel("cancel brow bar!", [brow, STUDIO], [])).toBe("brow");
    expect(readHerCancel("cancel brow bar", [brow, STUDIO], [])).toBe("brow");
  });
});

describe("rule 5: the name must fit one booking and nothing else on her list", () => {
  const lunaColour: CancellableBooking = { ...LUNA, id: "luna-colour", serviceName: "Colour" };
  const lunaPark: CancellableBooking = {
    id: "park",
    businessName: "Luna Park Spa",
    businessAlsoCalled: null,
    serviceName: "Massage",
  };

  it("picks nothing when the message is written out for two bookings", () => {
    expect(readHerCancel("cancel luna salon", [LUNA, lunaColour], [])).toBeUndefined();
    expect(readHerCancel("cancel my appointment at luna", [LUNA, lunaColour], [])).toBeUndefined();
    // The service tells them apart.
    expect(readHerCancel("cancel my haircut", [LUNA, lunaColour], [])).toBe("luna");
    expect(readHerCancel("cancel my colour at luna", [LUNA, lunaColour], [])).toBe("luna-colour");
    expect(
      readHerCancel("cancel my haircut", [LUNA, { ...STUDIO, serviceName: "Haircut" }], []),
    ).toBe(undefined);
  });

  it("picks nothing when another booking holds the name inside its own names", () => {
    expect(readHerCancel("cancel luna", [LUNA, lunaPark], [])).toBeUndefined();
    expect(readHerCancel("cancel my luna appointment", [LUNA, lunaPark], [])).toBeUndefined();
    // The whole name fits one of them only.
    expect(readHerCancel("cancel luna salon", [LUNA, lunaPark], [])).toBe("luna");
    expect(readHerCancel("cancel luna park spa", [LUNA, lunaPark], [])).toBe("park");
    // A service named inside another booking's service.
    const cut: CancellableBooking = { ...STUDIO, id: "cut", serviceName: "Kids Haircut" };
    expect(readHerCancel("cancel my haircut", [LUNA, cut], [])).toBeUndefined();
    expect(readHerCancel("cancel my kids haircut", [LUNA, cut], [])).toBe("cut");
  });

  it("picks nothing when anything else on her list holds the name", () => {
    expect(readHerCancel("cancel luna", [LUNA], ["dinner\nluna park"])).toBeUndefined();
    expect(readHerCancel("cancel my haircut", [LUNA], ["luna salon\nhaircut"])).toBeUndefined();
    expect(readHerCancel("cancel my haircut", [LUNA], ["Dog  HAIRCUT\npet place"])).toBeUndefined();
    // Something else on her list that holds none of the names does not stand in the way.
    expect(readHerCancel("cancel luna", [LUNA], ["concert\nbeacon theatre"])).toBe("luna");
    expect(readHerCancel("cancel my haircut", [LUNA], ["halo nails\ngel manicure"])).toBe("luna");
  });

  it("asks of a message with both names that the other thing holds both", () => {
    const studioCut: CancellableBooking = { ...STUDIO, id: "studio-cut", serviceName: "Haircut" };
    // Another haircut elsewhere holds one of the two names, and not both.
    expect(readHerCancel("cancel my haircut at luna", [LUNA, studioCut], [])).toBe("luna");
    expect(readHerCancel("cancel my haircut at luna", [LUNA], ["haircut\nluna park"])).toBe(
      undefined,
    );
    expect(readHerCancel("cancel my haircut at luna", [LUNA], ["haircut\nhalo nails"])).toBe(
      "luna",
    );
  });
});

/** A small, well-behaved random generator with a fixed seed, so the same cases run every time. */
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

// The fixed messages, typed out again here from the contract and not taken from the reader.
const LEAD_INS = [
  "",
  "please ",
  "pls ",
  "can you ",
  "could you ",
  "can you please ",
  "could you please ",
];
const ENDINGS = ["", " please", " pls", " thanks", " thank you"];
const NO_NAME_CORES = [
  "cancel it",
  "cancel that",
  "cancel my appointment",
  "cancel my booking",
  "cancel the appointment",
  "cancel the booking",
  "cancel that appointment",
  "cancel that booking",
];
type Form = { write: (x: string, v: string) => string; uses: ("x" | "v")[] };
const FORMS: Form[] = [
  { write: (x) => `cancel ${x}`, uses: ["x"] },
  { write: (x) => `cancel my ${x} appointment`, uses: ["x"] },
  { write: (x) => `cancel my ${x} booking`, uses: ["x"] },
  { write: (x) => `cancel the ${x} appointment`, uses: ["x"] },
  { write: (x) => `cancel the ${x} booking`, uses: ["x"] },
  { write: (x) => `cancel my appointment at ${x}`, uses: ["x"] },
  { write: (x) => `cancel my booking at ${x}`, uses: ["x"] },
  { write: (x) => `cancel the appointment at ${x}`, uses: ["x"] },
  { write: (x) => `cancel the booking at ${x}`, uses: ["x"] },
  { write: (_x, v) => `cancel my ${v}`, uses: ["v"] },
  { write: (_x, v) => `cancel the ${v}`, uses: ["v"] },
  { write: (_x, v) => `cancel my ${v} appointment`, uses: ["v"] },
  { write: (_x, v) => `cancel the ${v} appointment`, uses: ["v"] },
  { write: (_x, v) => `cancel my ${v} booking`, uses: ["v"] },
  { write: (_x, v) => `cancel the ${v} booking`, uses: ["v"] },
  { write: (x, v) => `cancel my ${v} at ${x}`, uses: ["v", "x"] },
  { write: (x, v) => `cancel the ${v} at ${x}`, uses: ["v", "x"] },
];

/**
 * Made-up places. Some share a word, and one name sits inside another. None holds a word
 * of the fixed messages, such as "the": the reader writes nothing out for such a name, and
 * these tests write a message for every name here.
 */
const PLACES = [
  { name: "Luna Salon", short: "Luna" },
  { name: "Luna Park Spa", short: null },
  { name: "Halo Nails", short: "Halo" },
  { name: "Studio Nine", short: null },
  { name: "Brow Bar", short: "Brows" },
  { name: "Glow Room", short: "Glow" },
  { name: "Nine West Massage", short: null },
];
const SERVICES = [
  "Haircut",
  "Gel Manicure",
  "Manicure",
  "Massage",
  "Brow Tint",
  "Facial",
  "Colour",
];

interface Draw {
  upTo(n: number): number;
  from<T>(items: readonly T[]): T;
}
function draws(seed: number): Draw {
  const random = seededRandom(seed);
  const upTo = (n: number) => Math.floor(random() * n);
  return { upTo, from: (items) => items[upTo(items.length)] as (typeof items)[number] };
}

/** Between `least` and `most` bookings at random places with random services. */
function someBookings(draw: Draw, least: number, most: number): CancellableBooking[] {
  const count = least + draw.upTo(most - least + 1);
  return Array.from({ length: count }, (_unused, index) => {
    const place = draw.from(PLACES);
    return {
      id: `booking-${index}`,
      businessName: place.name,
      businessAlsoCalled: place.short,
      serviceName: draw.from(SERVICES),
    };
  });
}

/** A message written for one booking from one form, with the names it used. */
function writeFor(draw: Draw, booking: CancellableBooking) {
  const form = draw.from(FORMS);
  const x = (
    booking.businessAlsoCalled && draw.upTo(2) === 0
      ? booking.businessAlsoCalled
      : booking.businessName
  ).toLowerCase();
  const v = booking.serviceName.toLowerCase();
  const terms = form.uses.map((use) => (use === "x" ? x : v));
  return { core: form.write(x, v), terms };
}

/** The same message as she might type it: a lead-in, an ending, capitals, spaces, a closing mark. */
function asTyped(draw: Draw, core: string): string {
  let text = `${draw.from(LEAD_INS)}${core}${draw.from(ENDINGS)}`;
  if (draw.upTo(3) === 0) {
    text = text.toUpperCase();
  } else if (draw.upTo(2) === 0) {
    text = text.replace(/\b[a-z]/g, (letter) => letter.toUpperCase());
  }
  if (draw.upTo(3) === 0) {
    text = text.replace(/ /g, () => " ".repeat(1 + draw.upTo(3)));
  }
  if (draw.upTo(3) === 0) {
    text = `${" ".repeat(draw.upTo(3))}${text}${draw.from([".", "!", "?"])}${" ".repeat(draw.upTo(3))}`;
  }
  return text;
}

/** The names of a booking as another thing's names are searched. */
const namesOf = (booking: CancellableBooking) =>
  [booking.businessName, booking.businessAlsoCalled ?? "", booking.serviceName]
    .join("\n")
    .toLowerCase();

describe("generated messages", () => {
  it("(a) picks, of two or more bookings, only the one a message was written for, across 900 lists", () => {
    const draw = draws(20261115);
    let picked = 0;
    let leftAlone = 0;
    for (let round = 0; round < 900; round += 1) {
      const bookings = someBookings(draw, 2, 4);
      const target = draw.from(bookings);
      const { core, terms } = writeFor(draw, target);
      const message = asTyped(draw, core);
      const got = readHerCancel(message, bookings, []);
      // Worked out here, apart from the reader: the names she used must be in no other booking.
      const fitsAnother = bookings.some(
        (other) => other !== target && terms.every((term) => namesOf(other).includes(term)),
      );
      if (fitsAnother) {
        expect(got, message).toBeUndefined();
        leftAlone += 1;
      } else {
        expect(got, `${message} | ${JSON.stringify(bookings)}`).toBe(target.id);
        picked += 1;
      }
    }
    // Both outcomes must really have been tried.
    expect(picked).toBeGreaterThan(200);
    expect(leftAlone).toBeGreaterThan(200);
  });

  it("(b) takes a message of its own words only when it is exactly one that is written out, across 3000 messages", () => {
    const draw = draws(4242);
    const bookings = [LUNA, STUDIO];
    // Every whole message that names one of these two, typed out from the contract.
    const written = new Map<string, string>();
    for (const booking of bookings) {
      const places = [booking.businessName, booking.businessAlsoCalled]
        .filter((name): name is string => name !== null)
        .map((name) => name.toLowerCase());
      for (const form of FORMS) {
        for (const x of places) {
          for (const leadIn of LEAD_INS) {
            for (const ending of ENDINGS) {
              written.set(
                `${leadIn}${form.write(x, booking.serviceName.toLowerCase())}${ending}`,
                booking.id,
              );
            }
          }
        }
      }
    }
    const all = [...written.keys()];
    const words = [
      ..."cancel my the appointment booking at it that please pls can you could thanks thank".split(
        " ",
      ),
      ..."luna salon studio nine haircut gel manicure".split(" "),
      ..."not dont tomorrow and move saturday with dana also keep maybe".split(" "),
    ];
    let taken = 0;
    let refused = 0;
    for (let round = 0; round < 3000; round += 1) {
      let message: string;
      const kind = draw.upTo(4);
      if (kind === 0) {
        // Any words at all from the reader's own vocabulary and a few others.
        message = Array.from({ length: 1 + draw.upTo(7) }, () => draw.from(words)).join(" ");
      } else {
        // A written-out message, as it is or with one word added, dropped or swapped.
        const parts = draw.from(all).split(" ");
        if (kind === 1) {
          parts.splice(draw.upTo(parts.length + 1), 0, draw.from(words));
        } else if (kind === 2 && parts.length > 1) {
          parts.splice(draw.upTo(parts.length), 1);
        } else if (kind === 3 && draw.upTo(2) === 0) {
          parts[draw.upTo(parts.length)] = draw.from(words);
        }
        message = parts.join(" ");
      }
      const expected = written.get(message);
      expect(readHerCancel(message, bookings, []), message).toBe(expected);
      if (expected === undefined) {
        refused += 1;
      } else {
        taken += 1;
      }
    }
    expect(taken).toBeGreaterThan(250);
    expect(refused).toBeGreaterThan(1000);
  });

  it("(c) never takes a message that names no booking when two bookings, or anything else, are on her list, across 700 lists", () => {
    const draw = draws(77);
    const otherThings = ["concert\nbeacon theatre", "dentist", "halo nails\ngel manicure", "x"];
    for (let round = 0; round < 700; round += 1) {
      const two = draw.upTo(2) === 0;
      const bookings = someBookings(draw, two ? 2 : 0, two ? 4 : 1);
      const others = two
        ? Array.from({ length: draw.upTo(3) }, () => draw.from(otherThings))
        : Array.from({ length: 1 + draw.upTo(3) }, () => draw.from(otherThings));
      const message = asTyped(draw, draw.from(NO_NAME_CORES));
      expect(readHerCancel(message, bookings, others), message).toBeUndefined();
      // The same message with one booking and nothing else is taken, so the refusal above
      // comes from the list and not from the way the message was typed.
      const [only] = someBookings(draw, 1, 1);
      expect(readHerCancel(message, only ? [only] : [], []), message).toBe(only?.id);
    }
  });

  it("(d) never takes a message with a character outside printable ASCII, across 700 messages", () => {
    const draw = draws(99);
    const odd = [
      E_ACUTE,
      NO_BREAK_SPACE,
      CURLY_APOSTROPHE,
      WIDE_A,
      ZERO_WIDTH_SPACE,
      "\t",
      "\n",
      String.fromCharCode(0x7f),
      String.fromCharCode(0x0430),
      String.fromCharCode(0xd83d, 0xde00),
    ];
    for (let round = 0; round < 700; round += 1) {
      const [only] = someBookings(draw, 1, 1);
      if (!only) {
        throw new Error("no booking was drawn");
      }
      const core = draw.upTo(3) === 0 ? draw.from(NO_NAME_CORES) : writeFor(draw, only).core;
      const message = asTyped(draw, core);
      expect(readHerCancel(message, [only], []), message).toBe(only.id);
      const at = draw.upTo(message.length + 1);
      const spoiled = `${message.slice(0, at)}${draw.from(odd)}${message.slice(at)}`;
      expect(readHerCancel(spoiled, [only], []), JSON.stringify(spoiled)).toBeUndefined();
    }
  });

  it("(e) picks nothing when another thing on her list holds the names she used, across 700 lists", () => {
    const draw = draws(1234);
    const padding = ["", "the ", "old ", "my friend's ", "dinner near "];
    for (let round = 0; round < 700; round += 1) {
      const [only] = someBookings(draw, 1, 1);
      if (!only) {
        throw new Error("no booking was drawn");
      }
      const { core, terms } = writeFor(draw, only);
      const message = asTyped(draw, core);
      const unrelated = ["concert\nbeacon theatre", "dentist\nmain street"];
      expect(readHerCancel(message, [only], unrelated), message).toBe(only.id);
      // Another thing whose names hold every name she used: an entry of her own, a phone
      // booking, or a booking that is not confirmed.
      const holding = terms
        .map((term) => `${draw.from(padding)}${term}${draw.from(["", " again", " two"])}`)
        .join("\n");
      const spelled = draw.upTo(2) === 0 ? holding.toUpperCase() : holding;
      const others = draw.upTo(2) === 0 ? [spelled, ...unrelated] : [...unrelated, spelled];
      expect(readHerCancel(message, [only], others), `${message} | ${holding}`).toBeUndefined();
    }
  });
});
