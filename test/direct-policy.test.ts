import { describe, expect, it } from "vitest";
import {
  type BookingFacts,
  decideBooking,
  type OfferFacts,
  readHerPick,
} from "../src/agent/policy.js";
import { cleanClientName } from "../src/booking/clean.js";

const NEW_YORK = "America/New_York";
/** Saturday, 14 November 2026 at 11:00 AM in New York, which is five hours behind UTC then. */
const SAT_11_AM = new Date("2026-11-14T16:00:00.000Z");
/** The same Saturday at 2:00 PM and at 2:30 PM. */
const SAT_2_PM = new Date("2026-11-14T19:00:00.000Z");
const SAT_2_30_PM = new Date("2026-11-14T19:30:00.000Z");

/** An offer for a haircut on that Saturday at 11:00 AM, unless something else is given. */
function offer(
  optionNumber: number,
  businessName: string,
  staffName: string,
  more: Partial<OfferFacts> = {},
): OfferFacts {
  return {
    id: `offer-${optionNumber}`,
    optionNumber,
    connectedBusinessId: `business:${businessName}`,
    businessName,
    businessAlsoCalled: null,
    staffName,
    serviceName: "Haircut",
    startsAt: SAT_11_AM,
    timezone: NEW_YORK,
    ...more,
  };
}

/** One offer at Luna Salon and two at Halo Nails, all on Sat, Nov 14 at 11:00 AM. */
const shown: OfferFacts[] = [
  offer(1, "Luna Salon", "Dana", { businessAlsoCalled: "Luna" }),
  offer(2, "Halo Nails", "Maya"),
  offer(3, "Halo Nails", "Kim"),
];
const oneShown: OfferFacts[] = [offer(1, "Luna Salon", "Dana", { businessAlsoCalled: "Luna" })];
/** Luna Salon and Studio Nine with one offer each. */
const twoPlaces: OfferFacts[] = [
  offer(1, "Luna Salon", "Dana", { businessAlsoCalled: "Luna" }),
  offer(2, "Studio Nine", "Maya"),
];

const pick = (message: string, offers: readonly OfferFacts[] = shown) =>
  readHerPick(message, offers);

/** Text that no source file should hold as it is: built from code points instead. */
const thumbsDown = String.fromCodePoint(0x1f44e);
const heavyCross = String.fromCodePoint(0x2716);
const chineseNo = String.fromCodePoint(0x4e0d, 0x8981);
const russianNo = String.fromCodePoint(0x43d, 0x435, 0x442);
const curlyApostrophe = String.fromCodePoint(0x2019);
const eAcute = String.fromCodePoint(0xe9);

describe("reading which offer she picked", () => {
  it("takes the option's number when it stands alone", () => {
    for (const message of [
      "2",
      " 2 ",
      "#2",
      "# 2",
      "option 2",
      "Option 2 please",
      "OPTION 2",
      "2.",
      "2!",
      "2 thanks",
      "2 thank you",
      "number 2 pls",
    ]) {
      expect(pick(message), JSON.stringify(message)).toBe("offer-2");
    }
    expect(pick("number 3")).toBe("offer-3");
    expect(pick("1")).toBe("offer-1");
  });

  it("does not take a number that is not standing alone", () => {
    for (const message of [
      "at 2",
      "2pm",
      "2:30",
      "the 2 o'clock",
      "the 2 o'clock one",
      "option 2 or 3",
      "2 3",
      "22",
      "11",
      "02",
      "0",
      "-2",
      "2nd",
      "$2",
      "2/3",
      "1.5",
      String.fromCodePoint(0xff12),
      "no. 2",
      "2 is too early",
      "option two",
      "2 please thanks",
      "#",
      "",
    ]) {
      expect(pick(message), JSON.stringify(message)).toBeUndefined();
    }
  });

  it("takes no option number at all when a place's name looks like an option reference", () => {
    for (const name of ["Number 3", "Option 2", "#4", "7", "number 3."]) {
      const named = [
        offer(1, name, "Dana"),
        offer(2, "Halo Nails", "Maya"),
        offer(3, "Halo Nails", "Kim"),
      ];
      const alsoCalled = [
        offer(1, "Third Street Hair", "Dana", { businessAlsoCalled: name }),
        offer(2, "Halo Nails", "Maya"),
        offer(3, "Halo Nails", "Kim"),
      ];
      for (const message of ["number 3", "Number 3 please", "number 3!", "#3", "2", "option 1"]) {
        expect(pick(message, named), JSON.stringify({ name, message })).toBeUndefined();
        expect(pick(message, alsoCalled), JSON.stringify({ name, message })).toBeUndefined();
      }
      // The names still work.
      expect(pick("Halo Nails with Kim", named)).toBe("offer-3");
    }
  });

  it("takes a business's name when that business has one offer", () => {
    expect(pick("Luna Salon please")).toBe("offer-1");
    expect(pick("LUNA  SALON!")).toBe("offer-1");
    expect(pick("I'll take Luna Salon")).toBe("offer-1");
    expect(pick("Studio Nine", twoPlaces)).toBe("offer-2");
    expect(pick("I want Studio Nine, thanks", twoPlaces)).toBe("offer-2");
  });

  it("does not take one as a joining word, because at one is a time", () => {
    // Luna Salon's offer is at 11:00. "one" is a time here, and not that offer's time.
    expect(pick("Luna at one")).toBeUndefined();
    expect(pick("Luna at one with Dana")).toBeUndefined();
    expect(pick("the luna one please")).toBeUndefined();
    expect(pick("I want the one at Studio Nine, thanks", twoPlaces)).toBeUndefined();
  });

  it("takes a time without am or pm only straight after at", () => {
    // A bare 11 after "on" or "the", or with a slash, is a date: not the 11:00.
    expect(pick("Luna at 11 with Dana")).toBe("offer-1");
    expect(pick("Luna at 11:00")).toBe("offer-1");
    expect(pick("Luna 11am")).toBe("offer-1");
    expect(pick("Luna on the 11")).toBeUndefined();
    expect(pick("Luna on 11")).toBeUndefined();
    expect(pick("Luna 11")).toBeUndefined();
    expect(pick("Luna Saturday the 11")).toBeUndefined();
    expect(pick("Luna 11/00")).toBeUndefined();
    expect(pick("Luna 11-00")).toBeUndefined();
  });

  it("never matches a name that holds a digit or is an ordinary which-one word", () => {
    const at = new Date("2026-11-14T19:00:00.000Z");
    const odd = (staffName: string, alsoCalled: string | null = null) => [
      offer(1, "Luna Salon", "Dana", { businessAlsoCalled: "Luna" }),
      offer(2, "Halo Nails", staffName, { businessAlsoCalled: alsoCalled, startsAt: at }),
      offer(3, "Halo Nails", "Kim"),
    ];
    // A person called "11am" whose time is 2:00 PM, and one called "14th" or "Saturdays".
    expect(pick("Halo Nails at 11am", odd("11am"))).not.toBe("offer-2");
    expect(pick("Halo Nails on the 14th", odd("14th"))).not.toBe("offer-2");
    expect(pick("Halo Nails Saturdays", odd("Saturdays"))).toBeUndefined();
    expect(pick("Halo Nails with whoever", odd("Whoever"))).toBeUndefined();
    expect(pick("Halo Nails later", odd("Later"))).toBeUndefined();
    // A place also called by such a word, with one offer.
    const place = (alsoCalled: string) => [
      offer(1, "Luna Salon", "Dana", { businessAlsoCalled: "Luna" }),
      offer(2, "Halo Nails", "Maya", { businessAlsoCalled: alsoCalled }),
    ];
    expect(pick("11am", place("11am"))).toBeUndefined();
    expect(pick("the 11am one", place("11am"))).toBeUndefined();
    expect(pick("the 14th", place("The 14th"))).toBeUndefined();
    expect(pick("either one", place("Either"))).toBeUndefined();
    expect(pick("neither one thanks", place("Neither"))).toBeUndefined();
    expect(pick("none thanks", place("None"))).toBeUndefined();
  });

  it("takes nothing from a business's name when that business has two offers", () => {
    expect(pick("Halo Nails")).toBeUndefined();
    expect(pick("Halo Nails please")).toBeUndefined();
    expect(pick("Halo Nails at 11")).toBeUndefined();
  });

  it("does not find a name inside a longer word", () => {
    expect(pick("Lunar")).toBeUndefined();
    expect(pick("Lunar Salon")).toBeUndefined();
    expect(pick("Lunatic")).toBeUndefined();
    const noShortName = [offer(1, "Luna Salon", "Dana"), offer(2, "Halo Nails", "Maya")];
    expect(pick("Luna Salons", noShortName)).toBeUndefined();
    expect(pick("Luna Salon", noShortName)).toBe("offer-1");
    // A person's name inside a longer word is not that person.
    expect(pick("Halo Nails with Kimberly")).toBeUndefined();
  });

  it("counts the short name as the business's name", () => {
    expect(pick("Luna")).toBe("offer-1");
    expect(pick("the luna please")).toBe("offer-1");
    const noShortName = [offer(1, "Luna Salon", "Dana"), offer(2, "Halo Nails", "Maya")];
    expect(pick("Luna", noShortName)).toBeUndefined();
  });

  it("takes a business's name with a person's name when one offer fits the pair", () => {
    expect(pick("Luna with Dana")).toBe("offer-1");
    expect(pick("dana at luna salon please")).toBe("offer-1");
    expect(pick("Halo Nails with Kim")).toBe("offer-3");
    expect(pick("maya, halo nails")).toBe("offer-2");
    expect(pick(`I${curlyApostrophe}ll take Luna with Dana`)).toBe("offer-1");
    expect(pick("I'll take Luna with Dana")).toBe("offer-1");
  });

  it("lets through that offer's own time, written the way the text wrote it", () => {
    for (const message of [
      "Luna at 11 with Dana",
      "Luna Salon, Sat at 11:00 AM with Dana",
      "I'll take Luna with Dana on Saturday",
      "book Luna with Dana at 11am please",
      "Luna at 11",
      "Luna Sat at 11:00 AM",
      "Luna on Saturday",
      "Luna on Nov 14th at 11am",
      "Luna, November 14",
      "Luna Nov 14",
      "Luna November 14th",
      "Luna on the 14th",
      "Luna at 11:00",
      "Luna at 11 am",
      "Luna at 11:00am",
      "Luna SAT NOV 14 AT 11:00 AM",
      "Luna Saturday the 14th at 11 with Dana, thanks",
    ]) {
      expect(pick(message), JSON.stringify(message)).toBe("offer-1");
    }
    expect(pick("Halo Nails with Kim at 11:00")).toBe("offer-3");
  });

  it("takes nothing when she writes any other time, day, date or number", () => {
    for (const message of [
      "Luna at 1",
      "Luna at 1am",
      "Luna at 1:00",
      "Luna at 11:30",
      "Luna at 11 pm",
      "Luna at 11pm",
      "Luna at 14",
      "Luna 14",
      "Luna at 11:14",
      "Luna at 3pm",
      "Luna on Sunday",
      "Luna 65",
      "Luna, the 65 one",
      "Luna haircut",
      "Luna tomorrow morning",
      "Luna today",
      "Luna in May",
      "Luna at 11:30 with Dana",
      "Luna at 12",
      "Luna at 2 with Dana",
      "Luna for 2",
      "Luna Fri",
      "Luna Nov",
      "Luna November",
      "Luna Dec 14",
      "Luna on Nov 15",
      "Luna on the 15th",
      "Luna on the 14",
      "Luna 11/14",
      "Luna at noon",
      "Luna at 11 a.m.",
      "Luna at 11 o'clock",
      "Luna am",
      "Luna 00",
      "Luna 14th 14",
      "Luna 1 1",
    ]) {
      expect(pick(message), JSON.stringify(message)).toBeUndefined();
    }
    expect(pick("Halo Nails with Kim at 5")).toBeUndefined();
    expect(pick("Halo Nails at 1 with Kim")).toBeUndefined();
    expect(pick("Halo Nails with Kim 3")).toBeUndefined();
    expect(pick("Kim at 11")).toBeUndefined();
  });

  it("takes a time with minutes only when the minutes are written", () => {
    const afternoon = [
      offer(1, "Luna Salon", "Priya", { businessAlsoCalled: "Luna", startsAt: SAT_2_30_PM }),
      offer(2, "Luna Salon", "Dana", { businessAlsoCalled: "Luna" }),
    ];
    for (const message of [
      "Luna at 2:30 with Priya",
      "Luna at 2:30pm with Priya",
      "Luna at 2:30 PM with Priya",
      "Luna with Priya on Saturday at 2:30",
    ]) {
      expect(pick(message, afternoon), JSON.stringify(message)).toBe("offer-1");
    }
    for (const message of [
      "Luna at 2 with Priya",
      "Luna at 2pm with Priya",
      "Luna at 2:00 with Priya",
      "Luna at 2:30 am with Priya",
      "Luna at 2:45 with Priya",
      "Luna at 30 with Priya",
      "Luna at 11 with Priya",
      "Luna at 2:30 with Dana",
      "Luna at 2:30",
    ]) {
      expect(pick(message, afternoon), JSON.stringify(message)).toBeUndefined();
    }
    expect(pick("Luna at 11 with Dana", afternoon)).toBe("offer-2");
  });

  it("writes the time on the business's own clock, across a day boundary", () => {
    // Saturday 11:30 PM in New York, which is already Sunday 4:30 AM in UTC.
    const lateSaturday = new Date("2026-11-15T04:30:00.000Z");
    const inNewYork = [
      offer(1, "Luna Salon", "Dana", { businessAlsoCalled: "Luna", startsAt: lateSaturday }),
      offer(2, "Halo Nails", "Maya"),
    ];
    for (const message of [
      "Luna on Saturday",
      "Luna Sat",
      "Luna Nov 14",
      "Luna on the 14th",
      "Luna at 11:30",
      "Luna at 11:30 pm",
      "Luna Sat, Nov 14 at 11:30 PM",
    ]) {
      expect(pick(message, inNewYork), JSON.stringify(message)).toBe("offer-1");
    }
    for (const message of [
      "Luna on Sunday",
      "Luna Sun",
      "Luna Nov 15",
      "Luna on the 15th",
      "Luna at 4:30",
      "Luna at 4:30 am",
      "Luna at 11:30 am",
      "Luna at 11",
    ]) {
      expect(pick(message, inNewYork), JSON.stringify(message)).toBeUndefined();
    }
    // The same instant on a UTC clock is Sunday morning.
    const inUtc = [
      offer(1, "Luna Salon", "Dana", {
        businessAlsoCalled: "Luna",
        startsAt: lateSaturday,
        timezone: "UTC",
      }),
      offer(2, "Halo Nails", "Maya"),
    ];
    expect(pick("Luna on Sunday at 4:30 am", inUtc)).toBe("offer-1");
    expect(pick("Luna on Saturday", inUtc)).toBeUndefined();
    // And in Los Angeles it is Saturday at 8:30 PM.
    const inLosAngeles = [
      offer(1, "Luna Salon", "Dana", {
        businessAlsoCalled: "Luna",
        startsAt: lateSaturday,
        timezone: "America/Los_Angeles",
      }),
    ];
    expect(pick("Luna Saturday at 8:30pm", inLosAngeles)).toBe("offer-1");
    expect(pick("Luna Saturday at 11:30pm", inLosAngeles)).toBeUndefined();
  });

  it("lets no time through when the timezone or the start time cannot be read", () => {
    for (const more of [
      { timezone: "Not/AZone" },
      { timezone: "" },
      { startsAt: new Date(Number.NaN) },
    ]) {
      const offers = [
        offer(1, "Luna Salon", "Dana", { businessAlsoCalled: "Luna", ...more }),
        offer(2, "Halo Nails", "Maya"),
      ];
      expect(pick("Luna", offers), JSON.stringify(more)).toBe("offer-1");
      expect(pick("Luna with Dana", offers), JSON.stringify(more)).toBe("offer-1");
      for (const message of ["Luna at 11", "Luna on Saturday", "Luna at 4", "Luna Nov 14"]) {
        expect(pick(message, offers), JSON.stringify({ more, message })).toBeUndefined();
      }
    }
  });

  it("writes the month of May like any other, and takes no bare month", () => {
    // Saturday, 16 May 2026 at 11:00 AM in New York, four hours behind UTC then.
    const inMay = [
      offer(1, "Luna Salon", "Dana", {
        businessAlsoCalled: "Luna",
        startsAt: new Date("2026-05-16T15:00:00.000Z"),
      }),
      offer(2, "Halo Nails", "Maya"),
    ];
    expect(pick("Luna on May 16", inMay)).toBe("offer-1");
    expect(pick("Luna May 16th at 11", inMay)).toBe("offer-1");
    expect(pick("I may take Luna", inMay)).toBeUndefined();
    expect(pick("Luna may", inMay)).toBeUndefined();
    expect(pick("Luna in May", inMay)).toBeUndefined();
  });

  it("writes the right ending on the day of the month", () => {
    const endings: [number, string][] = [
      [1, "1st"],
      [2, "2nd"],
      [3, "3rd"],
      [4, "4th"],
      [11, "11th"],
      [12, "12th"],
      [13, "13th"],
      [21, "21st"],
      [22, "22nd"],
      [23, "23rd"],
      [24, "24th"],
      [30, "30th"],
    ];
    for (const [day, written] of endings) {
      // 3:15 PM in New York on that day of November 2026, well clear of midnight.
      const offers = [
        offer(1, "Luna Salon", "Dana", {
          businessAlsoCalled: "Luna",
          startsAt: new Date(Date.UTC(2026, 10, day, 20, 15)),
        }),
        offer(2, "Halo Nails", "Maya"),
      ];
      expect(pick(`Luna on the ${written}`, offers), written).toBe("offer-1");
      expect(pick(`Luna Nov ${written} at 3:15pm`, offers), written).toBe("offer-1");
      for (const wrong of ["st", "nd", "rd", "th"].filter((end) => !written.endsWith(end))) {
        expect(pick(`Luna on the ${day}${wrong}`, offers), `${day}${wrong}`).toBeUndefined();
      }
      expect(pick(`Luna on the ${day}`, offers), String(day)).toBeUndefined();
    }
  });

  it("takes nothing when a refusing word is also a word of the offer's own service or place", () => {
    const offers = [
      offer(1, "Luna Salon", "Dana", {
        businessAlsoCalled: "Luna",
        serviceName: "No-chip manicure",
      }),
      offer(2, "Not Just Nails", "Maya", {
        businessAlsoCalled: "NJN",
        serviceName: "Cut or color",
      }),
      offer(3, "Glow Studio", "Kim", {
        businessAlsoCalled: "Glow",
        serviceName: "Maybe Baby lash lift",
      }),
      offer(4, "Rose Room", "Jo", { serviceName: "Cancel-free trial facial" }),
      offer(5, "Halo Nails", "Priya", {
        businessAlsoCalled: "Halo",
        serviceName: "Mens cut (not color)",
      }),
    ];
    for (const message of [
      "no Luna",
      "Luna no",
      "not NJN",
      "NJN or",
      "maybe Glow",
      "cancel Rose Room",
      "not Halo",
      "Halo not",
      "no chip manicure at Luna",
      "Luna, no manicure",
    ]) {
      expect(pick(message, offers), JSON.stringify(message)).toBeUndefined();
    }
    expect(pick("Luna", offers)).toBe("offer-1");
    expect(pick("NJN with Maya", offers)).toBe("offer-2");
  });

  it("takes nothing from a number that is the option, the date or the price and not the time", () => {
    // Maya is option 2 at 11:00 AM and Kim is option 3 at 2:00 PM.
    const twoTimes = [
      offer(1, "Luna Salon", "Dana", { businessAlsoCalled: "Luna" }),
      offer(2, "Halo Nails", "Maya"),
      offer(3, "Halo Nails", "Kim", { startsAt: SAT_2_PM }),
    ];
    for (const message of [
      "Halo Nails with Maya at 2",
      "Halo Nails with Kim at 3",
      "Halo Nails with Kim at 11",
      "Luna at 1",
      "Luna at 1 with Dana",
      "Luna at 1am",
      "Luna at 1:00",
      "Luna at 14",
      "Luna at 11:14",
      "Luna 65",
      "Luna at 11 65",
    ]) {
      expect(pick(message, twoTimes), JSON.stringify(message)).toBeUndefined();
    }
    expect(pick("Halo Nails with Kim at 2", twoTimes)).toBe("offer-3");
    expect(pick("Halo Nails with Maya at 11", twoTimes)).toBe("offer-2");
    // Monday, 30 November at 11:00 AM, and Thursday, 12 November at 9:00 PM.
    const onThe30th = [
      offer(1, "Luna Salon", "Dana", {
        businessAlsoCalled: "Luna",
        startsAt: new Date("2026-11-30T16:00:00.000Z"),
      }),
      offer(2, "Halo Nails", "Maya", { startsAt: new Date("2026-11-13T02:00:00.000Z") }),
    ];
    for (const message of [
      "Luna at 11:30",
      "Luna at 11:30 AM with Dana",
      "Luna at 30",
      "Halo Nails at 12pm",
      "Halo Nails at 12",
      "Halo Nails at 9:30",
      "Halo Nails at 9:12 PM",
      "Halo Nails at 9 am",
    ]) {
      expect(pick(message, onThe30th), JSON.stringify(message)).toBeUndefined();
    }
    expect(pick("Luna Mon, Nov 30 at 11:00 AM", onThe30th)).toBe("offer-1");
    expect(pick("Halo Nails Thursday at 9pm", onThe30th)).toBe("offer-2");
  });

  it("takes nothing by names when a person's name holds a word of a place or a service", () => {
    // A stylist called "Haircut" at a place with two haircut offers.
    const calledHaircut = [
      offer(1, "Take Five", "Dana"),
      offer(2, "Halo Nails", "Maya"),
      offer(3, "Halo Nails", "Haircut"),
    ];
    for (const message of [
      "I want a haircut at Halo Nails",
      "Halo Nails haircut",
      "Halo Nails with Haircut",
      "Halo Nails with Maya",
      "Take Five",
    ]) {
      expect(pick(message, calledHaircut), JSON.stringify(message)).toBeUndefined();
    }
    expect(pick("3", calledHaircut)).toBe("offer-3");
    // A stylist called "Gel" beside an offer for a gel manicure.
    const calledGel = [
      offer(1, "Halo Nails", "Gel"),
      offer(2, "Halo Nails", "Kim", { serviceName: "Gel manicure", startsAt: SAT_2_PM }),
    ];
    for (const message of ["Halo Nails gel", "Halo Nails with Gel", "Halo Nails with Kim"]) {
      expect(pick(message, calledGel), JSON.stringify(message)).toBeUndefined();
    }
    // A person called "Luna" at another business.
    const calledLuna = [
      offer(1, "Luna Salon", "Dana", { businessAlsoCalled: "Luna" }),
      offer(2, "Halo Nails", "Luna"),
      offer(3, "Halo Nails", "Kim"),
    ];
    for (const message of [
      "Luna",
      "Luna with Luna",
      "Luna at Luna",
      "Luna Salon",
      "Luna with Dana",
      "Halo Nails with Kim",
      "Halo Nails with Luna",
    ]) {
      expect(pick(message, calledLuna), JSON.stringify(message)).toBeUndefined();
    }
    expect(pick("3", calledLuna)).toBe("offer-3");
    // A person whose name is one word of her own place's name.
    const danas = [offer(1, "Dana's Nails", "Dana"), offer(2, "Dana's Nails", "Maya")];
    for (const message of ["Dana's Nails", "Dana's Nails with Dana", "Dana's Nails with Maya"]) {
      expect(pick(message, danas), JSON.stringify(message)).toBeUndefined();
    }
    // A person called by a business's whole name, and one who shares only a last word.
    const calledHalo = [offer(1, "Luna Salon", "Halo Nails"), offer(2, "Halo Nails", "Maya")];
    expect(pick("Halo Nails", calledHalo)).toBeUndefined();
    expect(pick("Luna Salon", calledHalo)).toBeUndefined();
    const sharesAWord = [offer(1, "Luna Salon", "Rose Kim"), offer(2, "Rose Room", "Maya")];
    expect(pick("Rose Room", sharesAWord)).toBeUndefined();
    expect(pick("Luna Salon with Rose Kim", sharesAWord)).toBeUndefined();
  });

  it("takes nothing when the message holds a word that is not a joining word", () => {
    for (const message of [
      "not Luna",
      "anything but Luna",
      "maybe Luna",
      "Luna if Dana is free",
      "cancel Luna",
      "Luna instead",
      "the other Luna one",
      "Luna sounds great",
      "no Luna",
      "Luna without Dana",
      "Luna, except with Dana",
      "don't book Luna",
      "can't do Luna",
      "what about Luna",
      "Hello Luna Salon",
      "Luna, 65 is fine",
      "I may take Luna",
      "do you like Luna",
      "would you take Luna",
      "I do like Luna",
      "I'd like Luna with Dana",
      "hey Luna",
      "hi Luna Salon",
      "thank you Luna",
      "let's do Luna Salon",
      "I want to let that Luna appointment go",
      "book me and Dana in at Luna",
      "Luna it is",
      "sure, Luna",
      "thanks for Luna",
      "ok Luna",
      "okay, Luna please",
      "yes Luna",
      "yes the haircut at Luna with Dana",
      "Luna for Dana",
      "book one for Dana at Luna",
      "I want a book on Luna",
      "I want an appointment at Luna",
      "Luna's",
    ]) {
      expect(pick(message), JSON.stringify(message)).toBeUndefined();
    }
    expect(pick("Halo Nails, not Kim")).toBeUndefined();
    expect(pick("Halo Nails with Kim, not Maya")).toBeUndefined();
  });

  it("takes nothing by names or by a yes from a message with anything but plain characters", () => {
    for (const tail of [
      thumbsDown,
      heavyCross,
      ":(",
      chineseNo,
      russianNo,
      "(no)",
      "\tplease",
      "\nplease",
      "$65",
      "@ 11",
      "- 11:",
      "/ Dana",
      "_",
      "*",
      String.fromCodePoint(0xa0),
    ]) {
      expect(pick(`Luna ${tail}`), JSON.stringify(tail)).toBeUndefined();
      expect(pick(`${tail} Luna`), JSON.stringify(tail)).toBeUndefined();
      expect(pick(`Luna with Dana ${tail}`), JSON.stringify(tail)).toBeUndefined();
      expect(pick(`yes ${tail}`, oneShown), JSON.stringify(tail)).toBeUndefined();
      expect(pick(`Luna ${tail}`, oneShown), JSON.stringify(tail)).toBeUndefined();
    }
    expect(pick(`Luna with ${String.fromCodePoint(0xc9)}`)).toBeUndefined();
    expect(pick(`Luna with ${String.fromCodePoint(0x42f, 0x43d, 0x430)}`)).toBeUndefined();
    expect(pick(`Luna with Zo${String.fromCodePoint(0xeb)}`)).toBeUndefined();
    // A colon counts as plain only between two digits.
    expect(pick("Luna at 11:00")).toBe("offer-1");
    expect(pick("Luna: yes")).toBeUndefined();
    expect(pick("Luna at 11: 00")).toBeUndefined();
    expect(pick("Luna at :11")).toBeUndefined();
  });

  it("takes nothing from a question", () => {
    for (const message of [
      "is Luna any good?",
      "Luna?",
      "2?",
      "option 2?",
      "Luna with Dana?",
      "? Luna",
      `Luna${String.fromCodePoint(0xff1f)}`,
    ]) {
      expect(pick(message), JSON.stringify(message)).toBeUndefined();
    }
    expect(pick("yes?", oneShown)).toBeUndefined();
    expect(pick("1?", oneShown)).toBeUndefined();
    expect(pick("Luna?", oneShown)).toBeUndefined();
  });

  it("takes nothing when she names a person who is not among the offers", () => {
    expect(pick("Luna with Zoe")).toBeUndefined();
    expect(pick("Zoe at Luna Salon please")).toBeUndefined();
    expect(pick("Halo Nails with Kim, Zoe")).toBeUndefined();
  });

  it("takes nothing when she names a place that is not among the offers", () => {
    expect(pick("Luna Park Spa")).toBeUndefined();
    expect(pick("Luna Park")).toBeUndefined();
    expect(pick("Rose Room")).toBeUndefined();
  });

  it("cannot pick a place by a name written with a character that is not plain", () => {
    // "&" may stand in a name and may not stand in her message, so this costs her a tap.
    const bloom = [offer(1, "Bloom & Co.", "Dana"), offer(2, "Halo Nails", "Maya")];
    expect(pick("Bloom & Co.", bloom)).toBeUndefined();
    expect(pick("Bloom Co", bloom)).toBe("offer-1");
    expect(pick("1", bloom)).toBe("offer-1");
  });

  it("takes nothing when the person she named is not at the business she named", () => {
    expect(pick("Luna with Maya")).toBeUndefined();
    expect(pick("Halo Nails with Dana")).toBeUndefined();
  });

  it("takes nothing when she names two people or two businesses", () => {
    expect(pick("Halo Nails with Maya, Kim")).toBeUndefined();
    expect(pick("Halo Nails with Maya or Kim")).toBeUndefined();
    expect(pick("Luna, Halo Nails")).toBeUndefined();
    expect(pick("Luna or Studio Nine", twoPlaces)).toBeUndefined();
    expect(pick("Luna, Studio Nine", twoPlaces)).toBeUndefined();
    expect(pick("Luna with Dana, Halo Nails with Kim")).toBeUndefined();
  });

  it("takes nothing from a person's name alone, even when one offer has that person", () => {
    expect(pick("Dana")).toBeUndefined();
    expect(pick("with Kim please")).toBeUndefined();
    expect(pick("Dana at 11")).toBeUndefined();
    expect(pick("Dana", oneShown)).toBeUndefined();
  });

  it("takes two offers with the same person at one business as no pick", () => {
    const twice = [
      offer(1, "Halo Nails", "Maya"),
      offer(2, "Halo Nails", "Maya", { startsAt: SAT_2_PM }),
    ];
    expect(pick("Halo Nails with Maya", twice)).toBeUndefined();
    // Not even with the time: no time in her words decides which offer.
    expect(pick("Halo Nails with Maya at 2", twice)).toBeUndefined();
    expect(pick("Halo Nails with Maya at 11", twice)).toBeUndefined();
  });

  it("picks nobody by name when one person's name sits inside another's", () => {
    // Which Dana she means is for a number or a tap to say.
    const lees = [offer(1, "Halo Nails", "Dana"), offer(2, "Halo Nails", "Dana Lee")];
    expect(pick("Halo Nails with Dana Lee", lees)).toBeUndefined();
    expect(pick("Halo Nails with Dana", lees)).toBeUndefined();
    expect(pick("2", lees)).toBe("offer-2");
    const apart = [offer(1, "Halo Nails", "Dana"), offer(2, "Halo Nails", "Mia Lee")];
    expect(pick("Halo Nails with Mia Lee", apart)).toBe("offer-2");
    expect(pick("Halo Nails with Dana", apart)).toBe("offer-1");
    // "Lee" alone is nobody here, so it picks nobody.
    expect(pick("Halo Nails with Lee", lees)).toBeUndefined();
  });

  it("takes a plain yes only when exactly one offer was shown", () => {
    for (const message of [
      "yes",
      "Yes!",
      "yes please",
      "yes thanks",
      "yep",
      "yeah",
      "ok",
      "OK.",
      "okay",
      "sure",
      "book it",
      "yes, book it",
      "please book it",
      "go ahead",
      "sounds good",
      "perfect",
      "that works",
      "do it",
    ]) {
      expect(pick(message, oneShown), JSON.stringify(message)).toBe("offer-1");
      expect(pick(message, shown), JSON.stringify(message)).toBeUndefined();
    }
  });

  it("does not take a yes that comes with other words", () => {
    for (const message of [
      "yes but later",
      "ok what about 3",
      "sure, which one",
      "yes or no",
      "yes :(",
      `yes ${thumbsDown}`,
      "ok thanks",
      "yes at 11",
    ]) {
      expect(pick(message, oneShown), JSON.stringify(message)).toBeUndefined();
    }
  });

  it("never matches a name made only of common words", () => {
    // A place also called "Saturday" or "Thanks", with one offer.
    for (const alsoCalled of ["Saturday", "Thanks", "Perfect", "The One", "Sat Morning", "OK"]) {
      const offers = [
        offer(1, "Luna Salon", "Dana", { businessAlsoCalled: "Luna" }),
        offer(2, "Halo Nails", "Maya", { businessAlsoCalled: alsoCalled }),
      ];
      for (const message of [
        "Saturday",
        "Saturday at 11",
        "on Saturday please",
        "thanks",
        "ok thanks",
        "perfect",
        "the one please",
        "Sat morning",
        "ok",
      ]) {
        expect(pick(message, offers), JSON.stringify({ alsoCalled, message })).toBeUndefined();
      }
      expect(pick("Halo Nails", offers)).toBe("offer-2");
    }
    // A person called "Morning" or "Please" at one of a business's two offers.
    for (const person of ["Morning", "Please", "Sat", "One", "Thanks", "For", "An"]) {
      const offers = [offer(1, "Halo Nails", person), offer(2, "Halo Nails", "Kim")];
      for (const message of [
        "Halo Nails in the morning",
        "Halo Nails please",
        "Halo Nails on Sat",
        "the Halo Nails one",
        "Halo Nails thanks",
      ]) {
        expect(pick(message, offers), JSON.stringify({ person, message })).toBeUndefined();
      }
      expect(pick("Halo Nails with Kim", offers)).toBe("offer-2");
    }
    // A name with one word of its own can be used.
    const perfectNails = [
      offer(1, "Perfect Nails", "Dana", { businessAlsoCalled: "Perfect" }),
      offer(2, "Halo Nails", "Maya"),
    ];
    expect(pick("Perfect Nails", perfectNails)).toBe("offer-1");
    expect(pick("perfect", perfectNails)).toBeUndefined();
    expect(pick("the perfect one", perfectNails)).toBeUndefined();
  });

  it("never matches a name with an accent or in another script", () => {
    const jose = [offer(1, "Halo Nails", `Jos${eAcute}`), offer(2, "Halo Nails", "Kim")];
    expect(pick("Halo Nails with Jos", jose)).toBeUndefined();
    expect(pick(`Halo Nails with Jos${eAcute}`, jose)).toBeUndefined();
    expect(pick("Halo Nails with Jose", jose)).toBeUndefined();
    expect(pick("1", jose)).toBe("offer-1");
    const cafe = [
      offer(1, `Caf${eAcute} Glow`, "Dana", { businessAlsoCalled: `Glow${curlyApostrophe}s` }),
      offer(2, "Halo Nails", "Maya"),
    ];
    expect(pick("Caf Glow", cafe)).toBeUndefined();
    expect(pick("Glow", cafe)).toBeUndefined();
    expect(pick("Glow s", cafe)).toBeUndefined();
    expect(pick("Halo Nails", cafe)).toBe("offer-2");
  });

  it("never matches a name of one character or a name with no letter in it", () => {
    const thin = [
      offer(1, "Halo Nails", "2"),
      offer(2, "Halo Nails", "K"),
      offer(3, "Q", "Maya", { businessAlsoCalled: "24 7" }),
      offer(4, "24", "Dana"),
    ];
    expect(pick("the 24 one", thin)).toBeUndefined();
    expect(pick("24 with Dana", thin)).toBeUndefined();
    expect(pick("Halo Nails with 2", thin)).toBeUndefined();
    expect(pick("Halo Nails with K", thin)).toBeUndefined();
    expect(pick("Q", thin)).toBeUndefined();
    expect(pick("Q with Maya", thin)).toBeUndefined();
    expect(pick("24 7 with Maya", thin)).toBeUndefined();
    expect(pick("", [offer(1, "", "")])).toBeUndefined();
  });

  it("does not let a hostile staff name widen a pick", () => {
    // A person called "yes" does not make a yes pick one of two offers.
    const calledYes = [offer(1, "Luna Salon", "Dana"), offer(2, "Halo Nails", "yes")];
    expect(pick("yes", calledYes)).toBeUndefined();
    // With one offer a yes picks it whatever the person is called, as it would anyway.
    expect(pick("yes", [offer(1, "Halo Nails", "yes")])).toBe("offer-1");
    // A person called "option 1" at offer 2 does not pull "option 1" away from offer 1.
    const calledOption = [offer(1, "Luna Salon", "Dana"), offer(2, "Halo Nails", "option 1")];
    expect(pick("option 1", calledOption)).toBe("offer-1");
    // A person called "2" does not turn a time into a choice between a business's two offers.
    const calledTwo = [offer(1, "Halo Nails", "2"), offer(2, "Halo Nails", "Kim")];
    expect(pick("Halo Nails at 2", calledTwo)).toBeUndefined();
    expect(pick("2", calledTwo)).toBe("offer-2");
  });

  it("picks nothing when there are no offers or no words", () => {
    expect(readHerPick("1", [])).toBeUndefined();
    expect(readHerPick("yes", [])).toBeUndefined();
    expect(readHerPick("Luna", [])).toBeUndefined();
    expect(readHerPick("", shown)).toBeUndefined();
    expect(readHerPick("   ", oneShown)).toBeUndefined();
    expect(readHerPick("constructor", oneShown)).toBeUndefined();
    expect(readHerPick("Luna constructor toString", oneShown)).toBeUndefined();
  });

  it("picks nothing by number when two offers carry the same number, and does not crash", () => {
    const sameNumber = [
      offer(2, "Luna Salon", "Dana", { id: "a" }),
      offer(2, "Halo Nails", "Maya", { id: "b" }),
    ];
    expect(pick("2", sameNumber)).toBeUndefined();
    expect(pick("Luna Salon", sameNumber)).toBe("a");
    const sameId = [offer(1, "Luna Salon", "Dana"), offer(1, "Luna Salon", "Dana")];
    expect(pick("1", sameId)).toBeUndefined();
    expect(pick("Luna Salon", sameId)).toBeUndefined();
    expect(pick("Luna Salon with Dana", sameId)).toBeUndefined();
  });
});

describe("a refusing word stops the reader, even inside a place's name", () => {
  // Found by the second model's review: a salon called "No Way", also called "No Way",
  // turned her "no way" into a booking, and one called "Maybe" did the same for "maybe".
  const noWay = [offer(1, "No Way Salon", "Dana", { businessAlsoCalled: "No Way" })];
  const maybe = [offer(1, "Maybe Salon", "Dana", { businessAlsoCalled: "Maybe" })];

  it("picks nothing from no way, maybe and their like", () => {
    for (const message of [
      "no way",
      "No way!",
      "no way thanks",
      "No Way Salon",
      "No Way with Dana",
    ]) {
      expect(pick(message, noWay), message).toBeUndefined();
    }
    for (const message of ["maybe", "Maybe.", "maybe thanks", "Maybe Salon please"]) {
      expect(pick(message, maybe), message).toBeUndefined();
    }
    for (const word of [
      "not",
      "never",
      "cancel",
      "stop",
      "wait",
      "instead",
      "unless",
      "or",
      "but",
    ]) {
      expect(pick(`${word} Luna`), word).toBeUndefined();
      expect(pick(`Luna ${word}`), word).toBeUndefined();
    }
    // With one offer shown, a yes that carries a refusing word is no yes.
    expect(pick("ok but later", noWay)).toBeUndefined();
  });

  it("still lets such a place be picked by its number", () => {
    expect(pick("1", noWay)).toBe("offer-1");
    expect(pick("option 1 please", maybe)).toBe("offer-1");
  });
});

describe("what the probe of the reader found", () => {
  // GPT-6 Astra ran about 177,000 messages against the reader. These are its findings.
  it("does not take 11:11 for 11:00", () => {
    for (const message of [
      "Luna at 11:11 am",
      "Luna at 11:11am",
      "Luna at 11.11 am",
      "Luna at 11 11",
      "Luna 11 11am",
      "Luna at 11:00:30",
      "Luna at 3 11am",
    ]) {
      expect(pick(message), message).toBeUndefined();
    }
    expect(pick("Luna at 11:00 am")).toBe("offer-1");
    expect(pick("Luna Nov 14 at 11am")).toBe("offer-1");
  });

  it("does not let a name swallow a refusal", () => {
    const alias = [offer(1, "Luna Salon", "Dana", { businessAlsoCalled: "I don't want Luna" })];
    expect(pick("I don't want Luna", alias)).toBeUndefined();
    const person = [offer(1, "Luna Salon", "Not Dana", { businessAlsoCalled: "Luna" })];
    expect(pick("Luna not Dana", person)).toBeUndefined();
  });

  it("takes book as a joining word only at the start", () => {
    expect(pick("I want the book on Luna")).toBeUndefined();
    expect(pick("the book at Luna")).toBeUndefined();
    expect(pick("book Luna with Dana")).toBe("offer-1");
    expect(pick("Book Luna please")).toBe("offer-1");
  });

  it("sees a place called by a full-width number as a place called by a number", () => {
    const wide2 = String.fromCodePoint(0xff12);
    const wide1 = String.fromCodePoint(0xff11);
    expect(pick("2", [offer(1, wide2, "Dana"), offer(2, "Studio Nine", "Jo")])).toBeUndefined();
    expect(
      pick("option 1", [offer(1, "Luna Salon", "Dana"), offer(2, `Option ${wide1}`, "Jo")]),
    ).toBeUndefined();
  });

  it("picks nothing by names when two offers of one business are called differently", () => {
    const mixed = [
      offer(1, "Luna Salon", "Dana", { businessAlsoCalled: "Luna", connectedBusinessId: "b1" }),
      offer(2, "Studio Nine", "Jo", { connectedBusinessId: "b1" }),
    ];
    expect(pick("Luna with Jo", mixed)).toBeUndefined();
    expect(pick("Studio Nine", mixed)).toBeUndefined();
    expect(pick("2", mixed)).toBe("offer-2");
  });

  it("picks nothing when two offers share an id", () => {
    const same = [
      { ...offer(1, "Luna Salon", "Dana"), id: "same" },
      { ...offer(2, "Studio Nine", "Jo"), id: "same" },
    ];
    expect(pick("1", same)).toBeUndefined();
    expect(pick("Studio Nine", same)).toBeUndefined();
  });
});

describe("what the review of the reader and the decision found", () => {
  it("does not join two people she named with a comma into a third", () => {
    const three = [
      offer(1, "Luna Salon", "Dana", { businessAlsoCalled: "Luna" }),
      offer(2, "Luna Salon", "Lee", { businessAlsoCalled: "Luna" }),
      offer(3, "Luna Salon", "Dana Lee", { businessAlsoCalled: "Luna" }),
    ];
    expect(pick("Luna with Dana, Lee", three)).toBeUndefined();
    expect(pick("Luna with Dana. Lee", three)).toBeUndefined();
    // With a Dana, a Lee and a Dana Lee on one list, no name says which of them she means.
    expect(pick("Luna with Dana Lee", three)).toBeUndefined();
    expect(pick("3", three)).toBe("offer-3");
    const two = [
      offer(1, "Luna Salon", "Mia", { businessAlsoCalled: "Luna" }),
      offer(2, "Luna Salon", "Dana Lee", { businessAlsoCalled: "Luna" }),
    ];
    expect(pick("Luna with Dana, Lee", two)).toBeUndefined();
    expect(pick("Luna, Dana Lee, thanks", two)).toBe("offer-2");
    // A place's name does not run across a comma either.
    expect(pick("Luna, Salon")).toBeUndefined();
    expect(pick("Luna, please")).toBe("offer-1");
    expect(pick("Halo, Nails with Maya")).toBeUndefined();
    // The line she was shown has commas of its own, and echoing it still works.
    expect(pick("Luna Salon: Sat, Nov 14 at 11:00 AM with Dana.".replace(":", ""))).toBe("offer-1");
  });

  it("does not let a longer name swallow a refusal or a condition", () => {
    const named = (staffName: string) => [
      offer(1, "Luna Salon", staffName, { businessAlsoCalled: "Luna" }),
      offer(2, "Luna Salon", "Kim", { businessAlsoCalled: "Luna" }),
    ];
    expect(pick("Luna, not Dana", named("Not Dana"))).toBeUndefined();
    expect(pick("Luna with Dana if free", named("Dana If Free"))).toBeUndefined();
    expect(pick("Luna with Dana later", named("Dana Later"))).toBeUndefined();
    expect(pick("Luna with Dana, no", named("Dana No"))).toBeUndefined();
    expect(pick("not Luna", [offer(1, "Not Luna", "Dana")])).toBeUndefined();
  });
});

describe("the decision refuses what it cannot read", () => {
  const now = new Date("2026-11-14T15:00:00.000Z");
  const facts: BookingFacts = {
    ...(shown[0] as OfferFacts),
    depositCents: 0,
    cancellationFeeCents: 0,
    expiresAt: new Date("2026-11-14T16:00:00.000Z"),
    retiredAt: null,
    shownSeq: 10,
    shownAt: new Date("2026-11-14T14:00:00.000Z"),
  };
  const good = {
    trust: "customer" as const,
    offer: facts,
    shownWith: shown,
    textStatus: "sent" as const,
    herMessageSeq: 11,
    herMessageAt: now,
    herAnswer: "1",
    herName: "Ava",
    herPhone: "+15550100123",
    now,
    earlier: "none" as const,
    textUndelivered: false,
    sheWroteLater: false,
    listTaken: false,
  };
  // The cases are values a correct caller never passes. They are typed loosely on purpose.
  const decide = (change: Record<string, unknown>) =>
    decideBooking({ ...good, ...change } as unknown as Parameters<typeof decideBooking>[0]);

  it("allows the well-formed case, so the refusals below mean something", () => {
    expect(decide({}).decision).toBe("allow");
  });

  it("refuses an order of messages it cannot read", () => {
    for (const herMessageSeq of [Number.NaN, Number.POSITIVE_INFINITY, 11.5, -1, "11", null]) {
      expect(decide({ herMessageSeq }).decision, String(herMessageSeq)).toBe("deny");
    }
    for (const shownSeq of [undefined, Number.NaN, Number.NEGATIVE_INFINITY, -1, 9.5]) {
      expect(decide({ offer: { ...facts, shownSeq } }).decision, String(shownSeq)).toBe("deny");
    }
    for (const change of [
      { herMessageAt: new Date(Number.NaN) },
      { herMessageAt: "2026-11-14T15:00:00.000Z" },
      { offer: { ...facts, shownAt: new Date(Number.NaN) } },
      { offer: { ...facts, shownAt: undefined } },
    ]) {
      expect(decide(change).decision, JSON.stringify(change)).toBe("deny");
    }
  });

  it("refuses a time it cannot read", () => {
    expect(decide({ offer: { ...facts, expiresAt: new Date(Number.NaN) } }).decision).toBe("deny");
    expect(decide({ offer: { ...facts, expiresAt: undefined } }).decision).toBe("deny");
    expect(decide({ now: new Date(Number.NaN) }).decision).toBe("deny");
  });

  it("refuses a state of earlier bookings it does not know", () => {
    for (const earlier of [undefined, null, "", "in_flight ", "IN_FLIGHT", false, 0, Number.NaN]) {
      expect(decide({ earlier }).decision, String(earlier)).toBe("deny");
    }
  });

  it("refuses money it cannot read, and a name or number that is not one", () => {
    for (const depositCents of [Number.NaN, -1, undefined]) {
      expect(decide({ offer: { ...facts, depositCents } }).decision).toBe("deny");
    }
    for (const cancellationFeeCents of [Number.NaN, -1, undefined]) {
      expect(decide({ offer: { ...facts, cancellationFeeCents } }).decision).toBe("deny");
    }
    const zeroWidth = String.fromCodePoint(0x200b);
    for (const herName of [zeroWidth, " ", "123", 7, null]) {
      expect(decide({ herName }).decision, String(herName)).toBe("deny");
    }
    for (const herPhone of [zeroWidth, "555 0100", "+1", "15550100123", 15550100123]) {
      expect(decide({ herPhone }).decision, String(herPhone)).toBe("deny");
    }
  });

  it("needs her tap when the id matches some other record than the one she was shown", () => {
    const halo = {
      ...(shown[1] as OfferFacts),
      id: "offer-1",
      startsAt: new Date("2026-11-14T20:00:00.000Z"),
    };
    // The model's offer is Halo Nails under Luna's id, and her words say Luna.
    expect(
      decide({
        offer: { ...facts, ...halo },
        shownWith: [shown[0], halo],
        herAnswer: "Luna",
      }).decision,
    ).not.toBe("allow");
    // The list holds a different time under the same id as the model's offer.
    expect(decide({ shownWith: [halo], herAnswer: "Halo Nails with Maya" }).decision).toBe(
      "needs_approval",
    );
    // No id at all must not agree with no pick at all.
    expect(decide({ offer: { ...facts, id: undefined }, herAnswer: "not Luna" }).decision).toBe(
      "deny",
    );
    expect(decide({ herAnswer: 1 }).decision).toBe("needs_approval");
  });
});

describe("what the second probe of the reader found", () => {
  it("cuts her message at every full stop, exclamation mark and loose hyphen", () => {
    const three = [
      offer(1, "Luna Salon", "Dana Lee", { businessAlsoCalled: "Luna" }),
      offer(2, "Luna Salon", "Dana", { businessAlsoCalled: "Luna" }),
      offer(3, "Luna Salon", "Lee", { businessAlsoCalled: "Luna" }),
    ];
    for (const message of [
      "Luna with Dana!Lee",
      "Luna with Dana!!Lee",
      "Luna with Dana.Lee",
      "Luna with Dana...Lee",
      "Luna with Dana - Lee",
      "Luna with Dana -Lee",
    ]) {
      expect(pick(message, three), message).toBeUndefined();
    }
    const two = [
      offer(1, "Luna Salon", "Dana Lee", { businessAlsoCalled: "Luna" }),
      offer(2, "Luna Salon", "Mia", { businessAlsoCalled: "Luna" }),
    ];
    for (const message of ["Luna with Dana!Lee", "Luna with Dana.Lee", "Luna with Dana - Lee"]) {
      expect(pick(message, two), message).toBeUndefined();
    }
    expect(pick("Luna with Dana Lee!", two)).toBe("offer-1");
    expect(pick("Luna - Dana Lee", two)).toBe("offer-1");
    // A hyphen between two letters joins them, as in a double name.
    expect(pick("Luna with Dana-Lee", two)).toBe("offer-1");
  });

  it("does not take a date written with a slash, a dot or a hyphen for a time", () => {
    const quarterPast = [
      offer(1, "Luna Salon", "Dana", {
        businessAlsoCalled: "Luna",
        startsAt: new Date("2026-11-14T16:15:00.000Z"),
      }),
    ];
    for (const message of ["Luna at 11/15", "Luna at 11-15", "Luna at 11.15", "Luna 11/15"]) {
      expect(pick(message, quarterPast), message).toBeUndefined();
    }
    expect(pick("Luna at 11:15", quarterPast)).toBe("offer-1");
    expect(pick("Luna at 11:15am", quarterPast)).toBe("offer-1");
  });

  it("uses a short name only when it is a shortening of the name", () => {
    const odd = [offer(1, "Luna Salon", "Dana", { businessAlsoCalled: "I changed my mind" })];
    expect(pick("I changed my mind", odd)).toBeUndefined();
    expect(pick("I changed my mind please", odd)).toBeUndefined();
    const phrase = [offer(1, "Luna Salon", "Dana", { businessAlsoCalled: "The Moon Place" })];
    expect(pick("The Moon Place", phrase)).toBeUndefined();
    expect(pick("Luna Salon", phrase)).toBe("offer-1");
    // One word is a nickname or initials, and a shortening uses the name's own words.
    const nickname = [offer(1, "Luna Salon", "Dana", { businessAlsoCalled: "Moonlight" })];
    expect(pick("Moonlight", nickname)).toBe("offer-1");
    const shortened = [offer(1, "Luna Park Spa", "Dana", { businessAlsoCalled: "Luna Park" })];
    expect(pick("Luna Park with Dana", shortened)).toBe("offer-1");
    expect(pick("Skip Luna", [offer(1, "Skip Luna", "Dana")])).toBeUndefined();
  });
});

describe("what the confirming round on the reader found", () => {
  it("never matches a name that holds a day, a month or a time word", () => {
    const three = [
      offer(1, "Luna Salon", "Dana", { businessAlsoCalled: "Luna" }),
      offer(2, "Luna Salon", "Dana May", { businessAlsoCalled: "Luna" }),
      offer(3, "Studio Nine", "Jo"),
    ];
    // She may mean Dana, in May. Neither Dana nor Dana May is picked.
    expect(pick("I'll take Luna with Dana May 14th", three)).toBeUndefined();
    expect(pick("Luna with Dana May", three)).toBeUndefined();
    expect(pick("2", three)).toBe("offer-2");
    const april = [offer(1, "Halo Nails", "April"), offer(2, "Halo Nails", "Kim")];
    expect(pick("Halo Nails with April", april)).toBeUndefined();
    expect(pick("Halo Nails with Kim", april)).toBe("offer-2");
  });

  it("does not join two names she put in quotation marks", () => {
    const three = [
      offer(1, "Luna Salon", "Dana", { businessAlsoCalled: "Luna" }),
      offer(2, "Luna Salon", "Lee", { businessAlsoCalled: "Luna" }),
      offer(3, "Luna Salon", "Dana Lee", { businessAlsoCalled: "Luna" }),
    ];
    const curly = String.fromCodePoint(0x2019);
    expect(pick("Luna with 'Dana' 'Lee'", three)).toBeUndefined();
    expect(pick(`Luna with ${curly}Dana${curly} ${curly}Lee${curly}`, three)).toBeUndefined();
    const two = [
      offer(1, "Luna Salon", "Mia", { businessAlsoCalled: "Luna" }),
      offer(2, "Luna Salon", "Dana Lee", { businessAlsoCalled: "Luna" }),
    ];
    expect(pick("Luna with 'Dana' 'Lee'", two)).toBeUndefined();
    expect(pick("Luna with 'Dana Lee'", two)).toBe("offer-2");
    expect(pick("I'll take Luna with Dana Lee", two)).toBe("offer-2");
  });

  it("takes take and want as joining words only in I'll take and I want", () => {
    expect(pick("the take on Luna")).toBeUndefined();
    expect(pick("I want the take on Luna")).toBeUndefined();
    expect(pick("the want on Luna")).toBeUndefined();
    expect(pick("I'll take Luna")).toBe("offer-1");
    expect(pick("I want Luna with Dana")).toBe("offer-1");
  });

  it("does not let cannot or any n't hide inside a place's name", () => {
    for (const name of [
      "I Can't Book Luna",
      "I Won't Book Luna",
      "I Cannot Book Luna",
      "Isn't Luna",
    ]) {
      const named = [offer(1, name, "Dana"), offer(2, "Studio Nine", "Jo")];
      expect(pick(name, named), name).toBeUndefined();
      expect(pick("1", named), name).toBe("offer-1");
    }
  });
});

describe("what the confirming round on the decision found", () => {
  const now = new Date("2026-11-14T15:00:00.000Z");
  const facts: BookingFacts = {
    ...(shown[0] as OfferFacts),
    depositCents: 0,
    cancellationFeeCents: 0,
    expiresAt: new Date("2026-11-14T16:00:00.000Z"),
    retiredAt: null,
    shownSeq: 10,
    shownAt: new Date("2026-11-14T14:00:00.000Z"),
  };
  const good = {
    trust: "customer" as const,
    offer: facts,
    shownWith: shown,
    textStatus: "sent" as const,
    herMessageSeq: 11,
    herMessageAt: now,
    herAnswer: "1",
    herName: "Ava",
    herPhone: "+15550100123",
    now,
    earlier: "none" as const,
    textUndelivered: false,
    sheWroteLater: false,
    listTaken: false,
  };
  const decide = (change: Record<string, unknown>) =>
    decideBooking({ ...good, ...change } as unknown as Parameters<typeof decideBooking>[0]);

  it("allows the well-formed case", () => {
    expect(decide({}).decision).toBe("allow");
  });

  it("refuses a name that is only letters nobody can see", () => {
    for (const point of [0x3164, 0x115f, 0x1160, 0xffa0]) {
      const herName = String.fromCodePoint(point);
      expect(decide({ herName }).decision, point.toString(16)).toBe("deny");
      expect(cleanClientName(herName), point.toString(16)).toBe("");
    }
    expect(decide({ herName: String.fromCodePoint(0x738b, 0x82b3) }).decision).toBe("allow");
  });

  it("refuses money that is not a whole number it can read", () => {
    for (const value of [null, false, "", " ", "0", [], 0.5, Number.POSITIVE_INFINITY]) {
      expect(decide({ offer: { ...facts, depositCents: value } }).decision).toBe("deny");
      expect(decide({ offer: { ...facts, cancellationFeeCents: value } }).decision).toBe("deny");
    }
  });

  it("needs her tap when the listed record differs in anything the reader uses", () => {
    const listed = shown[0] as OfferFacts;
    for (const [change, herAnswer] of [
      // The listed record says number 2, and she answers "2": the reader picks it, and
      // only the comparison of the two numbers stops the model's offer 1 being booked.
      [{ optionNumber: 2 }, "2"],
      [{ serviceName: "Color" }, "1"],
      [{ timezone: "America/Los_Angeles" }, "1"],
      [{ businessName: "Luna Salon Two" }, "1"],
      [{ businessAlsoCalled: null }, "1"],
    ] as const) {
      const verdict = decide({ shownWith: [{ ...listed, ...change }], herAnswer });
      expect(verdict.decision, JSON.stringify(change)).toBe("needs_approval");
    }
  });

  it("works out the end of an offer's life again, and trusts no stored end past it", () => {
    // Its time has started, though the stored end is still ahead.
    const started = { ...facts, startsAt: new Date("2026-11-14T14:59:59.999Z") };
    expect(decide({ offer: started, shownWith: [started] }).decision).toBe("deny");
    // Shown more than a day ago.
    const old = { ...facts, shownAt: new Date("2026-11-12T14:00:00.000Z") };
    expect(decide({ offer: old }).decision).toBe("deny");
    // An answer from the future.
    expect(decide({ herMessageAt: new Date("2099-01-01T00:00:00.000Z") }).decision).toBe("deny");
  });
});

describe("what the last probe of the reader found", () => {
  it("does not take one person for another whose name holds theirs", () => {
    const sunday = new Date("2026-11-15T16:00:00.000Z");
    const suns = [
      offer(1, "Luna Salon", "Dana", { businessAlsoCalled: "Luna", startsAt: sunday }),
      offer(2, "Luna Salon", "Dana Sun", {
        businessAlsoCalled: "Luna",
        startsAt: new Date("2026-11-15T19:00:00.000Z"),
      }),
    ];
    // She wrote the second person's whole name. "Sun" is not the first one's Sunday.
    expect(pick("I'll take Luna with Dana Sun", suns)).toBeUndefined();
    expect(pick("Luna with Dana", suns)).toBeUndefined();
    const mays = [
      offer(1, "Luna Salon", "Dana", {
        businessAlsoCalled: "Luna",
        startsAt: new Date("2027-05-14T15:00:00.000Z"),
      }),
      offer(2, "Luna Salon", "Dana May", {
        businessAlsoCalled: "Luna",
        startsAt: new Date("2027-05-14T18:00:00.000Z"),
      }),
    ];
    expect(pick("I'll take Luna with Dana May 14th", mays)).toBeUndefined();
    const polite = [
      offer(1, "Luna Salon", "Dana", { businessAlsoCalled: "Luna" }),
      offer(2, "Luna Salon", "Dana Please", { businessAlsoCalled: "Luna" }),
    ];
    expect(pick("Luna with Dana please", polite)).toBeUndefined();
    expect(pick("1", polite)).toBe("offer-1");
  });
});

describe("what the final review of the reader found", () => {
  const sunday = new Date("2026-11-15T16:00:00.000Z");
  const luna = offer(1, "Luna Salon", "Dana", { businessAlsoCalled: "Luna", startsAt: sunday });
  // A name that holds a day's name can never pick. It must still be able to stop a pick.
  const besidePlace = [luna, offer(2, "Luna Sun", "Kim")];
  const besidePerson = [luna, offer(2, "Halo Nails", "Luna Sun")];

  it("does not take the name of a place called Luna Sun for Luna on a Sunday", () => {
    for (const message of ["Luna Sun", "Luna Sun please", "I'll take Luna Sun", "luna sun!"]) {
      expect(pick(message, besidePlace), message).toBeUndefined();
    }
    // By its number each can still be picked, and without that place on the list the
    // same words are Luna on its Sunday.
    expect(pick("1", besidePlace)).toBe("offer-1");
    expect(pick("2", besidePlace)).toBe("offer-2");
    expect(pick("Luna Sun", [luna])).toBe("offer-1");
  });

  it("does not take the name of a person called Luna Sun for Luna on a Sunday", () => {
    for (const message of ["Luna Sun", "Luna Sun please", "Luna", "Luna with Dana"]) {
      expect(pick(message, besidePerson), message).toBeUndefined();
    }
    expect(pick("1", besidePerson)).toBe("offer-1");
  });

  it("does not let either of those reach a booking without her tap", () => {
    const now = new Date("2026-11-14T15:00:00.000Z");
    for (const list of [besidePlace, besidePerson]) {
      const verdict = decideBooking({
        trust: "customer",
        offer: {
          ...luna,
          depositCents: 0,
          cancellationFeeCents: 0,
          expiresAt: new Date("2026-11-15T14:00:00.000Z"),
          retiredAt: null,
          shownSeq: 10,
          shownAt: new Date("2026-11-14T14:00:00.000Z"),
        },
        shownWith: list,
        textStatus: "sent",
        herMessageSeq: 11,
        herMessageAt: now,
        herAnswer: "Luna Sun",
        herName: "Ava",
        herPhone: "+15550100123",
        now,
        earlier: "none",
        textUndelivered: false,
        sheWroteLater: false,
        listTaken: false,
      });
      expect(verdict.decision).toBe("needs_approval");
    }
  });

  it("does not let a name it cannot use hide which place she named", () => {
    // A place whose only name is ordinary words, beside Luna on a Saturday.
    const saturday = offer(1, "Luna Salon", "Dana", { businessAlsoCalled: "Luna" });
    const ordinary = [saturday, offer(2, "The Saturday", "Kim")];
    expect(pick("Luna the Saturday", ordinary)).toBeUndefined();
    expect(pick("Luna on Saturday", ordinary)).toBe("offer-1");
    // A place called by a number, beside Luna at 11.
    const numbered = [saturday, offer(2, "Studio 11", "Kim")];
    expect(pick("Luna at Studio 11", numbered)).toBeUndefined();
    expect(pick("Luna at 11", numbered)).toBe("offer-1");
  });

  it("takes take as a joining word only after I'll, not after a stray ll", () => {
    expect(pick("ll take Luna")).toBeUndefined();
    expect(pick("we ll take Luna")).toBeUndefined();
    expect(pick("I'll take Luna")).toBe("offer-1");
    expect(pick("I ll take Luna with Dana")).toBe("offer-1");
  });

  it("does not match a person whose name holds a month, with no other Dana on the list", () => {
    // No two people here share a word, so only the rule about calendar words stops this.
    const mays = [
      offer(1, "Luna Salon", "Dana May", { businessAlsoCalled: "Luna" }),
      offer(2, "Luna Salon", "Kim", { businessAlsoCalled: "Luna" }),
    ];
    expect(pick("Luna with Dana May 14th", mays)).toBeUndefined();
    expect(pick("Luna with Kim", mays)).toBe("offer-2");
  });
});

describe("what the confirming check of the final review found", () => {
  const sunday = new Date("2026-11-15T16:00:00.000Z");
  const luna = offer(1, "Luna Salon", "Dana", { businessAlsoCalled: "Luna", startsAt: sunday });
  const wide = String.fromCodePoint(0xff2c, 0xff55, 0xff4e, 0xff41, 0x20, 0xff33, 0xff55, 0xff4e);
  const umlaut = `Luna S${String.fromCodePoint(0xfc)}n`;

  it("lets a place whose name holds a comma or a full stop stop a pick", () => {
    for (const name of ["Luna, Sun", "Luna. Sun"]) {
      const list = [luna, offer(2, name, "Kim")];
      expect(pick(name, list), name).toBeUndefined();
      expect(pick(`${name} please`, list), name).toBeUndefined();
      expect(pick("1", list), name).toBe("offer-1");
    }
    // With a place called "Luna Sun" on the list, a comma of hers does not hide its name.
    const list = [luna, offer(2, "Luna Sun", "Kim")];
    expect(pick("Luna, Sun", list)).toBeUndefined();
    expect(pick("Luna. Sun", list)).toBeUndefined();
    expect(pick("Luna, Sun", [luna])).toBe("offer-1");
  });

  it("lets a name written wide or with an accent stop a pick when she types it plain", () => {
    expect(pick("Luna Sun", [luna, offer(2, wide, "Kim")])).toBeUndefined();
    expect(pick("Luna Sun", [luna, offer(2, umlaut, "Kim")])).toBeUndefined();
    expect(pick("Luna Sun", [luna, offer(2, "Halo Nails", wide)])).toBeUndefined();
    expect(pick("Luna Sun", [luna, offer(2, "Halo Nails", umlaut)])).toBeUndefined();
    // Such a name still cannot be picked by name, only by its number.
    expect(pick("2", [luna, offer(2, umlaut, "Kim")])).toBe("offer-2");
    expect(pick("Luna Sun", [luna])).toBe("offer-1");
  });
});

describe("what the review of the merged code found", () => {
  const sunday = new Date("2026-11-15T16:00:00.000Z");
  /** The same letters in their full-width forms. */
  const wide = (text: string) =>
    [...text]
      .map((c) => (/[A-Za-z]/.test(c) ? String.fromCodePoint((c.codePointAt(0) ?? 0) + 0xfee0) : c))
      .join("");
  const aAcute = String.fromCodePoint(0xe1);
  const twoAtLuna = (second: string) => [
    offer(1, "Luna Salon", "Dana", { businessAlsoCalled: "Luna", startsAt: sunday }),
    offer(2, "Luna Salon", second, {
      businessAlsoCalled: "Luna",
      startsAt: new Date("2026-11-15T17:00:00.000Z"),
    }),
  ];

  it("does not take Dana for a second person whose name is written with an accent or wide", () => {
    for (const second of [`D${aAcute}na Sun`, wide("Dana Sun"), "Dana Sun"]) {
      expect(pick("Luna with Dana Sun", twoAtLuna(second)), second).toBeUndefined();
      expect(pick("Luna with Dana", twoAtLuna(second)), second).toBeUndefined();
      expect(pick("1", twoAtLuna(second)), second).toBe("offer-1");
    }
    expect(pick("Luna with Dana", twoAtLuna("Kim"))).toBe("offer-1");
  });

  it("does not let that reach a booking without her tap", () => {
    const list = twoAtLuna(`D${aAcute}na Sun`);
    const now = new Date("2026-11-14T15:00:00.000Z");
    const verdict = decideBooking({
      trust: "customer",
      offer: {
        ...(list[0] as OfferFacts),
        depositCents: 0,
        cancellationFeeCents: 0,
        expiresAt: new Date("2026-11-15T14:00:00.000Z"),
        retiredAt: null,
        shownSeq: 10,
        shownAt: new Date("2026-11-14T14:00:00.000Z"),
      },
      shownWith: list,
      textStatus: "sent",
      herMessageSeq: 11,
      herMessageAt: now,
      herAnswer: "Luna with Dana Sun",
      herName: "Ava",
      herPhone: "+15550100123",
      now,
      earlier: "none",
      textUndelivered: false,
      sheWroteLater: false,
      listTaken: false,
    });
    expect(verdict.decision).toBe("needs_approval");
  });

  it("sees a person's name in a place's name that is written wide", () => {
    // "Dana" is a word of the other place's name, once its letters are read as plain ones.
    const list = [
      offer(1, "Luna Salon", "Dana", { businessAlsoCalled: "Luna" }),
      offer(2, wide("Dana Cuts"), "Maya"),
    ];
    expect(pick("Luna with Dana", list)).toBeUndefined();
    expect(pick("1", list)).toBe("offer-1");
  });

  it("lets a person whose name cannot be matched still stop a pick when her words hold it", () => {
    // A stylist elsewhere called "Sat" with an accent, and Luna's one time on a Saturday.
    const saturday = offer(1, "Luna Salon", "Dana", { businessAlsoCalled: "Luna" });
    const list = [saturday, offer(2, "Halo Nails", `S${aAcute}t`)];
    expect(pick("Luna Sat", list)).toBeUndefined();
    expect(pick("Luna Sat", [saturday, offer(2, "Halo Nails", "Kim")])).toBe("offer-1");
  });

  it("sees a place called by an option reference when it is written with an accent", () => {
    const uAcute = String.fromCodePoint(0xfa);
    const list = [
      offer(1, `N${uAcute}mber 3`, "Dana"),
      offer(2, "Halo Nails", "Kim"),
      offer(3, "Rose Room", "Jo"),
    ];
    expect(pick("number 3", list)).toBeUndefined();
  });
});

describe("direct booking policy", () => {
  const now = new Date("2026-11-14T15:00:00.000Z");
  const later = new Date("2026-11-15T15:00:00.000Z");
  const before = new Date("2026-11-14T14:00:00.000Z");

  const named: BookingFacts = {
    ...(shown[0] as OfferFacts),
    depositCents: 0,
    cancellationFeeCents: 0,
    expiresAt: later,
    retiredAt: null,
    shownSeq: 10,
    shownAt: before,
  };
  const base = {
    trust: "customer" as const,
    offer: named,
    shownWith: shown,
    textStatus: "sent" as const,
    herMessageSeq: 11,
    herMessageAt: now as Date | undefined,
    herAnswer: "Luna at 11 with Dana" as string | undefined,
    herName: "Ava",
    herPhone: "+15550100123",
    now,
    earlier: "none" as const,
    textUndelivered: false,
    sheWroteLater: false,
    listTaken: false,
  };

  it("allows a booking she picked in her own words, and hands back a grant", () => {
    const verdict = decideBooking(base);
    expect(verdict.decision).toBe("allow");
    expect(verdict.decision === "allow" && verdict.grant.reason).toBe(
      "she picked this offer in her own words",
    );
    expect(verdict.reason).toBe("she picked this offer in her own words");
  });

  it("gives no grant with anything but an allow", () => {
    const refused = decideBooking({ ...base, offer: undefined });
    const waiting = decideBooking({ ...base, herAnswer: undefined });
    expect("grant" in refused).toBe(false);
    expect("grant" in waiting).toBe(false);
  });

  it("refuses a run her own message did not start, whatever else is true", () => {
    for (const trust of ["third_party", "system"] as const) {
      const verdict = decideBooking({ ...base, trust });
      expect(verdict.decision).toBe("deny");
      expect(verdict.reason).toBe("only her own message can start a booking");
    }
  });

  it("refuses an offer that is not one of hers", () => {
    const verdict = decideBooking({ ...base, offer: undefined });
    expect(verdict.decision).toBe("deny");
    expect(verdict.reason).toContain("that offer is not one of hers");
  });

  it("refuses an offer that a newer list replaced", () => {
    const verdict = decideBooking({ ...base, offer: { ...named, retiredAt: before } });
    expect(verdict.decision).toBe("deny");
    expect(verdict.reason).toContain("replaced by a newer list");
  });

  it("refuses when the text that showed the offer is not recorded as sent", () => {
    for (const textStatus of [
      undefined,
      "awaiting_approval",
      "approved",
      "sending",
      "unknown",
      "failed",
      "cancelled",
    ] as const) {
      const verdict = decideBooking({ ...base, textStatus });
      expect(verdict.decision, String(textStatus)).toBe("deny");
      expect(verdict.reason).toContain("not recorded as sent");
    }
    const noPlace = decideBooking({ ...base, offer: { ...named, shownSeq: null } });
    expect(noPlace.decision).toBe("deny");
    expect(noPlace.reason).toContain("not recorded as sent");
  });

  it("refuses an offer that has expired", () => {
    const atTheMoment = decideBooking({ ...base, offer: { ...named, expiresAt: now } });
    expect(atTheMoment.decision).toBe("deny");
    expect(atTheMoment.reason).toContain("that offer has expired");
    expect(decideBooking({ ...base, offer: { ...named, expiresAt: before } }).decision).toBe(
      "deny",
    );
    const justAfter = new Date(now.getTime() + 1);
    expect(decideBooking({ ...base, offer: { ...named, expiresAt: justAfter } }).decision).toBe(
      "allow",
    );
  });

  it("an offer shown after her message cannot be booked", () => {
    for (const herMessageSeq of [undefined, 10, 9, 0, -1]) {
      const verdict = decideBooking({ ...base, herMessageSeq });
      expect(verdict.decision, String(herMessageSeq)).toBe("deny");
      expect(verdict.reason).toContain("she has not answered since these times were shown");
    }
    // The first place in the order is zero, and a message after it is an answer.
    expect(
      decideBooking({ ...base, offer: { ...named, shownSeq: 0 }, herMessageSeq: 1 }).decision,
    ).toBe("allow");
  });

  // Found by the second model's review: a message is stored when its run starts, so one
  // that arrived while the options text was still going out is stored after it.
  it("a message that arrived before the options text was sent cannot book, even if it was stored after it", () => {
    const sentLater = { ...named, shownAt: new Date(now.getTime() + 6_000) };
    const verdict = decideBooking({ ...base, offer: sentLater });
    expect(verdict.decision).toBe("deny");
    expect(verdict.reason).toContain("she has not answered since these times were shown");
    for (const change of [
      { herMessageAt: undefined },
      { offer: { ...named, shownAt: null } },
      { herMessageAt: new Date(before.getTime() - 1) },
    ]) {
      expect(decideBooking({ ...base, ...change }).decision, JSON.stringify(change)).toBe("deny");
    }
    // Arriving in the very instant it was sent is not after it.
    expect(decideBooking({ ...base, herMessageAt: before }).decision).toBe("deny");
    expect(decideBooking({ ...base, herMessageAt: new Date(before.getTime() + 1) }).decision).toBe(
      "allow",
    );
  });

  it("a deposit is refused even when her words pick it", () => {
    const verdict = decideBooking({ ...base, offer: { ...named, depositCents: 1 } });
    expect(verdict.decision).toBe("deny");
    expect(verdict.reason).toContain("needs a deposit");
  });

  it("refuses when her name is not known", () => {
    for (const herName of [undefined, "", "   "]) {
      const verdict = decideBooking({ ...base, herName });
      expect(verdict.decision, JSON.stringify(herName)).toBe("deny");
      expect(verdict.reason).toContain("her name is not known");
    }
  });

  it("refuses when she has no phone number to give the business", () => {
    for (const herPhone of [undefined, ""]) {
      const verdict = decideBooking({ ...base, herPhone });
      expect(verdict.decision, JSON.stringify(herPhone)).toBe("deny");
      expect(verdict.reason).toBe("she has no verified phone number to give the business");
    }
  });

  it("refuses a time she already has booked", () => {
    const verdict = decideBooking({ ...base, earlier: "already_booked" });
    expect(verdict.decision).toBe("deny");
    expect(verdict.reason).toBe("she already has this time booked");
  });

  it("refuses a pick once she has written again, before anything else about the booking", () => {
    const verdict = decideBooking({ ...base, sheWroteLater: true });
    expect(verdict.decision).toBe("deny");
    expect(verdict.reason).toContain("she has sent a newer message since this one");
    // Not knowing counts as yes.
    expect(decideBooking({ ...base, sheWroteLater: undefined as never }).decision).toBe("deny");
  });

  it("refuses a time while another time from the same list is being booked or has been", () => {
    const verdict = decideBooking({ ...base, listTaken: true });
    expect(verdict.decision).toBe("deny");
    expect(verdict.reason).toContain(
      "a time from that list is being booked, has been, or may have",
    );
    // It is said before the tap an unconfirmed booking allows, so no dead page is offered.
    expect(decideBooking({ ...base, listTaken: true, earlier: "unknown_recently" }).decision).toBe(
      "deny",
    );
    expect(decideBooking({ ...base, listTaken: undefined as never }).decision).toBe("deny");
  });

  it("asks for her tap when the text that showed the times was reported as not delivered", () => {
    const verdict = decideBooking({ ...base, textUndelivered: true });
    expect(verdict.decision).toBe("needs_approval");
    expect(verdict.reason).toContain("reported as not delivered");
    expect(decideBooking({ ...base, textUndelivered: undefined as never }).decision).toBe(
      "needs_approval",
    );
    // It does not rescue a pick that would be refused anyway.
    expect(decideBooking({ ...base, textUndelivered: true, herAnswer: "ok" }).decision).not.toBe(
      "allow",
    );
  });

  it("refuses a second booking while one at the business is going through", () => {
    const verdict = decideBooking({ ...base, earlier: "in_flight" });
    expect(verdict.decision).toBe("deny");
    expect(verdict.reason).toBe("a booking at this business is already going through");
  });

  it("refuses another try while the same event is still being handled", () => {
    const verdict = decideBooking({ ...base, earlier: "unknown_this_event" });
    expect(verdict.decision).toBe("deny");
    expect(verdict.reason).toContain("It is not tried again");
  });

  it("needs her approval to book again after a booking that could not be confirmed", () => {
    const verdict = decideBooking({ ...base, earlier: "unknown_recently" });
    expect(verdict.decision).toBe("needs_approval");
    expect(verdict.reason).toContain("booking again needs her approval");
  });

  it("a cancellation fee always needs her tap, even when her words pick it", () => {
    const verdict = decideBooking({ ...base, offer: { ...named, cancellationFeeCents: 1 } });
    expect(verdict.decision).toBe("needs_approval");
    expect(verdict.reason).toBe("this time has a cancellation fee, so it needs her approval");
    for (const herAnswer of ["1", "Luna", "option 1 please"]) {
      expect(
        decideBooking({
          ...base,
          herAnswer,
          offer: { ...named, cancellationFeeCents: 2500 },
        }).decision,
      ).toBe("needs_approval");
    }
  });

  it("her words must pick the same offer the model named", () => {
    // Her words pick offer 1 and the model names offer 2.
    const second: BookingFacts = { ...named, ...(shown[1] as OfferFacts) };
    const verdict = decideBooking({ ...base, offer: second, herAnswer: "1" });
    expect(verdict.decision).toBe("needs_approval");
    expect(verdict.reason).toBe(
      "her own words do not single out this offer, so it needs her approval",
    );
    // The same offer, when her words pick it, goes through.
    expect(decideBooking({ ...base, offer: second, herAnswer: "2" }).decision).toBe("allow");
  });

  it("needs her tap when there is no answer of hers to read", () => {
    const verdict = decideBooking({ ...base, herAnswer: undefined });
    expect(verdict.decision).toBe("needs_approval");
    expect(verdict.reason).toBe(
      "her own words do not single out this offer, so it needs her approval",
    );
  });

  it("needs her tap when her words pick nothing", () => {
    for (const herAnswer of [
      "",
      "the 11 o'clock",
      "at 11",
      "Dana",
      "yes",
      "not Luna",
      "is Luna any good?",
      "Luna with Zoe",
      "maybe Luna",
      "Luna at 3pm",
      "Luna on Sunday",
      "Luna at 1",
      "ok Luna",
      `Luna ${thumbsDown}`,
      "Halo Nails",
    ]) {
      const verdict = decideBooking({ ...base, herAnswer });
      expect(verdict.decision, JSON.stringify(herAnswer)).toBe("needs_approval");
    }
  });

  it("needs her tap when the named offer is not among the offers shown with it", () => {
    const verdict = decideBooking({ ...base, shownWith: shown.slice(1), herAnswer: "1" });
    expect(verdict.decision).toBe("needs_approval");
    expect(decideBooking({ ...base, shownWith: [], herAnswer: "yes" }).decision).toBe(
      "needs_approval",
    );
  });

  it("checks in order, so a refusal comes before a tap", () => {
    const withFee = { ...named, cancellationFeeCents: 2500 };
    expect(decideBooking({ ...base, offer: { ...withFee, depositCents: 500 } }).decision).toBe(
      "deny",
    );
    expect(decideBooking({ ...base, offer: { ...withFee, expiresAt: before } }).decision).toBe(
      "deny",
    );
    expect(decideBooking({ ...base, offer: withFee, earlier: "in_flight" }).decision).toBe("deny");
    expect(decideBooking({ ...base, offer: withFee, trust: "third_party" }).decision).toBe("deny");
    expect(
      decideBooking({ ...base, herAnswer: undefined, earlier: "unknown_this_event" }).decision,
    ).toBe("deny");
    expect(decideBooking({ ...base, herAnswer: undefined, herName: undefined }).decision).toBe(
      "deny",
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

/** The made-up businesses of the generated tests. Two share a first word, and four have a short name. */
const PLACES = [
  { id: "place-luna", name: "Luna Salon", short: "Luna" },
  { id: "place-lunapark", name: "Luna Park Spa", short: null },
  { id: "place-halo", name: "Halo Nails", short: "Halo" },
  { id: "place-bloom", name: "Bloom & Co.", short: null },
  { id: "place-brow", name: "The Brow Bar", short: "Brow Bar" },
  { id: "place-rose", name: "Rose Room", short: null },
  { id: "place-glow", name: "Glow Studio", short: "Glow" },
] as const;
type Place = (typeof PLACES)[number];

/**
 * Anyone may work anywhere, so names are shared between businesses. One name sits inside
 * another. No person's name holds a word of a business's name or of a service: the
 * hand-written tests cover that.
 */
const PEOPLE = ["Dana", "Maya", "Kim", "Jo", "Dana Lee", "Priya"] as const;
const SERVICES = ["Haircut", "Gel manicure", "Lash lift", "Facial", "Blowout"] as const;
const DOLLARS = [40, 55, 65, 80, 95, 120] as const;

/** 1 November 2026 is a Sunday, so the weekday of a day in that month is known from its number. */
const WEEKDAYS = [
  { short: "Sun", full: "Sunday" },
  { short: "Mon", full: "Monday" },
  { short: "Tue", full: "Tuesday" },
  { short: "Wed", full: "Wednesday" },
  { short: "Thu", full: "Thursday" },
  { short: "Fri", full: "Friday" },
  { short: "Sat", full: "Saturday" },
] as const;
/** Two timezones and how far each is behind UTC from 2 November 2026, after clocks went back. */
const ZONES = [
  { name: "America/New_York", hoursBehind: 5 },
  { name: "America/Los_Angeles", hoursBehind: 8 },
] as const;
const MINUTES = ["00", "15", "30", "45"] as const;

/** "14th", worked out apart from the code under test. */
function withEnding(day: number): string {
  if (day === 11 || day === 12 || day === 13) {
    return `${day}th`;
  }
  const last = day % 10;
  return `${day}${last === 1 ? "st" : last === 2 ? "nd" : last === 3 ? "rd" : "th"}`;
}

/**
 * An offer and the numbers its start time was drawn from, on the business's own clock. The
 * oracle writes the offer's time words from these numbers and never asks the code for them.
 */
type Shown = OfferFacts & {
  /** Day of November 2026. */
  day: number;
  /** 0 to 23. */
  hour24: number;
  minutes: (typeof MINUTES)[number];
  dollars: number;
};
const weekdayOf = (o: Shown) => WEEKDAYS[(o.day - 1) % 7] as (typeof WEEKDAYS)[number];
const hourOf = (o: Shown) => (o.hour24 % 12 === 0 ? 12 : o.hour24 % 12);
const halfOf = (o: Shown) => (o.hour24 < 12 ? "AM" : "PM");
/** A number standing alone is this offer's time only if it is the hour of a time on the hour. */
const isItsBareHour = (o: Shown, n: number) => o.minutes === "00" && hourOf(o) === n;

/** The words of a text, lower case, split wherever there is anything but a letter or a digit. */
function wordsOf(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word !== "");
}

/** Whether the words of `name` occur in `said` next to each other and in order. */
function says(said: readonly string[], name: string): boolean {
  const wanted = wordsOf(name);
  for (let at = 0; at + wanted.length <= said.length; at += 1) {
    if (wanted.every((word, i) => said[at + i] === word)) {
      return true;
    }
  }
  return false;
}

/**
 * What a plain choice should pick: a message built from one business's name, perhaps one
 * person's name from the batch, and nothing else but joining words and the right time of
 * the offer it was built round. It is worked out from how the message was built and not by
 * the reader under test.
 *
 *  - If the message also happens to hold the name of another business in the batch (she
 *    wrote "Luna Park Spa" and Luna Salon, also called Luna, is in the batch too), nothing.
 *  - Otherwise the one offer at that business, with that person if she named one. If no
 *    offer or more than one fits, nothing.
 *
 * The message was built with one person at most, and the only person's name that sits
 * inside another ("Dana" in "Dana Lee") belongs to the longer name when she wrote that.
 * When a time was written into the message, it is the time of an offer that fits, so if
 * one offer fits it is that one.
 *
 * One of the made-up places has "&" in its name. That is not a plain character, so a
 * message that writes that name out picks nothing.
 */
function expectedFromNames(
  batch: readonly OfferFacts[],
  message: string,
  place: Place,
  person: string | undefined,
): string | undefined {
  if (message.includes("&")) {
    return undefined;
  }
  const said = wordsOf(message);
  const anotherPlace = batch.some(
    (o) =>
      o.connectedBusinessId !== place.id &&
      (says(said, o.businessName) ||
        (o.businessAlsoCalled !== null && says(said, o.businessAlsoCalled))),
  );
  if (anotherPlace) {
    return undefined;
  }
  const fits = batch.filter(
    (o) => o.connectedBusinessId === place.id && (person === undefined || o.staffName === person),
  );
  return fits.length === 1 ? fits[0]?.id : undefined;
}

describe("reading which offer she picked, generated", () => {
  /** The tools every generated test draws with. */
  function draws(seed: number) {
    const random = seededRandom(seed);
    const upTo = (n: number) => Math.floor(random() * n);
    const from = <T>(items: readonly T[]): T => items[upTo(items.length)] as T;
    /**
     * One to six offers, numbered from 1, at random businesses with random people, each
     * starting on a random day of November 2026 at any hour of the day, in one of two
     * timezones.
     */
    const batchOf = (size: number, tag: number): Shown[] =>
      Array.from({ length: size }, (_, i) => {
        const place = from(PLACES);
        const zone = from(ZONES);
        const day = 2 + upTo(27);
        const hour24 = upTo(24);
        // Half the times are on the hour, as most appointments are.
        const minutes = upTo(2) === 0 ? "00" : from(MINUTES);
        return {
          id: `offer-${tag}-${i + 1}`,
          optionNumber: i + 1,
          connectedBusinessId: place.id,
          businessName: place.name,
          businessAlsoCalled: place.short,
          staffName: from(PEOPLE),
          serviceName: from(SERVICES),
          startsAt: new Date(Date.UTC(2026, 10, day, hour24 + zone.hoursBehind, Number(minutes))),
          timezone: zone.name,
          day,
          hour24,
          minutes,
          dollars: from(DOLLARS),
        };
      });
    /** A sentence of times, dates, prices and phone numbers that names nobody and nothing. */
    const noise = (used: Map<string, number>): string => {
      const starter = from([
        "what about",
        "is",
        "sometime after",
        "maybe",
        "can you do",
        "how about",
        "anything around",
        "my number is",
        "hmm,",
        "do they have",
        "is there",
        "I want",
        "book",
        "I'll take",
        "yes",
        "ok",
        "the one at",
        "one at",
      ]);
      const parts: string[] = [];
      const count = 1 + upTo(3);
      for (let i = 0; i < count; i += 1) {
        const kind = from(["time", "date", "price", "phone"] as const);
        used.set(kind, (used.get(kind) ?? 0) + 1);
        if (kind === "time") {
          parts.push(
            from(["11", "2", "11:00", "2pm", "11 AM", "3:30", "1", "5", "at 2", "around 3"]),
          );
        } else if (kind === "date") {
          parts.push(from(["Sat", "Saturday", "Nov 21", "on the 21st", "11/21", "2026-11-21"]));
        } else if (kind === "price") {
          parts.push(from(["$65", "65", "65 dollars", "under $80", "for 40"]));
        } else {
          parts.push(from(["415 555 2671", "(415) 555-2671", "+1 415 555 2671", "4155552671"]));
        }
      }
      const joined = parts.join(from([" ", " or ", ", ", " at "]));
      return `${starter} ${joined}${from(["", "?", " ok", " instead?", " too late", ".", " please"])}`;
    };
    return { upTo, from, batchOf, noise };
  }

  it("reads what she picked across 800 generated answers", () => {
    const { upTo, from, batchOf } = draws(20261114);
    const decorate = (text: string): string => {
      const cased = from([text, text, text.toLowerCase(), text.toUpperCase()]);
      return `${from(["", "", " "])}${cased}${from(["", "", " "])}`;
    };
    const numberTail = () =>
      `${from(["", "", " please", " pls", " thanks", " thank you"])}${from(["", "", ".", "!", "!!"])}`;
    /** Mostly a number that is on the list, now and then one past its end. */
    const numberIn = (batch: readonly Shown[]) =>
      upTo(5) === 0 ? batch.length + 1 : 1 + upTo(batch.length);
    const byNumber = (batch: readonly Shown[], n: number) =>
      batch.find((o) => o.optionNumber === n)?.id;
    const nameOf = (place: Place) =>
      from(place.short === null ? [place.name] : [place.name, place.short]);
    const placeOf = (o: OfferFacts) =>
      PLACES.find((place) => place.id === o.connectedBusinessId) as Place;
    /** A plain choice of a business and one person, in several word orders, with joining words only. */
    const pairOf = (b: string, p: string) =>
      from([
        `${b} with ${p}`,
        `${b} with ${p} please`,
        `${b}, ${p}`,
        `I'll take ${b} with ${p}`,
        `${p} at ${b}`,
        `${p} at ${b} please`,
        `with ${p} at ${b}`,
        `book ${p} at ${b}, thanks`,
        `I want ${p} at ${b}`,
        `the ${b} with ${p}`,
      ]);
    /** The chosen offer's business and person with some words of time between or after them. */
    const withTime = (o: Shown, time: string) => {
      const b = nameOf(placeOf(o));
      const p = o.staffName;
      return from([
        `${b} ${time} with ${p}`,
        `${b} with ${p} ${time}`,
        `${p} at ${b} ${time}`,
        `I'll take ${b} with ${p} ${time}, thanks`,
        `book ${b} ${time} with ${p} please`,
      ]);
    };
    /** Each way of writing a time that was drawn, by name, to prove that every way was tried. */
    const forms = new Map<string, number>();
    const formOf = (ways: Record<string, string>): string => {
      // The way tried least so far, so that no way is left out by chance.
      const fewest = Math.min(...Object.keys(ways).map((way) => forms.get(way) ?? 0));
      const name = from(Object.keys(ways).filter((way) => (forms.get(way) ?? 0) === fewest));
      forms.set(name, (forms.get(name) ?? 0) + 1);
      return ways[name] as string;
    };

    type Case = { message: string; expected: string | undefined };
    /** A message built round one offer, its business and its person, that holds this time. */
    const timed = (batch: readonly Shown[], o: Shown, time: string, picks: boolean): Case => {
      const message = withTime(o, time);
      return {
        message,
        expected: picks ? expectedFromNames(batch, message, placeOf(o), o.staffName) : undefined,
      };
    };
    const kinds: Record<string, (batch: readonly Shown[]) => Case> = {
      "the number alone": (batch) => {
        const n = numberIn(batch);
        return { message: `${n}${numberTail()}`, expected: byNumber(batch, n) };
      },
      "the number after a word or a hash": (batch) => {
        const n = numberIn(batch);
        const front = from(["#", "# ", "option ", "Option ", "option  ", "number ", "Number "]);
        return { message: `${front}${n}${numberTail()}`, expected: byNumber(batch, n) };
      },
      "a business alone": (batch) => {
        const place = placeOf(from(batch));
        const b = nameOf(place);
        const message = from([
          b,
          `${b} please`,
          `the ${b}`,
          `I'll take ${b}`,
          `I want ${b}, thanks`,
          `book ${b} please`,
          `${b}!`,
          `${b}, thanks`,
        ]);
        return { message, expected: expectedFromNames(batch, message, place, undefined) };
      },
      "a business and its person": (batch) => {
        const chosen = from(batch);
        const place = placeOf(chosen);
        const message = pairOf(nameOf(place), chosen.staffName);
        return { message, expected: expectedFromNames(batch, message, place, chosen.staffName) };
      },
      "a business with a person from any offer": (batch) => {
        // The person may work somewhere else, in which case nothing fits the pair.
        const place = placeOf(from(batch));
        const p = from(batch).staffName;
        const message = pairOf(nameOf(place), p);
        return { message, expected: expectedFromNames(batch, message, place, p) };
      },
      "an echo of the offer's weekday": (batch) => {
        const o = from(batch);
        const weekday = weekdayOf(o);
        const time = formOf({
          "the weekday in short": weekday.short,
          "the weekday in full": `on ${weekday.full}`,
        });
        return timed(batch, o, time, true);
      },
      "an echo of the offer's date": (batch) => {
        const o = from(batch);
        const time = formOf({
          "Nov 14": `Nov ${o.day}`,
          "November 14": `on November ${o.day}`,
          "Nov 14th": `Nov ${withEnding(o.day)}`,
          "November 14th": `November ${withEnding(o.day)}`,
          "the 14th": `on the ${withEnding(o.day)}`,
        });
        return timed(batch, o, time, true);
      },
      "an echo of the offer's time": (batch) => {
        const o = from(batch);
        const h = hourOf(o);
        const half = halfOf(o);
        const time =
          o.minutes === "00"
            ? formOf({
                "11": `at ${h}`,
                "11:00": `at ${h}:00`,
                "11 AM": `at ${h} ${half}`,
                "11am": `at ${h}${half.toLowerCase()}`,
                "11:00 AM": `at ${h}:00 ${half}`,
                "11:00am": `at ${h}:00${half.toLowerCase()}`,
              })
            : formOf({
                "2:30": `at ${h}:${o.minutes}`,
                "2:30 PM": `at ${h}:${o.minutes} ${half}`,
                "2:30pm": `at ${h}:${o.minutes}${half.toLowerCase()}`,
              });
        return timed(batch, o, time, true);
      },
      "an echo of the whole time as the text wrote it": (batch) => {
        const o = from(batch);
        const time = `${weekdayOf(o).short}, Nov ${o.day} at ${hourOf(o)}:${o.minutes} ${halfOf(o)}`;
        return timed(batch, o, time, true);
      },
      "a plain yes": (batch) => {
        const yes = from([
          "yes",
          "yes please",
          "yes thanks",
          "yep",
          "yeah",
          "ok",
          "okay",
          "sure",
          "book it",
          "yes book it",
          "please book it",
          "go ahead",
          "sounds good",
          "perfect",
          "that works",
          "do it",
        ]);
        return {
          message: `${yes}${from(["", "!", ".", "!!", "..."])}`,
          expected: batch.length === 1 ? batch[0]?.id : undefined,
        };
      },
      // The kinds from here on are not plain choices, whatever names they hold.
      "a wrong hour": (batch) => {
        const o = from(batch);
        // Another hour of the clock, written in every way the right one could be.
        const h = from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].filter((n) => n !== hourOf(o)));
        const half = halfOf(o);
        const time = from([
          `at ${h}`,
          `at ${h}:${o.minutes}`,
          `at ${h} ${half}`,
          `at ${h}${half.toLowerCase()}`,
          `at ${h}:${o.minutes} ${half}`,
        ]);
        return timed(batch, o, time, false);
      },
      "wrong minutes": (batch) => {
        const o = from(batch);
        const minutes = from(MINUTES.filter((m) => m !== o.minutes));
        const h = hourOf(o);
        const half = halfOf(o);
        const time = from([
          `at ${h}:${minutes}`,
          `at ${h}:${minutes} ${half}`,
          `at ${h}:${minutes}${half.toLowerCase()}`,
        ]);
        return timed(batch, o, time, false);
      },
      "the wrong half of the day": (batch) => {
        const o = from(batch);
        const h = hourOf(o);
        const wrong = halfOf(o) === "AM" ? "PM" : "AM";
        const time = from([
          `at ${h} ${wrong}`,
          `at ${h}${wrong.toLowerCase()}`,
          `at ${h}:${o.minutes} ${wrong}`,
          `at ${h}:${o.minutes}${wrong.toLowerCase()}`,
        ]);
        return timed(batch, o, time, false);
      },
      "a wrong weekday": (batch) => {
        const o = from(batch);
        const weekday = from(WEEKDAYS.filter((d) => d.short !== weekdayOf(o).short));
        const time = from([weekday.short, `on ${weekday.full}`, "tomorrow", "today"]);
        return timed(batch, o, time, false);
      },
      "a wrong date": (batch) => {
        const o = from(batch);
        const day = o.day === 28 ? 27 : o.day + 1;
        // The right number with an ending it does not take is no date either.
        const badEnding = withEnding(o.day).endsWith("th") ? "st" : "th";
        const time = from([
          `Nov ${day}`,
          `on the ${withEnding(day)}`,
          `Dec ${o.day}`,
          `December ${withEnding(o.day)}`,
          `on the ${o.day}${badEnding}`,
        ]);
        return timed(batch, o, time, false);
      },
      "the bare number of the date": (batch) => {
        const o = from(batch);
        const time = from([`on the ${o.day}`, `${o.day}`, `on ${o.day}`]);
        // A number alone is no date. It counts only if it is also this offer's hour, on the hour.
        return timed(batch, o, time, false);
      },
      "the option number left over": (batch) => {
        const o = from(batch);
        const time = from([`${o.optionNumber}`, `the ${o.optionNumber}`, `at ${o.optionNumber}`]);
        // The same: its number on the list is not its time, unless the two happen to be equal.
        return timed(batch, o, time, time.startsWith("at ") && isItsBareHour(o, o.optionNumber));
      },
      "the price left over": (batch) => {
        const o = from(batch);
        const time = from([`${o.dollars}`, `the ${o.dollars} one`, `at ${o.dollars}`]);
        return timed(batch, o, time, false);
      },
      "a word of the service": (batch) => {
        const o = from(batch);
        return timed(batch, o, `the ${o.serviceName.toLowerCase()}`, false);
      },
      "a person alone": (batch) => {
        const o = from(batch);
        const p = o.staffName;
        const message = from([
          p,
          `with ${p}`,
          `${p} please`,
          `${p} at ${hourOf(o)}:${o.minutes}`,
          `${p} ${weekdayOf(o).short}`,
          `I want ${p} on ${weekdayOf(o).full}`,
        ]);
        return { message, expected: undefined };
      },
      "a negation": (batch) => {
        const b = nameOf(placeOf(from(batch)));
        const p = from(batch).staffName;
        const message = from([
          `not ${b}`,
          `anything but ${b}`,
          `${b}, not ${p}`,
          `not ${b} with ${p}`,
          `${b} without ${p}`,
          `no ${b} please`,
        ]);
        return { message, expected: undefined };
      },
      "a question": (batch) => {
        const o = from(batch);
        const b = nameOf(placeOf(o));
        const message = from([
          `is ${b} any good?`,
          `${b}?`,
          `${b} with ${o.staffName}?`,
          `${b} at ${hourOf(o)}:${o.minutes}?`,
          `${o.optionNumber}?`,
          "yes?",
        ]);
        return { message, expected: undefined };
      },
      "a stranger": (batch) => {
        const b = nameOf(placeOf(from(batch)));
        const here = new Set(batch.map((o) => o.staffName));
        const stranger = from(["Zoe", "Zoe", ...PEOPLE.filter((person) => !here.has(person))]);
        const message = from([
          `${b} with ${stranger}`,
          `${stranger} at ${b}`,
          `${b} with ${stranger} please`,
        ]);
        return { message, expected: undefined };
      },
      "a hedge": (batch) => {
        const o = from(batch);
        const place = placeOf(o);
        const b = nameOf(place);
        const other = from(PLACES.filter((another) => another.id !== place.id)).name;
        const message = from([
          `maybe ${b}`,
          `${b} or ${other}`,
          `${b} if ${o.staffName} is free`,
          `${b} instead`,
          `the other ${b} one`,
          `I may take ${b}`,
          `${b} sounds great`,
          `cancel ${b}`,
        ]);
        return { message, expected: undefined };
      },
      "a joining word that was taken off the list": (batch) => {
        const o = from(batch);
        const b = nameOf(placeOf(o));
        const p = o.staffName;
        const message = from([
          `do you like ${b}`,
          `I'd like ${b}`,
          `I'd like ${b} with ${p}`,
          `hey ${b}`,
          `thank you ${b}`,
          `let's do ${b}`,
          `would you take ${b}`,
          `${b} it is`,
          `sure, ${b}`,
          `book me in at ${b}`,
          `thanks for ${b}`,
          `ok ${b}`,
          `okay ${b} with ${p}`,
          `yes ${b}`,
          `${b} for ${p}`,
          `I want a book on ${b}`,
          `an appointment at ${b} with ${p}`,
        ]);
        return { message, expected: undefined };
      },
      "a tail that is not plain characters": (batch) => {
        const o = from(batch);
        const b = nameOf(placeOf(o));
        const tail = from([
          thumbsDown,
          heavyCross,
          ":(",
          chineseNo,
          russianNo,
          String.fromCodePoint(0x1f62d),
          "(no)",
          String.fromCodePoint(0x2639),
        ]);
        const message = from([
          `${b} ${tail}`,
          `${b} with ${o.staffName} ${tail}`,
          `${tail} ${b}`,
          `yes ${tail}`,
        ]);
        return { message, expected: undefined };
      },
    };
    const kindNames = Object.keys(kinds);
    // The kinds are dealt from a shuffled pack that holds each one equally often. Drawn one
    // at a time by chance, this many kinds over 800 cases left some of them with too few.
    const pack = Array.from({ length: 800 }, (_, i) => kindNames[i % kindNames.length] as string);
    for (let i = pack.length - 1; i > 0; i -= 1) {
      const j = upTo(i + 1);
      [pack[i], pack[j]] = [pack[j] as string, pack[i] as string];
    }

    const messages = new Set<string>();
    const drawn = new Map<string, number>();
    const sizes = new Map<number, number>();
    const zones = new Map<string, number>();
    const hours = new Set<number>();
    const minutes = new Set<string>();
    let picks = 0;
    let nothings = 0;
    for (let n = 0; n < 800; n += 1) {
      const batch = batchOf(1 + upTo(6), n);
      const kind = pack[n] as string;
      const built = (kinds[kind] as (batch: readonly Shown[]) => Case)(batch);
      const message = decorate(built.message);
      messages.add(message);
      drawn.set(kind, (drawn.get(kind) ?? 0) + 1);
      sizes.set(batch.length, (sizes.get(batch.length) ?? 0) + 1);
      for (const o of batch) {
        zones.set(o.timezone, (zones.get(o.timezone) ?? 0) + 1);
        hours.add(o.hour24);
        minutes.add(o.minutes);
      }
      if (built.expected === undefined) {
        nothings += 1;
      } else {
        picks += 1;
      }
      // Two people on one list who share a word of their names ("Dana" and "Dana Lee")
      // cannot be told apart by name, so only a number or a plain yes picks from it.
      const peopleWords = new Map<string, string>();
      let twoShareAWord = false;
      for (const o of batch) {
        for (const word of o.staffName.toLowerCase().split(" ")) {
          twoShareAWord ||= (peopleWords.get(word) ?? o.staffName) !== o.staffName;
          peopleWords.set(word, o.staffName);
        }
      }
      const byNumberOrYes =
        kind === "the number alone" ||
        kind === "the number after a word or a hash" ||
        kind === "a plain yes";
      const expected = twoShareAWord && !byNumberOrYes ? undefined : built.expected;
      if (expected !== built.expected) {
        picks -= 1;
        nothings += 1;
      }
      expect(readHerPick(message, batch), JSON.stringify({ kind, message, batch })).toBe(expected);
    }

    // The generator has to vary, or the 800 cases prove little.
    expect(messages.size).toBeGreaterThanOrEqual(480);
    for (const kind of kindNames) {
      expect(drawn.get(kind) ?? 0, kind).toBeGreaterThanOrEqual(30);
    }
    for (const size of [1, 2, 3, 4, 5, 6]) {
      expect(sizes.get(size) ?? 0, `batches of ${size}`).toBeGreaterThanOrEqual(30);
    }
    for (const zone of ZONES) {
      expect(zones.get(zone.name) ?? 0, zone.name).toBeGreaterThanOrEqual(300);
    }
    // Every hour of the day, midnight and midday among them, and every quarter of the hour.
    expect(hours.size).toBe(24);
    expect(minutes.size).toBe(4);
    // Every accepted way of writing a time was tried.
    for (const form of [
      "the weekday in short",
      "the weekday in full",
      "Nov 14",
      "November 14",
      "Nov 14th",
      "November 14th",
      "the 14th",
      "11",
      "11:00",
      "11 AM",
      "11am",
      "11:00 AM",
      "11:00am",
      "2:30",
      "2:30 PM",
      "2:30pm",
    ]) {
      expect(forms.get(form) ?? 0, form).toBeGreaterThanOrEqual(1);
    }
    expect(picks).toBeGreaterThanOrEqual(150);
    expect(nothings).toBeGreaterThanOrEqual(150);
  });

  it("never reads a time, a date or a price as an option, across 600 generated answers", () => {
    const { upTo, batchOf, noise } = draws(14112026);
    const messages = new Set<string>();
    const used = new Map<string, number>();
    const sizes = new Map<number, number>();
    for (let n = 0; n < 600; n += 1) {
      const batch = batchOf(1 + upTo(6), n);
      const message = noise(used);
      messages.add(message);
      sizes.set(batch.length, (sizes.get(batch.length) ?? 0) + 1);
      expect(readHerPick(message, batch), JSON.stringify({ message, batch })).toBeUndefined();
    }
    expect(messages.size).toBeGreaterThanOrEqual(360);
    for (const kind of ["time", "date", "price", "phone"]) {
      expect(used.get(kind) ?? 0, kind).toBeGreaterThanOrEqual(30);
    }
    for (const size of [1, 2, 3, 4, 5, 6]) {
      expect(sizes.get(size) ?? 0, `batches of ${size}`).toBeGreaterThanOrEqual(30);
    }
  });
});

// Found by the final review: a name the reader cannot use for a pick was dropped before it
// asked whether her words were ambiguous, so with a place or a person called "Luna Sun" on
// the list, her "Luna Sun" was read as Luna on its Sunday. These lists are built round
// exactly that: a name made of another place's short name and a calendar word.
describe("names that hold a calendar word and another place's short name, generated", () => {
  const BASES = [
    { name: "Luna Salon", short: "Luna" },
    { name: "Halo Nails", short: "Halo" },
    { name: "Glow Studio", short: "Glow" },
    { name: "Rose Room", short: "Rose" },
  ] as const;
  const STAFF = ["Dana", "Kim", "Priya", "Jo", "Maya"] as const;
  const DAYS = [
    ["Sun", "Sunday"],
    ["Mon", "Monday"],
    ["Tue", "Tuesday"],
    ["Wed", "Wednesday"],
    ["Thu", "Thursday"],
    ["Fri", "Friday"],
    ["Sat", "Saturday"],
  ] as const;
  // Calendar words that are no part of any offer's own time here: every offer is in
  // November, in the morning, and a bare month is never a time phrase.
  const OTHER_TAILS = ["May", "June", "April", "Noon", "Night", "Evening", "Nov"] as const;
  const KINDS = [
    "a place called by the short name and the word",
    "a person called by the short name and the word",
    "a person at the same place with the word as a surname",
    "no such name on the list",
  ] as const;
  const TEMPLATES = [
    "the short name and the word",
    "the same, with please",
    "the same, after I'll take",
    "the short name, the person and the word",
    "the first number",
    "the second number",
  ] as const;

  it("never takes such a name for the other place and its day, across 720 generated lists", () => {
    const random = seededRandom(20261115);
    const upTo = (n: number) => Math.floor(random() * n);
    const from = <T>(items: readonly T[]): T => items[upTo(items.length)] as T;
    // Every kind with every template, thirty times each, in a shuffled order.
    const pack = KINDS.flatMap((kind) =>
      TEMPLATES.flatMap((template) => Array.from({ length: 30 }, () => ({ kind, template }))),
    );
    for (let i = pack.length - 1; i > 0; i -= 1) {
      const j = upTo(i + 1);
      [pack[i], pack[j]] = [pack[j] as (typeof pack)[number], pack[i] as (typeof pack)[number]];
    }

    const seen = new Set<string>();
    const drawn = new Map<string, number>();
    let picksByName = 0;
    let nothingByName = 0;
    let wordWasItsDay = 0;
    for (const { kind, template } of pack) {
      const a = from(BASES);
      const b = from(BASES.filter((base) => base !== a));
      const person = from(STAFF);
      const other = from(STAFF.filter((name) => name !== person));
      // 1 November 2026 is a Sunday, and 11:00 AM in New York is 16:00 UTC after the 1st.
      const day = 2 + upTo(27);
      const [short, full] = DAYS[(day - 1) % 7] as (typeof DAYS)[number];
      const startsAt = new Date(Date.UTC(2026, 10, day, 16, 0));
      // Half the time the word is the offer's own weekday, which is the dangerous case.
      const itsDay = upTo(2) === 0;
      const word = itsDay
        ? from([short, full])
        : from([...OTHER_TAILS, ...DAYS.filter((names) => names[0] !== short).flat()]);
      const confusing = `${a.short} ${word}`;

      const target = offer(1, a.name, person, { businessAlsoCalled: a.short, startsAt });
      const second =
        kind === "a place called by the short name and the word"
          ? offer(2, confusing, other, { startsAt })
          : kind === "a person called by the short name and the word"
            ? offer(2, b.name, confusing, { businessAlsoCalled: b.short, startsAt })
            : kind === "a person at the same place with the word as a surname"
              ? offer(2, a.name, `${person} ${word}`, { businessAlsoCalled: a.short, startsAt })
              : offer(2, b.name, other, { businessAlsoCalled: b.short, startsAt });
      const list = [target, second];

      const message =
        template === "the short name and the word"
          ? confusing
          : template === "the same, with please"
            ? `${confusing} please`
            : template === "the same, after I'll take"
              ? `I'll take ${confusing}`
              : template === "the short name, the person and the word"
                ? `${a.short} with ${person} ${word}`
                : template === "the first number"
                  ? "1"
                  : "option 2";

      // What she plainly chose, worked out from how the case was built and from nothing
      // the reader computes. A number picks its line. Otherwise her words are the short
      // name of the first place and one calendar word, perhaps with its person.
      let expected: string | undefined;
      if (template === "the first number") {
        expected = target.id;
      } else if (template === "the second number") {
        expected = second.id;
      } else if (kind === "no such name on the list") {
        // Nothing else on the list answers to those words, so they pick the first offer
        // exactly when the word is that offer's own weekday.
        expected = itsDay ? target.id : undefined;
      } else if (
        kind === "a place called by the short name and the word" &&
        template === "the short name, the person and the word"
      ) {
        // "Luna with Dana Sun" does not hold the other place's name: the person stands
        // between its two words. It names Luna and Dana, and the word is their day or not.
        expected = itsDay ? target.id : undefined;
      } else {
        // The words are, or may be, the name of the other place or of a person on the list.
        expected = undefined;
      }

      const got = readHerPick(message, list);
      expect(got, JSON.stringify({ kind, template, message, list })).toBe(expected);

      seen.add(`${message}|${list.map((o) => `${o.businessName}/${o.staffName}`).join("|")}`);
      drawn.set(`${kind} / ${template}`, (drawn.get(`${kind} / ${template}`) ?? 0) + 1);
      if (!template.endsWith("number")) {
        picksByName += expected === undefined ? 0 : 1;
        nothingByName += expected === undefined ? 1 : 0;
        wordWasItsDay += itsDay ? 1 : 0;
      }
    }

    // The generator has to vary, or the 720 cases prove little.
    expect(seen.size).toBeGreaterThanOrEqual(430);
    expect(drawn.size).toBe(KINDS.length * TEMPLATES.length);
    for (const [name, count] of drawn) {
      expect(count, name).toBe(30);
    }
    // Both answers in bulk, and the dangerous case (the word is the offer's own day) often.
    expect(picksByName).toBeGreaterThanOrEqual(40);
    expect(nothingByName).toBeGreaterThanOrEqual(300);
    expect(wordWasItsDay).toBeGreaterThanOrEqual(180);
  });
});
