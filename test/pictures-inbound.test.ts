// A picture she sends, end to end (docs/pictures.md): through the signed Linq webhook
// into the blob store, onto her message by id, to the model in a run of her own, and out
// again when its time is up or she asks. Also what a picture must never do: stand in for
// her words. Nothing here reaches the network.

import { createHmac, randomUUID } from "node:crypto";
import { and, asc, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  attachmentsNotKeptLine,
  PICTURE_GONE_LINE,
  PICTURE_NOT_SHOWN_LINE,
  pictureNotShownLine,
} from "../src/agent/context.js";
import { lastSaid, type ModelRequest, withoutSentLine } from "../src/agent/model.js";
import { call, type Script, ScriptedModel } from "../src/agent/models/scripted.js";
import { toolsFor } from "../src/agent/tools.js";
import { createTirwen, type Tirwen } from "../src/app.js";
import { FakeMessaging, FakeVoice } from "../src/channels/fake.js";
import { loadConfig } from "../src/config.js";
import { ManualClock } from "../src/core/clock.js";
import type { Database } from "../src/db/client.js";
import { setImprovementUse } from "../src/db/queries.js";
import {
  actions,
  customerIdentities,
  events,
  messages,
  pictures,
  runSteps,
  runs,
  turnedAway,
} from "../src/db/schema.js";
import { customerScope, type Scope, systemRun } from "../src/db/scope.js";
import { MemoryBlobs } from "../src/pictures/blobs.js";
import { PictureKeeper } from "../src/pictures/keeper.js";
import { NO_PICTURES_TEXT, picturesDeletedText } from "../src/pictures/tools.js";
import { Vault } from "../src/secrets/vault.js";
import {
  asSaid,
  freshDatabase,
  type Harness,
  harness,
  newPhone,
  replyOnce,
  startedBy,
  toolOutputs,
  whatTheModelKnows,
} from "./helpers.js";
import {
  ASK_HAIRCUT,
  accepted,
  actionsOfKind,
  appointmentsOf,
  bookFirst,
  CALL_ASK,
  cancelFirst,
  endCall,
  lastOutputs,
  lookForHaircut,
  once,
  phoneHalo,
  runAgain,
  start,
  startBooked,
} from "./her-bookings-helpers.js";
import {
  base64Pieces,
  jpeg,
  noisyJpeg,
  startsLikeJpeg,
  textWithPictures,
} from "./pictures-helpers.js";

/** What a text that is only a picture is stored as (LINQ_MEDIA_ONLY_BODY). */
const ONLY_A_PICTURE = "[attachment, no text]";
const DAY_MINUTES = 24 * 60;

let database: Database;
const realFetch = vi.fn(() => {
  throw new Error("a test reached the real fetch");
});
let logged: string[];
beforeAll(async () => {
  database = await freshDatabase();
});
beforeEach(() => {
  vi.stubGlobal("fetch", realFetch);
  logged = [];
  for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    });
  }
});
afterEach(() => {
  expect(realFetch).not.toHaveBeenCalled();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
afterAll(async () => {
  await database.close();
});

// ---- Through the signed webhook ----

// Made up for these tests. None of them is a real key, secret or number.
const SECRET = `whsec_${Buffer.alloc(32, 7).toString("base64")}`;
const OUR_NUMBER = "+15550108888";
const linqEnv = {
  TIRWEN_ENV: "development",
  PUBLIC_BASE_URL: "https://tirwen.test",
  LINQ_API_KEY: "linq-test-key-that-must-not-leak",
  LINQ_WEBHOOK_SECRET: SECRET,
  LINQ_FROM_NUMBER: OUR_NUMBER,
  // These tests make their customer by texting. The tests about a number that has not
  // signed up turn the rule on.
  SIGNUP_REQUIRED: "off",
} as NodeJS.ProcessEnv;

const QUERY = "signature=Zm9vYmFyLXNpZ25lZC1hZGRyZXNz&expires=1794000000";
const PATH = "attachments/abc12345-photo";
const ADDRESS = `https://cdn.linqapp.com/${PATH}/IMG_0042.jpg?${QUERY}`;
/** Pieces of the address, none of which may be found anywhere afterwards. */
const ADDRESS_PIECES = [ADDRESS, "cdn.linqapp.com", PATH, QUERY, "Zm9vYmFy", "IMG_0042"];

interface Fetched {
  url: string;
  method: string;
  headers: unknown;
}

function linqApp(
  photo: () => Promise<Response> | Response,
  script = replyOnce("Nice photo."),
  env: Record<string, string> = {},
) {
  const clock = new ManualClock();
  const raw = new MemoryBlobs(() => clock.now());
  const model = new ScriptedModel(script);
  const fetched: Fetched[] = [];
  let sent = 0;
  const fn = (async (input: unknown, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    fetched.push({ url, method: init?.method ?? "GET", headers: init?.headers });
    if (url.startsWith("https://cdn.linqapp.com/")) {
      return photo();
    }
    if (url.endsWith("/v3/chats")) {
      sent += 1;
      return new Response(
        JSON.stringify({
          chat: {
            id: "chat-1",
            message: {
              id: `69a37c7d-af4f-4b5e-af42-${String(sent).padStart(12, "0")}`,
              delivery_status: "pending",
            },
          },
        }),
        { status: 201 },
      );
    }
    // Anything else the Linq adapter may ask, such as deleting its copy of an attachment.
    return new Response(null, { status: 204 });
  }) as typeof fetch;
  const tirwen = createTirwen(loadConfig({ ...linqEnv, ...env }), {
    database,
    model,
    clock,
    vault: Vault.ephemeral(),
    fetch: fn,
    blobs: raw,
  });
  return { tirwen, clock, raw, model, fetched };
}
type App = ReturnType<typeof linqApp>;

let counter = 0;
function received(app: App, parts: Record<string, unknown>[], from = newPhone()) {
  counter += 1;
  const tail = String(counter).padStart(12, "0");
  return {
    api_version: "v3",
    webhook_version: "2026-02-03",
    event_type: "message.received",
    event_id: `3915e81c-5068-4796-ace2-${tail}`,
    created_at: app.clock.now().toISOString(),
    trace_id: "8af9171a45022df2eb74ba4e4c83be0f",
    partner_id: "partner-1",
    data: {
      chat: {
        id: "8f392755-6865-4b18-880a-227f9d8b458f",
        is_group: false,
        owner_handle: { handle: OUR_NUMBER, is_me: true, service: "iMessage", status: "active" },
      },
      id: `79e3566e-1d13-49e5-a8ee-${tail}`,
      direction: "inbound",
      sender_handle: { handle: from, is_me: false, service: "iMessage", status: "active" },
      parts,
      effect: null,
      reply_to: null,
      sent_at: app.clock.now().toISOString(),
      delivered_at: null,
      read_at: null,
      service: "iMessage",
    },
  };
}

/** The signature as Linq's documentation computes it. */
async function deliver(app: App, payload: unknown): Promise<Response> {
  const raw = JSON.stringify(payload);
  const id = `delivery-${++counter}`;
  const timestamp = String(Math.floor(app.clock.now().getTime() / 1000));
  const signature = createHmac("sha256", Buffer.from(SECRET.slice(6), "base64"))
    .update(`${id}.${timestamp}.${raw}`)
    .digest("base64");
  return app.tirwen.http.request("/webhooks/linq", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "webhook-id": id,
      "webhook-timestamp": timestamp,
      "webhook-signature": `v1,${signature}`,
    },
    body: raw,
  });
}

const mediaPart = (attachmentId = randomUUID(), url = ADDRESS) => ({
  type: "media",
  id: attachmentId,
  url,
  filename: "IMG_0042.jpg",
  mime_type: "image/jpeg",
  size_bytes: 245_678,
});

async function scopeOf(tirwen: Tirwen, phone: string): Promise<Scope> {
  const [identity] = await systemRun(tirwen.db, (tx) =>
    tx
      .select({ customerId: customerIdentities.customerId })
      .from(customerIdentities)
      .where(eq(customerIdentities.value, phone))
      .limit(1),
  );
  if (!identity) {
    throw new Error("no customer has that number");
  }
  return customerScope(tirwen.db, identity.customerId);
}

/** Everything stored for one customer in the tables a picture must never reach, as one text. */
async function everythingStored(tirwen: Tirwen, customerId: string): Promise<string> {
  const rows = await systemRun(tirwen.db, async (tx) => ({
    events: await tx.select().from(events).where(eq(events.customerId, customerId)),
    messages: await tx.select().from(messages).where(eq(messages.customerId, customerId)),
    runSteps: await tx.select().from(runSteps).where(eq(runSteps.customerId, customerId)),
    runs: await tx.select().from(runs).where(eq(runs.customerId, customerId)),
    actions: await tx.select().from(actions).where(eq(actions.customerId, customerId)),
    pictures: await tx.select().from(pictures).where(eq(pictures.customerId, customerId)),
  }));
  for (const [table, found] of Object.entries(rows)) {
    if (table !== "pictures" || found.length > 0) {
      expect(found.length, table).toBeGreaterThan(0);
    }
  }
  return JSON.stringify(rows);
}

/** Stands in for a request that was never made, so that an assertion on it fails plainly. */
const NO_REQUEST = { messages: [] };

describe("a text with a photo, through the signed Linq webhook", () => {
  it("keeps the picture sealed, stores its id on the event and the message, and shows it to the model, with no address and no bytes anywhere else", async () => {
    const original = await noisyJpeg();
    // A reply that says more work follows, so that the run has a second turn to look at.
    const app = linqApp(
      () => new Response(original, { status: 200 }),
      (request) =>
        lastSaid(request)?.role === "tool"
          ? { toolCalls: [] }
          : {
              toolCalls: [
                {
                  id: "reply_1",
                  name: "reply_to_customer",
                  arguments: JSON.stringify({ text: "Nice photo.", finished: false }),
                },
              ],
            },
    );
    const attachment = randomUUID();
    const payload = received(app, [
      { type: "text", value: "what goes with this jacket?" },
      mediaPart(attachment),
    ]);
    const from = payload.data.sender_handle.handle;
    expect(await (await deliver(app, payload)).json()).toEqual({ status: "accepted" });

    // One request to Linq's host, as the address came, with nothing of ours on it.
    const toCdn = app.fetched.filter((entry) => entry.url.includes("cdn.linqapp.com"));
    expect(toCdn).toEqual([{ url: ADDRESS, method: "GET", headers: undefined }]);

    const scope = await scopeOf(app.tirwen, from);
    const [row] = await scope.run((tx) => tx.select().from(pictures));
    expect(row).toMatchObject({
      source: "hers",
      mediaType: "image/jpeg",
      width: 320,
      height: 240,
      providerRefs: [],
      deletedAt: null,
      makeId: null,
    });
    const id = row?.id ?? "";
    // Seven days from arrival.
    expect(row?.expiresAt.getTime()).toBe(app.clock.now().getTime() + 7 * DAY_MINUTES * 60_000);

    // The event and the message name the picture by id.
    const [event] = await scope.run((tx) => tx.select().from(events));
    expect(event?.payload).toMatchObject({
      type: "message.received",
      body: "what goes with this jacket?",
      pictures: [{ id, bytes: row?.bytes, width: 320, height: 240 }],
    });
    expect(event?.payload).not.toHaveProperty("attachmentsNotKept");
    const [message] = await scope.run((tx) =>
      tx.select().from(messages).where(eq(messages.direction, "in")),
    );
    expect(message?.body).toBe("what goes with this jacket?");
    expect(message?.media).toEqual([{ picture: id }]);

    // The store holds it in the kept area, as ciphertext.
    expect(app.raw.count("incoming")).toBe(0);
    expect(app.raw.count("kept")).toBe(1);
    const sealed = (await app.raw.get("kept", id)) ?? new Uint8Array();
    expect(startsLikeJpeg(sealed)).toBe(false);
    const kept = (await app.tirwen.blobs?.get("kept", id)) ?? new Uint8Array();
    expect(startsLikeJpeg(kept)).toBe(true);
    expect(kept.length).toBe(row?.bytes);
    // Re-encoded: not the bytes that arrived.
    expect(Buffer.from(kept).equals(Buffer.from(original))).toBe(false);

    // The model's request carries the bytes beside the messages, and the id on the message.
    const request = app.model.requests[0] as ModelRequest;
    const last = asSaid(lastSaid(request));
    expect(last).toEqual({
      role: "user",
      content: "what goes with this jacket?",
      pictures: [id],
    });
    expect([...(request.pictures?.keys() ?? [])]).toEqual([id]);
    expect(request.pictures?.get(id)?.mediaType).toBe("image/jpeg");
    expect(Buffer.from(request.pictures?.get(id)?.bytes ?? []).equals(Buffer.from(kept))).toBe(
      true,
    );
    expect(whatTheModelKnows(request).her_pictures).toEqual([
      {
        picture_id: id,
        from: "her",
        sent_at: row?.createdAt.toISOString(),
        kept_until: row?.expiresAt.toISOString(),
      },
    ]);
    // Every later turn of the run carries them too.
    expect(app.model.requests.length).toBeGreaterThan(1);
    for (const turn of app.model.requests) {
      expect([...(turn.pictures?.keys() ?? [])]).toEqual([id]);
    }

    // The trace's context step holds the id and not the picture.
    const steps = await scope.run((tx) => tx.select().from(runSteps).orderBy(asc(runSteps.step)));
    const context = steps.find((step) => step.kind === "context");
    expect(JSON.stringify(context?.content)).toContain(id);
    expect(Object.keys(context?.content ?? {}).sort()).toEqual(["messages", "system"]);

    // Nowhere in the database, and nowhere in a log line: the address or the picture.
    const stored = await everythingStored(app.tirwen, scope.customerId);
    const said = JSON.stringify(logged);
    const forbidden = [...ADDRESS_PIECES, ...base64Pieces(original), ...base64Pieces(kept)];
    for (const piece of forbidden) {
      expect(stored).not.toContain(piece);
      expect(said).not.toContain(piece);
    }
    expect(stored).not.toContain("data:image");
    expect(stored).not.toContain(Buffer.from(kept).toString("base64").slice(0, 40));
    expect(stored).not.toContain(attachment);
    expect(said).not.toContain(id);
    expect(logged).toContain("pictures: 1 of 1 attachments kept");
  });

  it("stores a text that is only a photo under the fixed body, which names nothing", async () => {
    const app = linqApp(async () => new Response(await jpeg(), { status: 200 }));
    const payload = received(app, [mediaPart()]);
    await deliver(app, payload);
    const scope = await scopeOf(app.tirwen, payload.data.sender_handle.handle);
    const [message] = await scope.run((tx) =>
      tx.select().from(messages).where(eq(messages.direction, "in")),
    );
    expect(message?.body).toBe(ONLY_A_PICTURE);
    expect(message?.media).toHaveLength(1);
    expect(asSaid(lastSaid(app.model.requests[0] ?? NO_REQUEST))).toMatchObject({
      role: "user",
      content: ONLY_A_PICTURE,
    });
  });

  it("counts what could not be kept on the message, and tells the model in a fixed line", async () => {
    const app = linqApp(() => new Response("gone", { status: 404 }));
    const payload = received(app, [
      { type: "text", value: "see these" },
      mediaPart(),
      // Not on Linq's host: never fetched, still counted.
      mediaPart(randomUUID(), "https://evil.test/x.jpg?token=abc"),
    ]);
    expect(await (await deliver(app, payload)).json()).toEqual({ status: "accepted" });
    expect(app.fetched.filter((entry) => entry.method === "GET").map((entry) => entry.url)).toEqual(
      [ADDRESS],
    );
    const scope = await scopeOf(app.tirwen, payload.data.sender_handle.handle);
    const [event] = await scope.run((tx) => tx.select().from(events));
    expect(event?.payload).toMatchObject({ attachmentsNotKept: 2 });
    expect(event?.payload).not.toHaveProperty("pictures");
    const [message] = await scope.run((tx) =>
      tx.select().from(messages).where(eq(messages.direction, "in")),
    );
    expect(message?.media).toEqual([{ notKept: 2 }]);
    // The stored words are hers alone. The line is in the model's view only.
    expect(message?.body).toBe("see these");
    const request = app.model.requests[0] as ModelRequest;
    expect(asSaid(lastSaid(request))).toEqual({
      role: "user",
      content:
        "see these\n[2 attachments came with this message and could not be kept. Only photos (JPEG, PNG, WebP, HEIC or AVIF) up to 15 MB can be read.]",
    });
    expect(request.pictures).toBeUndefined();
    expect(app.raw.count("incoming") + app.raw.count("kept")).toBe(0);
    expect(await scope.run((tx) => tx.select().from(pictures))).toEqual([]);
    const stored = await everythingStored(app.tirwen, scope.customerId);
    expect(stored).not.toContain("evil.test");
    expect(stored).not.toContain("token=abc");
    expect(JSON.stringify(logged)).not.toContain("evil.test");
  });

  it("fetches nothing and leaves no blob behind for a repeat of the same delivery", async () => {
    let served = 0;
    const app = linqApp(async () => {
      served += 1;
      return new Response(await jpeg(), { status: 200 });
    });
    const payload = received(app, [{ type: "text", value: "look" }, mediaPart()]);
    expect(await (await deliver(app, payload)).json()).toEqual({ status: "accepted" });
    expect(await (await deliver(app, payload)).json()).toEqual({ status: "duplicate" });
    // Linq sent it twice. The router already had the message, so the second delivery
    // fetched nothing and asked Linq to delete nothing.
    expect(served).toBe(1);
    expect(app.fetched.filter((entry) => entry.method === "GET")).toHaveLength(1);
    expect(app.raw.count("incoming")).toBe(0);
    expect(app.raw.count("kept")).toBe(1);
    const scope = await scopeOf(app.tirwen, payload.data.sender_handle.handle);
    expect(await scope.run((tx) => tx.select().from(pictures))).toHaveLength(1);
  });

  it("leaves no blob behind when the router drops the text, and leaves the pictures in place when it throws", async () => {
    const app = linqApp(async () => new Response(await jpeg(), { status: 200 }));
    const taken: unknown[] = [];
    const dropped = vi
      .spyOn(app.tirwen.router, "ingestExternal")
      .mockImplementation(async (raw) => {
        taken.push(raw);
        // The picture is in the store at the moment the router is asked.
        expect(app.raw.count("incoming")).toBe(1);
        return { status: "dropped", reason: "no customer matched this event" };
      });
    const first = await deliver(app, received(app, [mediaPart()]));
    expect(await first.json()).toEqual({
      status: "dropped",
      reason: "no customer matched this event",
    });
    expect(taken).toHaveLength(1);
    expect(taken[0]).toMatchObject({ pictures: [{ width: 64, height: 48 }] });
    expect(app.raw.count("incoming") + app.raw.count("kept")).toBe(0);

    dropped.mockImplementation(async () => {
      expect(app.raw.count("incoming")).toBe(1);
      throw new Error("the database is down");
    });
    const second = await deliver(app, received(app, [mediaPart()]));
    expect(second.status).toBe(500);
    // The router may have stored the event before it threw, and Linq delivers again: the
    // stored event must not name pictures that are gone. So they stay, in the incoming
    // area only, until a run claims them or the hourly sweep clears them.
    expect(app.raw.count("incoming")).toBe(1);
    expect(app.raw.count("kept")).toBe(0);
    app.clock.advanceMinutes(61);
    expect((await app.tirwen.housekeeping()).pictures.incoming).toBe(1);
    expect(app.raw.count("incoming")).toBe(0);
  });

  it("holds the count of attachments to what an event may carry", async () => {
    const app = linqApp(() => new Response("no", { status: 404 }));
    const parts = Array.from({ length: 1200 }, () => ({ type: "media" }));
    const payload = received(app, [{ type: "text", value: "so many" }, ...parts]);
    expect(await (await deliver(app, payload)).json()).toEqual({ status: "accepted" });
    const scope = await scopeOf(app.tirwen, payload.data.sender_handle.handle);
    const [message] = await scope.run((tx) =>
      tx.select().from(messages).where(eq(messages.direction, "in")),
    );
    expect(message?.media).toEqual([{ notKept: 1000 }]);
  });
});

describe("where pictures cannot be kept", () => {
  it("counts a text's attachments as not kept in production with no store, and builds no intake", async () => {
    const model = new ScriptedModel(replyOnce("I could not read that."));
    const tirwen = createTirwen(
      loadConfig({
        TIRWEN_ENV: "production",
        DATABASE_URL: "postgres://not-used.invalid/tirwen",
        TIRWEN_VAULT_KEY: Buffer.alloc(32, 3).toString("base64"),
        OPENAI_API_KEY: "test-key-not-real",
        PUBLIC_BASE_URL: "https://tirwen.test",
      } as NodeJS.ProcessEnv),
      {
        database,
        model,
        clock: new ManualClock(),
        adapters: { messaging: new FakeMessaging(), voice: new FakeVoice() },
      },
    );
    expect(tirwen.blobs).toBeUndefined();
    expect(tirwen.pictures).toBeUndefined();
    expect(tirwen.pictureIntake).toBeUndefined();
    expect((await tirwen.housekeeping()).pictures).toEqual({ expired: 0, incoming: 0, kept: 0 });

    const phone = newPhone();
    // Production serves only a number that has signed up, so she signs up first and her
    // first text carries the code.
    const signedUp = await tirwen.account.signUp("Maya", undefined);
    if (!signedUp.ok) {
      throw new Error("the sign-up was refused");
    }
    accepted(
      await tirwen.router.ingestExternal({
        type: "message.received",
        source: "test",
        externalId: `no-store-first-${randomUUID()}`,
        channel: "imessage",
        from: phone,
        body: `Hi ${signedUp.code}`,
      }),
    );
    const before = model.requests.length;
    // An event that names pictures, as if an earlier version of the server had kept them.
    accepted(
      await tirwen.router.ingestExternal({
        type: "message.received",
        source: "test",
        externalId: `no-store-${randomUUID()}`,
        channel: "imessage",
        from: phone,
        body: "here",
        pictures: [{ id: randomUUID(), bytes: 10, width: 1, height: 1 }],
        attachmentsNotKept: 2,
      }),
    );
    const scope = await scopeOf(tirwen, phone);
    const [message] = await scope.run((tx) =>
      tx
        .select()
        .from(messages)
        .where(and(eq(messages.direction, "in"), eq(messages.body, "here"))),
    );
    expect(message?.media).toEqual([{ notKept: 3 }]);
    expect(asSaid(lastSaid(model.requests[before] ?? NO_REQUEST))).toEqual({
      role: "user",
      content: `here\n${attachmentsNotKeptLine(3)}`,
    });
    expect(attachmentsNotKeptLine(1)).toBe(
      "[1 attachment came with this message and could not be kept. Only photos (JPEG, PNG, WebP, HEIC or AVIF) up to 15 MB can be read.]",
    );
    // The tool says so too, and deletes nothing.
    expect(await scope.run((tx) => tx.select().from(pictures))).toEqual([]);
  });
});

// ---- With sign-up required ----

describe("a text with a photo while a number must have signed up", () => {
  const STRICT = { SIGNUP_REQUIRED: "on" };

  function strictApp() {
    const served = { count: 0 };
    const app = linqApp(
      async () => {
        served.count += 1;
        return new Response(await jpeg(), { status: 200 });
      },
      replyOnce("Nice photo."),
      STRICT,
    );
    return { app, served };
  }

  async function signUp(app: App): Promise<string> {
    const result = await app.tirwen.account.signUp("Maya", undefined);
    if (!result.ok) {
      throw new Error("the sign-up was refused");
    }
    return result.code;
  }

  /** What the whole database holds in the tables a stranger's text must not reach. */
  const counts = (tirwen: Tirwen) =>
    systemRun(tirwen.db, async (tx) => ({
      events: await tx.$count(events),
      messages: await tx.$count(messages),
      pictures: await tx.$count(pictures),
      customers: await tx.$count(customerIdentities),
      runs: await tx.$count(runs),
    }));

  const isCustomer = async (tirwen: Tirwen, phone: string) =>
    (
      await systemRun(tirwen.db, (tx) =>
        tx.select().from(customerIdentities).where(eq(customerIdentities.value, phone)),
      )
    ).length > 0;

  it("fetches nothing, keeps nothing, asks Linq to delete nothing and stores nothing for a number that has not signed up", async () => {
    const { app, served } = strictApp();
    const before = await counts(app.tirwen);
    const attachment = randomUUID();
    const payload = received(app, [
      { type: "text", value: "zebra-crossing look at this" },
      mediaPart(attachment),
    ]);
    const from = payload.data.sender_handle.handle;
    expect(await (await deliver(app, payload)).json()).toEqual({ status: "turned_away" });

    // No request for the photo, and none to delete Linq's copy: the one request made is
    // the fixed answer.
    expect(served.count).toBe(0);
    expect(app.fetched.filter((entry) => entry.url.includes("cdn.linqapp.com"))).toEqual([]);
    expect(app.fetched.filter((entry) => entry.url.includes(attachment))).toEqual([]);
    expect(app.fetched.map((entry) => entry.method)).toEqual(["POST"]);
    expect(app.fetched[0]?.url.endsWith("/v3/chats")).toBe(true);
    expect(app.raw.count("incoming")).toBe(0);
    expect(app.raw.count("kept")).toBe(0);

    // No customer, no event, no message, no run, no picture, and none of the words.
    expect(await counts(app.tirwen)).toEqual(before);
    expect(await isCustomer(app.tirwen, from)).toBe(false);
    expect(app.model.requests).toHaveLength(0);
    const held = await systemRun(app.tirwen.db, async (tx) => ({
      inEvents: await tx.$count(events, sql`${events.payload}::text like '%zebra-crossing%'`),
      inMessages: await tx.$count(messages, sql`${messages.body} like '%zebra-crossing%'`),
    }));
    expect(held).toEqual({ inEvents: 0, inMessages: 0 });
    const printed = JSON.stringify(logged);
    expect(printed).not.toContain("zebra-crossing");
    for (const piece of ADDRESS_PIECES) {
      expect(printed).not.toContain(piece);
    }

    // The same delivery again, and another photo from the same number: still nothing.
    expect(await (await deliver(app, payload)).json()).toEqual({ status: "turned_away" });
    const again = received(app, [mediaPart()], from);
    expect(await (await deliver(app, again)).json()).toEqual({ status: "turned_away" });
    expect(served.count).toBe(0);
    expect(app.fetched.filter((entry) => entry.method !== "POST")).toEqual([]);
    expect(app.raw.count("incoming")).toBe(0);
    expect(app.raw.count("kept")).toBe(0);
    expect(await counts(app.tirwen)).toEqual(before);
  });

  it("keeps the photo of a first text that carries a live sign-up code", async () => {
    const { app, served } = strictApp();
    const code = await signUp(app);
    const payload = received(app, [{ type: "text", value: `Hi ${code}` }, mediaPart()]);
    const from = payload.data.sender_handle.handle;
    expect(await (await deliver(app, payload)).json()).toEqual({ status: "accepted" });
    expect(served.count).toBe(1);
    expect(app.raw.count("incoming")).toBe(0);
    expect(app.raw.count("kept")).toBe(1);
    const scope = await scopeOf(app.tirwen, from);
    const [row] = await scope.run((tx) => tx.select().from(pictures));
    expect(row).toMatchObject({ source: "hers", deletedAt: null });
    const [message] = await scope.run((tx) =>
      tx.select().from(messages).where(eq(messages.direction, "in")),
    );
    expect(message?.media).toEqual([{ picture: row?.id }]);
    // The code was used by the text itself, and is not stored with it.
    expect(message?.body).not.toContain(code);
    expect([...(app.model.requests[0]?.pictures?.keys() ?? [])]).toEqual([row?.id]);
  });

  it("keeps the photo a customer sends", async () => {
    const { app, served } = strictApp();
    const code = await signUp(app);
    const first = received(app, [{ type: "text", value: `Hi ${code}` }]);
    const from = first.data.sender_handle.handle;
    expect(await (await deliver(app, first)).json()).toEqual({ status: "accepted" });
    expect(served.count).toBe(0);
    app.clock.advanceMinutes(1);
    const second = received(app, [{ type: "text", value: "and this one" }, mediaPart()], from);
    expect(await (await deliver(app, second)).json()).toEqual({ status: "accepted" });
    expect(served.count).toBe(1);
    expect(app.raw.count("kept")).toBe(1);
    const scope = await scopeOf(app.tirwen, from);
    expect(await scope.run((tx) => tx.select().from(pictures))).toHaveLength(1);
  });

  it("deletes what it fetched when the router turns the text away after all", async () => {
    // The router was asked and said it would take the text. By the time the text was
    // handed over that was no longer so: its answer then is the one that counts.
    const { app, served } = strictApp();
    const before = await counts(app.tirwen);
    vi.spyOn(app.tirwen.router, "foresee").mockResolvedValue("take");
    const payload = received(app, [{ type: "text", value: "look" }, mediaPart()]);
    expect(await (await deliver(app, payload)).json()).toEqual({ status: "turned_away" });
    expect(served.count).toBe(1);
    expect(app.raw.count("incoming")).toBe(0);
    expect(app.raw.count("kept")).toBe(0);
    // Linq is not asked to delete its copy of a photo that was not taken.
    expect(app.fetched.filter((entry) => entry.method === "DELETE")).toEqual([]);
    expect(await counts(app.tirwen)).toEqual(before);
  });

  it("is asked nothing for a text with no attachment", async () => {
    const { app } = strictApp();
    const asked = vi.spyOn(app.tirwen.router, "foresee");
    const payload = received(app, [{ type: "text", value: "hello" }]);
    expect(await (await deliver(app, payload)).json()).toEqual({ status: "turned_away" });
    expect(asked).not.toHaveBeenCalled();
  });

  it("says what the router would do without writing anything or using up a code", async () => {
    const { app } = strictApp();
    const router = app.tirwen.router;
    const from = newPhone();
    const text = (body: string, externalId = `foresee-${randomUUID()}`) => ({
      type: "message.received" as const,
      source: "linq",
      externalId,
      channel: "imessage" as const,
      from,
      body,
    });
    const before = await counts(app.tirwen);
    const turnedAwayBefore = await systemRun(app.tirwen.db, (tx) => tx.$count(turnedAway));
    expect(await router.foresee(text("hello there"))).toBe("turn_away");
    // A word with a code's shape that is no code.
    expect(await router.foresee(text("make-sure you see this"))).toBe("turn_away");
    const code = await signUp(app);
    const withCode = text(`Hi ${code}`);
    // Asked twice: the code is still live, so asking used nothing up.
    expect(await router.foresee(withCode)).toBe("take");
    expect(await router.foresee(withCode)).toBe("take");
    expect(await counts(app.tirwen)).toEqual(before);
    expect(await systemRun(app.tirwen.db, (tx) => tx.$count(turnedAway))).toBe(turnedAwayBefore);
    expect(await isCustomer(app.tirwen, from)).toBe(false);

    // The text itself is then taken, and the code is used by it.
    expect((await router.ingestExternal(withCode)).status).toBe("accepted");
    expect(await router.foresee(withCode)).toBe("repeat");
    // She is a customer now, so any text of hers would be taken, and the used code
    // would get nobody else in.
    expect(await router.foresee(text("another one"))).toBe("take");
    expect(await router.foresee({ ...text(`Hi ${code}`), from: newPhone() })).toBe("turn_away");
  });

  it("would take any text while sign-up is not required", async () => {
    const app = linqApp(async () => new Response(await jpeg(), { status: 200 }));
    expect(
      await app.tirwen.router.foresee({
        type: "message.received",
        source: "linq",
        externalId: `foresee-${randomUUID()}`,
        channel: "imessage",
        from: newPhone(),
        body: "hello",
      }),
    ).toBe("take");
  });
});

describe("an answer that is set aside while her photo is in view", () => {
  const TERRA = "gpt-6.1-terra";
  const SOL = "gpt-6.1-sol";

  it("leaves no picture bytes and no address in the trace, the set-aside step included", async () => {
    const original = await noisyJpeg();
    // The first model asks to delete her pictures, which is the acting model's decision.
    const script: Script = (request) => {
      const outputs = toolOutputs(request);
      if (request.model === TERRA) {
        return {
          text: "I will delete them.",
          toolCalls: outputs.length === 0 ? [call("delete_my_pictures", {})] : [],
        };
      }
      return {
        toolCalls:
          outputs.length === 0
            ? [call("reply_to_customer", { text: "Do you mean all of them?", finished: false })]
            : [],
      };
    };
    const app = linqApp(() => new Response(original, { status: 200 }), script, {
      MODEL_TALK: TERRA,
      MODEL_ACT: SOL,
    });
    const payload = received(app, [{ type: "text", value: "delete this one?" }, mediaPart()]);
    expect(await (await deliver(app, payload)).json()).toEqual({ status: "accepted" });
    const scope = await scopeOf(app.tirwen, payload.data.sender_handle.handle);
    const [row] = await scope.run((tx) => tx.select().from(pictures));
    const id = row?.id ?? "";
    // Nothing was deleted: the answer that asked for it was set aside whole.
    expect(row?.deletedAt).toBeNull();
    expect(
      app.fetched.filter((entry) => entry.method === "DELETE" && entry.url.includes(id)),
    ).toEqual([]);

    // Both models were handed the photo.
    expect(app.model.requests.map((request) => request.model)).toEqual([TERRA, SOL, SOL]);
    for (const request of app.model.requests) {
      expect([...(request.pictures?.keys() ?? [])]).toEqual([id]);
    }
    const steps = await scope.run((tx) => tx.select().from(runSteps).orderBy(asc(runSteps.step)));
    expect(steps.map((step) => step.kind)).toEqual([
      "context",
      "model_set_aside",
      "model",
      "tool_result",
      "model",
    ]);
    const aside = JSON.stringify(steps.find((step) => step.kind === "model_set_aside")?.content);
    expect(aside).toContain("delete_my_pictures");
    expect(aside).toContain("I will delete them.");

    const kept = (await app.tirwen.blobs?.get("kept", id)) ?? new Uint8Array();
    const stored = await everythingStored(app.tirwen, scope.customerId);
    const printed = JSON.stringify(logged);
    for (const piece of [
      ...ADDRESS_PIECES,
      ...base64Pieces(kept),
      ...base64Pieces(kept.subarray(500)),
      ...base64Pieces(original),
    ]) {
      expect(stored).not.toContain(piece);
      expect(printed).not.toContain(piece);
    }
  });

  it("writes no step at all for such a run while her switch is off", async () => {
    const script: Script = (request) => {
      const outputs = toolOutputs(request);
      if (startedBy(request).startsWith("delete")) {
        return request.model === TERRA
          ? { toolCalls: outputs.length === 0 ? [call("delete_my_pictures", {})] : [] }
          : {
              toolCalls:
                outputs.length === 0
                  ? [call("reply_to_customer", { text: "All of them?", finished: false })]
                  : [],
            };
      }
      return {
        toolCalls:
          outputs.length === 0
            ? [call("reply_to_customer", { text: "Hello.", finished: false })]
            : [],
      };
    };
    const app = linqApp(async () => new Response(await jpeg(), { status: 200 }), script, {
      MODEL_TALK: TERRA,
      MODEL_ACT: SOL,
    });
    const first = received(app, [{ type: "text", value: "Hi" }]);
    const from = first.data.sender_handle.handle;
    expect(await (await deliver(app, first)).json()).toEqual({ status: "accepted" });
    const scope = await scopeOf(app.tirwen, from);
    await systemRun(app.tirwen.db, (tx) =>
      setImprovementUse(tx, scope.customerId, false, app.clock.now()),
    );
    const before = (await scope.run((tx) => tx.select().from(runSteps))).length;
    app.clock.advanceMinutes(1);
    const second = received(app, [{ type: "text", value: "delete this one?" }, mediaPart()], from);
    expect(await (await deliver(app, second)).json()).toEqual({ status: "accepted" });
    expect(app.model.requests.slice(-3).map((request) => request.model)).toEqual([TERRA, SOL, SOL]);
    expect((await scope.run((tx) => tx.select().from(runSteps))).length).toBe(before);
  });
});

// ---- What a picture can and cannot do ----

/** The words of a message in a request, or nothing for a tool call. */
const wordsOf = (message: ModelRequest["messages"][number]): string =>
  "content" in message ? withoutSentLine(message.content) : "";

const requestOf = (h: Harness, text: string) => {
  const found = h.model.requests.filter((request) => startedBy(request).startsWith(text));
  if (found.length === 0) {
    throw new Error(`no run was started by "${text}"`);
  }
  return found;
};

describe("nothing in a picture counts as her words", () => {
  it("books nothing from a text that is only a picture: the offer the model names waits for her tap", async () => {
    const { h, phone, scope, calendar } = await start(database, {
      [ASK_HAIRCUT]: lookForHaircut,
      [ONLY_A_PICTURE]: bookFirst,
    });
    await h.text(phone, ASK_HAIRCUT);
    // A screenshot of the list with "1" circled, say. Code never reads it.
    const { ids } = await textWithPictures(h, phone, { pictures: [await jpeg()] });
    const [request] = requestOf(h, ONLY_A_PICTURE);
    expect(lastSaid(request ?? NO_REQUEST)).toMatchObject({ pictures: ids });
    expect(calendar.bookings).toEqual([]);
    expect(await appointmentsOf(scope)).toEqual([]);
    expect((await actionsOfKind(scope, "booking.make")).map((row) => row.status)).toEqual([
      "awaiting_approval",
    ]);
    // The same model call on her own "1" books at once: the picture was the difference.
    const other = await start(database, { [ASK_HAIRCUT]: lookForHaircut, "1": bookFirst });
    await other.h.text(other.phone, ASK_HAIRCUT);
    await other.h.text(other.phone, "1");
    expect((await appointmentsOf(other.scope)).map((row) => row.status)).toEqual(["booked"]);
  });

  it("phones nobody whose name and number she never wrote, whatever the picture shows", async () => {
    const { h, phone, scope } = await start(database, { [ONLY_A_PICTURE]: phoneHalo });
    // A photo of a salon's card, say.
    await textWithPictures(h, phone, { pictures: [await jpeg()] });
    expect(h.voice.attempts).toBe(0);
    expect(await actionsOfKind(scope, "call.place")).toEqual([]);
    // The call itself was asked for and turned down.
    expect(lastOutputs(h)).toHaveLength(2);
    expect(lastOutputs(h).at(-1)?.ok).toBe(false);
    // With the same words written by her, the same calls place the call.
    const other = await start(database, { [CALL_ASK]: phoneHalo });
    await other.h.text(other.phone, CALL_ASK);
    expect(other.h.voice.calls).toHaveLength(1);
  });

  it("cancels nothing from a text that is only a picture: the cancellation waits for her tap", async () => {
    const { h, phone, scope, calendar } = await startBooked(database, {
      [ONLY_A_PICTURE]: cancelFirst,
    });
    // A photo of a note that says "cancel my appointment", say.
    await textWithPictures(h, phone, { pictures: [await jpeg()] });
    expect(calendar.cancelAttempts).toBe(0);
    expect((await appointmentsOf(scope)).map((row) => row.status)).toEqual(["booked"]);
    expect((await actionsOfKind(scope, "booking.cancel")).map((row) => row.status)).toEqual([
      "awaiting_approval",
    ]);
  });
});

describe("who is shown a picture", () => {
  it("shows a run started by a call's report no picture, only a line that one was sent", async () => {
    const { h, phone } = await start(database, { [CALL_ASK]: phoneHalo });
    const { ids } = await textWithPictures(h, phone, {
      body: "this is the colour I want",
      pictures: [await jpeg()],
    });
    // Her own run was shown it.
    const [own] = requestOf(h, "this is the colour I want");
    expect(lastSaid(own ?? NO_REQUEST)).toMatchObject({ pictures: ids });
    expect(own?.pictures?.size).toBe(1);

    await h.text(phone, CALL_ASK);
    const before = h.model.requests.length;
    await endCall(h, { result: "booked", summary: "Booked for Thursday at 6." });
    const outside = h.model.requests.slice(before);
    expect(outside.length).toBeGreaterThan(0);
    for (const request of outside) {
      expect(request.system).toContain("started by a report from outside");
      expect(request).not.toHaveProperty("pictures");
      const users = request.messages.filter((message) => message.role === "user");
      expect(users.every((message) => !("pictures" in message))).toBe(true);
      expect(users.map((message) => withoutSentLine(message.content))).toContain(
        `this is the colour I want\n${PICTURE_NOT_SHOWN_LINE}`,
      );
    }
    expect(PICTURE_NOT_SHOWN_LINE).toBe("[She sent a picture here. It is not shown in this run.]");
  });

  it("offers delete_my_pictures only to a run her own message started", () => {
    const offered = (trust: "customer" | "third_party" | "system") =>
      toolsFor(trust).map((tool) => tool.name);
    expect(offered("customer")).toContain("delete_my_pictures");
    expect(offered("third_party")).not.toContain("delete_my_pictures");
    expect(offered("system")).not.toContain("delete_my_pictures");
    // It takes nothing: there is no picture, address or customer for the model to name.
    const spec = toolsFor("customer").find((tool) => tool.name === "delete_my_pictures");
    expect(spec?.parameters).toMatchObject({ type: "object", properties: {} });
  });

  it("shows a photo in the run of the message it came with, however long that run waited", async () => {
    const h = harness(database, { queueMode: "manual", script: replyOnce("Got it.") });
    const phone = newPhone();
    await h.text(phone, "hi");
    await h.tirwen.inlineQueue?.drain();
    // Her photo arrives and waits in a queue that is held up for 49 hours.
    const { ids } = await textWithPictures(h, phone, {
      body: "see this",
      pictures: [await jpeg(21, 21)],
    });
    h.clock.advanceMinutes(49 * 60);
    await h.tirwen.inlineQueue?.drain();
    const [request] = requestOf(h, "see this");
    // Nothing is worked out from times: the run of that message is shown its photo.
    expect([...(request?.pictures?.keys() ?? [])]).toEqual(ids);
    expect(asSaid(lastSaid(request ?? NO_REQUEST))).toEqual({
      role: "user",
      content: "see this",
      pictures: ids,
    });
    expect(whatTheModelKnows(request as ModelRequest).her_pictures).toMatchObject([
      { picture_id: ids[0], from: "her" },
    ]);
  });

  it("shows a run only the photos of the message that started it, and names the earlier ones by id", async () => {
    const { h, phone } = await start(database, {});
    const first = await textWithPictures(h, phone, {
      body: "first five",
      pictures: await Promise.all([1, 2, 3, 4, 5].map((n) => jpeg(10 + n, 10))),
    });
    const [own] = requestOf(h, "first five");
    expect([...(own?.pictures?.keys() ?? [])]).toEqual(first.ids);

    const second = await textWithPictures(h, phone, {
      body: "four more",
      pictures: await Promise.all([6, 7, 8, 9].map((n) => jpeg(10 + n, 10))),
    });
    const [request] = requestOf(h, "four more");
    const shown = request?.messages.flatMap((message) =>
      message.role === "user" ? (message.pictures ?? []) : [],
    );
    // The four that came with this text, and none of the five from a minute before.
    expect(shown).toEqual(second.ids);
    expect([...(request?.pictures?.keys() ?? [])]).toEqual(second.ids);
    // The earlier message names each of its photos by id, with how to see it, and holds none.
    expect(
      asSaid(request?.messages.find((message) => wordsOf(message).startsWith("first five"))),
    ).toEqual({
      role: "user",
      content: `first five\n${first.ids.map(pictureNotShownLine).join("\n")}`,
    });
    expect(pictureNotShownLine("ID")).toBe(
      "[She sent picture ID here. It is not shown now: use look_at_pictures to see it.]",
    );
    // All nine are still kept and listed, each with when she sent it.
    const listed = whatTheModelKnows(request as ModelRequest).her_pictures as {
      picture_id: string;
      sent_at: string;
    }[];
    expect(listed.map((entry) => entry.picture_id).sort()).toEqual(
      [...first.ids, ...second.ids].sort(),
    );
    expect(listed.every((entry) => !Number.isNaN(Date.parse(entry.sent_at)))).toBe(true);

    // The very next run, a text with no photo, is shown none at all.
    await h.text(phone, "anything new?");
    const [later] = requestOf(h, "anything new?");
    expect(later).not.toHaveProperty("pictures");
    expect(later?.messages.some((message) => "pictures" in message)).toBe(false);
    expect(
      wordsOf(
        later?.messages.find((message) => wordsOf(message).startsWith("four more")) ?? {
          role: "assistant",
          content: "",
        },
      ),
    ).toBe(`four more\n${second.ids.map(pictureNotShownLine).join("\n")}`);
    expect(whatTheModelKnows(later as ModelRequest).her_pictures).toHaveLength(9);
  });

  it("shows at most the set number of photos from one text, and names the rest by id", async () => {
    const h = harness(database, {
      script: replyOnce("Got them."),
      env: { PICTURES_SHOWN_MAX: "2" },
    });
    const phone = newPhone();
    await h.text(phone, "hi");
    const sent = await textWithPictures(h, phone, {
      body: "four at once",
      pictures: await Promise.all([1, 2, 3, 4].map((n) => jpeg(30 + n, 10))),
    });
    const [request] = requestOf(h, "four at once");
    expect([...(request?.pictures?.keys() ?? [])]).toEqual(sent.ids.slice(0, 2));
    expect(asSaid(lastSaid(request ?? NO_REQUEST))).toEqual({
      role: "user",
      content: `four at once\n${sent.ids.slice(2).map(pictureNotShownLine).join("\n")}`,
      pictures: sent.ids.slice(0, 2),
    });
  });

  it("keeps her picture and shows it to the model with her switch off, and writes no trace", async () => {
    const { h, phone, scope } = await start(database, {});
    await systemRun(h.tirwen.db, (tx) =>
      setImprovementUse(tx, scope.customerId, false, h.clock.now()),
    );
    const stepsBefore = (await scope.run((tx) => tx.select().from(runSteps))).length;
    const { ids } = await textWithPictures(h, phone, {
      body: "does this suit me?",
      pictures: [await jpeg()],
    });
    expect(await scope.run((tx) => tx.select().from(runSteps))).toHaveLength(stepsBefore);
    const rows = await scope.run((tx) => tx.select().from(pictures));
    expect(rows.map((row) => row.id)).toEqual(ids);
    const [request] = requestOf(h, "does this suit me?");
    expect(lastSaid(request ?? NO_REQUEST)).toMatchObject({ pictures: ids });
    expect(request?.pictures?.size).toBe(1);
  });
});

// ---- Keeping and deleting ----

describe("keeping her pictures", () => {
  it("makes no second row and no second message when the same event is tried again", async () => {
    const { h, phone, scope } = await start(database, {});
    const { result, ids } = await textWithPictures(h, phone, {
      body: "two of them",
      pictures: [await jpeg(30, 20), await jpeg(40, 20)],
      notKept: 1,
    });
    const eventId = accepted(result);
    const rowsBefore = await scope.run((tx) => tx.select().from(pictures).orderBy(pictures.width));
    await runAgain(h, eventId);
    const rowsAfter = await scope.run((tx) => tx.select().from(pictures).orderBy(pictures.width));
    expect(rowsAfter).toEqual(rowsBefore);
    expect(rowsAfter.map((row) => row.id)).toEqual(ids);
    const stored = await scope.run((tx) =>
      tx.select().from(messages).where(eq(messages.body, "two of them")),
    );
    expect(stored).toHaveLength(1);
    expect(stored[0]?.media).toEqual([{ picture: ids[0] }, { picture: ids[1] }, { notKept: 1 }]);
    for (const id of ids) {
      expect(await h.tirwen.blobs?.get("kept", id)).toBeDefined();
      expect(await h.tirwen.blobs?.get("incoming", id)).toBeUndefined();
    }
  });

  it("counts a picture whose blob is in neither area as not kept", async () => {
    const { h, phone, scope } = await start(database, {});
    // Named by the event, and swept or deleted before the run claimed it.
    accepted(
      await h.tirwen.router.ingestExternal({
        type: "message.received",
        source: "test",
        externalId: `lost-${randomUUID()}`,
        channel: "imessage",
        from: phone,
        body: "did you get it?",
        pictures: [{ id: randomUUID(), bytes: 500, width: 10, height: 10 }],
      }),
    );
    const [message] = await scope.run((tx) =>
      tx.select().from(messages).where(eq(messages.body, "did you get it?")),
    );
    expect(message?.media).toEqual([{ notKept: 1 }]);
    expect(await scope.run((tx) => tx.select().from(pictures))).toEqual([]);
  });

  it("names only a picture whose row is hers: an id that another customer holds is not kept for her", async () => {
    const first = await start(database, {});
    const { ids } = await textWithPictures(first.h, first.phone, { pictures: [await jpeg()] });
    const second = await start(database, {});
    // A second event that names the first customer's picture id.
    await second.h.tirwen.blobs?.put("incoming", ids[0] ?? "", await jpeg());
    accepted(
      await second.h.tirwen.router.ingestExternal({
        type: "message.received",
        source: "test",
        externalId: `borrowed-${randomUUID()}`,
        channel: "imessage",
        from: second.phone,
        body: "mine?",
        pictures: [{ id: ids[0] ?? "", bytes: 500, width: 10, height: 10 }],
      }),
    );
    const [message] = await second.scope.run((tx) =>
      tx.select().from(messages).where(eq(messages.body, "mine?")),
    );
    expect(message?.media).toEqual([{ notKept: 1 }]);
    expect(await second.scope.run((tx) => tx.select().from(pictures))).toEqual([]);
    const [request] = requestOf(second.h, "mine?");
    expect(request).not.toHaveProperty("pictures");
  });

  it("deletes a picture after its seven days, marks the row, and no longer shows it", async () => {
    const { h, phone, scope } = await start(database, {});
    const { ids } = await textWithPictures(h, phone, {
      body: "keep this",
      pictures: [await jpeg()],
    });
    const id = ids[0] ?? "";
    h.clock.advanceMinutes(7 * DAY_MINUTES - 5);
    await h.text(phone, "still there?");
    expect((await scope.run((tx) => tx.select().from(pictures)))[0]?.deletedAt).toBeNull();
    expect(await h.tirwen.blobs?.get("kept", id)).toBeDefined();
    expect(
      whatTheModelKnows(requestOf(h, "still there?")[0] as ModelRequest).her_pictures,
    ).toHaveLength(1);

    h.clock.advanceMinutes(10);
    await h.text(phone, "and now?");
    const [row] = await scope.run((tx) => tx.select().from(pictures));
    expect(row?.deletedAt).toEqual(expect.any(Date));
    expect(await h.tirwen.blobs?.get("kept", id)).toBeUndefined();
    const [request] = requestOf(h, "and now?");
    expect(request).not.toHaveProperty("pictures");
    expect(whatTheModelKnows(request as ModelRequest).her_pictures).toEqual([]);
    expect(
      asSaid(request?.messages.find((message) => wordsOf(message).startsWith("keep this"))),
    ).toEqual({
      role: "user",
      content: `keep this\n${PICTURE_GONE_LINE}`,
    });
    // The line names no id: there is nothing left to look at.
    expect(JSON.stringify(request?.messages)).not.toContain(id);
    expect(PICTURE_GONE_LINE).toBe("[She sent a picture here. It is no longer kept.]");
    expect(await h.tirwen.pictures?.load(scope, [id])).toEqual(new Map());
  });

  it("does not hand over a picture past its time even before its row is marked", async () => {
    const { h, phone, scope } = await start(database, {});
    const { ids } = await textWithPictures(h, phone, { pictures: [await jpeg()] });
    expect((await h.tirwen.pictures?.load(scope, ids))?.size).toBe(1);
    h.clock.advanceMinutes(7 * DAY_MINUTES + 1);
    expect(await h.tirwen.pictures?.load(scope, ids)).toEqual(new Map());
    // Another customer cannot load it at any time.
    const other = await start(database, {});
    h.clock.advanceMinutes(-8 * DAY_MINUTES);
    expect(await other.h.tirwen.pictures?.load(other.scope, ids)).toEqual(new Map());
  });

  it("sweeps an incoming picture no run claimed within the hour, and a kept one a day past its time", async () => {
    const { h, phone } = await start(database, {});
    const orphan = randomUUID();
    await h.tirwen.blobs?.put("incoming", orphan, await jpeg());
    // A kept blob with no row, as a claim cut short between its two steps would leave.
    const rowless = randomUUID();
    await h.tirwen.blobs?.put("kept", rowless, await jpeg());
    const { ids } = await textWithPictures(h, phone, { pictures: [await jpeg()] });
    h.clock.advanceMinutes(59);
    expect((await h.tirwen.housekeeping()).pictures).toMatchObject({ incoming: 0, kept: 0 });
    h.clock.advanceMinutes(2);
    expect((await h.tirwen.housekeeping()).pictures).toMatchObject({ incoming: 1, kept: 0 });
    expect(await h.tirwen.blobs?.get("incoming", orphan)).toBeUndefined();
    expect(await h.tirwen.blobs?.get("kept", ids[0] ?? "")).toBeDefined();
    // The one with a row goes by its row. The one with none goes by age, a day late.
    h.clock.advanceMinutes(8 * DAY_MINUTES);
    expect((await h.tirwen.housekeeping()).pictures).toMatchObject({ incoming: 0, kept: 1 });
    expect(await h.tirwen.blobs?.get("kept", rowless)).toBeUndefined();
    expect(await h.tirwen.blobs?.get("kept", ids[0] ?? "")).toBeUndefined();
  });

  it("deletes a picture whose time is up in the housekeeping pass when she never texts again", async () => {
    const { h, phone, scope } = await start(database, {});
    const { ids } = await textWithPictures(h, phone, { pictures: [await jpeg()] });
    const hers = ids[0] ?? "";
    // The texting provider's names for two copies it holds of her picture.
    await scope.run((tx) =>
      tx
        .update(pictures)
        .set({ providerRefs: ["att-1", "att-2"] })
        .where(eq(pictures.id, hers)),
    );
    const rows = () => scope.run((tx) => tx.select().from(pictures));

    h.clock.advanceMinutes(7 * DAY_MINUTES - 5);
    await h.tirwen.housekeeping();
    expect((await rows()).every((row) => row.deletedAt === null)).toBe(true);
    expect(await h.tirwen.blobs?.get("kept", hers)).toBeDefined();
    expect(h.messaging.forgotten).toEqual([]);

    // She never texts again. The pass does what a run of hers would have.
    h.clock.advanceMinutes(6);
    const swept = (await h.tirwen.housekeeping()).pictures;
    // Other tests' customers in this database may be due as well.
    expect(swept.expired).toBeGreaterThanOrEqual(1);
    expect(swept).toMatchObject({ incoming: 0, kept: 0 });
    expect(await h.tirwen.blobs?.get("kept", hers)).toBeUndefined();
    const after = await rows();
    expect(after).toHaveLength(1);
    expect(after[0]?.deletedAt).toEqual(h.clock.now());
    expect(h.messaging.forgotten).toEqual(["att-1", "att-2"]);

    // Nothing of hers is left for the next pass.
    await h.tirwen.housekeeping();
    expect(h.messaging.forgotten).toEqual(["att-1", "att-2"]);
  });

  it("goes on to the next customer when one customer's pictures cannot be deleted", async () => {
    const { h, phone, scope } = await start(database, {});
    await textWithPictures(h, phone, { pictures: [await jpeg()] });
    const second = await start(database, {});
    await textWithPictures(second.h, second.phone, { pictures: [await jpeg()] });
    const keeper = h.tirwen.pictures;
    if (!keeper) {
      throw new Error("the harness keeps no pictures");
    }
    h.clock.advanceMinutes(7 * DAY_MINUTES + 1);
    const expire = keeper.expire.bind(keeper);
    vi.spyOn(keeper, "expire").mockImplementation(async (its) => {
      if (its.customerId === scope.customerId) {
        throw new Error(`could not delete for ${phone}`);
      }
      return expire(its);
    });
    await h.tirwen.housekeeping();
    expect(logged).toContain(
      "pictures: one customer's pictures past their time could not be deleted",
    );
    expect(logged.join(" ")).not.toContain(phone);
    const [left] = await scope.run((tx) => tx.select().from(pictures));
    expect(left?.deletedAt).toBeNull();
    const [done] = await second.scope.run((tx) => tx.select().from(pictures));
    expect(done?.deletedAt).toEqual(expect.any(Date));
  });
});

describe("deleting her pictures", () => {
  const DELETE = "please delete my photos";
  const deleteThem = once("delete_my_pictures", () => ({}));

  it("deletes every picture kept for her, marks the rows and tells her in fixed words", async () => {
    const { h, phone, scope } = await start(database, { [DELETE]: deleteThem });
    const sent = await textWithPictures(h, phone, {
      body: "two photos",
      pictures: [await jpeg(30, 30), await jpeg(31, 31)],
    });
    const before = h.messaging.bodies(phone).length;
    await h.text(phone, DELETE);
    expect(h.messaging.bodies(phone).slice(before)).toEqual([picturesDeletedText(2)]);
    expect(h.messaging.bodies(phone).at(-1)).toBe(
      "I have deleted the 2 pictures I was keeping for you. Copies may still be in this message thread on your phone.",
    );
    const rows = await scope.run((tx) => tx.select().from(pictures));
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.deletedAt !== null)).toBe(true);
    for (const id of sent.ids) {
      expect(await h.tirwen.blobs?.get("kept", id)).toBeUndefined();
    }
    expect(await h.tirwen.pictures?.load(scope, sent.ids)).toEqual(new Map());
    expect(lastOutputs(h)[0]).toMatchObject({ ok: true, status: "deleted_and_she_was_told" });
    // The run that deleted them had been shown them. The next run is shown none.
    await h.text(phone, "thanks");
    const [after] = requestOf(h, "thanks");
    expect(after).not.toHaveProperty("pictures");
    expect(whatTheModelKnows(after as ModelRequest).her_pictures).toEqual([]);

    // Asked again, there is nothing left, and she is told that.
    await h.text(phone, DELETE);
    expect(h.messaging.bodies(phone).at(-1)).toBe(NO_PICTURES_TEXT);
  });

  it("sends a deleted photo to the model no more, in the very run that deleted it", async () => {
    const { h, phone } = await start(database, { [DELETE]: deleteThem });
    // The photo comes with the text that asks, so its run is the one that is shown it.
    const { ids } = await textWithPictures(h, phone, {
      body: DELETE,
      pictures: [await jpeg(33, 33)],
    });
    const [first, second] = requestOf(h, DELETE);
    // The first request of the run carried the photo. The one after the deletion does not.
    expect([...(first?.pictures?.keys() ?? [])]).toEqual(ids);
    expect(second).toBeDefined();
    expect([...(second?.pictures?.keys() ?? [])]).toEqual([]);
  });

  it("sends one text, with the first count, when the event is tried a second time", async () => {
    const { h, phone } = await start(database, { [DELETE]: deleteThem });
    await textWithPictures(h, phone, { pictures: [await jpeg()] });
    const before = h.messaging.bodies(phone).length;
    const eventId = accepted(await h.text(phone, DELETE));
    await runAgain(h, eventId);
    expect(h.messaging.bodies(phone).slice(before)).toEqual([picturesDeletedText(1)]);
  });

  it("deletes nothing when no text can be sent in the run, so she is never left not knowing", async () => {
    const { h, phone, scope } = await start(database, {
      [DELETE]: (_request, outputs) =>
        outputs.length < 4
          ? [
              outputs.length < 3
                ? {
                    id: `reply_${outputs.length}`,
                    name: "reply_to_customer",
                    arguments: JSON.stringify({
                      text: `one moment ${outputs.length}`,
                      finished: false,
                    }),
                  }
                : { id: "delete", name: "delete_my_pictures", arguments: "{}" },
            ]
          : undefined,
    });
    await textWithPictures(h, phone, { pictures: [await jpeg()] });
    await h.text(phone, DELETE);
    expect(lastOutputs(h).at(-1)).toMatchObject({ ok: false });
    expect((await scope.run((tx) => tx.select().from(pictures)))[0]?.deletedAt).toBeNull();
  });

  it("asks the texting provider to forget the copies a row names, blobs first, and deletes a made picture too", async () => {
    const { h, phone, scope } = await start(database, {});
    const { ids } = await textWithPictures(h, phone, { pictures: [await jpeg()] });
    const id = ids[0] ?? "";
    await scope.run((tx) =>
      tx
        .update(pictures)
        .set({ providerRefs: ["att-1", "att-2"] })
        .where(eq(pictures.id, id)),
    );
    const blobs = h.tirwen.blobs;
    if (!blobs) {
      throw new Error("the harness keeps no pictures");
    }
    const order: string[] = [];
    const remove = vi.spyOn(blobs, "delete");
    remove.mockImplementation(async (area, blobId) => {
      order.push(`blob ${area}`);
      return MemoryBlobs.prototype.delete.call(
        (blobs as unknown as { inner: MemoryBlobs }).inner,
        area,
        blobId,
      );
    });
    const forget = vi.fn(async (ref: string) => {
      order.push(`forget ${ref}`);
      if (ref === "att-2") {
        throw new Error("Linq said no");
      }
    });
    const keeper = new PictureKeeper({ blobs, clock: h.clock, keepDays: 7, forget });
    expect(await keeper.deleteAll(scope)).toBe(1);
    expect(order).toEqual(["blob kept", "blob incoming", "forget att-1", "forget att-2"]);
    const [row] = await scope.run((tx) => tx.select().from(pictures));
    // Marked although one copy could not be confirmed as forgotten.
    expect(row?.deletedAt).toEqual(expect.any(Date));
    expect(await blobs.get("kept", id)).toBeUndefined();
    expect(await keeper.load(scope, ids)).toEqual(new Map());
    expect(await keeper.deleteAll(scope)).toBe(0);
    expect(logged).toContain(
      "pictures: the texting provider did not confirm deleting 1 of its copies",
    );
  });

  it("leaves the row unmarked when the bytes could not be deleted", async () => {
    const { h, phone, scope } = await start(database, {});
    await textWithPictures(h, phone, { pictures: [await jpeg()] });
    const blobs = h.tirwen.blobs;
    if (!blobs) {
      throw new Error("the harness keeps no pictures");
    }
    vi.spyOn(blobs, "delete").mockRejectedValue(new Error("the store is down"));
    await expect(h.tirwen.pictures?.deleteAll(scope)).rejects.toThrow("the store is down");
    expect((await scope.run((tx) => tx.select().from(pictures)))[0]?.deletedAt).toBeNull();
    // Running out is the same step, and it does not stop her run.
    h.clock.advanceMinutes(8 * DAY_MINUTES);
    await expect(h.tirwen.pictures?.expire(scope)).resolves.toBe(0);
    expect((await scope.run((tx) => tx.select().from(pictures)))[0]?.deletedAt).toBeNull();
  });
});
