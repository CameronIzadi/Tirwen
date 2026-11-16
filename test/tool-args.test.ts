// What the real model sends for a tool argument it has nothing for, and what a run does
// when her text got no answer. The argument objects below are copied from the first run of
// the test conversations on the real models (2026-11-15), where every optional id came
// back as the all-zeros id. The scripted models in the other tests leave an optional
// argument out, which is why none of them ever met this.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CONTACT_CARD_LINE } from "../src/actions/outbox.js";
import {
  declareForStrictMode,
  flatShape,
  PLACEHOLDER_ID,
  readArguments,
} from "../src/agent/arguments.js";
import { OpenAIModel } from "../src/agent/models/openai.js";
import { call, type Script } from "../src/agent/models/scripted.js";
import { DONE_TEXT, NOTHING_SAID_TEXT } from "../src/agent/runner.js";
import { executeTool, type ToolContext, toolActs, toolsFor } from "../src/agent/tools.js";
import type { Database } from "../src/db/client.js";
import { actions, events, ownEntries, places, runs, type Trust, tasks } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import {
  byHerText,
  freshDatabase,
  type Harness,
  harness,
  newPhone,
  replyOnce,
  setCard,
  type Turn,
  toolOutputs,
} from "./helpers.js";

const ZERO = "00000000-0000-0000-0000-000000000000";
const TRUSTS: Trust[] = ["customer", "third_party", "system"];

/** Every tool any run is offered, once each. */
const ALL = [
  ...new Map(TRUSTS.flatMap((trust) => toolsFor(trust)).map((spec) => [spec.name, spec])).values(),
];

/** A tool with the kinds of run that may use it. Only the trust is read before the arguments are checked. */
const contextFor = (name: string) =>
  ({
    trust: TRUSTS.find((trust) => toolsFor(trust).some((spec) => spec.name === name)),
  }) as ToolContext;

function optionalsOf(parameters: Record<string, unknown>): [string, Record<string, unknown>][] {
  const shape = flatShape(parameters);
  if (!shape) {
    throw new Error("not a flat object");
  }
  return Object.entries(shape.properties).filter(([key]) => !shape.required.includes(key));
}

describe("how an optional argument is declared to the model", () => {
  it("requires every argument and lets an optional one be null, for every tool", () => {
    expect(ALL.length).toBeGreaterThan(15);
    for (const spec of ALL) {
      // One flat object of plain values. A tool with an object or a list inside its
      // arguments must first teach src/agent/arguments.ts to go deeper.
      const shape = flatShape(spec.parameters);
      expect(shape, spec.name).toBeDefined();
      const declared = declareForStrictMode(spec.parameters) as {
        properties: Record<string, { type?: unknown; enum?: unknown[] }>;
        required: string[];
        additionalProperties: unknown;
      };
      expect(declared.additionalProperties, spec.name).toBe(false);
      expect(declared.required, spec.name).toEqual(Object.keys(declared.properties));
      for (const [key, property] of Object.entries(declared.properties)) {
        const optional = !shape?.required.includes(key);
        const types = Array.isArray(property.type) ? property.type : [property.type];
        expect(types.includes("null"), `${spec.name}.${key}`).toBe(optional);
      }
    }
  });

  it("keeps the tool's own schema as it was", () => {
    const spec = ALL.find((tool) => tool.name === "find_open_times");
    const before = JSON.stringify(spec?.parameters);
    declareForStrictMode(spec?.parameters ?? {});
    expect(JSON.stringify(spec?.parameters)).toBe(before);
    expect(spec?.parameters.required).toEqual(["service", "from", "to"]);
  });

  it("lets null into a list of allowed values, and wraps what has no type of its own", () => {
    const declared = declareForStrictMode({
      type: "object",
      properties: {
        kind: { type: "string", enum: ["a", "b"] },
        either: { anyOf: [{ type: "string" }, { type: "number" }] },
        must: { type: "string" },
      },
      required: ["must"],
    }) as { properties: Record<string, unknown> };
    expect(declared.properties.kind).toEqual({ type: ["string", "null"], enum: ["a", "b", null] });
    expect(declared.properties.either).toEqual({
      anyOf: [{ anyOf: [{ type: "string" }, { type: "number" }] }, { type: "null" }],
    });
    expect(declared.properties.must).toEqual({ type: "string" });
  });

  it("sends a schema it cannot read as it is, and does not fail the request", () => {
    expect(declareForStrictMode({})).toEqual({});
    const nested = { type: "object", properties: { inner: { type: "object" } } };
    expect(declareForStrictMode(nested)).toBe(nested);
  });

  it("is what the OpenAI client sends, with no strict flag of its own", async () => {
    let body: { tools: Record<string, unknown>[] } | undefined;
    const model = new OpenAIModel({
      apiKey: "test-key",
      fetch: (async (_url: unknown, init?: RequestInit) => {
        body = JSON.parse(String(init?.body));
        return new Response(JSON.stringify({ status: "completed", output: [] }), { status: 200 });
      }) as typeof fetch,
    });
    await model.respond({
      model: "gpt-6.1-sol",
      system: "",
      messages: [],
      tools: toolsFor("customer"),
    });
    const sent = body?.tools.find((tool) => tool.name === "find_open_times");
    expect(sent).not.toHaveProperty("strict");
    const parameters = sent?.parameters as {
      required: string[];
      properties: Record<string, { type: unknown; description?: string }>;
    };
    expect(parameters.required).toEqual([
      "service",
      "from",
      "to",
      "business_id",
      "place_id",
      "moving_appointment_id",
    ]);
    expect(parameters.properties.service?.type).toBe("string");
    for (const id of ["business_id", "place_id", "moving_appointment_id"]) {
      expect(parameters.properties[id]?.type).toEqual(["string", "null"]);
      // Each optional id says when it is null, so the model is not left to guess.
      expect(parameters.properties[id]?.description).toMatch(/null/i);
    }
  });
});

describe("how an argument the model had nothing for is read", () => {
  const schema = {
    type: "object",
    properties: {
      id: { type: "string", format: "uuid" },
      other_id: { type: "string", format: "uuid" },
      note: { type: "string" },
      flag: { type: "boolean" },
      title: { type: "string" },
    },
    required: ["id", "title"],
  };
  const REAL = "139a7eb8-e30f-4e3d-903f-c0445a77241f";

  it("takes null, a blank and the all-zeros id as absent, for an optional argument only", () => {
    expect(PLACEHOLDER_ID).toBe(ZERO);
    expect(
      readArguments(schema, { id: REAL, title: "x", other_id: ZERO, note: "  ", flag: null }),
    ).toEqual({ ok: true, value: { id: REAL, title: "x" } });
    expect(readArguments(schema, { id: REAL, title: "x", other_id: null, note: "" })).toEqual({
      ok: true,
      value: { id: REAL, title: "x" },
    });
  });

  it("keeps everything else as the model gave it, and guesses at no other placeholder", () => {
    const given = { id: REAL, title: "x", other_id: REAL, note: "Not specified", flag: false };
    expect(readArguments(schema, given)).toEqual({ ok: true, value: given });
    // The zeros are a placeholder only where an id belongs.
    expect(readArguments(schema, { id: REAL, title: "x", note: ZERO })).toEqual({
      ok: true,
      value: { id: REAL, title: "x", note: ZERO },
    });
  });

  it("refuses a required id that is all zeros, in fixed words, and puts nothing in its place", () => {
    expect(readArguments(schema, { id: ZERO, title: "x" })).toEqual({
      ok: false,
      error:
        "id was the all-zeros placeholder, which is never a real id. Give an id from what you know or from a tool's answer, or do not use this tool.",
    });
  });

  it("leaves a required argument that is null or blank for the tool's schema to refuse", () => {
    const given = { id: null, title: "  " };
    expect(readArguments(schema, given)).toEqual({ ok: true, value: given });
  });

  it("never adds an argument that was left out", () => {
    expect(readArguments(schema, { title: "x" })).toEqual({ ok: true, value: { title: "x" } });
    expect(readArguments(schema, "not an object")).toEqual({ ok: true, value: "not an object" });
  });
});

describe("every tool's arguments go through that one step", () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  function sourceFiles(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) {
        return sourceFiles(path);
      }
      return path.endsWith(".ts") ? [path] : [];
    });
  }
  const files = sourceFiles(join(root, "src")).map((path) => ({
    name: relative(root, path).replaceAll("\\", "/"),
    text: readFileSync(path, "utf8"),
  }));

  it("applies a tool's schema in one place only, straight after the step", () => {
    // A second place that checked a tool's arguments could be reached past the step.
    const appliers = files
      .filter((file) => /\.args\.(safeParse|parse|safeParseAsync|parseAsync)\(/.test(file.text))
      .map((file) => file.name);
    expect(appliers).toEqual(["src/agent/tools.ts"]);
    const tools = files.find((file) => file.name === "src/agent/tools.ts")?.text ?? "";
    expect(tools.match(/\.args\.safeParse\(/g)).toHaveLength(1);
    expect(tools).toContain("def.args.safeParse(read.value)");
    expect(tools).toMatch(/const read = readArguments\(PARAMETERS\.get\(def\.name\)/);
    // And only that place runs a tool.
    const runners = files.filter((file) => /\bdef\.run\(/.test(file.text)).map((file) => file.name);
    expect(runners).toEqual(["src/agent/tools.ts"]);
  });

  it("reads null, a blank and the all-zeros id as absent for every optional argument of every tool", async () => {
    let checked = 0;
    for (const spec of ALL) {
      const ctx = contextFor(spec.name);
      for (const [key, property] of optionalsOf(spec.parameters)) {
        const nothings: unknown[] = [null];
        if (property.type === "string") {
          nothings.push("", "   ");
        }
        if (property.format === "uuid") {
          nothings.push(ZERO);
        }
        for (const nothing of nothings) {
          // Nothing else is given, so the tool's schema refuses the call for its missing
          // required arguments and no tool runs. What matters is that it does not complain
          // about this one: it never saw it.
          const output = await executeTool(ctx, spec.name, JSON.stringify({ [key]: nothing }));
          const label = `${spec.name}.${key} = ${JSON.stringify(nothing)}`;
          expect(String(output.error), label).toMatch(/^invalid arguments: /);
          expect(String(output.error), label).not.toContain(`at ${key}`);
          checked += 1;
        }
        // The check above can tell: a value of the wrong kind is complained about.
        const wrong = await executeTool(ctx, spec.name, JSON.stringify({ [key]: [1] }));
        expect(String(wrong.error), `${spec.name}.${key}`).toContain(`at ${key}`);
      }
    }
    expect(checked).toBeGreaterThan(40);
  });

  it("refuses the all-zeros id for every required id of every tool, before the tool runs", async () => {
    let checked = 0;
    for (const spec of ALL) {
      const shape = flatShape(spec.parameters);
      for (const key of shape?.required ?? []) {
        if (shape?.properties[key]?.format !== "uuid") {
          continue;
        }
        const output = await executeTool(
          contextFor(spec.name),
          spec.name,
          JSON.stringify({ [key]: ZERO }),
        );
        expect(output, `${spec.name}.${key}`).toEqual({
          ok: false,
          error: `${key} was the all-zeros placeholder, which is never a real id. Give an id from what you know or from a tool's answer, or do not use this tool.`,
        });
        checked += 1;
      }
    }
    // book_offer, cancel_booking, call_place, book_by_phone and the rest.
    expect(checked).toBeGreaterThan(6);
  });
});

let database: Database;
const others: Database[] = [];
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database?.close();
  for (const other of others) {
    await other.close();
  }
});
/** The directory of connected businesses is shared inside a database, so some tests take their own. */
async function ownDatabase(): Promise<Database> {
  const own = await freshDatabase();
  others.push(own);
  return own;
}

// The test clock starts on Friday 2026-11-13. The report's conversations ask for Saturday
// the 21st, so the stand-in salons are given their times on that day.
const SATURDAY_21 = new Date("2026-11-21T17:00:00Z");
const lastOutputs = (h: Harness) => toolOutputs(h.model.requests.at(-1) as never);

async function withSalons(h: Harness, lunaPhone?: string) {
  const calendar = h.tirwen.fakeBooking;
  if (!calendar) {
    throw new Error("this harness has no stand-in calendar");
  }
  await h.tirwen.directory.connect({
    platform: calendar.platform,
    externalRef: "luna-salon",
    name: "Luna Salon",
    ...(lunaPhone ? { phone: lunaPhone } : {}),
  });
  await h.tirwen.directory.connect({
    platform: calendar.platform,
    externalRef: "studio-nine",
    name: "Studio Nine",
  });
  calendar.seedDemoSalons(SATURDAY_21);
}

/** The model makes these calls one turn after another, whatever comes back, and then stops. */
const inTurn =
  (...steps: ((outputs: Record<string, unknown>[]) => ReturnType<typeof call>)[]): Turn =>
  (_request, outputs) => {
    const step = steps[outputs.length];
    return step ? [step(outputs)] : undefined;
  };

describe("the argument objects the real model sent, each now doing what was meant", () => {
  it("find_open_times with three all-zeros ids looks everywhere and shows her the times", async () => {
    const ASK = "hi its maya. can i get a haircut saturday afternoon";
    const h = harness(await ownDatabase(), {
      script: byHerText({
        [ASK]: inTurn(() =>
          call("find_open_times", {
            service: "haircut",
            from: "2026-11-21T12:00:00-05:00",
            to: "2026-11-21T18:00:00-05:00",
            business_id: "00000000-0000-0000-0000-000000000000",
            place_id: "00000000-0000-0000-0000-000000000000",
            moving_appointment_id: "00000000-0000-0000-0000-000000000000",
          }),
        ),
      }),
    });
    await withSalons(h);
    const phone = newPhone();
    await h.text(phone, ASK);

    expect(lastOutputs(h)[0]).toMatchObject({ ok: true, status: "shown" });
    expect(lastOutputs(h)[0]?.offers).toHaveLength(2);
    const [list] = h.messaging.bodies(phone);
    expect(list).toContain("Luna Salon: Sat, Nov 21 at 2:30 PM with Priya. Haircut, $65.");
    expect(list).toContain("Studio Nine: Sat, Nov 21 at 1:00 PM with Jo. Haircut, $70.");
    // An ordinary list, not one for moving a booking.
    expect(JSON.stringify(lastOutputs(h)[0])).not.toContain("move her booking");
  });

  it("find_open_times with a real business_id and two all-zeros ids looks at that business, and the call that follows is placed", async () => {
    const ASK =
      "can you call glow bar and book me a gel mani thursday after 6? their number is 201-555-0188";
    const h = harness(database, {
      script: byHerText({
        [ASK]: inTurn(
          () =>
            call("add_business", {
              name: "Glow Bar",
              kind: "salon",
              phone: "+12015550188",
              notes: "Customer requested a gel manicure on Thursday after 6 pm.",
            }),
          (outputs) =>
            call("find_open_times", {
              service: "gel manicure",
              from: "2026-11-19T18:00:00-05:00",
              to: "2026-11-20T00:00:00-05:00",
              business_id: outputs[0]?.business_id,
              place_id: "00000000-0000-0000-0000-000000000000",
              moving_appointment_id: "00000000-0000-0000-0000-000000000000",
            }),
          (outputs) =>
            call("book_by_phone", {
              business_id: outputs[0]?.business_id,
              service: "gel manicure",
              when: "Thursday, November 19, 2026, after 6 pm America/New_York",
              notes: "Book a gel manicure after 6 pm as requested by the customer.",
              share_health_details: false,
            }),
        ),
      }),
    });
    const phone = newPhone();
    await h.text(phone, ASK);

    const [added, looked, phoned] = lastOutputs(h);
    expect(added).toMatchObject({ ok: true, named_by_her: true, has_phone_number: true });
    // The answer is about the business she named, not about moving a booking.
    expect(looked).toEqual({
      ok: false,
      error:
        "that business does not take bookings from Tirwen directly. If she gave its number, book_by_phone can call it.",
    });
    expect(phoned).toMatchObject({ ok: true, status: "calling" });
    expect(h.voice.calls).toHaveLength(1);
    expect(h.voice.calls[0]?.brief.toNumber).toBe("+12015550188");
    // "false" was given for sharing health details, and none are among the call's facts.
    expect(JSON.stringify(h.voice.calls[0]?.brief.facts)).not.toMatch(/birth|insur/i);
  });

  it("find_open_times with a real place_id and two all-zeros ids looks at that place, and says which tool is next when it only takes a call", async () => {
    const FIND = "find me a nail place in hoboken, i want a gel mani friday after 5";
    const LUNA = "+12015550100";
    const picked: { id?: string } = {};
    const lookThere: Turn = inTurn(() =>
      call("find_open_times", {
        service: "haircut",
        from: "2026-11-21T12:00:00-05:00",
        to: "2026-11-21T23:59:59-05:00",
        business_id: "00000000-0000-0000-0000-000000000000",
        place_id: picked.id,
        moving_appointment_id: "00000000-0000-0000-0000-000000000000",
      }),
    );
    const h = harness(await ownDatabase(), {
      script: byHerText({
        [FIND]: inTurn(() =>
          call("find_places", { what: "nail salon offering gel manicures", near: "Hoboken" }),
        ),
        "1": lookThere,
        "2": lookThere,
      }),
    });
    await withSalons(h, LUNA);
    h.tirwen.fakePlaces?.seedDemoPlaces();
    const phone = newPhone();
    await h.text(phone, FIND);
    const scope = await h.scopeFor(phone);
    const rows = await scope.run((tx) => tx.select().from(places).orderBy(places.optionNumber));
    expect(rows[0]?.connectedBusinessId).not.toBeNull();
    expect(rows[1]?.connectedBusinessId).toBeNull();
    // The answer names the next tool for each place, so the model does not have to guess.
    const told = lastOutputs(h)[0]?.places as Record<string, unknown>[];
    expect(told.map((place) => place.next)).toEqual([
      "find_open_times with this place_id",
      "call_place with this place_id",
      "call_place with this place_id",
      "call_place with this place_id",
    ]);
    expect(String(lastOutputs(h)[0]?.note)).toContain("do what 'next' says");

    // A place that books directly: its times, and no other business's.
    h.clock.advanceMinutes(1);
    picked.id = rows[0]?.id;
    await h.text(phone, "1");
    expect(lastOutputs(h)[0]).toMatchObject({ ok: true, status: "shown" });
    const times = h.messaging.bodies(phone).at(-1) ?? "";
    expect(times).toContain("Luna Salon: Sat, Nov 21 at 2:30 PM with Priya.");
    expect(times).not.toContain("Studio Nine");

    // A place that only takes a call, which is what the real model asked about.
    h.clock.advanceMinutes(1);
    picked.id = rows[1]?.id;
    await h.text(phone, "2");
    expect(lastOutputs(h)[0]).toEqual({
      ok: false,
      error:
        "that place does not take bookings from Tirwen directly. Use call_place with its place_id to phone it.",
    });
  });

  it("add_own_entry with an all-zeros call_id puts her own entry on her list", async () => {
    const TELL = "dinner w jen thursday 7pm at lilia, add it";
    const h = harness(database, {
      script: byHerText({
        [TELL]: inTurn(() =>
          call("add_own_entry", {
            title: "Dinner with Jen",
            starts_at: "2026-11-19T19:00:00-05:00",
            place: "Lilia",
            call_id: "00000000-0000-0000-0000-000000000000",
          }),
        ),
      }),
    });
    const phone = newPhone();
    await h.text(phone, TELL);

    expect(lastOutputs(h)[0]).toMatchObject({ ok: true, status: "on_her_list" });
    expect(h.messaging.bodies(phone)).toEqual([
      "On your list: Dinner with Jen at Lilia, Thu, Nov 19 at 7:00 PM. Tell me if any of that is wrong.",
    ]);
    const scope = await h.scopeFor(phone);
    const [entry] = await scope.run((tx) => tx.select().from(ownEntries));
    expect(entry).toMatchObject({ title: "Dinner with Jen", status: "confirmed", callId: null });
    expect(h.voice.attempts).toBe(0);
  });

  it("takes null the same way, which is what the model is now asked to send", async () => {
    const TELL = "i have a concert friday at 8";
    const h = harness(database, {
      script: byHerText({
        [TELL]: inTurn(() =>
          call("add_own_entry", {
            title: "Concert",
            starts_at: "2026-11-20T20:00:00-05:00",
            place: null,
            call_id: null,
          }),
        ),
      }),
    });
    const phone = newPhone();
    await h.text(phone, TELL);
    expect(h.messaging.bodies(phone)).toEqual([
      "On your list: Concert, Fri, Nov 20 at 8:00 PM. Tell me if any of that is wrong.",
    ]);
  });

  it("refuses book_offer with an all-zeros offer_id and books nothing", async () => {
    const h = harness(database, {
      script: byHerText({ "2": inTurn(() => call("book_offer", { offer_id: ZERO })) }),
    });
    const phone = newPhone();
    await h.text(phone, "2");
    expect(String(lastOutputs(h)[0]?.error)).toContain("offer_id was the all-zeros placeholder");
    const scope = await h.scopeFor(phone);
    const made = await scope.run((tx) =>
      tx.select().from(actions).where(eq(actions.kind, "booking.make")),
    );
    expect(made).toEqual([]);
  });
});

describe("a run her own text started never ends with nothing said to her", () => {
  const silent = (database: Database, script: Parameters<typeof harness>[1]) =>
    harness(database, { ...script, nothingSaidLine: true });

  it("sends the fixed line when a tool failed and the model stopped, as in the report's conversation 10", async () => {
    const TELL = "dinner w jen thursday 7pm at lilia, add it";
    const h = silent(database, {
      script: byHerText({
        [TELL]: inTurn(() =>
          call("add_own_entry", {
            title: "Dinner with Jen",
            starts_at: "2026-11-19T19:00:00-05:00",
            place: "Lilia",
            call_id: "00000000-0000-0000-0000-000000000000",
          }),
        ),
      }),
    });
    // The Thursday has gone by, so the tool refuses for a reason of its own.
    h.clock.advanceMinutes(8 * 24 * 60);
    const phone = newPhone();
    await h.text(phone, TELL);

    expect(lastOutputs(h)[0]).toMatchObject({ ok: false });
    expect(h.messaging.bodies(phone)).toEqual([NOTHING_SAID_TEXT]);
    expect(NOTHING_SAID_TEXT).toBe(
      "Sorry, I could not do that. Could you say it again another way?",
    );
    const scope = await h.scopeFor(phone);
    // Recorded before it was sent, as a notice, like the other texts code writes.
    const [text] = await scope.run((tx) =>
      tx.select().from(actions).where(eq(actions.kind, "message.send")),
    );
    expect(text).toMatchObject({ status: "sent" });
    expect(text?.payload).toMatchObject({ body: NOTHING_SAID_TEXT, notice: true });
    const [run] = await scope.run((tx) => tx.select().from(runs));
    expect(run?.outcome).toContain("nothing was said to her, so a fixed line was sent");
    expect(text?.runId).toBe(run?.id);
  });

  it("sends it when the model does nothing at all", async () => {
    const h = silent(database, { script: [] });
    const phone = newPhone();
    await h.text(phone, "hello?");
    expect(h.messaging.bodies(phone)).toEqual([NOTHING_SAID_TEXT]);
  });

  it("says it is done, and not that it could not, when every tool the run called worked", async () => {
    const TELL = "hi its maya";
    const h = silent(database, {
      script: byHerText({
        [TELL]: inTurn(() => call("update_card", { field: "name", value: "Maya" })),
      }),
    });
    const phone = newPhone();
    await h.text(phone, TELL);
    expect(lastOutputs(h)).toEqual([{ ok: true }]);
    expect(DONE_TEXT).toBe("Got it, that is done.");
    expect(h.messaging.bodies(phone)).toEqual([DONE_TEXT]);
    const scope = await h.scopeFor(phone);
    const [text] = await scope.run((tx) =>
      tx.select().from(actions).where(eq(actions.kind, "message.send")),
    );
    expect(text?.payload).toMatchObject({ body: DONE_TEXT, notice: true });
  });

  it("says it could not when one tool worked and another failed", async () => {
    const TELL = "im maya, and i had dinner w jen last thursday at 7, add it";
    const h = silent(database, {
      script: byHerText({
        [TELL]: inTurn(
          () => call("update_card", { field: "name", value: "Maya" }),
          () =>
            call("add_own_entry", {
              title: "Dinner with Jen",
              // Before the test clock's start, so the tool refuses it.
              starts_at: "2026-11-05T19:00:00-05:00",
              place: null,
              call_id: null,
            }),
        ),
      }),
    });
    const phone = newPhone();
    await h.text(phone, TELL);
    expect(lastOutputs(h).map((output) => output.ok)).toEqual([true, false]);
    expect(h.messaging.bodies(phone)).toEqual([NOTHING_SAID_TEXT]);
  });

  it("does not share the contact card in a run that needed a fixed line, and shares it on her next text", async () => {
    const CHAT = "3f2b8c1e-5d47-4a9b-8e6f-1c2d3e4f5a6b";
    const TELL = "hi its maya";
    const h = harness(database, {
      nothingSaidLine: true,
      contactCard: true,
      script: byHerText(
        { [TELL]: inTurn(() => call("update_card", { field: "name", value: "Maya" })) },
        inTurn(() => call("reply_to_customer", { text: "Hi Maya!", finished: true })),
      ),
    });
    const phone = newPhone();
    await h.text(phone, TELL, { chatId: CHAT });
    // One text, and no card: a card and its line on top of this would be two texts from
    // code about nothing she asked.
    expect(h.messaging.bodies(phone)).toEqual([DONE_TEXT]);
    expect(h.messaging.cardAttempts).toBe(0);
    const scope = await h.scopeFor(phone);
    const shares = () =>
      scope.run((tx) => tx.select().from(actions).where(eq(actions.kind, "contact.share")));
    // Nothing is on record for it, so it is still owed.
    expect(await shares()).toEqual([]);
    await h.tirwen.housekeeping();
    expect(h.messaging.cardAttempts).toBe(0);

    await h.text(phone, "thanks", { chatId: CHAT });
    expect(h.messaging.cardsShared).toEqual([CHAT]);
    expect(h.messaging.bodies(phone)).toEqual([DONE_TEXT, "Hi Maya!", CONTACT_CARD_LINE]);
    expect(await shares()).toHaveLength(1);
  });

  it("sends nothing more when the model answered, with the tool or in plain text", async () => {
    const h = silent(database, { script: replyOnce("Which salon?") });
    const phone = newPhone();
    await h.text(phone, "book my nails");
    expect(h.messaging.bodies(phone)).toEqual(["Which salon?"]);

    const plain = silent(database, { script: [{ toolCalls: [], text: "Sure, one moment." }] });
    const other = newPhone();
    await plain.text(other, "hello");
    expect(plain.messaging.bodies(other)).toEqual(["Sure, one moment."]);
  });

  it("sends nothing more when code wrote the text", async () => {
    const h = silent(database, {
      script: byHerText({
        "what do i have coming up": inTurn(() => call("her_bookings", { send_to_her: true })),
      }),
    });
    const phone = newPhone();
    await h.text(phone, "what do i have coming up");
    expect(h.messaging.bodies(phone)).toEqual(["You have nothing coming up that I know of."]);
  });

  it("stays quiet when a text may have reached her, and when one failed", async () => {
    for (const mode of ["unknown", "refuse"] as const) {
      const h = silent(database, { script: replyOnce("Got it.") });
      h.messaging.mode = mode;
      const phone = newPhone();
      await h.text(phone, "hello");
      // The one try was the model's reply. No second text went into a provider in trouble.
      expect(h.messaging.attempts, mode).toBe(1);
      const scope = await h.scopeFor(phone);
      const texts = await scope.run((tx) =>
        tx.select().from(actions).where(eq(actions.kind, "message.send")),
      );
      expect(
        texts.map((text) => text.payload.body),
        mode,
      ).toEqual(["Got it."]);
    }
  });

  it("does not send it twice when the event is run again", async () => {
    const h = silent(database, { script: [] });
    const phone = newPhone();
    const result = await h.text(phone, "hello?");
    if (result.status !== "accepted") {
      throw new Error("expected the text to be accepted");
    }
    await systemRun(h.tirwen.db, (tx) =>
      tx.update(events).set({ status: "received" }).where(eq(events.id, result.eventId)),
    );
    await h.tirwen.runner.processEvent(result.eventId);
    expect(h.messaging.bodies(phone)).toEqual([NOTHING_SAID_TEXT]);
  });

  it("is not sent by a run that was replaced", async () => {
    let release: () => void = () => {};
    const hang = new Promise<void>((resolve) => {
      release = resolve;
    });
    let firstRun = true;
    const h = silent(database, {
      queueMode: "manual",
      script: async (request) => {
        if (toolOutputs(request).length > 0) {
          return { toolCalls: [] };
        }
        if (firstRun) {
          firstRun = false;
          await hang;
          // The replaced run comes back with nothing to say at all.
          return { toolCalls: [] };
        }
        return { toolCalls: [call("create_task", { title: "Buy shampoo", due_at: null })] };
      },
    });
    const phone = newPhone();
    const result = await h.text(phone, "remind me to buy shampoo");
    if (result.status !== "accepted") {
      throw new Error("expected the text to be accepted");
    }
    h.tirwen.inlineQueue?.pending.splice(0);
    const stuck = h.tirwen.runner.processEvent(result.eventId);
    while (h.model.requests.length === 0) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    h.clock.advanceMinutes(11);
    const second = await h.tirwen.runner.processEvent(result.eventId);
    expect(second.status).toBe("done");
    // The run that took over kept the task and said nothing, so it sent a line. One line.
    expect(h.messaging.bodies(phone)).toEqual([DONE_TEXT]);

    release();
    expect((await stuck).status).toBe("skipped");
    expect(h.messaging.bodies(phone)).toEqual([DONE_TEXT]);
    const scope = await h.scopeFor(phone);
    expect(await scope.run((tx) => tx.select().from(tasks))).toHaveLength(1);
  });

  it("is not sent for a run that a call report started", async () => {
    const ASK = "Book a gel mani at Halo Nails this week. Their number is +1 555 010 0199";
    const h = silent(database, {
      script: byHerText({
        [ASK]: inTurn(
          () => call("add_business", { name: "Halo Nails", kind: "salon", phone: "+15550100199" }),
          (outputs) =>
            call("book_by_phone", {
              business_id: outputs[0]?.business_id,
              service: "gel manicure",
              when: "this week, after 5 pm",
              notes: null,
              share_health_details: false,
            }),
          () => call("reply_to_customer", { text: "Calling them now.", finished: true }),
        ),
      }),
    });
    const phone = newPhone();
    await h.text(phone, ASK);
    await setCard(await h.scopeFor(phone), { name: "Maya" });
    expect(h.messaging.bodies(phone)).toEqual(["Calling them now."]);
    const callId = h.voice.calls.at(-1)?.brief.callId;
    expect(callId).toBeDefined();

    // The report's run is the model's too, and here it says nothing.
    const report = await h.tirwen.router.ingestExternal({
      type: "call.ended",
      source: "test",
      externalId: `ended-${callId}`,
      callId: callId ?? "",
      outcome: { result: "no_answer", summary: "Nobody picked up." },
    });
    expect(report.status).toBe("accepted");
    expect(h.messaging.bodies(phone)).toEqual(["Calling them now."]);
  });
});

describe("reading arguments and moving between two models", () => {
  const TERRA = "gpt-6.1-terra";
  const SOL = "gpt-6.1-sol";
  const TWO_MODELS = { MODEL_TALK: TERRA, MODEL_ACT: SOL };
  const DINNER = {
    title: "Dinner with Jen",
    starts_at: "2026-11-19T19:00:00-05:00",
    place: "Lilia",
    call_id: ZERO,
  };
  /** The first model's answer, and then whatever the acting model does with the step. */
  const firstThen =
    (
      first: ReturnType<typeof call>[],
      acting: (outputs: Record<string, unknown>[]) => ReturnType<typeof call>[],
    ): Script =>
    (request) => {
      const outputs = toolOutputs(request);
      if (request.model === SOL) {
        return { toolCalls: acting(outputs) };
      }
      return { toolCalls: outputs.length === 0 ? first : [] };
    };

  it("decides whether a tool acts from its declaration alone, whatever the arguments hold", async () => {
    expect(toolActs("book_offer")).toBe(true);
    expect(toolActs("add_own_entry")).toBe(false);
    // An offer_id the shared step would refuse. The answer is set aside all the same:
    // nothing of the arguments is read to decide it.
    const acts = harness(database, {
      settings: TWO_MODELS,
      script: firstThen([call("book_offer", { offer_id: ZERO })], (outputs) =>
        outputs.length === 0
          ? [call("reply_to_customer", { text: "Which time?", finished: false })]
          : [],
      ),
    });
    await acts.text(newPhone(), "2");
    expect(acts.model.requests.map((request) => request.model)).toEqual([TERRA, SOL, SOL]);
    // Nothing that is not valid JSON is read either.
    const broken = harness(database, {
      settings: TWO_MODELS,
      script: firstThen(
        [{ id: "call_1", name: "book_offer", arguments: "{not json" }],
        (outputs) =>
          outputs.length === 0
            ? [call("reply_to_customer", { text: "Which time?", finished: false })]
            : [],
      ),
    });
    await broken.text(newPhone(), "2");
    expect(broken.model.requests.map((request) => request.model)).toEqual([TERRA, SOL, SOL]);

    // A tool that does not act stays with the first model, and its all-zeros id is read
    // as absent there as anywhere.
    const stays = harness(database, {
      settings: TWO_MODELS,
      script: firstThen([call("add_own_entry", DINNER)], () => []),
    });
    const phone = newPhone();
    await stays.text(phone, "dinner w jen thursday 7pm at lilia, add it");
    expect(stays.model.requests.map((request) => request.model)).toEqual([TERRA, TERRA]);
    expect(stays.messaging.bodies(phone)).toEqual([
      "On your list: Dinner with Jen at Lilia, Thu, Nov 19 at 7:00 PM. Tell me if any of that is wrong.",
    ]);
  });

  it("neither reads nor carries out the calls of an answer that was set aside", async () => {
    const h = harness(database, {
      settings: TWO_MODELS,
      // Set aside: an entry that would be stored if it were read, beside a call that acts
      // and that the shared step would answer with a refusal.
      script: firstThen(
        [call("add_own_entry", DINNER), call("book_offer", { offer_id: ZERO })],
        (outputs) =>
          outputs.length === 0 ? [call("reply_to_customer", { text: "Hi.", finished: false })] : [],
      ),
    });
    const phone = newPhone();
    await h.text(phone, "2");
    expect(h.model.requests.map((request) => request.model)).toEqual([TERRA, SOL, SOL]);
    expect(h.messaging.bodies(phone)).toEqual(["Hi."]);
    const scope = await h.scopeFor(phone);
    expect(await scope.run((tx) => tx.select().from(ownEntries))).toEqual([]);
    // The only tool result any model was shown is the reply's. A set-aside call that had
    // been read would have left the step's refusal, or an entry, behind it.
    const shown = h.model.requests.flatMap((request) => toolOutputs(request));
    expect(JSON.stringify(shown)).not.toContain("all-zeros placeholder");
    expect(shown.every((output) => output.status === "sent")).toBe(true);
    const [run] = await scope.run((tx) => tx.select().from(runs));
    expect(run?.outcome).toBe("reply_to_customer");
  });

  it("sends the fixed line once when a run moved to the acting model and then said nothing", async () => {
    const h = harness(database, {
      settings: TWO_MODELS,
      nothingSaidLine: true,
      // The answer that is set aside also asks for a tool that would have worked. It was
      // never called, so the run called no tool and is not told "done".
      script: firstThen(
        [
          call("update_card", { field: "name", value: "Maya" }),
          call("book_offer", { offer_id: ZERO }),
        ],
        () => [],
      ),
    });
    const phone = newPhone();
    await h.text(phone, "2");
    expect(h.model.requests.map((request) => request.model)).toEqual([TERRA, SOL]);
    expect(h.messaging.bodies(phone)).toEqual([NOTHING_SAID_TEXT]);
  });

  it("sends no fixed line when the first answer was set aside and the second replied", async () => {
    const h = harness(database, {
      settings: TWO_MODELS,
      nothingSaidLine: true,
      script: firstThen(
        // The set-aside answer had a reply of its own, which is not sent and does not count.
        [
          call("reply_to_customer", { text: "TERRA says booked.", finished: true }),
          call("book_offer", { offer_id: ZERO }),
        ],
        (outputs) =>
          outputs.length === 0
            ? [call("reply_to_customer", { text: "Which time?", finished: true })]
            : [],
      ),
    });
    const phone = newPhone();
    await h.text(phone, "2");
    expect(h.messaging.bodies(phone)).toEqual(["Which time?"]);
  });

  it("declares the tools the same way whichever model is asked", async () => {
    const bodies: { model: string; tools: Record<string, unknown>[] }[] = [];
    const model = new OpenAIModel({
      apiKey: "test-key",
      fetch: (async (_url: unknown, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({ status: "completed", output: [] }), { status: 200 });
      }) as typeof fetch,
    });
    for (const name of [TERRA, SOL]) {
      await model.respond({ model: name, system: "", messages: [], tools: toolsFor("customer") });
    }
    expect(bodies.map((body) => body.model)).toEqual([TERRA, SOL]);
    expect(bodies[0]?.tools).toEqual(bodies[1]?.tools);
    for (const body of bodies) {
      const sent = body.tools.find((tool) => tool.name === "add_own_entry")?.parameters as {
        required: string[];
        properties: Record<string, { type: unknown }>;
      };
      expect(sent.required).toEqual(["title", "starts_at", "place", "call_id"]);
      expect(sent.properties.call_id?.type).toEqual(["string", "null"]);
    }
    // And the runner hands both models the same tools to declare.
    const h = harness(database, {
      settings: TWO_MODELS,
      script: firstThen([call("book_offer", { offer_id: ZERO })], () => []),
    });
    await h.text(newPhone(), "2");
    expect(h.model.requests[1]?.tools).toEqual(h.model.requests[0]?.tools);
  });
});

describe("what the model is told it cannot do yet", () => {
  it("says so in the rules every run is given, and tells it when to ask where she is", async () => {
    const h = harness(database, { script: replyOnce("Hi.") });
    await h.text(newPhone(), "hey");
    const rules = h.model.requests[0]?.system ?? "";
    // A product search exists on a stand-in catalogue. Buying and tracking do not.
    expect(rules).toContain("You can look for things to buy and show them with pictures.");
    expect(rules).toContain(
      "You cannot buy anything, or track a price or an order: say so plainly when she asks.",
    );
    expect(rules).not.toContain("You cannot search for products");
    expect(rules).toContain("You do not book medical or dental appointments in this version.");
    expect(rules).toContain("use find_open_times straight away: it needs no area");
    expect(rules).toContain("Ask where she is only for find_places");
    expect(rules).toContain("tell her in a line what did not work. Do not go quiet.");
    expect(rules).toContain("Give null for a tool argument you have nothing for.");
  });
});

describe("ids inside a list", () => {
  const REAL = "139a7eb8-e30f-4e3d-903f-c0445a77241f";
  const OTHER = "5b0f3c1e-8d7a-4a51-9c11-2f6f0a1d9e77";
  const refused = (key: string) => ({
    ok: false,
    error: `${key} was the all-zeros placeholder, which is never a real id. Give an id from what you know or from a tool's answer, or do not use this tool.`,
  });
  const entry = (uses: unknown[]) => ({ label: "Monday", description: "A red coat.", uses });

  it("reads the three tools that take a list, so the shared step covers them", () => {
    const names = ALL.filter((spec) =>
      Object.values(flatShape(spec.parameters)?.properties ?? {}).some(
        (property) => property.type === "array",
      ),
    ).map((spec) => spec.name);
    expect(names.sort()).toEqual(["look_at_pictures", "make_pictures", "show_products"]);
    // And the four tools of pictures and products are among the tools every check above walks.
    for (const name of [
      "find_products",
      "show_products",
      "make_pictures",
      "delete_my_pictures",
      "look_at_pictures",
    ]) {
      expect(ALL.map((spec) => spec.name)).toContain(name);
    }
  });

  it("refuses the all-zeros id among the product ids of show_products, before the tool runs", async () => {
    // The context has no scope: a lookup of any id would throw, and the answer would be
    // "the tool failed" instead of these words.
    const ctx = contextFor("show_products");
    for (const ids of [[ZERO], [REAL, ZERO], [ZERO, ZERO], [REAL, ` ${ZERO} `]]) {
      expect(
        await executeTool(ctx, "show_products", JSON.stringify({ product_ids: ids })),
        JSON.stringify(ids),
      ).toEqual(refused("product_ids"));
    }
  });

  it("refuses the all-zeros id among the photos of any picture of make_pictures, before the tool runs", async () => {
    const ctx = { ...contextFor("make_pictures"), toolErrors: [] as string[] } as ToolContext;
    for (const pictures of [
      [entry([ZERO])],
      [entry([REAL, ZERO])],
      [entry([REAL]), entry([OTHER, ZERO])],
    ]) {
      expect(
        await executeTool(ctx, "make_pictures", JSON.stringify({ pictures })),
        JSON.stringify(pictures),
      ).toEqual(refused("uses"));
    }
    expect(ctx.toolErrors).toEqual([]);
  });

  it("leaves real ids in a list as they were given, in order", () => {
    const spec = ALL.find((tool) => tool.name === "make_pictures");
    const given = { pictures: [entry([REAL, OTHER]), entry([OTHER])] };
    expect(readArguments(spec?.parameters ?? {}, given)).toEqual({ ok: true, value: given });
    const products = ALL.find((tool) => tool.name === "show_products");
    expect(readArguments(products?.parameters ?? {}, { product_ids: [REAL, OTHER] })).toEqual({
      ok: true,
      value: { product_ids: [REAL, OTHER] },
    });
    // Something that is not a list is left for the tool's schema to refuse.
    expect(readArguments(products?.parameters ?? {}, { product_ids: ZERO })).toEqual({
      ok: true,
      value: { product_ids: ZERO },
    });
  });

  it("reads an object in a list by the same rules as the arguments themselves", () => {
    const schema = {
      type: "object",
      properties: {
        rows: {
          type: "array",
          items: {
            type: "object",
            properties: {
              id: { type: "string", format: "uuid" },
              other_id: { type: "string", format: "uuid" },
              note: { type: "string" },
            },
            required: ["id"],
          },
        },
        ids: { type: "array", items: { type: "string", format: "uuid" } },
      },
      required: ["rows"],
    };
    expect(
      readArguments(schema, { rows: [{ id: REAL, other_id: ZERO, note: " " }], ids: null }),
    ).toEqual({ ok: true, value: { rows: [{ id: REAL }] } });
    expect(readArguments(schema, { rows: [{ id: REAL }, { id: ZERO }] })).toEqual(refused("id"));
    // An optional list is absent when null, and an id in it is still never the placeholder.
    expect(readArguments(schema, { rows: [], ids: [ZERO] })).toEqual(refused("ids"));
    const declared = declareForStrictMode(schema) as {
      properties: {
        rows: {
          type: unknown;
          items: {
            required: string[];
            additionalProperties: unknown;
            properties: Record<string, { type: unknown }>;
          };
        };
        ids: { type: unknown };
      };
    };
    expect(declared.properties.rows.type).toBe("array");
    expect(declared.properties.ids.type).toEqual(["array", "null"]);
    expect(declared.properties.rows.items.required).toEqual(["id", "other_id", "note"]);
    expect(declared.properties.rows.items.additionalProperties).toBe(false);
    expect(declared.properties.rows.items.properties.id?.type).toBe("string");
    expect(declared.properties.rows.items.properties.other_id?.type).toEqual(["string", "null"]);
  });

  it("declares every part of make_pictures as required, with nothing else allowed", () => {
    const spec = ALL.find((tool) => tool.name === "make_pictures");
    const declared = declareForStrictMode(spec?.parameters ?? {}) as {
      required: string[];
      properties: {
        pictures: { type: unknown; items: { required: string[]; additionalProperties: unknown } };
      };
    };
    expect(declared.required).toEqual(["pictures"]);
    expect(declared.properties.pictures.type).toBe("array");
    expect(declared.properties.pictures.items.required).toEqual(["label", "description", "uses"]);
    expect(declared.properties.pictures.items.additionalProperties).toBe(false);
  });

  it("still sends a list of lists, or an object straight inside the arguments, as it is", () => {
    const lists = {
      type: "object",
      properties: { grid: { type: "array", items: { type: "array", items: { type: "string" } } } },
    };
    expect(flatShape(lists)).toBeUndefined();
    expect(declareForStrictMode(lists)).toBe(lists);
    const given = { grid: [[ZERO]] };
    expect(readArguments(lists, given)).toEqual({ ok: true, value: given });
  });
});
