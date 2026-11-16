// How a picture is handed to the language model, and the settings for pictures. Nothing
// here reaches OpenAI: the client is given a fetch the test made.

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { ModelRequest } from "../src/agent/model.js";
import { OpenAIModel, type PictureDetail } from "../src/agent/models/openai.js";
import { createTirwen } from "../src/app.js";
import { loadConfig, SettingsError } from "../src/config.js";
import { DiskBlobs, MemoryBlobs } from "../src/pictures/blobs.js";
import { R2Blobs } from "../src/pictures/blobs-r2.js";
import { NO_PICTURES_TEXT, picturesDeletedText } from "../src/pictures/tools.js";
import { jpeg, png } from "./pictures-helpers.js";

const DUMMY_KEY = "test-key-not-real";

const realFetch = vi.fn(() => {
  throw new Error("a test reached the real fetch");
});
beforeAll(() => {
  vi.stubGlobal("fetch", realFetch);
});
afterEach(() => {
  expect(realFetch).not.toHaveBeenCalled();
});
afterAll(() => {
  vi.unstubAllGlobals();
});

type Json = Record<string, unknown>;

function client(detail?: PictureDetail) {
  const sent: Json[] = [];
  const fn = (async (_input: unknown, init?: RequestInit) => {
    sent.push(JSON.parse(String(init?.body)) as Json);
    return new Response(
      JSON.stringify({
        status: "completed",
        output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }],
      }),
      { status: 200 },
    );
  }) as typeof fetch;
  return {
    model: new OpenAIModel({
      apiKey: DUMMY_KEY,
      fetch: fn,
      ...(detail ? { pictureDetail: detail } : {}),
    }),
    sent,
  };
}

const ONE = "11111111-1111-4111-8111-111111111111";
const TWO = "22222222-2222-4222-8222-222222222222";
const GONE = "33333333-3333-4333-8333-333333333333";

const base: Omit<ModelRequest, "messages"> = { model: "gpt-6.1-sol", system: "rules", tools: [] };

describe("the OpenAI client and pictures", () => {
  it("sends a message with two pictures as text, then each picture after a line with its id", async () => {
    const first = await jpeg(8, 8);
    const second = await png(8, 8);
    const { model, sent } = client();
    await model.respond({
      ...base,
      messages: [
        { role: "user", content: "hi" },
        { role: "assistant", content: "Hello" },
        { role: "user", content: "what goes with this?", pictures: [ONE, TWO] },
      ],
      pictures: new Map([
        [ONE, { bytes: first, mediaType: "image/jpeg" }],
        [TWO, { bytes: second, mediaType: "image/png" }],
      ]),
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toEqual({
      model: "gpt-6.1-sol",
      instructions: "rules",
      input: [
        { role: "user", content: "hi" },
        { role: "assistant", content: "Hello" },
        {
          role: "user",
          content: [
            { type: "input_text", text: "what goes with this?" },
            { type: "input_text", text: `[picture ${ONE}]` },
            {
              type: "input_image",
              image_url: `data:image/jpeg;base64,${Buffer.from(first).toString("base64")}`,
              detail: "high",
            },
            { type: "input_text", text: `[picture ${TWO}]` },
            {
              type: "input_image",
              image_url: `data:image/png;base64,${Buffer.from(second).toString("base64")}`,
              detail: "high",
            },
          ],
        },
      ],
      tools: [],
      store: false,
    });
  });

  it("sends a message without pictures exactly as before, also when the request carries pictures", async () => {
    const { model, sent } = client();
    await model.respond({
      ...base,
      messages: [
        { role: "user", content: "hello" },
        { role: "user", content: "no pictures here", pictures: [] },
      ],
      pictures: new Map([[ONE, { bytes: await jpeg(8, 8), mediaType: "image/jpeg" }]]),
    });
    expect(sent[0]?.input).toEqual([
      { role: "user", content: "hello" },
      { role: "user", content: "no pictures here" },
    ]);
    expect(JSON.stringify(sent[0])).not.toContain("input_image");
  });

  it("says in a fixed line that a picture is no longer kept when its bytes are not at hand", async () => {
    const bytes = await jpeg(8, 8);
    const { model, sent } = client();
    await model.respond({
      ...base,
      messages: [{ role: "user", content: "look", pictures: [GONE, ONE] }],
      pictures: new Map([[ONE, { bytes, mediaType: "image/jpeg" }]]),
    });
    await model.respond({
      ...base,
      messages: [{ role: "user", content: "look", pictures: [GONE] }],
    });
    expect(sent[0]?.input).toEqual([
      {
        role: "user",
        content: [
          { type: "input_text", text: "look" },
          { type: "input_text", text: `[picture ${GONE}: no longer kept]` },
          { type: "input_text", text: `[picture ${ONE}]` },
          {
            type: "input_image",
            image_url: `data:image/jpeg;base64,${Buffer.from(bytes).toString("base64")}`,
            detail: "high",
          },
        ],
      },
    ]);
    // With no pictures on the request at all, the same fixed line.
    expect(sent[1]?.input).toEqual([
      {
        role: "user",
        content: [
          { type: "input_text", text: "look" },
          { type: "input_text", text: `[picture ${GONE}: no longer kept]` },
        ],
      },
    ]);
  });

  it("sends the detail it was set to", async () => {
    for (const detail of ["low", "high", "auto", "original"] as const) {
      const { model, sent } = client(detail);
      await model.respond({
        ...base,
        messages: [{ role: "user", content: "x", pictures: [ONE] }],
        pictures: new Map([[ONE, { bytes: await jpeg(8, 8), mediaType: "image/jpeg" }]]),
      });
      const input = (sent[0]?.input ?? []) as { content: { type: string; detail?: string }[] }[];
      const parts = input[0]?.content ?? [];
      expect(parts.find((part) => part.type === "input_image")?.detail).toBe(detail);
    }
  });
});

const env = (values: Record<string, string>) =>
  loadConfig({ TIRWEN_ENV: "test", ...values } as NodeJS.ProcessEnv);

function settingsError(values: Record<string, string>): string {
  try {
    env(values);
  } catch (error) {
    expect(error).toBeInstanceOf(SettingsError);
    return (error as Error).message;
  }
  throw new Error("the settings were not refused");
}

const R2_ENV = {
  R2_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
  R2_ACCESS_KEY_ID: "access-key-id-for-tests",
  R2_SECRET_ACCESS_KEY: "secret-for-tests-that-must-not-print",
  R2_BUCKET: "tirwen-pictures",
};

describe("the settings for pictures", () => {
  it("has the defaults the contract names", () => {
    expect(env({})).toMatchObject({
      PICTURE_KEEP_DAYS: 7,
      PICTURE_MAX_BYTES: 15_000_000,
      PICTURES_PER_TEXT_MAX: 6,
      PICTURES_SHOWN_MAX: 8,
      MODEL_PICTURE_DETAIL: "high",
      LINQ_FORGET_MEDIA: true,
    });
    expect(env({}).PICTURES_DIR).toBeUndefined();
    // How far back a photo is shown is no longer a setting: one is shown only with the
    // message it came with. The old name is not read.
    expect(env({ PICTURES_SHOWN_HOURS: "48" })).not.toHaveProperty("PICTURES_SHOWN_HOURS");
    expect(env({ LINQ_FORGET_MEDIA: "false" }).LINQ_FORGET_MEDIA).toBe(false);
    expect(env({ PICTURE_KEEP_DAYS: "90" }).PICTURE_KEEP_DAYS).toBe(90);
  });

  it("refuses a value outside its range by the setting's name", () => {
    for (const [name, value] of [
      ["PICTURE_KEEP_DAYS", "0"],
      ["PICTURE_KEEP_DAYS", "91"],
      ["PICTURE_MAX_BYTES", "-1"],
      ["PICTURES_SHOWN_MAX", "21"],
      ["MODEL_PICTURE_DETAIL", "huge"],
      ["LINQ_FORGET_MEDIA", "yes"],
      ["R2_ENDPOINT", "http://plain.example"],
    ] as const) {
      expect(settingsError({ [name]: value })).toBe(`these settings are not valid: ${name}`);
    }
  });

  it("takes the four R2 settings together and refuses part of them, naming what is missing and no value", () => {
    expect(env(R2_ENV).R2_BUCKET).toBe("tirwen-pictures");
    const { R2_BUCKET: _bucket, ...partial } = R2_ENV;
    const said = settingsError(partial);
    expect(said).toBe("Cloudflare R2 needs all of its settings together. Missing: R2_BUCKET");
    expect(settingsError({ R2_SECRET_ACCESS_KEY: R2_ENV.R2_SECRET_ACCESS_KEY })).not.toContain(
      R2_ENV.R2_SECRET_ACCESS_KEY,
    );
    expect(settingsError({ R2_ENDPOINT: "https://acct.eu.r2.cloudflarestorage.com" })).toBe(
      "R2_ENDPOINT is set without the other R2 settings",
    );
    // A key with a space or a line break in it would end up quoted in a header error.
    expect(settingsError({ ...R2_ENV, R2_SECRET_ACCESS_KEY: "has space" })).toBe(
      "these settings are not valid: R2_SECRET_ACCESS_KEY",
    );
    expect(settingsError({ ...R2_ENV, R2_BUCKET: "Has/Slash" })).toBe(
      "these settings are not valid: R2_BUCKET",
    );
  });
});

describe("where the app keeps pictures", () => {
  const inner = (store: unknown) => (store as { inner: unknown } | undefined)?.inner;

  it("uses memory outside production, a folder when one is named, and R2 when its settings are given, always sealed", async () => {
    const memory = createTirwen(env({}));
    expect(memory.blobs?.name).toBe("sealed memory");
    expect(inner(memory.blobs)).toBeInstanceOf(MemoryBlobs);
    expect(memory.pictures).toBeDefined();
    // The intake fetches from Linq's host, so it is not there without Linq.
    expect(memory.pictureIntake).toBeUndefined();
    await memory.close();

    const disk = createTirwen(env({ PICTURES_DIR: "does-not-need-to-exist-yet" }));
    expect(disk.blobs?.name).toBe("sealed disk");
    expect(inner(disk.blobs)).toBeInstanceOf(DiskBlobs);
    await disk.close();

    const r2 = createTirwen(env({ ...R2_ENV, PICTURES_DIR: "ignored-when-r2-is-set" }));
    expect(r2.blobs?.name).toBe("sealed r2");
    expect(inner(r2.blobs)).toBeInstanceOf(R2Blobs);
    await r2.close();

    const asked = createTirwen(env({}), { pictureIntake: true });
    expect(asked.pictureIntake).toBeDefined();
    await asked.close();
  });

  it("seals whatever store a test hands it", async () => {
    const raw = new MemoryBlobs();
    const tirwen = createTirwen(env({}), { blobs: raw });
    const id = "44444444-4444-4444-8444-444444444444";
    const picture = await jpeg();
    await tirwen.blobs?.put("kept", id, picture);
    const stored = await raw.get("kept", id);
    expect(stored?.length).toBe(picture.length + 28);
    expect(Buffer.from(stored ?? []).equals(Buffer.from(picture))).toBe(false);
    await tirwen.close();
  });
});

describe("the fixed words after her pictures are deleted", () => {
  it("writes the singular and the plural out properly", () => {
    expect(NO_PICTURES_TEXT).toBe("I am not keeping any pictures for you.");
    expect(picturesDeletedText(0)).toBe(NO_PICTURES_TEXT);
    expect(picturesDeletedText(1)).toBe(
      "I have deleted the 1 picture I was keeping for you. Copies may still be in this message thread on your phone.",
    );
    expect(picturesDeletedText(3)).toBe(
      "I have deleted the 3 pictures I was keeping for you. Copies may still be in this message thread on your phone.",
    );
  });
});
