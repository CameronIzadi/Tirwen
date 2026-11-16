import { describe, expect, it } from "vitest";
import { groundInHerWords, normaliseName, wroteNumber } from "../src/agent/policy.js";
import { toolsFor } from "../src/agent/tools.js";
import { buildCallBrief, CALL_RULES, OPENING_LINE } from "../src/channels/voice-brief.js";
import { loadConfig } from "../src/config.js";
import { actionDigest, idempotencyKey, newToken, stableJson } from "../src/core/ids.js";
import { redactInbound, safeErrorText, scrubValues } from "../src/secrets/redact.js";
import { insertSecrets, secretPlaceholder, Vault } from "../src/secrets/vault.js";

describe("vault", () => {
  it("opens what it sealed", () => {
    const vault = Vault.ephemeral();
    expect(vault.open(vault.seal("1999-04-02"))).toBe("1999-04-02");
  });

  it("gives a different sealed value each time", () => {
    const vault = Vault.ephemeral();
    expect(vault.seal("same")).not.toBe(vault.seal("same"));
  });

  it("refuses a sealed value that was changed, or sealed with another key", () => {
    const vault = Vault.ephemeral();
    const sealed = vault.seal("secret");
    const changed = `${sealed.slice(0, -2)}${sealed.endsWith("AA") ? "BB" : "AA"}`;
    expect(() => vault.open(changed)).toThrow();
    expect(() => Vault.ephemeral().open(sealed)).toThrow();
  });

  it("needs a 32-byte key", () => {
    expect(() => new Vault(Buffer.alloc(16))).toThrow();
  });

  it("puts secrets into a text at send time, and fails loudly if one is missing", () => {
    const vault = Vault.ephemeral();
    const text = `Approve here: ${secretPlaceholder("approval_link")}`;
    expect(
      insertSecrets(text, { approval_link: vault.seal("https://tirwen.test/a/abc") }, vault),
    ).toBe("Approve here: https://tirwen.test/a/abc");
    expect(() => insertSecrets(text, {}, vault)).toThrow();
    expect(insertSecrets("no placeholders", undefined, vault)).toBe("no placeholders");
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

/** The check digit rule cards use, written apart from the code under test. */
function passesCheckDigit(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i += 1) {
    let n = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) {
      n = n * 2 > 9 ? n * 2 - 9 : n * 2;
    }
    sum += n;
  }
  return sum % 10 === 0;
}

/**
 * The layout of a generated text: every digit becomes a 9, so two texts that differ only in
 * their digits count as one layout. A generated test counts these, because an earlier one
 * had a faulty generator and tried almost one layout only.
 */
const shapeOf = (text: string) => text.replace(/\d/g, "9");
/**
 * Whether more digits straight after a generated card make it a longer card of its brand:
 * the brand has cards of that length, the card is written in fours, and the check digit
 * holds. The filter then removes those digits with the card, so a generated test that
 * expects them to stay has to know.
 */
const LONGER_LENGTHS: Record<string, number[]> = {
  visa: [19],
  discover: [17, 18, 19],
  jcb: [17, 18, 19],
  diners: [16, 17, 18, 19],
};
const makesLongerCard = (brand: string, layout: number[], card: string, more: string) =>
  more.length > 0 &&
  layout.every((size) => size === 4) &&
  (LONGER_LENGTHS[brand] ?? []).includes(card.length + more.length) &&
  passesCheckDigit(card + more);
/** The digits a tail begins with, when only a space or a line break is in front of them. */
const firstDigits = (tail: string) => /^[ \n](\d+)/.exec(tail)?.[1] ?? "";
/**
 * Whether some other card starts inside this written card and runs on into what follows it.
 * The filter then removes up to the later end, so what follows is not ordinary text after a
 * card. Asked of the filter itself: with the card's first group blanked out, the rest of
 * the card should come through untouched unless a card starts inside it.
 */
const runsOn = (text: string, written: string, firstSize: number) => {
  if (written.length <= firstSize) {
    return false;
  }
  const at = text.indexOf(written);
  const blanked = text.slice(0, at) + "0".repeat(firstSize) + text.slice(at + firstSize);
  return !redactInbound(blanked).includes(written.slice(firstSize));
};
const CARD_ONE_MIN = 300;
const CARD_TWO_MIN = 350;
const NO_CARD_MIN = 18;
const PHONE_MIN = 600;

describe("removing what must not be stored", () => {
  it("removes card numbers, with or without spaces and dashes", () => {
    expect(redactInbound("card 4111 1111 1111 1111 ok")).toBe("card [card number removed] ok");
    expect(redactInbound("card 4111-1111-1111-1111")).toBe("card [card number removed]");
    expect(redactInbound("amex 378282246310005.")).toBe("amex [card number removed].");
  });

  it("removes a pasted sign-in link wherever it stands in her text", () => {
    for (let i = 0; i < 50; i += 1) {
      const token = newToken();
      expect(token).toHaveLength(43);
      const link = `https://tirwen.test/sign-in-link/${token}`;
      const gone = "https://tirwen.test/sign-in-link/[link removed]";
      for (const [before, after] of [
        ["", ""],
        ["", " is this safe?"],
        ["is this safe? ", ""],
        ["look ", " thanks"],
        ["(", ")"],
        ["", "."],
        ["", ","],
        ["", "!"],
        ['"', '"'],
        ["'", "'"],
        ["<", ">"],
        ["", "?x=1"],
        ["", "#top"],
        ["", "/"],
        ["first line\n", "\nnext line"],
        ["", "\r\nnext line"],
      ] as const) {
        const text = `${before}${link}${after}`;
        expect(redactInbound(text), text).toBe(`${before}${gone}${after}`);
      }
      // Twice in one text, and without the site in front of it.
      const other = newToken();
      expect(redactInbound(`${link} and /sign-in-link/${other}`)).toBe(
        `${gone} and /sign-in-link/[link removed]`,
      );
    }
  });

  it("takes nothing but a whole token after /sign-in-link/ for a sign-in link", () => {
    for (const text of [
      `https://tirwen.test/sign-in-link/${"a".repeat(42)}`,
      `https://tirwen.test/sign-in-link/${"a".repeat(44)}`,
      `https://tirwen.test/sign-in-link/${newToken()}A`,
      "https://tirwen.test/sign-in-link/",
      `https://tirwen.test/sign-in-links/${"a".repeat(43)}`,
    ]) {
      expect(redactInbound(text), text).toBe(text);
    }
  });

  it("leaves a shop's address with /s/ in it whole, whatever its length", () => {
    for (const address of [
      // The slug a review found: an ordinary one that is exactly as long as a token.
      "https://shop.example/s/blue-linen-midi-dress-with-pockets-and-belt",
      "https://www.amazon.com/s/ref=nb_sb_noss_2?url=search-alias%3Daps&field-keywords=black+dress",
      "https://shop.example/s/black-linen-midi-dress-with-pockets-and-belt-size-small-1234567",
      "https://shop.example/s/black-linen-midi-dress",
      "https://shop.example/s/womens_clothing_dresses_midi_black_linen_2026/item/99",
      `https://shop.example/s/${"a".repeat(42)}`,
      `https://shop.example/s/${"a".repeat(43)}`,
      `https://shop.example/s/${"a".repeat(44)}`,
      `https://shop.example/s/${newToken()}`,
      `https://shop.example/s/${newToken()} `,
    ]) {
      expect(redactInbound(`look at ${address} please`), address).toBe(`look at ${address} please`);
    }
    expect("blue-linen-midi-dress-with-pockets-and-belt").toHaveLength(43);
  });

  it("still removes an approval link of any length from 20 characters", () => {
    expect(redactInbound(`https://tirwen.test/a/${"x".repeat(20)}`)).toBe(
      "https://tirwen.test/a/[link removed]",
    );
    expect(redactInbound(`https://tirwen.test/a/${"x".repeat(60)} ok`)).toBe(
      "https://tirwen.test/a/[link removed] ok",
    );
    expect(redactInbound(`https://tirwen.test/a/${"x".repeat(19)}`)).toBe(
      `https://tirwen.test/a/${"x".repeat(19)}`,
    );
  });

  it("leaves phone numbers, prices and other digit runs alone", () => {
    const text = "call +1 555 010 0199 at 5:30, order 1234 5678 9012 3456, total $45";
    expect(redactInbound(text)).toBe(text);
  });

  it("removes approval links", () => {
    expect(redactInbound(`see https://tirwen.test/a/${"x".repeat(43)} now`)).toBe(
      "see https://tirwen.test/a/[link removed] now",
    );
  });

  it("scrubs known secret values, and ignores ones too short to be safe to match", () => {
    expect(scrubValues("born 1999-04-02, id AB", ["1999-04-02", "AB"])).toBe(
      "born [removed], id AB",
    );
  });

  it("removes a card number split across lines or written with dots", () => {
    expect(redactInbound("4111\n1111\n1111\n1111")).toBe("[card number removed]");
    expect(redactInbound("4111\r\n1111\r\n1111\r\n1111")).toBe("[card number removed]");
    expect(redactInbound("4111 - 1111 - 1111 - 1111")).toBe("[card number removed]");
  });

  it("removes a card pasted with double spaces or tabs, and keeps a year written after a card", () => {
    expect(redactInbound("4111  1111  1111  1111")).toBe("[card number removed]");
    expect(redactInbound("4111\t1111\t1111\t1111")).toBe("[card number removed]");
    expect(redactInbound("4111 1111 1111 1111 2026")).toBe("[card number removed] 2026");
    // A security code goes with its card, even when a year follows it.
    expect(redactInbound("My card is 4111 1111 1111 1111 123 2026")).toBe(
      "My card is [card number removed] 2026",
    );
    expect(redactInbound("My card is 3782 822463 10005 1234 2026")).toBe(
      "My card is [card number removed] 2026",
    );
    // A phone number after a card is not taken for a security code.
    expect(redactInbound("4111 1111 1111 1111 415 555 2671")).toBe(
      "[card number removed] 415 555 2671",
    );
    expect(redactInbound("3782 822463 10005 1234")).toBe("[card number removed]");
  });

  it("removes a card number that has its expiry or security code next to it", () => {
    expect(redactInbound("4111 1111 1111 1111\r\n12/29")).toBe("[card number removed]\r\n12/29");
    expect(redactInbound("4111 1111 1111 1111 123")).toBe("[card number removed]");
    expect(redactInbound("4111111111111111 123 ok")).toBe("[card number removed] ok");
    expect(redactInbound("exp 12 4111-1111-1111-1111")).toBe("exp 12 [card number removed]");
    expect(redactInbound("card: 4111.1111.1111.1111")).toBe("card: [card number removed]");
  });

  it("finds a card that has another number in front of it", () => {
    expect(redactInbound("exp 2029 4111 1111 1111 1111")).toBe("exp 2029 [card number removed]");
    expect(redactInbound("order 77 4111 1111 1111 1111 for Friday")).toBe(
      "order 77 [card number removed] for Friday",
    );
  });

  it("does not take a phone number, a date or a price for part of a card", () => {
    for (const text of [
      "Halo Nails +1 555 010 0199. 01/29 appointment",
      "call 555 010 0199 or 555 010 0200 before 5:30",
      "their number is (555) 010-0199, booked 2026-11-13 for $45.00",
      "+44 20 7946 0958 then 1 555 010 0199 2026 11 13",
    ]) {
      expect(redactInbound(text), text).toBe(text);
    }
  });

  it("finds every card and leaves a phone number beside it alone, across 600 generated texts", () => {
    const random = seededRandom(20261113);
    const pick = (n: number) => Math.floor(random() * n);
    const from = <T>(items: readonly T[]): T => items[pick(items.length)] as T;
    const makeCard = (prefix: string, length: number) => {
      let body = prefix;
      while (body.length < length - 1) {
        body += String(pick(10));
      }
      for (let check = 0; check < 10; check += 1) {
        if (passesCheckDigit(body + check)) {
          return body + check;
        }
      }
      throw new Error("no check digit found");
    };
    const brands: { name: string; prefixes: string[]; length: number; layouts: number[][] }[] = [
      { name: "visa", prefixes: ["4"], length: 16, layouts: [[16], [4, 4, 4, 4], [8, 8]] },
      {
        name: "mastercard",
        prefixes: ["51", "55", "2221", "2720"],
        length: 16,
        layouts: [[16], [4, 4, 4, 4], [8, 8]],
      },
      {
        name: "amex",
        prefixes: ["34", "37"],
        length: 15,
        layouts: [[15], [4, 6, 5], [4, 4, 4, 3]],
      },
      { name: "discover", prefixes: ["6011", "65"], length: 16, layouts: [[16], [4, 4, 4, 4]] },
      { name: "jcb", prefixes: ["3530", "3589"], length: 16, layouts: [[16], [4, 4, 4, 4]] },
      { name: "diners", prefixes: ["36", "300"], length: 14, layouts: [[14], [4, 6, 4]] },
    ];
    const PHONE = "+1 555 010 0199";
    const before = ["", "my card is ", "exp 2029 ", `call ${PHONE}, card `, "1 of 2: ", "ref 12 "];
    const after = [
      "",
      " thanks",
      " 123",
      "\r\n12/29",
      " exp 01/29",
      `. Call ${PHONE}`,
      " 555 010 0199",
      ", $45.00 at 5:30",
      " on 2026-11-13",
    ];
    const gaps = [" ", "-", ".", "\r\n", "\n", " - "];
    const seen = { grouped: 0, gaps: new Map<string, number>(), brands: new Map<string, number>() };
    const distinct = new Set<string>();

    for (let n = 0; n < 600; n += 1) {
      const brand = from(brands);
      const card = makeCard(from(brand.prefixes), brand.length);
      const layout = from(brand.layouts);
      const gap = from(gaps);
      let at = 0;
      const written = layout
        .map((size) => {
          at += size;
          return card.slice(at - size, at);
        })
        .join(gap);
      const text = from(before) + written + from(after);
      const cleaned = redactInbound(text);

      seen.brands.set(brand.name, (seen.brands.get(brand.name) ?? 0) + 1);
      distinct.add(shapeOf(text));
      if (layout.length > 1) {
        seen.grouped += 1;
        seen.gaps.set(gap, (seen.gaps.get(gap) ?? 0) + 1);
      }
      expect(cleaned, text).toContain("[card number removed]");
      expect(cleaned.replace(/\D/g, ""), text).not.toContain(card);
      if (text.includes(PHONE)) {
        expect(cleaned, text).toContain(PHONE);
      }
      if (text.endsWith(" 555 010 0199")) {
        expect(cleaned, text).toContain("555 010 0199");
      }
      if (text.endsWith(" on 2026-11-13")) {
        expect(cleaned, text).toContain("2026-11-13");
      }
    }
    // The generator really did cover the layouts, so the checks above mean something.
    expect(seen.grouped).toBeGreaterThan(250);
    for (const gap of gaps) {
      expect(seen.gaps.get(gap) ?? 0, JSON.stringify(gap)).toBeGreaterThan(25);
    }
    for (const brand of brands) {
      expect(seen.brands.get(brand.name) ?? 0, brand.name).toBeGreaterThan(50);
    }
    // How many different layouts of text the 600 really were.
    console.log(`card texts, first generated test: ${distinct.size} distinct layouts`);
    expect(distinct.size).toBeGreaterThan(CARD_ONE_MIN);
  });

  it("finds every card written with other dashes, and keeps what follows it, across 600 generated texts", () => {
    const random = seededRandom(20261114);
    const pick = (n: number) => Math.floor(random() * n);
    const from = <T>(items: readonly T[]): T => items[pick(items.length)] as T;
    const makeCard = (prefix: string, length: number) => {
      let body = prefix;
      while (body.length < length - 1) {
        body += String(pick(10));
      }
      for (let check = 0; check < 10; check += 1) {
        if (passesCheckDigit(body + check)) {
          return body + check;
        }
      }
      throw new Error("no check digit found");
    };
    const brands: { name: string; prefixes: string[]; length: number; layouts: number[][] }[] = [
      { name: "visa", prefixes: ["4"], length: 16, layouts: [[4, 4, 4, 4], [8, 8], [16]] },
      { name: "mastercard", prefixes: ["51", "55", "2221"], length: 16, layouts: [[4, 4, 4, 4]] },
      {
        name: "amex",
        prefixes: ["34", "37"],
        length: 15,
        layouts: [[4, 6, 5], [4, 4, 4, 3], [15]],
      },
      { name: "discover", prefixes: ["6011", "65"], length: 16, layouts: [[4, 4, 4, 4]] },
    ];
    const write = (card: string, layout: number[], gap: string) => {
      let at = 0;
      return layout
        .map((size) => {
          at += size;
          return card.slice(at - size, at);
        })
        .join(gap);
    };
    const gaps = [
      "\u2010",
      "\u2011",
      "\u2012",
      "\u2013",
      "\u2014",
      "\u2015",
      " \u2013 ",
      " \u2014 ",
      "-",
      " ",
      "\u00a0-\u00a0",
      "\u00a0\u2013\u00a0",
    ];
    const before = ["", "Card ", "my cards: "];
    // What follows the card and must come through whole.
    const after: (() => string)[] = [
      () => "",
      () => ` ${200 + pick(800)} ${1000000 + pick(9000000)}`,
      () => ` ${200 + pick(800)} ${100 + pick(900)} ${1000 + pick(9000)}`,
      () => ` ${2024 + pick(8)}-${10 + pick(3)}-${10 + pick(19)}`,
      () => ` ${2024 + pick(8)}\u2013${10 + pick(3)}\u2013${10 + pick(19)}`,
      () => ` ${100 + pick(900)}.${10 + pick(90)}$`,
      () => ` $${100 + pick(900)}.${10 + pick(90)}`,
      () => ` ${2024 + pick(8)}.${10 + pick(3)}.${10 + pick(19)}`,
    ];
    // What may join a security code to the expiry after it. The code goes, the expiry stays.
    const codeJoints = [" ", "-"];
    const distinct = new Set<string>();
    const used = {
      gaps: new Map<string, number>(),
      after: new Map<number, number>(),
      second: 0,
      codes: 0,
      lines: 0,
      redrawn: 0,
      nudged: 0,
      nineteen: 0,
      paired: 0,
      oddPaired: 0,
    };

    for (let n = 0; n < 600; n += 1) {
      const brand = from(brands);
      const card = makeCard(from(brand.prefixes), brand.length);
      const layout = from(brand.layouts);
      const gap = from(gaps);
      const lead = from(before);
      const written = write(card, layout, gap);
      let text = lead + written;
      let expected = `${lead}[card number removed]`;
      let second = "";
      let secondWritten = "";
      let lastLength = brand.length;
      let last = { name: brand.name, layout, card };
      // One text in five has a second card straight after the first.
      if (pick(5) === 0) {
        const other = from(brands);
        second = makeCard(from(other.prefixes), other.length);
        secondWritten = write(second, other.layouts[0] as number[], from(gaps));
        text += ` ${secondWritten}`;
        expected += " [card number removed]";
        used.second += 1;
        lastLength = other.length;
        last = { name: other.name, layout: other.layouts[0] as number[], card: second };
      }
      const which = pick(after.length + codeJoints.length);
      let tailText = "";
      if (which >= after.length) {
        // A security code and an expiry: "123 12/29" or "123-12/29", four digits for Amex.
        const size = lastLength === 15 ? 4 : 3;
        const code = String(pick(10 ** size)).padStart(size, "0");
        const expiry = `${codeJoints[which - after.length]}${10 + pick(3)}/${27 + pick(5)}`;
        text += ` ${code}${expiry}`;
        expected += expiry;
        used.codes += 1;
      } else {
        let tail = (after[which] as () => string)();
        // Half the texts that would end at the card go on with ordinary text on the next
        // line: a range of house numbers, or a measurement.
        if (tail === "" && pick(2) === 0) {
          const [x, y] = [100 + pick(900), 100 + pick(900)];
          tail = pick(2) === 0 ? `\n${x}-${y} Main St` : `\n${x}.${y} MHz`;
          used.lines += 1;
        }
        // A tail whose first digits would make the card a longer card is not ordinary text
        // after a card: those digits go with it. Such tails are tried on their own further
        // down. A phone number written 3-3-4 needs no such care, it is always left whole.
        while (
          !/^ \d{3} \d{3} \d{4}$/.test(tail) &&
          makesLongerCard(last.name, last.layout, last.card, firstDigits(tail))
        ) {
          tail = tail.replace(/\d/, (digit) => String((Number(digit) + 1) % 10));
          used.nudged += 1;
        }
        tailText = tail;
        text += tail;
        expected += tail;
      }

      // A text in which a card starts inside one of the cards and runs on is another case
      // (the removal runs on too), so another text is drawn in its place. One kind of text
      // never needs it and is never drawn again: a single card with a phone number written
      // 3-3-4 after it, which is left whole whatever the card's tail and its first digits
      // read as.
      const couldRunOn = secondWritten !== "" || !/^ \d{3} \d{3} \d{4}$/.test(tailText);
      if (
        couldRunOn &&
        (runsOn(text, written, layout[0] ?? 0) ||
          (secondWritten !== "" && runsOn(text, secondWritten, last.layout[0] ?? 0)))
      ) {
        used.redrawn += 1;
        n -= 1;
        continue;
      }
      if (layout.length > 1) {
        used.gaps.set(gap, (used.gaps.get(gap) ?? 0) + 1);
      }
      used.after.set(which, (used.after.get(which) ?? 0) + 1);
      distinct.add(shapeOf(text));
      expect(redactInbound(text), JSON.stringify(text)).toBe(expected);
    }
    expect(used.redrawn).toBeLessThan(120);
    expect(used.nudged).toBeLessThan(40);
    console.log(
      `card texts, second generated test: ${used.redrawn} texts drawn again, ${used.nudged} tails nudged`,
    );

    // A sixteen-digit Visa number with three more digits that make it a valid nineteen-digit
    // one, and then a dot or the rest of a phone number. All nineteen digits go.
    const fours = [4, 4, 4, 4];
    for (let n = 0; n < 150; n += 1) {
      const card = makeCard("4", 16);
      let more = 100 + pick(900);
      while (!passesCheckDigit(card + more)) {
        more = more === 999 ? 100 : more + 1;
      }
      const written = write(card, fours, from(gaps));
      const tail = n % 2 === 0 ? `.${100 + pick(900)} MHz` : ` ${1000000 + pick(9000000)}`;
      const text = `Card ${written} ${more}${tail}`;
      if (runsOn(text, written, 4)) {
        continue;
      }
      used.nineteen += 1;
      distinct.add(shapeOf(text));
      expect(redactInbound(text), JSON.stringify(text)).toBe(`Card [card number removed]${tail}`);
    }
    expect(used.nineteen).toBeGreaterThan(100);

    // A four-digit reference in front of the card, joined by each separator a card may have.
    // Where the reference and the card's first twelve digits read as a card, both go, and
    // none of the real card is left. Half the references are chosen so that they do.
    const joints = [
      " ",
      "  ",
      "\t",
      "\u00a0",
      "-",
      "\u2010",
      "\u2011",
      "\u2012",
      "\u2013",
      "\u2014",
      "\u2015",
      ".",
      " - ",
      "\u00a0\u2013\u00a0",
      "\n",
      "\r\n",
    ];
    for (let n = 0; n < 320; n += 1) {
      const joint = joints[n % joints.length] as string;
      const card = makeCard(from(["4", "51", "6011"]), 16);
      const written = write(card, fours, " ");
      let ref = 4000 + pick(1000);
      if (n % 2 === 0) {
        while (!passesCheckDigit(`${ref}${card.slice(0, 12)}`)) {
          ref = ref === 4999 ? 4000 : ref + 1;
        }
      }
      const text = `Ref ${ref}${joint}${written}`;
      // Only a separator a card could always have lets the reference pair with the card.
      const pairs =
        /^(?:[ \t\u00a0]{1,2}|-|\.| - |\r?\n)$/.test(joint) &&
        passesCheckDigit(`${ref}${card.slice(0, 12)}`);
      const expected = pairs
        ? "Ref [card number removed]"
        : `Ref ${ref}${joint}[card number removed]`;
      const cleaned = redactInbound(text);
      if (pairs) {
        used.paired += 1;
      }
      distinct.add(shapeOf(text));
      expect(cleaned, JSON.stringify(text)).toBe(expected);
      // No run of four or more of the card's own digits is left.
      expect(cleaned.replace(`Ref ${ref}`, ""), JSON.stringify(text)).not.toMatch(/\d{4}/);
    }
    expect(used.paired).toBeGreaterThan(80);

    // Cards of the less usual lengths: as the second of two cards side by side, and with a
    // four-digit reference in front, joined by each separator. Whatever is kept, no run of
    // four or more of a card's own digits may be left.
    const lessUsual: { prefixes: string[]; length: number; layouts: number[][] }[] = [
      {
        prefixes: ["4"],
        length: 13,
        layouts: [
          [4, 4, 4, 1],
          [4, 3, 3, 3],
        ],
      },
      { prefixes: ["36", "300"], length: 14, layouts: [[4, 6, 4]] },
      {
        prefixes: ["34", "37"],
        length: 15,
        layouts: [
          [4, 6, 5],
          [4, 4, 4, 3],
        ],
      },
      { prefixes: ["6011"], length: 18, layouts: [[4, 4, 4, 4, 2]] },
      { prefixes: ["4", "6011"], length: 19, layouts: [[4, 4, 4, 4, 3]] },
    ];
    for (let n = 0; n < 800; n += 1) {
      const kind = lessUsual[n % lessUsual.length] as (typeof lessUsual)[0];
      const layout = from(kind.layouts);
      const odd = makeCard(from(kind.prefixes), kind.length);
      const first = makeCard(from(["4", "51", "6011"]), 16);
      const pair = `Cards ${write(first, fours, from(gaps))} ${write(odd, layout, from(gaps))}`;
      const cleanedPair = redactInbound(pair);
      distinct.add(shapeOf(pair));
      expect(cleanedPair, JSON.stringify(pair)).toContain("[card number removed]");
      expect(cleanedPair, JSON.stringify(pair)).not.toMatch(/\d{4}/);

      const joint = joints[n % joints.length] as string;
      let ref = 4000 + pick(1000);
      // Half the references before a card that starts with three fours are chosen to pair.
      if (n % 2 === 0 && layout[1] === 4 && layout[2] === 4) {
        for (
          let tries = 0;
          tries < 1000 && !passesCheckDigit(`${ref}${odd.slice(0, 12)}`);
          tries += 1
        ) {
          ref = ref === 4999 ? 4000 : ref + 1;
        }
        used.oddPaired += 1;
      }
      const withRef = `Ref ${ref}${joint}${write(odd, layout, " ")}`;
      const cleanedRef = redactInbound(withRef);
      distinct.add(shapeOf(withRef));
      expect(cleanedRef, JSON.stringify(withRef)).toContain("[card number removed]");
      expect(cleanedRef.replace(`Ref ${ref}`, ""), JSON.stringify(withRef)).not.toMatch(/\d{4}/);
    }
    expect(used.oddPaired).toBeGreaterThan(150);

    // A phone number, written 3-3-4 or as seven digits, after a second card of fifteen or
    // nineteen digits and after a card behind a reference. The phone number may lose
    // digits. No run of four or more of a card's own digits may be left.
    const phones = [" 555 010 0199", " 5550199"];
    const withoutPhone = (cleaned: string, phone: string) => {
      // What is left of the phone number stands at the end: take the longest such end off.
      for (let cut = 0; cut < phone.length; cut += 1) {
        if (cleaned.endsWith(phone.slice(cut))) {
          return cleaned.slice(0, cleaned.length - (phone.length - cut));
        }
      }
      return cleaned;
    };
    for (let n = 0; n < 600; n += 1) {
      const kind = (n % 2 === 0 ? lessUsual[2] : lessUsual[4]) as (typeof lessUsual)[0];
      const layout = from(kind.layouts);
      const odd = makeCard(from(kind.prefixes), kind.length);
      const first = makeCard(from(["4", "51", "6011"]), 16);
      const phone = phones[n % 3 === 0 ? 1 : 0] as string;
      const pair = `Cards ${write(first, fours, from(gaps))} ${write(odd, layout, from(gaps))}${phone}`;
      const cleanedPair = redactInbound(pair);
      distinct.add(shapeOf(pair));
      expect(cleanedPair, JSON.stringify(pair)).toContain("[card number removed]");
      expect(withoutPhone(cleanedPair, phone), JSON.stringify(pair)).not.toMatch(/\d{4}/);

      const joint = joints[n % joints.length] as string;
      const behind = n % 4 < 2 ? first : odd;
      const behindLayout = n % 4 < 2 ? fours : layout;
      let ref = 4000 + pick(1000);
      if (n % 2 === 0 && behindLayout[1] === 4 && behindLayout[2] === 4) {
        for (
          let tries = 0;
          tries < 1000 && !passesCheckDigit(`${ref}${behind.slice(0, 12)}`);
          tries += 1
        ) {
          ref = ref === 4999 ? 4000 : ref + 1;
        }
      }
      const withRef = `Ref ${ref}${joint}${write(behind, behindLayout, " ")}${phone}`;
      const cleanedRef = redactInbound(withRef);
      distinct.add(shapeOf(withRef));
      expect(cleanedRef, JSON.stringify(withRef)).toContain("[card number removed]");
      expect(
        withoutPhone(cleanedRef, phone).replace(`Ref ${ref}`, ""),
        JSON.stringify(withRef),
      ).not.toMatch(/\d{4}/);
    }
    // A reference joined by one of the newer separators in front of a card of fifteen,
    // sixteen or nineteen digits: the reference stays and the whole card goes. And a second
    // card of fifteen digits with a seven-digit number after it: no card digit stays.
    const newer = [
      "\u2010",
      "\u2011",
      "\u2012",
      "\u2013",
      "\u2014",
      "\u2015",
      "\u00a0-\u00a0",
      " \u2013 ",
    ];
    const behindNewer: { prefixes: string[]; length: number; layout: number[] }[] = [
      { prefixes: ["34", "37"], length: 15, layout: [4, 4, 4, 3] },
      { prefixes: ["34", "37"], length: 15, layout: [4, 6, 5] },
      { prefixes: ["4", "51", "6011"], length: 16, layout: fours },
      { prefixes: ["4", "6011"], length: 19, layout: [4, 4, 4, 4, 3] },
    ];
    for (let n = 0; n < 480; n += 1) {
      const kind = behindNewer[n % behindNewer.length] as (typeof behindNewer)[0];
      const card = makeCard(from(kind.prefixes), kind.length);
      const joint = newer[n % newer.length] as string;
      let ref = 4000 + pick(1000);
      // Half the references would pair with the card's first twelve digits if they could.
      if (n % 2 === 0 && kind.layout[1] === 4) {
        for (
          let tries = 0;
          tries < 1000 && !passesCheckDigit(`${ref}${card.slice(0, 12)}`);
          tries += 1
        ) {
          ref = ref === 4999 ? 4000 : ref + 1;
        }
      }
      const withRef = `Ref ${ref}${joint}${write(card, kind.layout, " ")}`;
      distinct.add(shapeOf(withRef));
      expect(redactInbound(withRef), JSON.stringify(withRef)).toBe(
        `Ref ${ref}${joint}[card number removed]`,
      );

      const first = makeCard(from(["4", "51", "6011"]), 16);
      const amex = makeCard(from(["34", "37"]), 15);
      const amexLayout = n % 2 === 0 ? [4, 4, 4, 3] : [4, 6, 5];
      const pair = `Cards ${write(first, fours, " ")} ${write(amex, amexLayout, " ")} 555 2671`;
      const cleanedPair = redactInbound(pair);
      distinct.add(shapeOf(pair));
      expect(cleanedPair, JSON.stringify(pair)).toContain("[card number removed]");
      expect(withoutPhone(cleanedPair, " 555 2671"), JSON.stringify(pair)).not.toMatch(/\d/);
    }
    for (const gap of gaps) {
      expect(used.gaps.get(gap) ?? 0, JSON.stringify(gap)).toBeGreaterThan(20);
    }
    for (let which = 0; which < after.length; which += 1) {
      expect(used.after.get(which) ?? 0, `after ${which}`).toBeGreaterThan(40);
    }
    expect(used.second).toBeGreaterThan(80);
    expect(used.codes).toBeGreaterThan(80);
    expect(used.lines).toBeGreaterThan(15);
    console.log(`card texts, second generated test: ${distinct.size} distinct layouts`);
    expect(distinct.size).toBeGreaterThan(CARD_TWO_MIN);
  });

  it("leaves dates, phone numbers, prices and times alone, across 600 generated texts", () => {
    const random = seededRandom(13112026);
    const pick = (n: number) => Math.floor(random() * n);
    const two = (n: number) => String(n).padStart(2, "0");
    const date = () => ({
      y: String(2024 + pick(8)),
      m: two(1 + pick(12)),
      d: two(1 + pick(28)),
    });
    const phone = () => [
      String(200 + pick(800)),
      String(pick(1000)).padStart(3, "0"),
      String(pick(10000)).padStart(4, "0"),
    ];
    const makers = [
      () => {
        const [a, b] = [date(), date()];
        return `Available ${a.y}-${a.m}-${a.d} - ${b.y}-${b.m}-${b.d}`;
      },
      () => {
        const [a, b] = [date(), date()];
        return `free ${a.y}-${a.m}-${a.d} ${b.y}-${b.m}-${b.d} or later`;
      },
      () => {
        const [a, b] = [date(), date()];
        return `from ${a.m}/${a.d}/${a.y} to ${b.m}/${b.d}/${b.y}`;
      },
      () => {
        const [a, b] = [date(), date()];
        return `${a.m}-${a.d}-${a.y} - ${b.m}-${b.d}-${b.y} works`;
      },
      () => {
        const [a, b] = [date(), date()];
        return `${a.y}.${a.m}.${a.d} - ${b.y}.${b.m}.${b.d}`;
      },
      () => `call +1 ${phone().join(" ")} or ${phone().join(" ")} ${phone().join(" ")}`,
      () => {
        const [p, q] = [phone(), phone()];
        return `(${p[0]}) ${p[1]}-${p[2]} or ${q.join(".")} before ${1 + pick(12)}:${two(pick(60))}`;
      },
      () =>
        `$${10 + pick(990)}.${two(pick(100))} at ${1 + pick(12)}:${two(pick(60))} on ${two(1 + pick(12))}/${two(1 + pick(28))}`,
      () => `order ${100000 + pick(900000)} ${100000 + pick(900000)}, table ${1 + pick(40)}`,
      () =>
        `${1 + pick(12)}-${1 + pick(28)}-${2024 + pick(8)} ${phone().join("-")} ${2024 + pick(8)}`,
      // The same things written with the other hyphens and dashes.
      () => {
        const [a, b] = [date(), date()];
        return `Available ${a.y}-${a.m}-${a.d} \u2013 ${b.y}-${b.m}-${b.d}`;
      },
      () => {
        const [a, b] = [date(), date()];
        return `${a.y}\u2010${a.m}\u2010${a.d} \u2014 ${b.y}\u2010${b.m}\u2010${b.d}`;
      },
      () => `call ${phone().join("\u2011")} or ${phone().join("\u2013")} ${2024 + pick(8)}`,
      () => `order ${100000 + pick(900000)}\u2012${100000 + pick(900000)}\u2015${1 + pick(40)}`,
    ];
    const distinct = new Set<string>();
    for (let n = 0; n < 600; n += 1) {
      const text = (makers[n % makers.length] as () => string)();
      distinct.add(shapeOf(text));
      expect(redactInbound(text), text).toBe(text);
    }
    console.log(`texts with no card: ${distinct.size} distinct layouts`);
    expect(distinct.size).toBeGreaterThan(NO_CARD_MIN);
  });

  it("removes a card typed in two halves, and leaves a date range alone", () => {
    expect(redactInbound("41111111 11111111")).toBe("[card number removed]");
    expect(redactInbound("Available 23112026 - 25112026")).toBe("Available 23112026 - 25112026");
    expect(redactInbound("11232026 11252026 or 20261123 20261125")).toBe(
      "11232026 11252026 or 20261123 20261125",
    );
    expect(redactInbound("Available 2026-11-13 - 2026-11-19")).toBe(
      "Available 2026-11-13 - 2026-11-19",
    );
  });

  it("C1: removes a card written with any of the other hyphens and dashes", () => {
    for (let code = 0x2010; code <= 0x2015; code += 1) {
      const dash = String.fromCodePoint(code);
      const label = `U+${code.toString(16)}`;
      expect(redactInbound(["4111", "1111", "1111", "1111"].join(dash)), label).toBe(
        "[card number removed]",
      );
      expect(redactInbound(["4111", "1111", "1111", "1111"].join(` ${dash} `)), label).toBe(
        "[card number removed]",
      );
    }
    expect(redactInbound("4111\u20111111\u20111111\u20111111")).toBe("[card number removed]");
    // A date range written with an en dash is still not a card.
    expect(redactInbound("Available 2026-11-13 \u2013 2026-11-19")).toBe(
      "Available 2026-11-13 \u2013 2026-11-19",
    );
  });

  it("C2a: does not take the first group of a second card for the first card's security code", () => {
    expect(redactInbound("Cards 3782 822463 10005 4111 1111 1111 1111")).toBe(
      "Cards [card number removed] [card number removed]",
    );
  });

  it("C2b: leaves a phone number written as three digits and seven after a card", () => {
    expect(redactInbound("Card 4111 1111 1111 1111 415 5552671")).toBe(
      "Card [card number removed] 415 5552671",
    );
  });

  it("C2c: leaves a date or a decimal amount that follows a card", () => {
    expect(redactInbound("Card 3782 822463 10005 2026-11-14")).toBe(
      "Card [card number removed] 2026-11-14",
    );
    expect(redactInbound("Card 4111 1111 1111 1111 123.45$")).toBe(
      "Card [card number removed] 123.45$",
    );
    expect(redactInbound("Card 3782 822463 10005 2026\u201311\u201314")).toBe(
      "Card [card number removed] 2026\u201311\u201314",
    );
    // With a space after the dot the three digits are a security code again.
    expect(redactInbound("Card 4111 1111 1111 1111 123. 45 left")).toBe(
      "Card [card number removed]. 45 left",
    );
  });

  it("R3: removes a security code that has an expiry joined to it by a dash", () => {
    expect(redactInbound("Card 4111 1111 1111 1111 123-12/29")).toBe(
      "Card [card number removed]-12/29",
    );
    expect(redactInbound("Card 3782 822463 10005 1234-12/29")).toBe(
      "Card [card number removed]-12/29",
    );
    // A real date and a real amount are still left alone.
    expect(redactInbound("Card 3782 822463 10005 2026-11-14")).toBe(
      "Card [card number removed] 2026-11-14",
    );
    expect(redactInbound("Card 4111 1111 1111 1111 123.45$")).toBe(
      "Card [card number removed] 123.45$",
    );
  });

  it("O1: removes a card written with non-breaking spaces round its dashes", () => {
    const nbsp = String.fromCodePoint(0xa0);
    for (const dash of ["-", String.fromCodePoint(0x2013)]) {
      const gap = nbsp + dash + nbsp;
      expect(redactInbound(`Card ${["4111", "1111", "1111", "1111"].join(gap)}`), dash).toBe(
        "Card [card number removed]",
      );
      const mixed = ` ${dash}${nbsp}`;
      expect(redactInbound(`Card ${["4111", "1111", "1111", "1111"].join(mixed)}`), dash).toBe(
        "Card [card number removed]",
      );
    }
  });

  it("S2: leaves ordinary text that starts with digits on the line after a card", () => {
    expect(redactInbound("Card 4111 1111 1111 1111\n123-125 Main St")).toBe(
      "Card [card number removed]\n123-125 Main St",
    );
    expect(redactInbound("Card 4111 1111 1111 1111\n123.456 MHz")).toBe(
      "Card [card number removed]\n123.456 MHz",
    );
    // A code with its expiry joined on still goes, with two or four digits for the year.
    expect(redactInbound("Card 4111 1111 1111 1111 123-12/29")).toBe(
      "Card [card number removed]-12/29",
    );
    expect(redactInbound("Card 3782 822463 10005 1234-12/29")).toBe(
      "Card [card number removed]-12/29",
    );
    expect(redactInbound("Card 4111 1111 1111 1111 123-1/2029")).toBe(
      "Card [card number removed]-1/2029",
    );
    expect(redactInbound("Card 3782 822463 10005 2026-11-14")).toBe(
      "Card [card number removed] 2026-11-14",
    );
    expect(redactInbound("Card 4111 1111 1111 1111 123.45$")).toBe(
      "Card [card number removed] 123.45$",
    );
  });

  it("T5: removes the digits after a card that make it a longer card of the same brand", () => {
    expect(redactInbound("19-digit card 4111 1111 1111 1111 128.456 MHz")).toBe(
      "19-digit card [card number removed].456 MHz",
    );
    expect(redactInbound("19-digit card 4111 1111 1111 1111 128 5552671")).toBe(
      "19-digit card [card number removed] 5552671",
    );
    expect(redactInbound("Card 6011 0009 9013 9424 9")).toBe("Card [card number removed]");
    expect(redactInbound("Card 6011 0009 9013 9424 26")).toBe("Card [card number removed]");
    expect(redactInbound("Cards 4111 1111 1111 1111 4111 1111 1111 1111 128.456 MHz")).toBe(
      "Cards [card number removed] [card number removed].456 MHz",
    );
  });

  it("T6: removes the whole card when a number in front pairs with its first groups", () => {
    for (const joint of [" ", "-"]) {
      expect(redactInbound(`Ref 4008${joint}4111 1111 1111 1111`), JSON.stringify(joint)).toBe(
        "Ref [card number removed]",
      );
    }
    // Joined by one of the newer separators, the number in front is no part of a card.
    for (const joint of ["\u2013", "\u00a0-\u00a0"]) {
      expect(redactInbound(`Ref 4008${joint}4111 1111 1111 1111`), JSON.stringify(joint)).toBe(
        `Ref 4008${joint}[card number removed]`,
      );
    }
    // Two separate cards side by side are still two.
    expect(redactInbound("Cards 4111 1111 1111 1111 5500 0000 0000 0004")).toBe(
      "Cards [card number removed] [card number removed]",
    );
    expect(redactInbound("Cards 4111 1111 1111 1111 4111 1111 1111 1111")).toBe(
      "Cards [card number removed] [card number removed]",
    );
  });

  it("T7: takes two eight-digit groups for dates only when both are real calendar dates", () => {
    expect(redactInbound("24022000 31021906")).toBe("[card number removed]");
    expect(redactInbound("Available 23112026 - 25112026")).toBe("Available 23112026 - 25112026");
    // 29 February exists in 2024 and not in 2023.
    expect(redactInbound("29022024 28022024")).toBe("29022024 28022024");
  });

  it("N1: keeps a phone number written 3-3-4 after a card, even where its first digits would complete a longer card", () => {
    expect(redactInbound("exp 2029 4384-2602-7692-5201 555 010 0199")).toBe(
      "exp 2029 [card number removed] 555 010 0199",
    );
    // The same three digits go when anything else follows them: they are card digits.
    expect(redactInbound("exp 2029 4384-2602-7692-5201 555 0100199")).toBe(
      "exp 2029 [card number removed] 0100199",
    );
    expect(redactInbound("exp 2029 4384-2602-7692-5201 555.10")).toBe(
      "exp 2029 [card number removed].10",
    );
  });

  it("V4: runs the removal on through every card that starts inside the first, except into a 3-3-4 phone number", () => {
    for (const text of [
      "Cards 2221-6961-2307-2567-3427-058321-21876",
      "Cards 4876 5090 7052 3876 4769 4525 4105 0541 830",
      "Cards 3601 6126 1633 2945 6281 9896 3634 6123 44",
      "Ref 4002\u20136011 5713 8442 4302 311",
      "Ref 4002 6011 5713 8442 4302 311",
      "Ref 4008\u20134913 2457 3430 6",
      "Ref 4006\u20133661 3669 9890 79",
    ]) {
      const cleaned = redactInbound(text);
      expect(cleaned, JSON.stringify(text)).toContain("[card number removed]");
      // The reference stays where a newer separator joins it. No card digit does.
      expect(cleaned.replace(/^Ref \d{4}\u2013/, ""), JSON.stringify(text)).not.toMatch(/\d{4}/);
    }
    // 6149 7196 5096 555 passes for a fifteen-digit card, but its last group begins a
    // phone number written 3-3-4, and that is left whole.
    expect(redactInbound("ref 12 5571.6149.7196.5096 555 010 0199")).toBe(
      "ref 12 [card number removed] 555 010 0199",
    );
    expect(redactInbound("Ref 4008 4111 1111 1111 1111")).toBe("Ref [card number removed]");
  });

  it("W2: leaves a phone number whole only where one group of it would end a card's own tail", () => {
    // The second card's last group begins a phone number. The card still goes, all but the
    // three digits that read as the start of the phone number, as on main.
    for (const text of [
      "Cards 5104 4620 1289 3455 6011 0268 1693 1814 289 555 2671",
      "Ref 4002\u20136011 5713 8442 4302 311 555 2671",
    ]) {
      const cleaned = redactInbound(text);
      expect(cleaned, JSON.stringify(text)).toContain("[card number removed]");
      expect(
        cleaned.replace(/ 2671$/, "").replace(/^Ref \d{4}\u2013/, ""),
        JSON.stringify(text),
      ).not.toMatch(/\d{4}/);
    }
    // A sixteen-digit card's own tail and the first group of a phone number: left whole.
    expect(redactInbound("ref 12 5571.6149.7196.5096 555 010 0199")).toBe(
      "ref 12 [card number removed] 555 010 0199",
    );
  });

  it("Y1: removes the whole of a next card whose last group begins a phone number", () => {
    const cleaned = redactInbound("Cards 2720 4252 9500 5031 6011 2275 7427 591 555 2671");
    expect(cleaned).toBe("Cards [card number removed] 555 2671");
    // A card's own tail and the first group of a phone number are still left whole.
    expect(redactInbound("ref 12 5571.6149.7196.5096 555 010 0199")).toBe(
      "ref 12 [card number removed] 555 010 0199",
    );
  });

  it("Y2: counts a newer separator only in a card that uses it throughout", () => {
    expect(redactInbound("Ref 4093\u20113433 5087 8900 773 555 2671")).toBe(
      "Ref 4093\u2011[card number removed] 555 2671",
    );
    expect(redactInbound("Ref 4008\u20134111 1111 1111 1111")).toBe(
      "Ref 4008\u2013[card number removed]",
    );
    expect(redactInbound("Ref 4002\u20136011 5713 8442 4302 311")).toBe(
      "Ref 4002\u2013[card number removed]",
    );
    // Four clock times in two ranges are no card when the dashes are not plain ones.
    expect(redactInbound("Hours 2240\u20132350 0900\u20131700")).toBe(
      "Hours 2240\u20132350 0900\u20131700",
    );
    // A card written with one newer separator throughout is still a card.
    expect(redactInbound("4111\u20111111\u20111111\u20111111")).toBe("[card number removed]");
    expect(redactInbound("4111\u00a0-\u00a01111\u00a0-\u00a01111\u00a0-\u00a01111")).toBe(
      "[card number removed]",
    );
    expect(redactInbound("4111 \u2013 1111 \u2013 1111 \u2013 1111")).toBe("[card number removed]");
  });

  it("Y3: takes three groups for a phone number only with the long accepted separators between them", () => {
    expect(redactInbound("Card 4111 1111 1111 1111 128\u2013555 2671")).toBe(
      "Card [card number removed]\u2013555 2671",
    );
    // As it always has, the plain layout keeps the 128.
    expect(redactInbound("4111 1111 1111 1111 128 555 2671")).toBe(
      "[card number removed] 128 555 2671",
    );
    expect(redactInbound("exp 2029 4384-2602-7692-5201 555 010 0199")).toBe(
      "exp 2029 [card number removed] 555 010 0199",
    );
  });

  it("scrubs a date of birth in the forms an office would write or read back", () => {
    const secrets = ["1999-04-02", "Acme Health 12345"];
    for (const said of [
      "April 2, 1999",
      "Apr 2nd 1999",
      "2 April 1999",
      "2nd of April, 1999",
      "4/2/1999",
      "04-02-1999",
      "02.04.1999",
      "4/2/99",
      "1999/04/02",
    ]) {
      expect(scrubValues(`DOB ${said} on file`, secrets), said).toBe("DOB [removed] on file");
    }
    expect(scrubValues("insurance ACME  health-12345 ok", secrets)).toBe("insurance [removed] ok");
    // A value is matched by its letters and digits, however they are grouped.
    expect(scrubValues("member ABCD 1234, also abcd-12-34.", ["ABCD1234"])).toBe(
      "member [removed], also [removed].",
    );
    expect(scrubValues("id ABCD:1234 / A.B.C.D_1234", ["ABCD1234"])).toBe(
      "id [removed] / [removed]",
    );
    // Other dates are left alone.
    expect(scrubValues("booked for April 12, 2026 at 4/2", secrets)).toBe(
      "booked for April 12, 2026 at 4/2",
    );
  });

  it("removes a link's token from an error even when the token is full of dashes", () => {
    const token = "ab--_-cd__--EF-_-_gh0123456789ijklmnopqrstu";
    const text = safeErrorText(new Error(`URL token rejected: ${token}`), [
      `https://tirwen.test/a/${token}`,
      token,
    ]);
    expect(text).toBe("URL token rejected: [removed]");
  });

  it("makes an error safe to store", () => {
    const error = new Error(
      "rejected: Approve here: https://tirwen.test/a/abcdefghijklmnopqrstuvwxyz0123456789 for 1999-04-02",
    );
    const text = safeErrorText(error, ["1999-04-02"]);
    expect(text).toContain("rejected");
    expect(text).not.toContain("abcdefghijklmnopqrstuvwxyz");
    expect(text).not.toContain("1999-04-02");
    expect(safeErrorText(new Error("x".repeat(2000))).length).toBe(500);
  });
});

describe("call brief", () => {
  const input = {
    callId: "00000000-0000-4000-8000-000000000001",
    business: { name: "Halo Nails", phone: "+15550100199" },
    customerName: "Priya",
    callbackNumber: "+15550100111",
    service: "gel manicure",
    when: "Thursday after 5",
    notes: undefined,
    healthDetails: undefined,
  };

  it("always opens with the fixed line that says it is an AI", () => {
    const brief = buildCallBrief(input);
    expect(brief.openingLine).toBe(OPENING_LINE);
    expect(brief.openingLine).toContain("AI assistant");
    expect(brief.rules).toEqual([...CALL_RULES]);
    expect(brief.rules.join(" ")).toContain("Never give a card number");
    expect(brief.callId).toBe(input.callId);
  });

  it("lists health details only when they are passed in", () => {
    const without = buildCallBrief(input).facts.map((fact) => fact.label);
    expect(without).not.toContain("Client's date of birth");
    const withDetails = buildCallBrief({
      ...input,
      healthDetails: { dateOfBirth: "1999-04-02", insurance: "Acme Health 12345" },
    }).facts;
    expect(withDetails).toContainEqual({ label: "Client's date of birth", value: "1999-04-02" });
    expect(withDetails).toContainEqual({ label: "Client's insurance", value: "Acme Health 12345" });
  });
});

describe("tools offered by kind of run", () => {
  it("offers acting tools only to a run started by her own message", () => {
    const names = (trust: "customer" | "third_party" | "system") =>
      toolsFor(trust)
        .map((tool) => tool.name)
        .sort();
    expect(names("customer")).toEqual([
      "add_business",
      "add_own_entry",
      "book_by_phone",
      "book_offer",
      "call_place",
      "cancel_booking",
      "change_own_entry",
      "create_task",
      "delete_my_pictures",
      "find_open_times",
      "find_places",
      "find_products",
      "her_bookings",
      "look_at_pictures",
      "make_pictures",
      "propose_payment",
      "remember_observation",
      "remove_own_entry",
      "reply_to_customer",
      "set_upkeep",
      "show_products",
      "stop_upkeep",
      "stop_watch",
      "update_card",
      "watch_open_times",
    ]);
    // Reading her list and telling her are allowed to a run started from outside.
    expect(names("third_party")).toEqual([
      "create_task",
      "her_bookings",
      "remember_observation",
      "reply_to_customer",
    ]);
    expect(names("system")).toEqual(names("third_party"));
  });
});

describe("ids and config", () => {
  it("makes the same key from the same parts, and different keys otherwise", () => {
    expect(idempotencyKey("event", "abc", "reply", 1)).toBe(
      idempotencyKey("event", "abc", "reply", 1),
    );
    expect(idempotencyKey("event", "abc", "reply", 1)).not.toBe(
      idempotencyKey("event", "abc", "reply", 2),
    );
    expect(idempotencyKey("ab", "c")).not.toBe(idempotencyKey("a", "bc"));
  });

  it("fingerprints an action the same way whatever order its fields are in", () => {
    expect(stableJson({ b: 1, a: [2, { d: 3, c: 4 }] })).toBe('{"a":[2,{"c":4,"d":3}],"b":1}');
    expect(actionDigest("payment.make", { amountCents: 4500, what: "x" })).toBe(
      actionDigest("payment.make", { what: "x", amountCents: 4500 }),
    );
    expect(actionDigest("payment.make", { amountCents: 4500 })).not.toBe(
      actionDigest("payment.make", { amountCents: 9000 }),
    );
  });

  it("makes long random tokens", () => {
    expect(newToken()).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(newToken()).not.toBe(newToken());
  });

  it("refuses to start in production without its secrets", () => {
    expect(() => loadConfig({ TIRWEN_ENV: "production" } as NodeJS.ProcessEnv)).toThrow(
      /DATABASE_URL, TIRWEN_VAULT_KEY, OPENAI_API_KEY/,
    );
    expect(loadConfig({} as NodeJS.ProcessEnv).MODEL_ACT).toBe("gpt-6.1-sol");
  });
});

describe("what a check of her own words accepts", () => {
  it("finds a US number however it is written, with or without its country code", () => {
    for (const text of [
      "call +1 415 555 2671",
      "call 415-555-2671 today",
      "(415) 555-2671",
      "+1 (415) 555-2671",
      "1-415-555-2671",
      "415.555.2671",
      "4155552671",
      "+14155552671",
      "415 5552671",
      "tel:+14155552671",
    ]) {
      expect(wroteNumber(text, "+14155552671"), text).toBe(true);
    }
    expect(wroteNumber("see you at 5:30 on 12/03, table 4", "+14155552671")).toBe(false);
    expect(wroteNumber("call 415 555 2672", "+14155552671")).toBe(false);
  });

  it("is not thrown by a year, a date, a time or a price beside the number", () => {
    const wanted = "+14155552671";
    for (const text of [
      "Halo Nails +1 415 555 2671. 01/29 appointment",
      "Halo Nails 2026 415 555 2671",
      "Nov 13 2026 415 555 2671",
      "11 13 2026 415 555 2671",
      "415 555 2671 2026 works",
      "$45 415 555 2671 5:30",
      "Suite 200 415 555 2671",
    ]) {
      expect(wroteNumber(text, wanted), text).toBe(true);
    }
    // A reading that runs a year into the number is not accepted for a US number.
    expect(wroteNumber("Halo Nails 2026 415 555 2671", "+12026415555")).toBe(false);
    expect(wroteNumber("+1 415 555 2671. 01/29", "+1415555267101")).toBe(false);
  });

  it("copes with pasted spacing: double spaces, tabs, line breaks and other dashes", () => {
    const wanted = "+14155552671";
    for (const text of [
      "415  555 2671",
      "+1 (415)  555-2671",
      "415\u00a0555\u00a02671",
      "415\t555\t2671",
      "415\n555 2671",
      "415\u2013555\u20132671",
      "415\u2011555\u20112671",
      "415\u2014555\u20142671",
      "415 - 555 - 2671",
    ]) {
      expect(wroteNumber(text, wanted), JSON.stringify(text)).toBe(true);
    }
    // Other marks between the groups do not join them into a number.
    expect(wroteNumber("Suite 415? 555? 2671?", wanted)).toBe(false);
    expect(wroteNumber("415, 555, 2671", wanted)).toBe(false);
  });

  it("reads a country code written against the area code, and does not borrow one", () => {
    const wanted = "+14155552671";
    expect(wroteNumber("+1415-555-2671", wanted)).toBe(true);
    expect(wroteNumber("1415-555-2671", wanted)).toBe(true);
    expect(wroteNumber("1415 5552671", wanted)).toBe(true);
    // Ten digits after another country's code are not a US number.
    expect(wroteNumber("+91 650 555 2671", "+16505552671")).toBe(false);
    expect(wroteNumber("+91 650 555 2671", "+916505552671")).toBe(true);
    // A price is not a phone number, wherever its currency sign is.
    expect(wroteNumber("My budget is 4155552671$", wanted)).toBe(false);
    expect(wroteNumber("My budget is $4155552671", wanted)).toBe(false);
    expect(wroteNumber("+44 (0) 20 7946 0958", "+442079460958")).toBe(true);
    expect(wroteNumber("+49 (0) 30 12345678", "+493012345678")).toBe(true);
  });

  it("finds a number from another country only when it is written with its plus sign", () => {
    expect(wroteNumber("their UK line is +44 20 7946 0958", "+442079460958")).toBe(true);
    expect(wroteNumber("+44 (0)20 7946 0958", "+442079460958")).toBe(true);
    expect(wroteNumber("Halo Nails +44 20 7946 0958 01/29 appointment", "+442079460958")).toBe(
      true,
    );
    expect(wroteNumber("+33 1 42 68 53 00 2026", "+33142685300")).toBe(true);
    expect(wroteNumber("44 20 7946 0958", "+442079460958")).toBe(false);
    // Digits that belong to a date or a time are never read as part of the number.
    expect(wroteNumber("+44 20 7946 0958 01/29 appointment", "+44207946095801")).toBe(false);
    expect(wroteNumber("+44 20 7946 0958 5:30", "+4420794609585")).toBe(false);
  });

  it("P1: does not take the tail of a foreign number for a US number with its country code", () => {
    expect(wroteNumber("+49 1512 3456789", "+15123456789")).toBe(false);
    expect(wroteNumber("+49 1512 3456789", "+4915123456789")).toBe(true);
  });

  it("P2: remembers a foreign country code across several groups, and lets a complete US number end", () => {
    const wanted = "+14155552671";
    expect(wroteNumber("+49 30 415 555 2671", wanted)).toBe(false);
    expect(wroteNumber("+49 30 415 555 2671", "+49304155552671")).toBe(true);
    for (const text of [
      "+1 415 555 2671",
      "+1415 555 2671",
      "+1 212 555 0000\n415 555 2671",
      "+1 212 555 0000 415 555 2671",
    ]) {
      expect(wroteNumber(text, wanted), JSON.stringify(text)).toBe(true);
    }
  });

  it("P3: does not read a number with a colon or a slash against it, as on main", () => {
    const wanted = "+14155552671";
    // Known limits: a label's colon straight against the number, and a colon straight after.
    expect(wroteNumber("Phone:415-555-2671", wanted)).toBe(false);
    expect(wroteNumber("Call 415-555-2671: ask for Kim", wanted)).toBe(false);
    expect(wroteNumber("Phone: 415-555-2671", wanted)).toBe(true);
    // A digit on both sides of the mark makes a time or a date.
    expect(wroteNumber("at 10:30", "+1415555103")).toBe(false);
    expect(wroteNumber("+44 20 7946 0958 10:30", "+44207946095810")).toBe(false);
    expect(wroteNumber("+44 20 7946 0958 11/14/2026", "+44207946095811")).toBe(false);
    expect(wroteNumber("415 555 10:30", "+14155551030")).toBe(false);
    expect(wroteNumber("415 555 11/14/2026", "+14155551114")).toBe(false);
    // A known limit: two numbers joined by a slash are not read.
    expect(wroteNumber("Call 415-555-2671/415-555-2672", wanted)).toBe(false);
  });

  it("P4: takes digits beside any currency sign for a price, with or without a space between", () => {
    const wanted = "+14155552671";
    for (const text of [
      "Budget 4155552671\u00a5",
      "Budget \u20b94155552671",
      "Budget 4155552671 \u20ac",
      "Budget 4155552671\u00a0\u20ac",
      "Budget \u20b9 4155552671",
    ]) {
      expect(wroteNumber(text, wanted), JSON.stringify(text)).toBe(false);
    }
    // A sign that touches another amount belongs to that amount, not to the number.
    expect(wroteNumber("415 555 2671 $45", wanted)).toBe(true);
    expect(wroteNumber("45\u20ac 415 555 2671", wanted)).toBe(true);
  });

  it("P5: reads neither a line break after the bracket nor the country code against six digits, as on the base", () => {
    const wanted = "+14155552671";
    expect(wroteNumber("Phone +1415555-2671", wanted)).toBe(false);
    // Known limits: an area code in brackets at the end of a line.
    expect(wroteNumber("Phone +1 (415)\n555-2671", wanted)).toBe(false);
    expect(wroteNumber("Phone +1 (415)\r\n555-2671", wanted)).toBe(false);
    expect(wroteNumber("Phone +1415555-2672", wanted)).toBe(false);
  });

  it("R1: reads a number further down a list that a complete +1 number began", () => {
    const wanted = "+14155552671";
    expect(wroteNumber("+1 212 555 0000\n650 555 0100\n415 555 2671", wanted)).toBe(true);
    expect(wroteNumber("+1 212 555 0000 2026 415 555 2671", wanted)).toBe(true);
    expect(wroteNumber("+49 30 415 555 2671", wanted)).toBe(false);
    expect(wroteNumber("+49 1512 3456789", "+15123456789")).toBe(false);
    // A reading that starts inside the +1 number itself is still refused.
    expect(wroteNumber("+1 212 415 555 2671", wanted)).toBe(false);
    expect(wroteNumber("+1 212 555 0000", "+12125550000")).toBe(true);
  });

  it("R2: leaves a currency sign to the amount on its far side, even one space off", () => {
    const wanted = "+14155552671";
    expect(wroteNumber("Phone 415 555 2671 $ 45", wanted)).toBe(true);
    expect(wroteNumber("45 \u20ac 415 555 2671", wanted)).toBe(true);
    expect(wroteNumber("415 555 2671 $45", wanted)).toBe(true);
    expect(wroteNumber("Budget 4155552671 \u20ac", wanted)).toBe(false);
    expect(wroteNumber("Budget \u20b94155552671", wanted)).toBe(false);
    expect(wroteNumber("Budget \u20b9 4155552671", wanted)).toBe(false);
  });

  it("O2: takes both halves of a decimal amount for the price", () => {
    const wanted = "+14155552671";
    expect(wroteNumber("Budget 4155552671.00$", wanted)).toBe(false);
    expect(wroteNumber("Budget $4155552671.00", wanted)).toBe(false);
    expect(wroteNumber("Budget $00.4155552671", wanted)).toBe(false);
    // A number written with dots, with a separate price after it, is still read.
    expect(wroteNumber("415.555.2671 $45.00", wanted)).toBe(true);
  });

  it("O3: keeps a foreign country code in mind across a slash after the area code", () => {
    const wanted = "+14155552671";
    expect(wroteNumber("+49 30 / 415-555-2671", wanted)).toBe(false);
    expect(wroteNumber("+49 30 /415-555-2671", wanted)).toBe(false);
    // A slash never joins the groups of a US number.
    expect(wroteNumber("415 / 555 / 2671", wanted)).toBe(false);
    // After a whole number, or a complete +1 number, a slash stands between two numbers.
    expect(wroteNumber("+49 30 12345678 / 415 555 2671", wanted)).toBe(true);
    expect(wroteNumber("+1 212 555 0000 / 415 555 2671", wanted)).toBe(true);
  });

  it("S1: keeps a foreign country code in mind across a slash beside a bracketed area code", () => {
    const wanted = "+14155552671";
    expect(wroteNumber("+49 (30) / 415-555-2671", wanted)).toBe(false);
    expect(wroteNumber("+49 (30)/415-555-2671", wanted)).toBe(false);
    expect(wroteNumber("+49 30 / (415) 555-2671", wanted)).toBe(false);
    expect(wroteNumber("+49 30 / 415-555-2671", wanted)).toBe(false);
    // Seven digits or more before the slash are still a number of their own.
    expect(wroteNumber("+49 30 12345678 / 415 555 2671", wanted)).toBe(true);
    expect(wroteNumber("+49 (30) 12345678 / (415) 555-2671", wanted)).toBe(true);
    // Two US numbers with a slash between them are both read, as before.
    expect(wroteNumber("Tel (415) 555-2671 / (212) 555-0000", wanted)).toBe(true);
    expect(wroteNumber("Tel (415) 555-2671 / (212) 555-0000", "+12125550000")).toBe(true);
  });

  it("T1: takes digits with a slash against them for part of a date or a link, whatever is beyond it", () => {
    expect(wroteNumber("http://4155552671/", "+14155552671")).toBe(false);
    expect(wroteNumber("https://shop.test/orders/5550100199", "+15550100199")).toBe(false);
    expect(wroteNumber("orders/5550100199", "+15550100199")).toBe(false);
    expect(wroteNumber("5550100199/orders", "+15550100199")).toBe(false);
    // So does a colon, as on main.
    expect(wroteNumber("Phone:415-555-2671", "+14155552671")).toBe(false);
    expect(wroteNumber("Call 415-555-2671: ask for Kim", "+14155552671")).toBe(false);
    // A slash with a space on each side still stands between two numbers.
    expect(wroteNumber("Tel (415) 555-2671 / (212) 555-0000", "+14155552671")).toBe(true);
    expect(wroteNumber("Tel (415) 555-2671 / (212) 555-0000", "+12125550000")).toBe(true);
    expect(wroteNumber("+49 30 12345678/415-555-2671", "+14155552671")).toBe(false);
  });

  it("T2: never reads digits that stand inside a link", () => {
    const wanted = "+15550100199";
    expect(wroteNumber("https://shop.test/?order=5550100199", wanted)).toBe(false);
    expect(wroteNumber("see https://shop.test/o/555-010-0199 thanks", wanted)).toBe(false);
    expect(wroteNumber("https://halo.test call 555 010 0199", wanted)).toBe(true);
    expect(wroteNumber("tel:+15550100199", wanted)).toBe(true);
  });

  it("T3: does not read an amount with a plus sign after its currency sign, as on main", () => {
    expect(wroteNumber("Price $+1415555.2671", "+14155552671")).toBe(false);
    expect(wroteNumber("Price $ +1555010.0199", "+15550100199")).toBe(false);
  });

  it("T4: drops a bracketed zero wherever it stands, as it always has", () => {
    // A known limit: the zero is dropped inside a US number too.
    expect(wroteNumber("415(0)5552671", "+14155552671")).toBe(true);
    expect(wroteNumber("415 (0) 555 2671", "+14155552671")).toBe(true);
    expect(wroteNumber("+44 (0)20 7946 0958", "+442079460958")).toBe(true);
    expect(wroteNumber("+44 (0) 20 7946 0958", "+442079460958")).toBe(true);
    expect(wroteNumber("+44(0)20 7946 0958", "+442079460958")).toBe(true);
    expect(wroteNumber("+49 (0) 30 12345678", "+493012345678")).toBe(true);
  });

  it("V1: blanks every link before anything else is read", () => {
    const wanted = "+15550100199";
    expect(wroteNumber("https://shop.test/?order=+44(0)5550100199", wanted)).toBe(false);
    expect(wroteNumber("https://shop.test/?order=+1(0)5550100199", wanted)).toBe(false);
    expect(wroteNumber("https://shop.test/?order=5550100199", wanted)).toBe(false);
    expect(wroteNumber("www.shop.test/?order=5550100199", wanted)).toBe(false);
    expect(wroteNumber("http://4155552671/", "+14155552671")).toBe(false);
    expect(wroteNumber("https://halo.test call 555 010 0199", wanted)).toBe(true);
    // Digits straight after a link are not read (see X3).
    expect(wroteNumber("+44 20 https://halo.test 555 010 0199", wanted)).toBe(false);
  });

  it("V2: drops a bracketed zero with any white space round it", () => {
    for (const text of [
      "+44 (0)20 7946 0958",
      "+44 (0) 20 7946 0958",
      "+44\u00a0(0)20 7946 0958",
      "+44  (0)20 7946 0958",
      "+44\t(0)20 7946 0958",
    ]) {
      expect(wroteNumber(text, "+442079460958"), JSON.stringify(text)).toBe(true);
    }
    // And the national part of that number is not a US number.
    expect(wroteNumber("+44\t(0)2079460958", "+12079460958")).toBe(false);
    expect(wroteNumber("+44\n(0)2079460958", "+12079460958")).toBe(false);
  });

  it("V3: does not read seven digits and four as a US number with its country code", () => {
    expect(wroteNumber("Price $+1415555.2671", "+14155552671")).toBe(false);
    expect(wroteNumber("Price $ +1555010.0199", "+15550100199")).toBe(false);
    expect(wroteNumber("Phone +1415555-2671", "+14155552671")).toBe(false);
    expect(wroteNumber("Phone 1415555 2671", "+14155552671")).toBe(false);
    // A known limit, as on main: with no dot in it, the same amount is read as a number.
    expect(wroteNumber("Price $+14155552671", "+14155552671")).toBe(true);
    // The other layouts with the country code against the area code are still read.
    expect(wroteNumber("+1415-555-2671", "+14155552671")).toBe(true);
    expect(wroteNumber("1415 5552671", "+14155552671")).toBe(true);
  });

  it("W1: takes digits with a colon against them for something other than a phone number", () => {
    const wanted = "+15550100199";
    for (const text of [
      "Order:5550100199",
      "shop.test/order:5550100199",
      "Invoice USD:5550100199.00",
      "(www.shop.test/order:5550100199)",
      "mailto:5550100199@example.com",
      "urn:5550100199",
    ]) {
      expect(wroteNumber(text, wanted), text).toBe(false);
    }
    // A colon in front of a plus sign is not against the digits.
    expect(wroteNumber("tel:+15550100199", wanted)).toBe(true);
    expect(wroteNumber("Phone: 555 010 0199", wanted)).toBe(true);
  });

  it("X1: does not join a closing bracket at the end of a line to the next line", () => {
    const wanted = "+15550100199";
    expect(wroteNumber("Order items:\n555)\n0100199 units", wanted)).toBe(false);
    expect(wroteNumber("Order (555)\n010 0199", wanted)).toBe(false);
    expect(wroteNumber("Phone +1 (415)\n555-2671", "+14155552671")).toBe(false);
    // The bracket with a space or a dash after it is still read.
    expect(wroteNumber("Order (555) 010 0199", wanted)).toBe(true);
    expect(wroteNumber("(555)-010-0199", wanted)).toBe(true);
  });

  it("X2: refuses a reading joined to a group that has its own plus sign, complete number or not", () => {
    const wanted = "+15550100199";
    expect(wroteNumber("+12125550000 5550100199@shop.test", wanted)).toBe(false);
    expect(wroteNumber("+12125550000 5550100199 (order number)", wanted)).toBe(false);
    expect(wroteNumber("+12125550000\n555 010 0199", wanted)).toBe(false);
    // With the plus sign several groups back, a complete +1 number still ends.
    expect(wroteNumber("+1 212 555 0000\n650 555 0100\n415 555 2671", "+14155552671")).toBe(true);
    expect(wroteNumber("+1 212 555 0000 415 555 2671", "+14155552671")).toBe(true);
    expect(wroteNumber("+12125550000, 555 010 0199", wanted)).toBe(true);
  });

  it("X3: does not read digits that stand straight after a link", () => {
    const wanted = "+15550100199";
    expect(wroteNumber("German phone: tel://+49 555 010 0199", wanted)).toBe(false);
    expect(wroteNumber("https://shop.test/?phone=+49 555 010 0199", wanted)).toBe(false);
    // A known limit: the same after a link that held no country code.
    expect(wroteNumber("https://halo.test 555 010 0199", wanted)).toBe(false);
    expect(wroteNumber("https://halo.test\n555 010 0199", wanted)).toBe(false);
    expect(wroteNumber("https://halo.test 2026 555 010 0199", wanted)).toBe(false);
    // A word between the link and the number is enough.
    expect(wroteNumber("https://halo.test call 555 010 0199", wanted)).toBe(true);
    expect(wroteNumber("https://halo.test and 555 010 0199", wanted)).toBe(true);
    // A comma against the link is part of the link's run, so it does not part the two.
    expect(wroteNumber("https://halo.test, 555 010 0199", wanted)).toBe(false);
    // The blanking character typed into a text is not taken for a link, and joins nothing.
    expect(wroteNumber("\u0001 555 010 0199", wanted)).toBe(true);
    expect(wroteNumber("555\u0001010 0199", wanted)).toBe(false);
  });

  it("finds the number in 900 generated texts, with other numbers on both sides", () => {
    const random = seededRandom(7);
    const pick = (n: number) => Math.floor(random() * n);
    const from = <T>(items: readonly T[]): T => items[pick(items.length)] as T;
    const layouts = [
      (a: string, b: string, c: string) => `+1 ${a} ${b} ${c}`,
      (a: string, b: string, c: string) => `+1${a}${b}${c}`,
      (a: string, b: string, c: string) => `+1 (${a}) ${b}-${c}`,
      (a: string, b: string, c: string) => `(${a}) ${b}-${c}`,
      (a: string, b: string, c: string) => `${a}-${b}-${c}`,
      (a: string, b: string, c: string) => `${a}.${b}.${c}`,
      (a: string, b: string, c: string) => `${a} ${b} ${c}`,
      (a: string, b: string, c: string) => `1-${a}-${b}-${c}`,
      (a: string, b: string, c: string) => `${a}${b}${c}`,
      (a: string, b: string, c: string) => `${a}  ${b}  ${c}`,
      (a: string, b: string, c: string) => `${a}\u2013${b}\u2013${c}`,
      (a: string, b: string, c: string) => `${a}\u00a0${b}\u00a0${c}`,
    ];
    const before = [
      "",
      "Their number is ",
      "Halo Nails ",
      "call ",
      "2026 ",
      "Nov 13 2026 ",
      "11/13 ",
      "Suite 200 ",
      "$45 ",
      "at 5:30 ",
      // A label with a colon and a space, and another country's number written first.
      "Tel: ",
      "+44 20 7946 0958, or ",
      "UK +33 1 42 68 53 00; US ",
      "+49 30 12345678 / ",
      // A contact list of three lines, with a +1 number first.
      "+1 212 555 0000\n650 555 0100\n",
    ];
    const after = [
      "",
      ". 01/29 appointment",
      ", open 9:00-17:30",
      " after 5",
      ". Book for 2026-11-13",
      "\nThanks!",
      " (ask for Kim)",
      " 2026",
      " 01/29",
      " 5:30",
      " $45",
      // Another country's number written after.
      " or +44 20 7946 0958",
      ", UK: +33 1 42 68 53 00",
      " / +49 30 12345678",
      // A price with a space after its currency sign.
      " $ 45",
      " \u20ac 45.00",
    ];
    const distinct = new Set<string>();
    const used = { before: new Map<string, number>(), after: new Map<string, number>() };
    for (let n = 0; n < 900; n += 1) {
      const a = String(200 + pick(800));
      const b = String(pick(1000)).padStart(3, "0");
      const c = String(pick(10000)).padStart(4, "0");
      const layout = layouts[n % layouts.length] as (typeof layouts)[0];
      const lead = from(before);
      const tail = from(after);
      const text = lead + layout(a, b, c) + tail;
      used.before.set(lead, (used.before.get(lead) ?? 0) + 1);
      used.after.set(tail, (used.after.get(tail) ?? 0) + 1);
      distinct.add(shapeOf(text));
      const right = `+1${a}${b}${c}`;
      expect(wroteNumber(text, right), JSON.stringify(text)).toBe(true);
      // The same number with its last digit changed was not written.
      const wrong = `+1${a}${b}${c.slice(0, 3)}${(Number(c[3]) + 1) % 10}`;
      expect(wroteNumber(text, wrong), JSON.stringify(text)).toBe(false);
      // The same digits as the tail of another country's number are not this US number.
      for (const foreign of [
        `+49 30 ${a} ${b} ${c}`,
        `+49 1${a} ${b}${c}`,
        `+44-20-${a}-${b}${c}`,
        // A slash after the area code, with brackets on either side of it.
        `+49 (30) / ${a}-${b}-${c}`,
        `+49 (30)/${a}-${b}-${c}`,
        `+49 30 / (${a}) ${b}-${c}`,
      ]) {
        expect(wroteNumber(foreign, right), foreign).toBe(false);
      }
      // Nor are the same digits inside a link: in its path, after an "=", or as its host.
      for (const link of [
        `https://shop.test/orders/${a}${b}${c}`,
        `https://shop.test/?order=${a}${b}${c}`,
        `see https://shop.test/o/${a}-${b}-${c} thanks`,
        `http://${a}${b}${c}/`,
        `orders/${a}${b}${c}`,
        // Straight after a link, which may have held a country code.
        `German phone: tel://+49 ${a} ${b} ${c}`,
        `https://shop.test/?phone=+49 ${a} ${b} ${c}`,
        `https://halo.test ${a}-${b}-${c}`,
        // Straight after a number that is one run with its own plus sign.
        `+12125550000 ${a}${b}${c}@shop.test`,
        `+12125550000 ${a}${b}${c} (order number)`,
        // A closing bracket at the end of a line.
        `Order items:\n${a})\n${b}${c} units`,
        `Order (${a})\n${b} ${c}`,
        `+1 (${a})\n${b}-${c}`,
        // A colon straight against the digits: a label, an order number, an address.
        `Phone:${a}-${b}-${c}`,
        `Call ${a}-${b}-${c}: ask for Kim`,
        `Order:${a}${b}${c}`,
        `shop.test/order:${a}${b}${c}`,
        `(www.shop.test/order:${a}${b}${c})`,
        `Invoice USD:${a}${b}${c}.00`,
        `mailto:${a}${b}${c}@example.com`,
        `urn:${a}${b}${c}`,
        // A country code and a bracketed zero inside the link, and a link with no scheme.
        `https://shop.test/?order=+44(0)${a}${b}${c}`,
        `https://shop.test/?order=+1(0)${a}${b}${c}`,
        `www.shop.test/?order=${a}${b}${c}`,
        `see www.shop.test/o/${a}-${b}-${c} thanks`,
      ]) {
        expect(wroteNumber(link, right), link).toBe(false);
      }
    }
    for (const lead of before) {
      expect(used.before.get(lead) ?? 0, JSON.stringify(lead)).toBeGreaterThan(30);
    }
    for (const tail of after) {
      expect(used.after.get(tail) ?? 0, JSON.stringify(tail)).toBeGreaterThan(30);
    }
    console.log(`phone texts: ${distinct.size} distinct layouts`);
    expect(distinct.size).toBeGreaterThan(PHONE_MIN);
  });

  it("matches a name only as whole words, and a number only exactly", () => {
    const her = ["This is my number +15550100199"];
    expect(
      groundInHerWords({ trust: "customer", herWords: her, name: "hi", phone: "+445550100199" }),
    ).toEqual({ named: false, phoneGiven: false });
    expect(
      groundInHerWords({ trust: "customer", herWords: her, name: "numb", phone: "+15550100199" }),
    ).toEqual({ named: false, phoneGiven: true });
    expect(normaliseName("  Halo   NAILS! ")).toBe("halo nails");
  });
});
