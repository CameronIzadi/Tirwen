// Pictures beside the model tiers and the line for a run that said nothing
// (docs/pictures.md; AGENTS.md, "A tool that acts" and "Never silence"): which of the
// picture and product tools act, what an answer that was set aside may not do, that her
// pictures go to whichever model is asked, and what a run that only showed, deleted or
// asked for pictures is not told on top. Nothing here reaches the network or a paid API.

import { asc, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelRequest } from "../src/agent/model.js";
import { call, type Script } from "../src/agent/models/scripted.js";
import { DONE_TEXT, NOTHING_SAID_TEXT } from "../src/agent/runner.js";
import {
  executeTool,
  mustBeActing,
  type ToolContext,
  toolActs,
  toolMarks,
} from "../src/agent/tools.js";
import type { Database } from "../src/db/client.js";
import { setImprovementUse } from "../src/db/queries.js";
import { pictureMakes, pictures, runSteps, runs } from "../src/db/schema.js";
import type { Scope } from "../src/db/scope.js";
import { systemRun } from "../src/db/scope.js";
import type { FakeImageMaker } from "../src/pictures/maker-fake.js";
import { type PictureToolKit, picturesDeletedText, pictureTools } from "../src/pictures/tools.js";
import {
  freshDatabase,
  type Harness,
  harness,
  newPhone,
  startedBy,
  type Turn,
  toolOutputs,
} from "./helpers.js";
import { accepted, actionsOfKind } from "./her-bookings-helpers.js";
import { base64Pieces, jpeg, noisyJpeg, textWithPictures } from "./pictures-helpers.js";

const TERRA = "gpt-6.1-terra";
const SOL = "gpt-6.1-sol";
const TWO_MODELS = { MODEL_TALK: TERRA, MODEL_ACT: SOL };

const DRESS = "Dress me for the week";
const DELETE = "Delete my photos";
const COATS = "Find me a wool coat";
const NAME = "Call me Maya";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(() => {
      throw new Error("a test reached the real fetch");
    }),
  );
  for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation(() => {});
  }
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
afterAll(async () => {
  await database.close();
});

interface Started {
  h: Harness;
  phone: string;
  scope: Scope;
  maker: FakeImageMaker;
  /** Her own photo, and then one photo of clothes. */
  her: string;
  clothes: string;
  /** What the model does on each text, by its first line. Tests set these. */
  turns: Record<string, Turn>;
}

/** The first line of the text that started a run: a text with photos has lines after it. */
const said = (request: ModelRequest) => startedBy(request).split("\n")[0] ?? "";

/**
 * A customer who has had a reply from Tirwen and has sent two photos: one of clothes and
 * one of herself. The scripted model does what `turns` says for a text, and otherwise
 * answers in words.
 */
async function start(
  options: { two?: boolean; nothingSaidLine?: boolean; manual?: boolean } = {},
): Promise<Started> {
  const turns: Record<string, Turn> = {};
  const script: Script = (request) => {
    const outputs = toolOutputs(request);
    const turn = turns[said(request)];
    if (turn) {
      return { toolCalls: turn(request, outputs) ?? [] };
    }
    return {
      toolCalls:
        outputs.length === 0 ? [call("reply_to_customer", { text: "Hello.", finished: true })] : [],
    };
  };
  const h = harness(database, {
    script,
    ...(options.two ? { settings: TWO_MODELS } : {}),
    ...(options.nothingSaidLine ? { nothingSaidLine: true } : {}),
    ...(options.manual ? { pictureWorkMode: "manual" as const } : {}),
  });
  const maker = h.tirwen.fakeImageMaker;
  if (!maker) {
    throw new Error("these tests expect the stand-in image maker");
  }
  const phone = newPhone();
  await h.text(phone, "Hi");
  const sent = await textWithPictures(h, phone, {
    body: "My coat, and me",
    pictures: [await jpeg(64, 48), await noisyJpeg()],
  });
  const [clothes, her] = sent.ids;
  if (!clothes || !her) {
    throw new Error("the two pictures were not taken");
  }
  return { h, phone, scope: await h.scopeFor(phone), maker, her, clothes, turns };
}

const twoDays = (s: Started) => [
  { label: "Monday", description: "The coat, in a bright hallway.", uses: [s.her, s.clothes] },
  { label: "Tuesday", description: "The coat, on a street.", uses: [s.her, s.clothes] },
];

/** What the first model asks for, and then what the acting model does with the step. */
const firstThen =
  (first: () => ReturnType<typeof call>[], acting: Turn): Turn =>
  (request, outputs) =>
    request.model === SOL ? acting(request, outputs) : outputs.length === 0 ? first() : undefined;

/**
 * The same, in a run that is shown no photo by itself: the first model looks at her two
 * photos first, which is not a tool that acts, and then asks for what `first` says. The
 * acting model is given the step with the photos in it, and its own turns count from there.
 */
const lookThen =
  (s: Started, first: () => ReturnType<typeof call>[], acting: Turn): Turn =>
  (request, outputs) => {
    if (request.model === SOL) {
      return acting(request, outputs.slice(1));
    }
    if (outputs.length === 0) {
      return [call("look_at_pictures", { picture_ids: [s.her, s.clothes] })];
    }
    return outputs.length === 1 ? first() : undefined;
  };

const inWords =
  (text: string): Turn =>
  (_request, outputs) =>
    outputs.length === 0 ? [call("reply_to_customer", { text, finished: false })] : undefined;

async function sheTexts(s: Started, body: string): Promise<string> {
  s.h.clock.advanceMinutes(1);
  return accepted(await s.h.text(s.phone, body));
}

const requestsOf = (s: Started, text: string) =>
  s.h.model.requests.filter((request) => said(request) === text);

const stepsOf = (s: Started) =>
  s.scope.run((tx) => tx.select().from(runSteps).orderBy(asc(runSteps.createdAt)));

const outcomeOf = async (s: Started, eventId: string) => {
  const rows = await s.scope.run((tx) => tx.select().from(runs).where(eq(runs.eventId, eventId)));
  return rows.at(-1)?.outcome ?? "";
};

describe("which picture and product tools act", () => {
  it("marks make_pictures and delete_my_pictures as acting, and the two product tools not", () => {
    const marks = new Map(toolMarks().map((mark) => [mark.name, mark.acts]));
    expect(marks.get("make_pictures")).toBe(true);
    expect(marks.get("delete_my_pictures")).toBe(true);
    expect(marks.get("find_products")).toBe(false);
    expect(marks.get("show_products")).toBe(false);
    expect(toolActs("make_pictures")).toBe(true);
    expect(toolActs("delete_my_pictures")).toBe(true);
    expect(toolActs("find_products")).toBe(false);
    expect(toolActs("show_products")).toBe(false);
  });

  it("refuses both picture tools when they are not marked, before anything is read or written", async () => {
    const never = () => {
      throw new Error("the tool went on past its refusal");
    };
    const kit: PictureToolKit = {
      tool: (def) => def,
      HER_WORDS_ONLY: ["customer"],
      recordText: never,
      dispatchText: never,
      mayText: never,
      mustBeActing,
    };
    // The same handlers, with the mark taken off: what a careless edit would leave.
    const unmarked = pictureTools(kit).map(({ acts: _acts, ...def }) => def);
    const uses = ["139a7eb8-e30f-4e3d-903f-c0445a77241f"];
    for (const [name, args] of [
      ["make_pictures", { pictures: [{ label: "Monday", description: "A coat.", uses }] }],
      ["delete_my_pictures", {}],
    ] as const) {
      // No scope, no keeper and no maker: anything past the refusal would throw or
      // answer in other words.
      const ctx = { trust: "customer", toolErrors: [] as string[] } as ToolContext;
      expect(await executeTool(ctx, name, JSON.stringify(args), unmarked)).toEqual({
        ok: false,
        error: "the tool failed. Do not try it again in this run.",
      });
      expect(ctx.toolErrors).toHaveLength(1);
      expect(ctx.toolErrors[0]).toContain("not marked as acting");
    }
    // Marked, the same calls get past the refusal and answer for themselves.
    const marked = pictureTools(kit);
    const ctx = { trust: "customer", toolErrors: [] as string[] } as ToolContext;
    expect(
      await executeTool(
        ctx,
        "make_pictures",
        JSON.stringify({ pictures: [{ label: "Monday", description: "A coat.", uses }] }),
        marked,
      ),
    ).toMatchObject({ ok: false, error: expect.stringContaining("not connected") });
    expect(ctx.toolErrors).toEqual([]);
  });
});

describe("an answer of the first model that asks for pictures", () => {
  it("is set aside whole: no request is recorded, no picture is made, and the acting model sees the same photos", async () => {
    const s = await start({ two: true });
    s.turns[DRESS] = lookThen(
      s,
      () => [call("make_pictures", { pictures: twoDays(s) })],
      inWords("Tell me more about the week first."),
    );
    await sheTexts(s, DRESS);
    await s.h.tirwen.pictureWork.idle();

    expect(await actionsOfKind(s.scope, "picture.make")).toEqual([]);
    expect(await s.scope.run((tx) => tx.select().from(pictureMakes))).toEqual([]);
    expect(s.maker.made).toEqual([]);
    expect(s.h.messaging.bodies(s.phone).at(-1)).toBe("Tell me more about the week first.");

    // The first model looks at her photos and then asks for pictures. Then the acting
    // model, for the same step and for the one after.
    const asked = requestsOf(s, DRESS);
    expect(asked.map((request) => request.model)).toEqual([TERRA, TERRA, SOL, SOL]);
    const [looking, first, ...rest] = asked;
    // The photos came with an earlier message, so the run is shown none until it asks.
    expect(looking?.pictures?.size ?? 0).toBe(0);
    expect(first?.messages.at(-1)).toMatchObject({ role: "tool", pictures: [s.her, s.clothes] });
    expect([...(first?.pictures?.keys() ?? [])].sort()).toEqual([s.her, s.clothes].sort());
    for (const request of rest) {
      expect([...(request.pictures?.keys() ?? [])]).toEqual([...(first?.pictures?.keys() ?? [])]);
      for (const [id, picture] of request.pictures ?? []) {
        expect(
          Buffer.from(picture.bytes).equals(Buffer.from(first?.pictures?.get(id)?.bytes ?? [])),
        ).toBe(true);
      }
      // And the same messages: the step is asked again exactly as the first model had it.
      expect(request.messages.slice(0, first?.messages.length)).toEqual(first?.messages);
    }

    // The trace holds the answer that was set aside, and no picture.
    const steps = await stepsOf(s);
    const setAside = steps.filter((step) => step.kind === "model_set_aside");
    expect(setAside).toHaveLength(1);
    expect(JSON.stringify(setAside[0]?.content)).toContain("make_pictures");
    const stored = JSON.stringify(steps);
    for (const picture of first?.pictures?.values() ?? []) {
      for (const piece of [
        ...base64Pieces(picture.bytes),
        ...base64Pieces(picture.bytes.subarray(200)),
      ]) {
        expect(stored).not.toContain(piece);
      }
    }
    expect(stored).not.toContain("https://");
    expect(stored).toContain(s.her);
  });

  it("makes the pictures once when the acting model asks for them too", async () => {
    const s = await start({ two: true });
    s.turns[DRESS] = lookThen(
      s,
      () => [call("make_pictures", { pictures: twoDays(s) })],
      (_request, outputs) =>
        outputs.length === 0
          ? [call("make_pictures", { pictures: twoDays(s) })]
          : outputs.length === 1
            ? [call("reply_to_customer", { text: "They are on the way.", finished: true })]
            : undefined,
    );
    await sheTexts(s, DRESS);
    await s.h.tirwen.pictureWork.idle();
    expect(await actionsOfKind(s.scope, "picture.make")).toHaveLength(1);
    const rows = await s.scope.run((tx) => tx.select().from(pictureMakes));
    expect(rows.map((row) => row.status)).toEqual(["made", "made"]);
    expect(s.maker.made).toHaveLength(2);
    // Every request after the look carried her photos, whichever model it went to.
    for (const request of requestsOf(s, DRESS).slice(1)) {
      expect([...(request.pictures?.keys() ?? [])].sort()).toEqual([s.her, s.clothes].sort());
    }
  });

  it("writes no trace of a set-aside answer while her switch is off", async () => {
    const s = await start({ two: true });
    await systemRun(s.h.tirwen.db, (tx) =>
      setImprovementUse(tx, s.scope.customerId, false, s.h.clock.now()),
    );
    const before = (await stepsOf(s)).length;
    s.turns[DRESS] = firstThen(
      () => [call("make_pictures", { pictures: twoDays(s) })],
      inWords("Tell me more about the week first."),
    );
    await sheTexts(s, DRESS);
    expect(requestsOf(s, DRESS).map((request) => request.model)).toEqual([TERRA, SOL, SOL]);
    expect((await stepsOf(s)).length).toBe(before);
  });
});

describe("an answer of the first model that asks to delete her pictures", () => {
  it("is set aside whole: nothing is deleted when the acting model does not ask for it", async () => {
    const s = await start({ two: true });
    s.turns[DELETE] = firstThen(
      () => [call("delete_my_pictures", {})],
      inWords("Do you mean all of them?"),
    );
    await sheTexts(s, DELETE);
    const rows = await s.scope.run((tx) => tx.select().from(pictures));
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.deletedAt === null)).toBe(true);
    for (const row of rows) {
      expect(await s.h.tirwen.blobs?.get("kept", row.id)).toBeInstanceOf(Uint8Array);
    }
    expect(s.h.messaging.forgotten).toEqual([]);
    expect(s.h.messaging.bodies(s.phone)).not.toContain(picturesDeletedText(2));
    expect(requestsOf(s, DELETE).map((request) => request.model)).toEqual([TERRA, SOL, SOL]);
  });

  it("deletes them at the acting model's word, and hands no model her photos afterwards", async () => {
    const s = await start({ two: true });
    s.turns[DELETE] = lookThen(
      s,
      () => [call("delete_my_pictures", {})],
      (_request, outputs) => (outputs.length === 0 ? [call("delete_my_pictures", {})] : undefined),
    );
    await sheTexts(s, DELETE);
    const rows = await s.scope.run((tx) => tx.select().from(pictures));
    expect(rows.every((row) => row.deletedAt !== null)).toBe(true);
    expect(s.h.messaging.bodies(s.phone).at(-1)).toBe(picturesDeletedText(2));
    const [, first, acting, after] = requestsOf(s, DELETE);
    expect([first?.model, acting?.model, after?.model]).toEqual([TERRA, SOL, SOL]);
    // The result that handed the photos over still names them. Their bytes are gone.
    expect(after?.messages.some((message) => message.role === "tool" && message.pictures)).toBe(
      true,
    );
    // Both models were shown her photos for the step that decided, and nobody after it.
    expect(first?.pictures?.size).toBe(2);
    expect([...(acting?.pictures?.keys() ?? [])]).toEqual([...(first?.pictures?.keys() ?? [])]);
    expect(after?.pictures?.size ?? 0).toBe(0);
  });
});

describe("a run that told her nothing in the model's own words", () => {
  it("sends the fixed line when a run only saved something, so the line is on in these tests", async () => {
    const s = await start({ nothingSaidLine: true });
    s.turns[NAME] = (_request, outputs) =>
      outputs.length === 0 ? [call("update_card", { field: "name", value: "Maya" })] : undefined;
    await sheTexts(s, NAME);
    expect(s.h.messaging.bodies(s.phone).at(-1)).toBe(DONE_TEXT);
  });

  it("adds no fixed line when code texted her a list of products", async () => {
    const s = await start({ nothingSaidLine: true });
    s.turns[COATS] = (_request, outputs) => {
      if (outputs.length === 0) {
        return [call("find_products", { what: "wool coat", max_price_dollars: 200 })];
      }
      if (outputs.length === 1) {
        const found = (outputs[0]?.products ?? []) as { product_id: string }[];
        return [call("show_products", { product_ids: found.slice(0, 2).map((p) => p.product_id) })];
      }
      return undefined;
    };
    const before = s.h.messaging.bodies(s.phone).length;
    const eventId = await sheTexts(s, COATS);
    const sent = s.h.messaging.sent.filter((entry) => entry.message.to === s.phone).slice(before);
    // One text, written by code from the stored products, and nothing after it.
    expect(sent).toHaveLength(1);
    expect(sent[0]?.message.media?.length).toBeGreaterThan(0);
    expect(sent[0]?.message.body).not.toBe(DONE_TEXT);
    expect(sent[0]?.message.body).not.toBe(NOTHING_SAID_TEXT);
    expect(await outcomeOf(s, eventId)).not.toContain("nothing was said");
  });

  it("adds no fixed line when code told her that her pictures were deleted", async () => {
    const s = await start({ nothingSaidLine: true });
    s.turns[DELETE] = (_request, outputs) =>
      outputs.length === 0 ? [call("delete_my_pictures", {})] : undefined;
    const before = s.h.messaging.bodies(s.phone).length;
    const eventId = await sheTexts(s, DELETE);
    expect(s.h.messaging.bodies(s.phone).slice(before)).toEqual([picturesDeletedText(2)]);
    expect(await outcomeOf(s, eventId)).not.toContain("nothing was said");
  });

  it("adds no fixed line when a request for pictures was recorded, and the one text about it still comes", async () => {
    // Neither fixed line is true here: nothing is done yet, and nothing failed.
    const s = await start({ nothingSaidLine: true, manual: true });
    s.turns[DRESS] = (_request, outputs) =>
      outputs.length === 0 ? [call("make_pictures", { pictures: twoDays(s) })] : undefined;
    const before = s.h.messaging.bodies(s.phone).length;
    const eventId = await sheTexts(s, DRESS);
    expect(await actionsOfKind(s.scope, "picture.make")).toHaveLength(1);
    // The run has ended, the pictures are not made yet, and she was sent nothing extra.
    expect(s.h.messaging.bodies(s.phone).slice(before)).toEqual([]);
    expect(await outcomeOf(s, eventId)).not.toContain("nothing was said");
    await s.h.tirwen.pictureWork.drain();
    const after = s.h.messaging.sent.filter((entry) => entry.message.to === s.phone).slice(before);
    expect(after).toHaveLength(1);
    expect(after[0]?.message.media).toHaveLength(2);
    expect(after[0]?.message.body).not.toBe(DONE_TEXT);
  });

  it("still sends the line when make_pictures was refused and the model then said nothing", async () => {
    const s = await start({ nothingSaidLine: true });
    s.turns[DRESS] = (_request, outputs) =>
      outputs.length === 0
        ? [
            call("make_pictures", {
              pictures: [{ label: "Monday", description: "A coat.", uses: [crypto.randomUUID()] }],
            }),
          ]
        : undefined;
    await sheTexts(s, DRESS);
    expect(await actionsOfKind(s.scope, "picture.make")).toEqual([]);
    expect(s.h.messaging.bodies(s.phone).at(-1)).toBe(NOTHING_SAID_TEXT);
  });
});
