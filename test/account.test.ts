// The website and her account, rule by rule as docs/account.md numbers them.

import { and, eq, sql } from "drizzle-orm";
import { Hono } from "hono";
import decodeQR from "qr/decode.js";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { accountPage, signUpDonePage } from "../src/account/pages.js";
import { maskPhone, normaliseUsPhone } from "../src/account/phone.js";
import { qrSvg, signUpQrContent } from "../src/account/qr.js";
import {
  LINKS_PER_DAY,
  LINKS_PER_HOUR,
  SIGNIN_TEXT,
  SIGNUPS_IN_ALL,
  SIGNUPS_PER_ADDRESS,
} from "../src/account/service.js";
import { claimSignUp, newSignUpCode, SIGNUP_CODE_SHAPE } from "../src/account/signups.js";
import { sha256Hex } from "../src/core/ids.js";
import type { Database } from "../src/db/client.js";
import {
  actions,
  customerCards,
  customers,
  messages,
  signinLinks,
  signups,
  webSessions,
} from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import { PAGE_CSP, registerAccount } from "../src/http/account.js";
import { Vault } from "../src/secrets/vault.js";
import {
  everythingTheModelSaw,
  freshDatabase,
  type Harness,
  harness,
  newPhone,
  refusal,
  replyOnce,
} from "./helpers.js";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});
afterEach(() => {
  vi.restoreAllMocks();
});

const COOKIE = "__Host-tirwen_session";

function form(fields: Record<string, string>, headers: Record<string, string> = {}): RequestInit {
  return {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
    body: new URLSearchParams(fields).toString(),
  };
}

let usPhones = 0;
/**
 * A number the sign-in form accepts. The harness's own numbers start with 555, which is
 * no US area code, so the form would refuse them.
 */
function newUsPhone(): string {
  usPhones += 1;
  return `+1201555${String(usPhones).padStart(4, "0")}`;
}

/** A harness whose model answers every text once, and a customer made by her first text. */
async function withCustomer(): Promise<{ h: Harness; phone: string; customerId: string }> {
  const h = harness(database, { script: replyOnce("Hi!") });
  const phone = newUsPhone();
  await h.text(phone, "hello");
  return { h, phone, customerId: (await h.scopeFor(phone)).customerId };
}

/** Asks for a link through the form and waits for the work behind the answer. */
async function askForLink(h: Harness, typed: string): Promise<Response> {
  const response = await h.tirwen.http.request("/signin", form({ phone: typed }));
  await h.tirwen.account.settled();
  return response;
}

/** The tokens of the sign-in links texted to one number, oldest first. */
function linkTokens(h: Harness, phone: string): string[] {
  return h.messaging
    .bodies(phone)
    .flatMap((body) => [
      ...body.matchAll(/https:\/\/tirwen\.test\/sign-in-link\/([A-Za-z0-9_-]+)/g),
    ])
    .map((match) => String(match[1]));
}

/** Signs a customer in and returns the cookie header her browser would send. */
async function signIn(h: Harness, phone: string): Promise<string> {
  await askForLink(h, phone);
  const token = linkTokens(h, phone).at(-1);
  const tapped = await h.tirwen.http.request(`/sign-in-link/${token}`, { method: "POST" });
  expect(tapped.status).toBe(303);
  const set = tapped.headers.get("set-cookie") ?? "";
  const value = new RegExp(`${COOKIE}=([^;]+)`).exec(set)?.[1];
  expect(value).toBeDefined();
  return `${COOKIE}=${value}`;
}

async function accountHtml(h: Harness, cookie: string): Promise<string> {
  const response = await h.tirwen.http.request("/account", { headers: { cookie } });
  expect(response.status).toBe(200);
  return response.text();
}

function formTokenIn(html: string): string {
  const token = /name="form" value="([0-9a-f]{64})"/.exec(html)?.[1];
  if (!token) {
    throw new Error("the page carries no form token");
  }
  return token;
}

async function switchIsOn(h: Harness, customerId: string): Promise<boolean> {
  const [row] = await systemRun(h.tirwen.db, (tx) =>
    tx
      .select({ offAt: customers.improvementOffAt })
      .from(customers)
      .where(eq(customers.id, customerId)),
  );
  return row?.offAt === null;
}

/** Every stored place the contract names, as one string, for "is nowhere in it" checks. */
async function storedText(h: Harness): Promise<string> {
  const rows = await systemRun(h.tirwen.db, (tx) =>
    tx.execute(sql`
      select (select coalesce(json_agg(m), '[]')::text from messages m)
          || (select coalesce(json_agg(s), '[]')::text from run_steps s)
          || (select coalesce(json_agg(e), '[]')::text from events e)
          || (select coalesce(json_agg(a.error), '[]')::text from actions a)
          || (select coalesce(json_agg(r.outcome), '[]')::text from runs r) as everything
    `),
  );
  const list = (Array.isArray(rows) ? rows : (rows as { rows: unknown[] }).rows) as {
    everything: string;
  }[];
  return String(list[0]?.everything);
}

/**
 * Reads the QR code drawn on a page the way a camera would: paints the one <svg>'s path
 * onto a bitmap, eight pixels to a module, and hands that to the decoder of the `qr`
 * package. Fails when the page has no code, or more than one.
 */
function readQr(html: string): string {
  const svgs = html.match(/<svg[\s\S]*?<\/svg>/g) ?? [];
  expect(svgs).toHaveLength(1);
  const svg = String(svgs[0]);
  const side = Number(/viewBox="0 0 (\d+) \1"/.exec(svg)?.[1]);
  expect(side).toBeGreaterThan(0);
  const scale = 8;
  const width = side * scale;
  const data = new Uint8Array(width * width * 3).fill(255);
  const d = /<path fill="#000" d="([^"]*)"/.exec(svg)?.[1] ?? "";
  // The path is nothing but one-module-high bars, and the drawing must stay that simple.
  expect(d).toMatch(/^(M\d+,\d+h\d+v1h-\d+z)+$/);
  for (const bar of d.matchAll(/M(\d+),(\d+)h(\d+)v1h-(\d+)z/g)) {
    const [x, y, run, back] = bar.slice(1).map(Number) as [number, number, number, number];
    expect(back).toBe(run);
    for (let py = y * scale; py < (y + 1) * scale; py += 1) {
      data.fill(0, (py * width + x * scale) * 3, (py * width + (x + run) * scale) * 3);
    }
  }
  return decodeQR({ width, height: width, data });
}

describe("the typed phone number", () => {
  it("reads a US number written the usual ways as the one stored form", () => {
    for (const typed of [
      "2015550142",
      "201 555 0142",
      "201-555-0142",
      "201.555.0142",
      "(201) 555-0142",
      "(201)555-0142",
      "1 201 555 0142",
      "+1 201 555 0142",
      "+12015550142",
      "1-201-555-0142",
      "  +1 (201) 555-0142  ",
    ]) {
      expect(normaliseUsPhone(typed), typed).toBe("+12015550142");
    }
    // A toll-free number and another area code are US numbers too.
    expect(normaliseUsPhone("(800) 555-0142")).toBe("+18005550142");
    expect(normaliseUsPhone("+1 212 555 0142")).toBe("+12125550142");
  });

  it("refuses a +1 number outside the United States, and one no US line can have", () => {
    // Canada, the Bahamas, Jamaica, Puerto Rico and Guam share +1 with the United States.
    for (const typed of [
      "+1 416 555 0123",
      "(416) 555-0123",
      "+1 242 555 0123",
      "+1 876 555 0123",
      "+1 787 555 0123",
      "+1 671 555 0123",
      "+1 664 900 8010",
      // An area code or an exchange cannot start with 0 or 1, and 555 is no area code.
      "101 555 0142",
      "201 155 0142",
      "555 100 0001",
    ]) {
      expect(normaliseUsPhone(typed), typed).toBeUndefined();
    }
  });

  it("refuses everything else", () => {
    for (const typed of [
      "",
      "201555014",
      "20155501422",
      "+44 20 7946 0958",
      "+2 201 555 0142",
      "201 555 0142 ext 2",
      "call 201 555 0142",
      "201 5550 142",
      "(201 555 0142",
      "201) 555 0142",
      "201--555-0142",
      "201 555\n0142",
      "\uff12015550142",
      "tel:2015550142",
      `${"2".repeat(41)}`,
      undefined,
      2015550142,
    ]) {
      expect(normaliseUsPhone(typed), String(typed)).toBeUndefined();
    }
  });

  it("hides all but the last four digits", () => {
    expect(maskPhone("+15551000001")).toBe("+*******0001");
  });
});

describe("the pages' headers (rules 11 and 12)", () => {
  it("sends the fixed headers on every page, and no-store on all but the start page", async () => {
    const h = harness(database);
    for (const path of ["/", "/signup", "/signin", `/sign-in-link/${"x".repeat(43)}`, "/account"]) {
      const response = await h.tirwen.http.request(path);
      expect(response.headers.get("content-security-policy"), path).toBe(PAGE_CSP);
      expect(response.headers.get("x-content-type-options"), path).toBe("nosniff");
      expect(response.headers.get("referrer-policy"), path).toBe("no-referrer");
      expect(response.headers.get("cache-control"), path).toBe(path === "/" ? null : "no-store");
    }
    expect(PAGE_CSP).toBe(
      "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    );
    // Other routes are left as they were.
    expect((await h.tirwen.http.request("/health")).headers.get("content-security-policy")).toBe(
      null,
    );
  });

  it("sends them on an error answer too, in fixed words", async () => {
    const h = harness(database);
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const token = "t".repeat(43);
    vi.spyOn(h.tirwen.account, "linkIsLive").mockRejectedValue(
      new Error(`could not look up /sign-in-link/${token} for +15551000001`),
    );
    const response = await h.tirwen.http.request(`/sign-in-link/${token}`);
    expect(response.status).toBe(500);
    expect(response.headers.get("content-security-policy")).toBe(PAGE_CSP);
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(response.headers.get("cache-control")).toBe("no-store");
    const said = (await response.text()) + JSON.stringify(logged.mock.calls);
    expect(said).not.toContain(token);
    expect(said).not.toContain("5551000001");
  });

  it("has no script and no outside file on any page", async () => {
    const h = harness(database);
    for (const path of ["/", "/signup", "/signin"]) {
      const html = await (await h.tirwen.http.request(path)).text();
      expect(html, path).not.toMatch(/<script|<link|<img|src=|@import|url\(/i);
      expect(html, path).toContain("#faf9f5");
    }
  });

  it("escapes every value written into a page", () => {
    const nasty = `<script>alert("x")</script>'&`;
    const done = signUpDonePage({
      name: nasty,
      text: nasty,
      line: { number: nasty, href: `sms:${nasty}`, scan: signUpQrContent(nasty, nasty) },
    });
    // The QR code holds the same values, and none of them is written into its markup.
    expect(readQr(done)).toBe(`SMSTO:${nasty}:${nasty}`);
    expect(done).not.toContain("<script>");
    expect(done).not.toContain('alert("x")');
    expect(done).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;&#39;&amp;");
    const account = accountPage({ maskedPhone: nasty, improvementOn: true, formToken: nasty });
    expect(account).not.toContain("<script>");
    expect(account).not.toContain(`value="${nasty}"`);
  });
});

describe("signing up (rules 13, 14, 16 and 18)", () => {
  it("asks for a name and nothing else, and answers with the code and the text", async () => {
    const h = harness(database);
    const formPage = await (await h.tirwen.http.request("/signup")).text();
    expect(formPage.match(/<input /g)).toHaveLength(1);
    expect(formPage).toContain('name="name"');

    const response = await h.tirwen.http.request("/signup", form({ name: "  Maya   Lin " }));
    expect(response.status).toBe(200);
    // Rule 16: signing up signs no browser in.
    expect(response.headers.get("set-cookie")).toBe(null);
    const html = await response.text();
    const code = new RegExp(`My sign-up code is (${SIGNUP_CODE_SHAPE.source})`).exec(html)?.[1];
    expect(code).toMatch(/^[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}$/);
    expect(html).toContain(`Hi Tirwen! My sign-up code is ${code}`);
    expect(html).toContain("Nice to meet you, Maya Lin.");
    // The harness has no texting line, and the page says so instead of showing a number.
    expect(html).toContain("Texting is not connected on this server");
    expect(html).not.toContain("sms:");
    // With no number to text there is nothing for a QR code to hold, so none is drawn.
    expect(html).not.toMatch(/<svg|SMSTO/i);

    const rows = await systemRun(h.tirwen.db, (tx) =>
      tx.select().from(signups).where(eq(signups.name, "Maya Lin")),
    );
    const row = rows.at(-1);
    // Only a hash of the code is stored, and the sign-up lasts a day.
    expect(JSON.stringify(rows)).not.toContain(String(code));
    expect(row?.codeHash).toMatch(/^[0-9a-f]{64}$/);
    expect(row?.usedAt).toBe(null);
    expect(row && row.expiresAt.getTime() - row.createdAt.getTime()).toBe(24 * 60 * 60_000);
  });

  it("makes codes that cannot be misread, in the one shape", () => {
    for (let i = 0; i < 300; i += 1) {
      expect(newSignUpCode()).toMatch(/^[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}$/);
    }
    expect(new Set(Array.from({ length: 300 }, newSignUpCode)).size).toBe(300);
  });

  it("shows the button in the form each phone takes, with the number and text beside it", async () => {
    const h = harness(database);
    const app = new Hono();
    registerAccount(app, {
      account: h.tirwen.account,
      baseUrl: "https://tirwen.test",
      lineNumber: "+15550100000",
    });
    const iphone = await (await app.request("/signup", form({ name: "Maya" }))).text();
    const code = new RegExp(SIGNUP_CODE_SHAPE.source).exec(iphone)?.[0];
    expect(iphone).toContain(
      `href="sms:+15550100000&amp;body=Hi%20Tirwen!%20My%20sign-up%20code%20is%20${code}"`,
    );
    expect(iphone).toContain("+15550100000</span>");
    expect(iphone).toContain(`Hi Tirwen! My sign-up code is ${code}</span>`);

    const android = await (
      await app.request(
        "/signup",
        form({ name: "Maya" }, { "user-agent": "Mozilla/5.0 (Linux; Android 16; Pixel 10)" }),
      )
    ).text();
    expect(android).toMatch(/href="sms:\+15550100000\?body=Hi%20Tirwen!%20My%20sign-up%20code/);
  });

  it("draws a QR code that reads back as the number and the prepared text, and nothing else", async () => {
    const h = harness(database);
    const app = new Hono();
    registerAccount(app, {
      account: h.tirwen.account,
      baseUrl: "https://tirwen.test",
      lineNumber: "+15550100000",
    });
    const response = await app.request("/signup", form({ name: "Maya" }));
    const html = await response.text();
    const code = new RegExp(SIGNUP_CODE_SHAPE.source).exec(html)?.[0];
    expect(code).toBeDefined();
    expect(readQr(html)).toBe(`SMSTO:+15550100000:Hi Tirwen! My sign-up code is ${code}`);

    // Drawn in the page itself: the headers allow no image, no data address and no script.
    expect(html).not.toMatch(/<img|<script|<canvas|<object|<embed|<iframe|data:|src=|url\(/i);
    expect(response.headers.get("content-security-policy")).toBe(PAGE_CSP);
    expect(PAGE_CSP).toBe(
      "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    );
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(response.headers.get("cache-control")).toBe("no-store");

    // Dark on white whatever the page's colours, with the blank border a scanner needs,
    // and a text alternative that does not give the code away.
    const svg = String(/<svg[\s\S]*?<\/svg>/.exec(html)?.[0]);
    expect(svg).toContain('fill="#fff"');
    expect(svg).toContain('fill="#000"');
    expect(svg).toContain('role="img"');
    expect(svg).toContain('aria-label="QR code that opens a text to Tirwen on your phone"');
    expect(svg).not.toContain(String(code));
    expect(svg).not.toContain("+15550100000");
    const side = Number(/viewBox="0 0 (\d+)/.exec(svg)?.[1]);
    const cells = [...svg.matchAll(/M(\d+),(\d+)h(\d+)/g)].flatMap((bar) => [
      Number(bar[1]),
      Number(bar[2]),
      Number(bar[1]) + Number(bar[3]),
      Number(bar[2]) + 1,
    ]);
    expect(Math.min(...cells)).toBe(4);
    expect(Math.max(...cells)).toBe(side - 4);
    // Large enough to scan from a laptop: no module is drawn under five pixels wide.
    expect(Number(/ width="(\d+)"/.exec(svg)?.[1]) / side).toBeGreaterThanOrEqual(5);
  });

  it("puts the QR code first on a wide screen and the button first on a phone", async () => {
    const h = harness(database);
    const app = new Hono();
    registerAccount(app, {
      account: h.tirwen.account,
      baseUrl: "https://tirwen.test",
      lineNumber: "+15550100000",
    });
    const order = async (agent: string) => {
      const html = await (
        await app.request("/signup", form({ name: "Maya" }, { "user-agent": agent }))
      ).text();
      // Whatever the order, all three ways to send the text are there.
      expect(html.match(/<svg/g)).toHaveLength(1);
      expect(html).toContain("+15550100000</span>");
      return [html.indexOf("<svg"), html.indexOf('class="button"'), html.indexOf("To: <span")];
    };
    const laptop = await order("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Safari/605.1.15");
    expect(laptop[0]).toBeLessThan(Number(laptop[1]));
    expect(laptop[1]).toBeLessThan(Number(laptop[2]));
    for (const agent of [
      "Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) Mobile/15E148 Safari/604.1",
      "Mozilla/5.0 (Linux; Android 16; Pixel 10) Chrome/140.0 Mobile Safari/537.36",
    ]) {
      const phone = await order(agent);
      expect(phone[1], agent).toBeLessThan(Number(phone[2]));
      expect(phone[2], agent).toBeLessThan(Number(phone[0]));
    }
  });

  it("draws the same code for the same words, and a longer text still reads back", () => {
    const content = signUpQrContent("+15550100000", "Hi Tirwen! My sign-up code is K7QM-2XHD");
    expect(qrSvg(content)).toBe(qrSvg(content));
    const accented = String.fromCharCode(233);
    const long = signUpQrContent("+15550100000", `caf${accented} & <b>"x"</b>: ${"z".repeat(200)}`);
    expect(readQr(qrSvg(long))).toBe(long);
  });

  it("cleans the name, cuts it, and keeps markup out of the page", async () => {
    const h = harness(database);
    const response = await h.tirwen.http.request(
      "/signup",
      form({ name: `<script>alert("x")</script> Maya {{secret:signin_link}} ${"z".repeat(80)}` }),
    );
    const html = await response.text();
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("{{");
    const [row] = await systemRun(h.tirwen.db, (tx) =>
      tx
        .select({ name: signups.name })
        .from(signups)
        .where(sql`${signups.name} like 'script alert%'`),
    );
    expect(row?.name).toMatch(/^script alert\( x \) /);
    expect(Array.from(row?.name ?? "").length).toBeLessThanOrEqual(40);
  });

  it("asks again when the name has nothing usable in it, and stores nothing", async () => {
    const h = harness(database);
    const before = await systemRun(h.tirwen.db, (tx) => tx.$count(signups));
    for (const fields of [{ name: "   " }, { name: "{}<>" }, { other: "x" }]) {
      const response = await h.tirwen.http.request("/signup", form(fields as never));
      expect(response.status).toBe(400);
      expect(await response.text()).toContain('name="name"');
    }
    expect(await systemRun(h.tirwen.db, (tx) => tx.$count(signups))).toBe(before);
  });

  it("keeps the address of a sign-up only as a hash that needs the vault key to make", async () => {
    const h = harness(database);
    const address = "203.0.113.77";
    expect((await h.tirwen.account.signUp("Maya", address)).ok).toBe(true);
    const rows = await systemRun(h.tirwen.db, (tx) =>
      tx.select({ addressHash: signups.addressHash }).from(signups),
    );
    const kept = rows.map((row) => row.addressHash);
    expect(kept).toContain(h.tirwen.vault.keyedHash("tirwen sign-up address", address));
    // Trying every address against a plain hash finds nothing, and neither does a hash
    // keyed with the vault key itself or made under another key.
    for (const guess of [
      sha256Hex(address),
      sha256Hex(`tirwen sign-up address\u001f${address}`),
      Vault.ephemeral().keyedHash("tirwen sign-up address", address),
    ]) {
      expect(kept).not.toContain(guess);
    }
    expect(h.tirwen.vault.keyedHash("another purpose", address)).not.toBe(
      h.tirwen.vault.keyedHash("tirwen sign-up address", address),
    );
    expect(JSON.stringify(rows)).not.toContain(address);
  });

  it("limits sign-ups from one address, counted in the database", async () => {
    const h = harness(database);
    const app = new Hono();
    registerAccount(app, {
      account: h.tirwen.account,
      baseUrl: "https://tirwen.test",
      clientAddressHeader: "x-forwarded-for",
    });
    // The last address in the header is the one the nearest proxy wrote.
    const from = (address: string) => form({ name: "Maya" }, { "x-forwarded-for": address });
    for (let i = 0; i < SIGNUPS_PER_ADDRESS; i += 1) {
      expect((await app.request("/signup", from(`10.9.9.${i}, 203.0.113.7`))).status).toBe(200);
    }
    const over = await app.request("/signup", from("198.51.100.1, 203.0.113.7"));
    expect(over.status).toBe(429);
    expect(await over.text()).toContain("Try again later");
    expect((await app.request("/signup", from("203.0.113.7, 203.0.113.8"))).status).toBe(200);
    // A day later the address may sign up again, and the old sign-ups have been swept.
    h.clock.advanceMinutes(24 * 60 + 1);
    expect((await app.request("/signup", from("203.0.113.7"))).status).toBe(200);
    const stale = await systemRun(h.tirwen.db, (tx) =>
      tx.$count(signups, sql`${signups.expiresAt} < ${h.clock.now()}`),
    );
    expect(stale).toBe(0);
  });

  it("limits sign-ups in all", async () => {
    // A database of its own: this fills the table to the limit.
    const own = await freshDatabase();
    try {
      const h = harness(own);
      await systemRun(h.tirwen.db, (tx) =>
        tx.execute(sql`
          insert into signups (code_hash, name, expires_at, created_at)
          select 'filler-' || n, 'Filler', ${h.clock.now()}::timestamptz + interval '1 day', ${h.clock.now()}::timestamptz
          from generate_series(1, ${SIGNUPS_IN_ALL - 1}) n
        `),
      );
      expect((await h.tirwen.http.request("/signup", form({ name: "Maya" }))).status).toBe(200);
      expect((await h.tirwen.http.request("/signup", form({ name: "Maya" }))).status).toBe(429);
    } finally {
      await own.close();
    }
  });
});

describe("the function left for the texting side (rule 15's lookup)", () => {
  async function signUpCode(h: Harness, name: string): Promise<string> {
    const html = await (await h.tirwen.http.request("/signup", form({ name }))).text();
    return String(new RegExp(SIGNUP_CODE_SHAPE.source).exec(html)?.[0]);
  }

  it("gives the name for a live code once, and marks it used", async () => {
    const h = harness(database);
    const code = await signUpCode(h, "Maya");
    const now = h.clock.now();
    // Letters may arrive in either case, with space around them.
    const first = await systemRun(h.tirwen.db, (tx) =>
      claimSignUp(tx, ` ${code.toLowerCase()} `, now),
    );
    expect(first).toEqual({ name: "Maya" });
    expect(await systemRun(h.tirwen.db, (tx) => claimSignUp(tx, code, now))).toBeUndefined();
  });

  it("gives nothing for a wrong, stale or misshapen code, and changes nothing", async () => {
    const h = harness(database);
    const code = await signUpCode(h, "Maya");
    const now = h.clock.now();
    const claim = (written: string, at = now) =>
      systemRun(h.tirwen.db, (tx) => claimSignUp(tx, written, at));
    const other = code.startsWith("A") ? `B${code.slice(1)}` : `A${code.slice(1)}`;
    for (const written of [other, code.replace("-", ""), `${code}X`, `code ${code}`, ""]) {
      expect(await claim(written), written).toBeUndefined();
    }
    expect(await claim(code, new Date(now.getTime() + 24 * 60 * 60_000))).toBeUndefined();
    expect(await claim(code)).toEqual({ name: "Maya" });
  });

  it("works in the caller's transaction, so a step that fails leaves the code unused", async () => {
    const h = harness(database);
    const code = await signUpCode(h, "Maya");
    const now = h.clock.now();
    await expect(
      systemRun(h.tirwen.db, async (tx) => {
        expect(await claimSignUp(tx, code, now)).toEqual({ name: "Maya" });
        throw new Error("the rest of the step failed");
      }),
    ).rejects.toThrow("the rest of the step failed");
    expect(await systemRun(h.tirwen.db, (tx) => claimSignUp(tx, code, now))).toEqual({
      name: "Maya",
    });
  });
});

describe("asking for a sign-in link (rules 1, 2, 3 and 5)", () => {
  it("texts a link to a customer's number, recorded once before it is sent, and stores no token", async () => {
    const { h, phone, customerId } = await withCustomer();
    const response = await askForLink(h, phone.replace("+1", "1 "));
    expect(response.status).toBe(200);

    const texts = h.messaging.bodies(phone);
    const [token] = linkTokens(h, phone);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(texts.at(-1)).toBe(
      `Your Tirwen sign-in link: https://tirwen.test/sign-in-link/${token} It works once and expires in 10 minutes. If you did not ask for it, ignore this text.`,
    );

    const recorded = await systemRun(h.tirwen.db, (tx) =>
      tx
        .select()
        .from(actions)
        .where(and(eq(actions.customerId, customerId), eq(actions.kind, "signin.link"))),
    );
    expect(recorded).toHaveLength(1);
    expect(recorded[0]?.status).toBe("sent");
    expect(recorded[0]?.runId).toBe(null);
    // The stored action holds the fixed words and the sealed link, never the link.
    expect(recorded[0]?.payload.body).toBe(SIGNIN_TEXT);
    expect(JSON.stringify(recorded)).not.toContain(String(token));
    // It went out with the key it was recorded with.
    expect(h.messaging.sent.at(-1)?.idempotencyKey).toBe(recorded[0]?.idempotencyKey);

    const links = await systemRun(h.tirwen.db, (tx) =>
      tx.select().from(signinLinks).where(eq(signinLinks.customerId, customerId)),
    );
    expect(links).toHaveLength(1);
    expect(links[0]?.tokenHash).toBe(sha256Hex(String(token)));
    expect(links[0] && links[0].expiresAt.getTime() - links[0].createdAt.getTime()).toBe(600_000);

    // Her thread shows that a link was sent, with the placeholder where the link went.
    const [kept] = await systemRun(h.tirwen.db, (tx) =>
      tx
        .select({ body: messages.body, direction: messages.direction })
        .from(messages)
        .where(and(eq(messages.customerId, customerId), eq(messages.body, SIGNIN_TEXT))),
    );
    expect(kept).toEqual({ body: SIGNIN_TEXT, direction: "out" });
    expect(SIGNIN_TEXT).toContain("{{secret:signin_link}}");

    // No model run was started by asking, and a later run is never shown the link.
    const runsBefore = h.model.requests.length;
    await h.text(phone, "thanks");
    expect(h.model.requests.length).toBeGreaterThan(runsBefore);
    expect(everythingTheModelSaw(h.model)).not.toContain(String(token));
    const stored = await storedText(h);
    expect(stored).not.toContain(String(token));
    expect(stored).not.toContain("tirwen.test/sign-in-link/");
  });

  it("removes a sign-in link she pastes into the chat before it is stored", async () => {
    const { h, phone } = await withCustomer();
    await askForLink(h, phone);
    const [token] = linkTokens(h, phone);
    await h.text(phone, `is this safe? https://tirwen.test/sign-in-link/${token}`);
    expect(await storedText(h)).not.toContain(String(token));
    expect(everythingTheModelSaw(h.model)).not.toContain(String(token));
    expect(everythingTheModelSaw(h.model)).toContain("/sign-in-link/[link removed]");
  });

  it("answers every request with the same page, and sends nothing to a number that is not a customer's", async () => {
    const { h, phone } = await withCustomer();
    const logs = [
      vi.spyOn(console, "error").mockImplementation(() => {}),
      vi.spyOn(console, "warn").mockImplementation(() => {}),
      vi.spyOn(console, "info").mockImplementation(() => {}),
      vi.spyOn(console, "log").mockImplementation(() => {}),
    ];
    const stranger = newPhone();
    const sentBefore = h.messaging.attempts;
    const linksBefore = await systemRun(h.tirwen.db, (tx) => tx.$count(signinLinks));

    const hers = await askForLink(h, phone);
    const sentForHer = h.messaging.attempts;
    const answers = [hers];
    for (const typed of [stranger, "not a number", "", "+44 20 7946 0958"]) {
      answers.push(await askForLink(h, typed));
    }
    answers.push(await h.tirwen.http.request("/signin", { method: "POST" }));
    await h.tirwen.account.settled();

    const bodies = await Promise.all(answers.map((answer) => answer.text()));
    expect(new Set(bodies).size).toBe(1);
    expect(new Set(answers.map((answer) => answer.status))).toEqual(new Set([200]));
    expect(bodies[0]).toContain("If that number has texted Tirwen");
    expect(bodies[0]).not.toContain(phone.slice(-4));

    // One text, to her. Nothing to the stranger, and no link stored for anyone else.
    expect(sentForHer - sentBefore).toBe(1);
    expect(h.messaging.attempts).toBe(sentForHer);
    expect(h.messaging.bodies(stranger)).toEqual([]);
    expect(await systemRun(h.tirwen.db, (tx) => tx.$count(signinLinks))).toBe(linksBefore + 1);
    // Nothing about any number is logged.
    const logged = JSON.stringify(logs.flatMap((log) => log.mock.calls));
    for (const number of [phone, stranger]) {
      expect(logged).not.toContain(number);
      expect(logged).not.toContain(number.slice(2));
    }
  });

  it("answers before the work is done, so the answer cannot tell the two cases apart by time", async () => {
    const { h, phone } = await withCustomer();
    let release: (() => void) | undefined;
    h.messaging.whileSending = () =>
      new Promise<void>((resolve) => {
        release = resolve;
      });
    // The provider is still holding the text when the page comes back.
    const response = await h.tirwen.http.request("/signin", form({ phone }));
    expect(response.status).toBe(200);
    expect(linkTokens(h, phone)).toEqual([]);
    await vi.waitFor(() => expect(release).toBeDefined());
    release?.();
    await h.tirwen.account.settled();
    expect(linkTokens(h, phone)).toHaveLength(1);
  });

  it("logs fixed words, and nothing of the number, when the work behind the answer fails", async () => {
    const { h, phone } = await withCustomer();
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(h.tirwen.outbox, "record").mockRejectedValue(new Error(`insert failed for ${phone}`));
    const response = await askForLink(h, phone);
    expect(response.status).toBe(200);
    expect(logged.mock.calls).toEqual([["account: a request for a sign-in link failed (Error)"]]);
  });

  it("sends at most three links in an hour and ten in a day (rule 5)", async () => {
    const { h, phone, customerId } = await withCustomer();
    for (let i = 0; i < LINKS_PER_HOUR + 2; i += 1) {
      await askForLink(h, phone);
    }
    expect(linkTokens(h, phone)).toHaveLength(LINKS_PER_HOUR);
    // The limit is counted from stored rows, so a fresh process counts the same.
    const again = harness(database, { script: replyOnce("Hi!") });
    again.clock.advanceMinutes(1);
    await askForLink(again, phone);
    expect(linkTokens(again, phone)).toEqual([]);

    let sent = LINKS_PER_HOUR;
    for (let hour = 0; hour < 6; hour += 1) {
      h.clock.advanceMinutes(61);
      for (let i = 0; i < LINKS_PER_HOUR; i += 1) {
        await askForLink(h, phone);
      }
      sent = Math.min(LINKS_PER_DAY, sent + LINKS_PER_HOUR);
      expect(linkTokens(h, phone)).toHaveLength(sent);
    }
    expect(linkTokens(h, phone)).toHaveLength(LINKS_PER_DAY);
    expect(
      await systemRun(h.tirwen.db, (tx) =>
        tx.$count(signinLinks, eq(signinLinks.customerId, customerId)),
      ),
    ).toBe(LINKS_PER_DAY);
    // A day after the first ones, she can ask again.
    h.clock.advanceMinutes(24 * 60);
    await askForLink(h, phone);
    expect(linkTokens(h, phone)).toHaveLength(LINKS_PER_DAY + 1);
  });

  it("sends no link when the provider reported her last text as not delivered", async () => {
    const { h, phone } = await withCustomer();
    const last = h.messaging.sent.at(-1);
    expect(await h.tirwen.outbox.markUndelivered("fake-messaging", String(last?.providerRef))).toBe(
      true,
    );
    const response = await askForLink(h, phone);
    expect(await response.text()).toContain("If that number has texted Tirwen");
    expect(linkTokens(h, phone)).toEqual([]);
    // Once a later text has reached her, a link goes out again.
    h.clock.advanceMinutes(1);
    await h.text(phone, "are you there?");
    await askForLink(h, phone);
    expect(linkTokens(h, phone)).toHaveLength(1);
  });

  it("does not send a link's text late, and raises no other text about it", async () => {
    const { h, phone, customerId } = await withCustomer();
    // As if the process died between writing the text down and sending it.
    const dispatch = vi.spyOn(h.tirwen.outbox, "dispatch").mockResolvedValueOnce({
      status: "skipped",
    });
    await askForLink(h, phone);
    dispatch.mockRestore();
    expect(linkTokens(h, phone)).toEqual([]);
    const textsBefore = h.messaging.attempts;
    h.clock.advanceMinutes(3);
    await h.tirwen.housekeeping();
    expect(h.messaging.attempts).toBe(textsBefore);
    const [action] = await systemRun(h.tirwen.db, (tx) =>
      tx
        .select({ status: actions.status, error: actions.error })
        .from(actions)
        .where(and(eq(actions.customerId, customerId), eq(actions.kind, "signin.link"))),
    );
    expect(action).toEqual({ status: "failed", error: "the sign-in link was too old to send" });
  });

  it("never retries a text whose outcome is unknown, and keeps the link out of the stored error", async () => {
    const { h, phone, customerId } = await withCustomer();
    let leaked = "";
    h.messaging.whileSending = async (message) => {
      leaked = message.body;
      const token = message.body.split("/sign-in-link/")[1]?.split(" ")[0];
      throw new Error(`gateway timeout while sending "${message.body}" (token ${token})`);
    };
    await askForLink(h, phone);
    h.messaging.whileSending = undefined;
    const token = leaked.split("/sign-in-link/")[1]?.split(" ")[0] ?? "";
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const attempts = h.messaging.attempts;
    h.clock.advanceMinutes(1);
    await h.tirwen.housekeeping();
    expect(h.messaging.attempts).toBe(attempts);
    const [action] = await systemRun(h.tirwen.db, (tx) =>
      tx
        .select({ status: actions.status, error: actions.error })
        .from(actions)
        .where(and(eq(actions.customerId, customerId), eq(actions.kind, "signin.link"))),
    );
    expect(action?.status).toBe("unknown");
    expect(action?.error).not.toContain(token);
    expect(await storedText(h)).not.toContain(token);
    // The next run is not shown it as a text of its own that failed.
    await h.text(phone, "hello again");
    expect(everythingTheModelSaw(h.model)).not.toContain(token);
  });
});

describe("the link (rule 4)", () => {
  it("signs nobody in when it is opened, however often, and signs her in on the tap", async () => {
    const { h, phone, customerId } = await withCustomer();
    await askForLink(h, phone);
    const [token] = linkTokens(h, phone);
    const sessionsBefore = await systemRun(h.tirwen.db, (tx) => tx.$count(webSessions));
    for (let i = 0; i < 3; i += 1) {
      const opened = await h.tirwen.http.request(`/sign-in-link/${token}`);
      expect(opened.status).toBe(200);
      expect(opened.headers.get("set-cookie")).toBe(null);
      const html = await opened.text();
      expect(html).toContain('<form method="post"><button type="submit">Sign in</button></form>');
    }
    expect(await systemRun(h.tirwen.db, (tx) => tx.$count(webSessions))).toBe(sessionsBefore);
    const [unused] = await systemRun(h.tirwen.db, (tx) =>
      tx
        .select({ usedAt: signinLinks.usedAt })
        .from(signinLinks)
        .where(eq(signinLinks.customerId, customerId)),
    );
    expect(unused?.usedAt).toBe(null);

    const tapped = await h.tirwen.http.request(`/sign-in-link/${token}`, { method: "POST" });
    expect(tapped.status).toBe(303);
    expect(tapped.headers.get("location")).toBe("/account");
    expect(tapped.headers.get("cache-control")).toBe("no-store");
    // Rule 6: the cookie's flags. The base address is https here, so it is Secure.
    const cookie = tapped.headers.get("set-cookie") ?? "";
    expect(cookie).toMatch(/^__Host-tirwen_session=[A-Za-z0-9_-]{43}; /);
    for (const flag of ["HttpOnly", "SameSite=Lax", "Path=/", "Secure", "Max-Age=2592000"]) {
      expect(cookie.split("; "), flag).toContain(flag);
    }
    expect(cookie).not.toMatch(/Domain=/i);
    // Only a hash of the session's secret is stored.
    const secret = /=([A-Za-z0-9_-]{43});/.exec(cookie)?.[1] ?? "";
    const sessions = await systemRun(h.tirwen.db, (tx) =>
      tx.select().from(webSessions).where(eq(webSessions.customerId, customerId)),
    );
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.secretHash).toBe(sha256Hex(secret));
    expect(JSON.stringify(sessions)).not.toContain(secret);
  });

  it("gives a used, an expired and an unknown link the same page", async () => {
    const { h, phone } = await withCustomer();
    await askForLink(h, phone);
    const [used] = linkTokens(h, phone);
    expect((await h.tirwen.http.request(`/sign-in-link/${used}`, { method: "POST" })).status).toBe(
      303,
    );

    h.clock.advanceMinutes(61);
    await askForLink(h, phone);
    const expired = linkTokens(h, phone).at(-1);
    h.clock.advanceMinutes(10);

    const sessionsBefore = await systemRun(h.tirwen.db, (tx) => tx.$count(webSessions));
    const pages = new Set<string>();
    for (const token of [used, expired, "u".repeat(43), "short", "x".repeat(300), "%3Cb%3E"]) {
      for (const method of ["GET", "POST"]) {
        const response = await h.tirwen.http.request(`/sign-in-link/${token}`, { method });
        expect(response.status, `${method} ${token}`).toBe(404);
        expect(response.headers.get("set-cookie")).toBe(null);
        pages.add(await response.text());
      }
    }
    expect(pages.size).toBe(1);
    expect([...pages][0]).toContain("This link does not work");
    expect(await systemRun(h.tirwen.db, (tx) => tx.$count(webSessions))).toBe(sessionsBefore);
  });

  it("works one minute before its ten are up", async () => {
    const { h, phone } = await withCustomer();
    await askForLink(h, phone);
    const [token] = linkTokens(h, phone);
    h.clock.advanceMinutes(9);
    expect((await h.tirwen.http.request(`/sign-in-link/${token}`)).status).toBe(200);
    expect((await h.tirwen.http.request(`/sign-in-link/${token}`, { method: "POST" })).status).toBe(
      303,
    );
  });

  it("lets only one of two taps at once start a session", async () => {
    const { h, phone, customerId } = await withCustomer();
    await askForLink(h, phone);
    const [token] = linkTokens(h, phone);
    const taps = await Promise.all(
      [1, 2, 3].map(() => h.tirwen.http.request(`/sign-in-link/${token}`, { method: "POST" })),
    );
    expect(taps.map((tap) => tap.status).sort()).toEqual([303, 404, 404]);
    expect(
      await systemRun(h.tirwen.db, (tx) =>
        tx.$count(webSessions, eq(webSessions.customerId, customerId)),
      ),
    ).toBe(1);
  });
});

describe("sessions (rule 6)", () => {
  it("sends her to sign in without one, and shows her settings with one", async () => {
    const { h, phone } = await withCustomer();
    const without: Record<string, string>[] = [
      {},
      { cookie: `${COOKIE}=${"n".repeat(43)}` },
      { cookie: `${COOKIE}=x` },
    ];
    for (const headers of without) {
      const response = await h.tirwen.http.request("/account", { headers });
      expect(response.status).toBe(303);
      expect(response.headers.get("location")).toBe("/signin");
    }
    const cookie = await signIn(h, phone);
    const response = await h.tirwen.http.request("/account", { headers: { cookie } });
    expect(response.headers.get("cache-control")).toBe("no-store");
    const html = await response.text();
    // Rule 8: her number with all but the last four digits hidden.
    expect(html).toContain(`+*******${phone.slice(-4)}`);
    expect(html).not.toContain(phone);
    expect(html).not.toContain(phone.slice(2));
    expect(html).toContain("Your messages are kept either way");
    expect(html).toContain("Sign out");
  });

  it("is not Secure, and has no __Host- name, when the address is plain http", async () => {
    const { h, phone } = await withCustomer();
    const app = new Hono();
    registerAccount(app, { account: h.tirwen.account, baseUrl: "http://localhost:3000" });
    await askForLink(h, phone);
    const tapped = await app.request(`/sign-in-link/${linkTokens(h, phone).at(-1)}`, {
      method: "POST",
    });
    const cookie = tapped.headers.get("set-cookie") ?? "";
    expect(cookie).toMatch(/^tirwen_session=/);
    expect(cookie).toContain("HttpOnly");
    expect(cookie).not.toContain("Secure");
  });

  it("ends after fourteen days without use", async () => {
    const { h, phone } = await withCustomer();
    const cookie = await signIn(h, phone);
    h.clock.advanceMinutes(14 * 24 * 60 - 1);
    expect((await h.tirwen.http.request("/account", { headers: { cookie } })).status).toBe(200);
    h.clock.advanceMinutes(14 * 24 * 60 + 1);
    expect((await h.tirwen.http.request("/account", { headers: { cookie } })).status).toBe(303);
  });

  it("ends after thirty days however much it is used", async () => {
    const { h, phone } = await withCustomer();
    const cookie = await signIn(h, phone);
    for (let day = 10; day <= 20; day += 10) {
      h.clock.advanceMinutes(10 * 24 * 60);
      expect((await h.tirwen.http.request("/account", { headers: { cookie } })).status).toBe(200);
    }
    h.clock.advanceMinutes(10 * 24 * 60 - 1);
    expect((await h.tirwen.http.request("/account", { headers: { cookie } })).status).toBe(200);
    h.clock.advanceMinutes(2);
    expect((await h.tirwen.http.request("/account", { headers: { cookie } })).status).toBe(303);
  });

  it("keeps her other sessions when she signs in again, and ends only this one on sign-out", async () => {
    const { h, phone, customerId } = await withCustomer();
    const first = await signIn(h, phone);
    const second = await signIn(h, phone);
    expect(second).not.toBe(first);
    const token = formTokenIn(await accountHtml(h, first));
    const out = await h.tirwen.http.request("/signout", form({ form: token }, { cookie: first }));
    expect(out.status).toBe(303);
    expect(out.headers.get("location")).toBe("/");
    expect(out.headers.get("set-cookie")).toMatch(/^__Host-tirwen_session=; .*Max-Age=0/);
    expect((await h.tirwen.http.request("/account", { headers: { cookie: first } })).status).toBe(
      303,
    );
    expect((await h.tirwen.http.request("/account", { headers: { cookie: second } })).status).toBe(
      200,
    );
    // Housekeeping removes the ended one and keeps the live one.
    await h.tirwen.housekeeping();
    expect(
      await systemRun(h.tirwen.db, (tx) =>
        tx.$count(webSessions, eq(webSessions.customerId, customerId)),
      ),
    ).toBe(1);
  });
});

describe("a form that is too large (rule 11)", () => {
  it("is refused with the same headers as any page, on every form route", async () => {
    const { h, phone } = await withCustomer();
    const cookie = await signIn(h, phone);
    for (const path of [
      "/signup",
      "/signin",
      `/sign-in-link/${"x".repeat(43)}`,
      "/account/improve",
      "/signout",
    ]) {
      const response = await h.tirwen.http.request(
        path,
        form(
          { name: "n".repeat(9000), phone: "2".repeat(9000), form: "f".repeat(9000) },
          { cookie },
        ),
      );
      expect(response.status, path).toBe(413);
      expect(response.headers.get("content-security-policy"), path).toBe(PAGE_CSP);
      expect(response.headers.get("x-content-type-options"), path).toBe("nosniff");
      expect(response.headers.get("referrer-policy"), path).toBe("no-referrer");
      expect(response.headers.get("cache-control"), path).toBe("no-store");
      expect(await response.text(), path).toBe("That form is too large.");
    }
    // Nothing was done with any of them: she is still signed in.
    expect((await h.tirwen.http.request("/account", { headers: { cookie } })).status).toBe(200);
  });
});

describe("forms that change something (rules 7, 8 and 9)", () => {
  it("changes the switch only with the session's form token, and only hers", async () => {
    const { h, phone, customerId } = await withCustomer();
    const other = newUsPhone();
    await h.text(other, "hello");
    const otherId = (await h.scopeFor(other)).customerId;
    const cookie = await signIn(h, phone);
    const otherCookie = await signIn(h, other);
    const page = await accountHtml(h, cookie);
    const token = formTokenIn(page);
    expect(page).toContain("On: your conversations may be used to improve Tirwen.");
    expect(formTokenIn(await accountHtml(h, otherCookie))).not.toBe(token);

    const post = (fields: Record<string, string>, headers: Record<string, string>) =>
      h.tirwen.http.request("/account/improve", form(fields, headers));

    // No token, a wrong one, another session's, and no session at all: nothing changes.
    const otherToken = formTokenIn(await accountHtml(h, otherCookie));
    for (const [fields, headers, status] of [
      [{ use: "off" }, { cookie }, 403],
      [{ use: "off", form: "0".repeat(64) }, { cookie }, 403],
      [{ use: "off", form: otherToken }, { cookie }, 403],
      [{ use: "sideways", form: token }, { cookie }, 403],
      [{ use: "off", form: token }, {}, 303],
      [{ use: "off", form: token }, { cookie: `${COOKIE}=${"n".repeat(43)}` }, 303],
    ] as const) {
      const response = await post(fields, headers);
      expect(response.status, JSON.stringify(fields)).toBe(status);
      expect(await switchIsOn(h, customerId)).toBe(true);
    }

    // With the token it changes for her. A customer id in the form is not read.
    const done = await post(
      { use: "off", form: token, customerId: otherId, customer_id: otherId },
      {
        cookie,
      },
    );
    expect(done.status).toBe(303);
    expect(done.headers.get("location")).toBe("/account");
    expect(await switchIsOn(h, customerId)).toBe(false);
    expect(await switchIsOn(h, otherId)).toBe(true);
    expect(await accountHtml(h, cookie)).toContain(
      "Off: your conversations are not used to improve Tirwen.",
    );
    expect(await accountHtml(h, otherCookie)).toContain("On: your conversations may be used");

    expect((await post({ use: "on", form: token }, { cookie })).status).toBe(303);
    expect(await switchIsOn(h, customerId)).toBe(true);
  });

  it("stops the record of her runs while the switch is off", async () => {
    const { h, phone, customerId } = await withCustomer();
    const cookie = await signIn(h, phone);
    const token = formTokenIn(await accountHtml(h, cookie));
    const steps = () =>
      systemRun(h.tirwen.db, (tx) =>
        tx.execute(sql`select count(*)::int as n from run_steps where customer_id = ${customerId}`),
      ).then((rows) =>
        Number(
          ((Array.isArray(rows) ? rows : (rows as { rows: unknown[] }).rows) as { n: number }[])[0]
            ?.n,
        ),
      );
    const before = await steps();
    expect(before).toBeGreaterThan(0);
    await h.tirwen.http.request("/account/improve", form({ use: "off", form: token }, { cookie }));
    await h.text(phone, "one more");
    expect(await steps()).toBe(before);
  });

  it("refuses a form posted from another site, with or without the token", async () => {
    const { h, phone, customerId } = await withCustomer();
    const cookie = await signIn(h, phone);
    const token = formTokenIn(await accountHtml(h, cookie));
    const foreign: Record<string, string>[] = [
      { "sec-fetch-site": "cross-site" },
      { "sec-fetch-site": "same-site" },
      { origin: "https://evil.example" },
      { origin: "not an origin" },
    ];
    for (const headers of foreign) {
      const response = await h.tirwen.http.request(
        "/account/improve",
        form({ use: "off", form: token }, { cookie, ...headers }),
      );
      expect(response.status, JSON.stringify(headers)).toBe(403);
      expect(response.headers.get("content-security-policy")).toBe(PAGE_CSP);
      expect(await switchIsOn(h, customerId)).toBe(true);
    }
    // A link cannot be used up, or a browser signed in, from another site either.
    await askForLink(h, phone);
    const link = linkTokens(h, phone).at(-1);
    const crossSite = await h.tirwen.http.request(`/sign-in-link/${link}`, {
      method: "POST",
      headers: { "sec-fetch-site": "cross-site" },
    });
    expect(crossSite.status).toBe(403);
    expect(crossSite.headers.get("set-cookie")).toBe(null);
    // The browser's own forms get through: same-origin, or the "null" Origin a browser
    // writes under Referrer-Policy: no-referrer.
    const own: Record<string, string>[] = [
      { "sec-fetch-site": "same-origin", origin: "null" },
      { origin: "null" },
      { origin: "https://tirwen.test" },
    ];
    for (const headers of own) {
      const response = await h.tirwen.http.request(
        "/account/improve",
        form({ use: "on", form: token }, { cookie, ...headers }),
      );
      expect(response.status, JSON.stringify(headers)).toBe(303);
    }
  });

  it("does not sign her out without the form token", async () => {
    const { h, phone } = await withCustomer();
    const cookie = await signIn(h, phone);
    const response = await h.tirwen.http.request("/signout", form({}, { cookie }));
    expect(response.status).toBe(403);
    expect((await h.tirwen.http.request("/account", { headers: { cookie } })).status).toBe(200);
  });

  it("turns away a form that is too large before reading it", async () => {
    const h = harness(database);
    const response = await h.tirwen.http.request("/signup", form({ name: "m".repeat(20_000) }));
    expect(response.status).toBe(413);
  });
});

describe("the tables behind the website (rule 10)", () => {
  const TABLES = ["signups", "signin_links", "web_sessions"];

  async function ask(
    h: Harness,
    query: ReturnType<typeof sql>,
  ): Promise<Record<string, unknown>[]> {
    const rows = await systemRun(h.tirwen.db, (tx) => tx.execute(query));
    return (Array.isArray(rows) ? rows : (rows as { rows: unknown[] }).rows) as Record<
      string,
      unknown
    >[];
  }

  it("gives the run role no right of any kind on any of them", async () => {
    const h = harness(database);
    for (const table of TABLES) {
      for (const right of [
        "SELECT",
        "INSERT",
        "UPDATE",
        "DELETE",
        "TRUNCATE",
        "REFERENCES",
        "TRIGGER",
      ]) {
        const [row] = await ask(
          h,
          sql`select has_table_privilege('tirwen_app', ${`public.${table}`}, ${right}) as held`,
        );
        expect(row?.held, `${right} on ${table}`).toBe(false);
      }
      // Nor on any one column, which a table-level question would not show.
      const columns = await ask(
        h,
        sql`
          select column_name::text as name
          from information_schema.columns
          where table_schema = 'public' and table_name = ${table}
            and (has_column_privilege('tirwen_app', ${`public.${table}`}, column_name::text, 'SELECT')
              or has_column_privilege('tirwen_app', ${`public.${table}`}, column_name::text, 'INSERT')
              or has_column_privilege('tirwen_app', ${`public.${table}`}, column_name::text, 'UPDATE')
              or has_column_privilege('tirwen_app', ${`public.${table}`}, column_name::text, 'REFERENCES'))
        `,
      );
      expect(columns, table).toEqual([]);
      const [secured] = await ask(
        h,
        sql`select relrowsecurity as on from pg_class where oid = ${`public.${table}`}::regclass`,
      );
      expect(secured?.on, table).toBe(true);
    }
    const policies = await ask(
      h,
      sql`
        select tablename::text as table, policyname::text as name, cmd::text as cmd, roles::text as roles
        from pg_policies
        where schemaname = 'public' and tablename in ('signups', 'signin_links', 'web_sessions')
        order by tablename
      `,
    );
    expect(policies).toEqual([
      { table: "signin_links", name: "customer_scope", cmd: "ALL", roles: "{tirwen_app}" },
      { table: "web_sessions", name: "customer_scope", cmd: "ALL", roles: "{tirwen_app}" },
    ]);
  });

  it("refuses a run that tries to read or write one", async () => {
    const { h, phone, customerId } = await withCustomer();
    await signIn(h, phone);
    const scope = await h.scopeFor(phone);
    const now = h.clock.now();
    const tries: [
      string,
      (tx: Parameters<Parameters<typeof scope.run>[0]>[0]) => Promise<unknown>,
    ][] = [
      ["read signups", (tx) => tx.select().from(signups)],
      ["read signin_links", (tx) => tx.select().from(signinLinks)],
      ["read web_sessions", (tx) => tx.select().from(webSessions)],
      [
        "add a link",
        (tx) =>
          tx
            .insert(signinLinks)
            .values({ customerId, tokenHash: "h", expiresAt: now, createdAt: now }),
      ],
      [
        "add a session",
        (tx) =>
          tx.insert(webSessions).values({
            customerId,
            secretHash: "h",
            expiresAt: now,
            lastUsedAt: now,
            createdAt: now,
          }),
      ],
      ["revive a link", (tx) => tx.update(signinLinks).set({ usedAt: null })],
      ["stretch a session", (tx) => tx.update(webSessions).set({ expiresAt: now })],
      ["take a sign-up", (tx) => claimSignUp(tx, "ABCD-EFGH", now)],
      ["delete sessions", (tx) => tx.delete(webSessions)],
    ];
    for (const [what, attempt] of tries) {
      expect(await refusal(scope.run(attempt)), what).toContain("permission denied");
    }
    // Nor can a run change the switch: the run role has no right to write that column.
    expect(
      await refusal(scope.run((tx) => tx.update(customers).set({ improvementOffAt: now }))),
    ).toContain("permission denied");
  });

  it("does not put a name on her card or change anything else by signing in", async () => {
    const { h, phone, customerId } = await withCustomer();
    const card = () =>
      systemRun(h.tirwen.db, (tx) =>
        tx.select().from(customerCards).where(eq(customerCards.customerId, customerId)),
      );
    const before = JSON.stringify(await card());
    await signIn(h, phone);
    expect(JSON.stringify(await card())).toBe(before);
  });
});
