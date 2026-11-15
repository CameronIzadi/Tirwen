// The Linq adapter's send side for pictures: a picture by address, a picture handed over
// as bytes by Linq's upload route, and forgetMedia. Written from Linq's documentation as a
// research helper read it on 2026-11-15. None of this has met the live service.
// Nothing here reaches the network: every request goes to a fetch the test made.

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { FakeMessaging } from "../src/channels/fake.js";
import { LinqMessaging } from "../src/channels/linq.js";
import {
  DefiniteFailure,
  type OutboundMedia,
  type OutboundMessage,
} from "../src/channels/types.js";

// Made up for these tests. None of them is a real key, number or address.
const API_KEY = "linq-test-key-that-must-not-leak";
const OUR_NUMBER = "+15550109999";
const HER_NUMBER = "+15550101234";
const BASE = "https://api.linqapp.com/api/partner";
const CHATS_URL = `${BASE}/v3/chats`;
const ATTACHMENTS_URL = `${BASE}/v3/attachments`;
const UPLOAD_HOST = "https://uploads.example-store.test";
const MESSAGE_ID = "11111111-2222-4333-8444-555555555555";
const KEY = "event:abc:products:1";
const LINQ_WORDS = "Attachment quota exceeded for partner acme, see the dashboard";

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

interface Call {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
  redirect: unknown;
}

const attachmentId = (n: number) => `aaaaaaaa-0000-4000-8000-00000000000${n}`;
const uploadUrl = (n: number) =>
  `${UPLOAD_HOST}/attachments/${attachmentId(n)}?X-Amz-Signature=signed-secret-${n}`;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** Linq's error body, in Linq's own form. */
const linqError = (status: number, code: number) =>
  json(status, {
    success: false,
    error: { status, code, message: LINQ_WORDS, doc_url: "https://docs.linqapp.com/x" },
  });

const sentOk = () => json(201, { chat: { id: "chat-1", message: { id: MESSAGE_ID } } });

/** What Linq answers to a request for a place to put a file. */
function slot(n: number, size: number, over: Record<string, unknown> = {}): Response {
  return json(200, {
    attachment_id: attachmentId(n),
    upload_url: uploadUrl(n),
    download_url: `https://cdn.linqapp.com/uploads/partner/${attachmentId(n)}/photo.jpg`,
    http_method: "PUT",
    expires_at: "2026-11-15T10:45:00Z",
    required_headers: { "Content-Type": "image/jpeg", "Content-Length": String(size) },
    ...over,
  });
}

type Answer = (call: Call, nth: number) => Response | Promise<Response>;

/**
 * A stand-in for Linq and for the store behind its upload addresses. By default every
 * request succeeds. A test replaces the answer to one kind of request.
 */
function fakeLinq(
  over: { slot?: Answer; put?: Answer; send?: Answer; drop?: Answer; other?: Answer } = {},
) {
  const calls: Call[] = [];
  const counts = { slot: 0, put: 0, send: 0, drop: 0 };
  const fn = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const call: Call = {
      method,
      url,
      headers: { ...(init?.headers as Record<string, string>) },
      body: typeof init?.body === "string" ? JSON.parse(init.body) : init?.body,
      redirect: init?.redirect,
    };
    calls.push(call);
    if (method === "POST" && url === ATTACHMENTS_URL) {
      counts.slot += 1;
      const size = (call.body as { size_bytes: number }).size_bytes;
      return over.slot ? over.slot(call, counts.slot) : slot(counts.slot, size);
    }
    if (method === "PUT") {
      counts.put += 1;
      return over.put ? over.put(call, counts.put) : new Response(null, { status: 200 });
    }
    if (method === "DELETE" && url.startsWith(`${ATTACHMENTS_URL}/`)) {
      counts.drop += 1;
      return over.drop ? over.drop(call, counts.drop) : new Response(null, { status: 204 });
    }
    if (method === "POST" && url === CHATS_URL) {
      counts.send += 1;
      return over.send ? over.send(call, counts.send) : sentOk();
    }
    if (over.other) {
      return over.other(call, 0);
    }
    throw new Error(`an unexpected request: ${method} ${url}`);
  }) as typeof fetch;
  return { fn, calls, counts };
}

function adapter(fetchFn: typeof fetch, timeoutMs?: number): LinqMessaging {
  return new LinqMessaging({
    apiKey: API_KEY,
    fromNumber: OUR_NUMBER,
    fetch: fetchFn,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  });
}

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5, 6]);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 9, 9, 9]);

function picture(n: number, over: Record<string, unknown> = {}): OutboundMedia {
  return {
    bytes: JPEG,
    mediaType: "image/jpeg",
    filename: `tirwen-picture-${n}.jpg`,
    pictureId: `picture-${n}`,
    ...over,
  } as OutboundMedia;
}

function message(media: OutboundMedia[]): OutboundMessage {
  return { to: HER_NUMBER, channel: "imessage", body: "Here they are.", media };
}

/** What a failed send threw, with a check that it gives nothing away. */
async function failure(work: Promise<unknown>): Promise<Error> {
  const error = await work.then(
    () => new Error("the send did not fail"),
    (thrown: unknown) => thrown as Error,
  );
  for (const secret of [
    API_KEY,
    LINQ_WORDS,
    "quota",
    UPLOAD_HOST,
    "uploads.",
    "signed-secret",
    "https://",
    "cdn.",
  ]) {
    expect(error.message).not.toContain(secret);
  }
  expect(JSON.stringify(error)).not.toContain(API_KEY);
  return error;
}

describe("a picture by address", () => {
  it("goes as a media part after the text, with nothing uploaded", async () => {
    const linq = fakeLinq();
    const result = await adapter(linq.fn).send(
      message([
        { url: "https://img.tirwen.test/p/a.jpg" },
        { url: "https://img.tirwen.test/p/b.png" },
      ]),
      KEY,
    );
    expect(result).toEqual({ providerRef: MESSAGE_ID });
    expect(linq.calls).toHaveLength(1);
    expect(linq.calls[0]?.body).toEqual({
      from: OUR_NUMBER,
      to: [HER_NUMBER],
      message: {
        parts: [
          { type: "text", value: "Here they are." },
          { type: "media", url: "https://img.tirwen.test/p/a.jpg" },
          { type: "media", url: "https://img.tirwen.test/p/b.png" },
        ],
        idempotency_key: KEY,
      },
    });
  });

  it("refuses an address that is not https, and more than forty, before anything is sent", async () => {
    const linq = fakeLinq();
    const plain = await failure(
      adapter(linq.fn).send(message([{ url: "http://img.tirwen.test/p/a.jpg" }]), KEY),
    );
    expect(plain).toBeInstanceOf(DefiniteFailure);
    const many = Array.from({ length: 41 }, (_, i) => ({
      url: `https://img.tirwen.test/${i}.jpg`,
    }));
    expect(await failure(adapter(linq.fn).send(message(many), KEY))).toBeInstanceOf(
      DefiniteFailure,
    );
    expect(linq.calls).toEqual([]);
    // Forty is allowed.
    await adapter(linq.fn).send(message(many.slice(0, 40)), KEY);
    expect(linq.calls).toHaveLength(1);
  });
});

describe("a picture handed over as bytes", () => {
  it("makes three requests in order: a place for the file, the bytes, then the message", async () => {
    const linq = fakeLinq();
    const result = await adapter(linq.fn).send(message([picture(1)]), KEY);

    expect(linq.calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      `POST ${ATTACHMENTS_URL}`,
      `PUT ${uploadUrl(1)}`,
      `POST ${CHATS_URL}`,
    ]);
    const [ask, put, send] = linq.calls;

    expect(ask?.headers).toEqual({
      Authorization: `Bearer ${API_KEY}`,
      "Content-Type": "application/json",
    });
    expect(ask?.body).toEqual({
      filename: "tirwen-picture-1.jpg",
      content_type: "image/jpeg",
      size_bytes: JPEG.length,
    });

    // Exactly the headers Linq's answer named, and no credential of ours.
    expect(put?.headers).toEqual({
      "Content-Type": "image/jpeg",
      "Content-Length": String(JPEG.length),
    });
    expect(JSON.stringify(put?.headers).toLowerCase()).not.toContain("authorization");
    expect(JSON.stringify(put?.headers)).not.toContain(API_KEY);
    expect(put?.body).toBe(JPEG);

    expect(send?.headers).toEqual({
      Authorization: `Bearer ${API_KEY}`,
      "Content-Type": "application/json",
    });
    expect(send?.body).toEqual({
      from: OUR_NUMBER,
      to: [HER_NUMBER],
      message: {
        parts: [
          { type: "text", value: "Here they are." },
          { type: "media", attachment_id: attachmentId(1) },
        ],
        idempotency_key: KEY,
      },
    });
    // No request follows a redirect: a redirect could carry the key or the bytes elsewhere.
    expect(linq.calls.map((call) => call.redirect)).toEqual(["error", "error", "error"]);

    expect(result).toEqual({
      providerRef: MESSAGE_ID,
      mediaRefs: [{ pictureId: "picture-1", ref: attachmentId(1) }],
    });
  });

  it("keeps the pictures in the order given, by address and by bytes mixed", async () => {
    const linq = fakeLinq({
      slot: (call, nth) =>
        slot(nth, (call.body as { size_bytes: number }).size_bytes, {
          required_headers: {
            "Content-Type": (call.body as { content_type: string }).content_type,
          },
        }),
    });
    const result = await adapter(linq.fn).send(
      message([
        picture(1),
        { url: "https://img.tirwen.test/p/a.jpg" },
        picture(2, { bytes: PNG, mediaType: "image/png", filename: "tirwen-picture-2.png" }),
      ]),
      KEY,
    );
    expect(linq.calls.map((call) => call.method)).toEqual(["POST", "PUT", "POST", "PUT", "POST"]);
    expect(linq.calls[2]?.body).toEqual({
      filename: "tirwen-picture-2.png",
      content_type: "image/png",
      size_bytes: PNG.length,
    });
    expect(linq.calls[3]?.headers).toEqual({ "Content-Type": "image/png" });
    expect(linq.calls[3]?.body).toBe(PNG);
    const parts = (linq.calls[4]?.body as { message: { parts: unknown[] } } | undefined)?.message
      .parts;
    expect(parts).toEqual([
      { type: "text", value: "Here they are." },
      { type: "media", attachment_id: attachmentId(1) },
      { type: "media", url: "https://img.tirwen.test/p/a.jpg" },
      { type: "media", attachment_id: attachmentId(2) },
    ]);
    expect(result.mediaRefs).toEqual([
      { pictureId: "picture-1", ref: attachmentId(1) },
      { pictureId: "picture-2", ref: attachmentId(2) },
    ]);
  });

  it.each([
    ["a WebP", { mediaType: "image/webp" }],
    ["a GIF", { mediaType: "image/gif" }],
    ["an SVG", { mediaType: "image/svg+xml" }],
    ["no bytes", { bytes: new Uint8Array(0) }],
    ["bytes that are not bytes", { bytes: "ZmFrZQ==" }],
    ["more than 15 MB", { bytes: new Uint8Array(15 * 1024 * 1024 + 1) }],
    ["a file name with a path in it", { filename: "../../etc/passwd.jpg" }],
    ["a file name with her name in it", { filename: "jane doe photo.jpg" }],
  ])("refuses %s before any request is made", async (_what, over) => {
    const linq = fakeLinq();
    const error = await failure(adapter(linq.fn).send(message([picture(1, over)]), KEY));
    expect(error).toBeInstanceOf(DefiniteFailure);
    expect(linq.calls).toEqual([]);
  });

  it("takes ten pictures as bytes and refuses eleven", async () => {
    const linq = fakeLinq();
    const eleven = Array.from({ length: 11 }, (_, i) => picture(i + 1));
    expect(await failure(adapter(linq.fn).send(message(eleven), KEY))).toBeInstanceOf(
      DefiniteFailure,
    );
    expect(linq.calls).toEqual([]);
    const tenIds = fakeLinq({
      slot: (call, nth) =>
        slot(1, (call.body as { size_bytes: number }).size_bytes, {
          attachment_id: `aaaaaaaa-0000-4000-8000-0000000000${String(nth).padStart(2, "0")}`,
        }),
    });
    const result = await adapter(tenIds.fn).send(message(eleven.slice(0, 10)), KEY);
    expect(result.mediaRefs).toHaveLength(10);
    expect(tenIds.counts).toMatchObject({ slot: 10, put: 10, send: 1 });
  });

  describe("a failure before the message is offered is a clear one, and what was uploaded is removed", () => {
    it("Linq refuses to make a place for the file, in its own form", async () => {
      const linq = fakeLinq({ slot: () => linqError(400, 5005) });
      const error = await failure(adapter(linq.fn).send(message([picture(1)]), KEY));
      expect(error).toBeInstanceOf(DefiniteFailure);
      expect(error.message).toBe(
        "not sent to Linq: Linq did not take a picture: HTTP 400, Linq code 5005",
      );
      expect(linq.counts).toMatchObject({ put: 0, send: 0, drop: 0 });
    });

    it("Linq answers an error that is not in its form", async () => {
      const linq = fakeLinq({
        slot: () => new Response(`<html>${LINQ_WORDS}</html>`, { status: 502 }),
      });
      const error = await failure(adapter(linq.fn).send(message([picture(1)]), KEY));
      expect(error).toBeInstanceOf(DefiniteFailure);
      expect(error.message).toBe("not sent to Linq: Linq did not take a picture: HTTP 502");
      expect(linq.counts).toMatchObject({ put: 0, send: 0 });
    });

    it.each([
      ["no attachment id", { attachment_id: undefined }],
      ["an attachment id that is not a UUID", { attachment_id: "../chats" }],
      ["no upload address", { upload_url: undefined }],
      ["no headers", { required_headers: undefined }],
      ["headers that are not text", { required_headers: { "Content-Length": 10 } }],
      ["a method other than PUT", { http_method: "POST" }],
      ["no method", { http_method: undefined }],
    ])("Linq's answer has %s", async (_what, over) => {
      const linq = fakeLinq({ slot: () => slot(1, JPEG.length, over) });
      const error = await failure(adapter(linq.fn).send(message([picture(1)]), KEY));
      expect(error).toBeInstanceOf(DefiniteFailure);
      expect(error.message).toBe(
        "not sent to Linq: Linq answered HTTP 200 without a usable place to put a picture",
      );
      expect(linq.counts).toMatchObject({ put: 0, send: 0 });
    });

    it.each([
      ["plain http", "http://uploads.example-store.test/a?sig=1"],
      ["a user name and password", "https://user:pass@uploads.example-store.test/a?sig=1"],
      ["no scheme", "uploads.example-store.test/a"],
      ["a file address", "file:///tmp/a"],
      ["nothing an address parser accepts", "https://"],
    ])("the upload address is %s", async (_what, address) => {
      const linq = fakeLinq({ slot: () => slot(1, JPEG.length, { upload_url: address }) });
      const error = await failure(adapter(linq.fn).send(message([picture(1)]), KEY));
      expect(error).toBeInstanceOf(DefiniteFailure);
      expect(error.message).toBe(
        "not sent to Linq: the place Linq gave to put a picture is not a plain https address",
      );
      // The bytes went nowhere, and the record Linq made of the attachment is removed.
      expect(linq.counts).toMatchObject({ put: 0, send: 0, drop: 1 });
      expect(linq.calls.at(-1)).toMatchObject({
        method: "DELETE",
        url: `${ATTACHMENTS_URL}/${attachmentId(1)}`,
      });
    });

    it.each([
      ["our key is asked for", { Authorization: "Bearer x" }],
      ["a cookie is asked for", { cookie: "a=b" }],
      ["another host is named", { Host: "evil.test" }],
      ["a header's value starts a second header", { "Content-Type": "image/jpeg\r\nX-Evil: 1" }],
      ["a header's name is not a plain one", { "Content Type": "image/jpeg" }],
    ])("the headers cannot be sent: %s", async (_what, headers) => {
      const linq = fakeLinq({
        slot: () => slot(1, JPEG.length, { required_headers: headers }),
      });
      const error = await failure(adapter(linq.fn).send(message([picture(1)]), KEY));
      expect(error).toBeInstanceOf(DefiniteFailure);
      expect(linq.counts).toMatchObject({ put: 0, send: 0, drop: 1 });
    });

    it("the store does not take the bytes", async () => {
      const linq = fakeLinq({
        put: () =>
          new Response(`<Error>SignatureDoesNotMatch ${LINQ_WORDS}</Error>`, { status: 403 }),
      });
      const error = await failure(adapter(linq.fn).send(message([picture(1)]), KEY));
      expect(error).toBeInstanceOf(DefiniteFailure);
      expect(error.message).toBe(
        "not sent to Linq: the place Linq gave did not take a picture's bytes: HTTP 403",
      );
      expect(linq.counts).toMatchObject({ send: 0, drop: 1 });
    });

    it("the connection breaks while asking for a place", async () => {
      const linq = fakeLinq({
        slot: () => {
          throw new Error(`ECONNRESET talking to ${ATTACHMENTS_URL} with ${API_KEY}`);
        },
      });
      const error = await failure(adapter(linq.fn).send(message([picture(1)]), KEY));
      expect(error).toBeInstanceOf(DefiniteFailure);
      expect(error.message).toBe("not sent to Linq: handing a picture to Linq failed on the way");
      expect(linq.counts).toMatchObject({ put: 0, send: 0, drop: 0 });
    });

    it("the connection breaks while the bytes are sent", async () => {
      const linq = fakeLinq({
        put: () => {
          throw new Error(`socket hang up on ${uploadUrl(1)}`);
        },
      });
      const error = await failure(adapter(linq.fn).send(message([picture(1)]), KEY));
      expect(error).toBeInstanceOf(DefiniteFailure);
      expect(error.message).toBe("not sent to Linq: handing a picture to Linq failed on the way");
      expect(linq.counts).toMatchObject({ send: 0, drop: 1 });
    });

    it("the second of two pictures fails: both are removed and no message is offered", async () => {
      const linq = fakeLinq({
        put: (_call, nth) => new Response(null, { status: nth === 2 ? 500 : 200 }),
      });
      const error = await failure(adapter(linq.fn).send(message([picture(1), picture(2)]), KEY));
      expect(error).toBeInstanceOf(DefiniteFailure);
      expect(linq.counts).toMatchObject({ slot: 2, put: 2, send: 0, drop: 2 });
      const dropped = linq.calls.filter((call) => call.method === "DELETE");
      expect(dropped.map((call) => call.url).sort()).toEqual([
        `${ATTACHMENTS_URL}/${attachmentId(1)}`,
        `${ATTACHMENTS_URL}/${attachmentId(2)}`,
      ]);
      for (const call of dropped) {
        expect(call.headers).toEqual({ Authorization: `Bearer ${API_KEY}` });
        expect(call.redirect).toBe("error");
      }
    });

    it("the removal itself fails: the first failure is still the one reported", async () => {
      const linq = fakeLinq({
        put: () => new Response(null, { status: 500 }),
        drop: () => {
          throw new Error(`could not delete, key ${API_KEY}`);
        },
      });
      const error = await failure(adapter(linq.fn).send(message([picture(1)]), KEY));
      expect(error).toBeInstanceOf(DefiniteFailure);
      expect(error.message).toBe(
        "not sent to Linq: the place Linq gave did not take a picture's bytes: HTTP 500",
      );
    });

    it("the upload takes longer than the send's one time limit", async () => {
      const linq = fakeLinq({ put: () => new Promise<Response>(() => {}) });
      const started = Date.now();
      const error = await failure(adapter(linq.fn, 60).send(message([picture(1)]), KEY));
      expect(error).toBeInstanceOf(DefiniteFailure);
      expect(error.message).toBe("not sent to Linq: Linq did not take a picture in time");
      expect(linq.counts.send).toBe(0);
      // It did not wait for the removal: the limit had already passed.
      expect(Date.now() - started).toBeLessThan(2000);
      expect(linq.counts.drop).toBe(1);
    });
  });

  describe("the message request keeps the rules it had", () => {
    it("a clear refusal is a definite failure, and the unused uploads are removed", async () => {
      const linq = fakeLinq({ send: () => linqError(403, 2024) });
      const error = await failure(adapter(linq.fn).send(message([picture(1)]), KEY));
      expect(error).toBeInstanceOf(DefiniteFailure);
      expect(error.message).toBe(
        "Linq refused the text and nothing was queued: HTTP 403, Linq code 2024",
      );
      expect(linq.counts).toMatchObject({ slot: 1, put: 1, send: 1, drop: 1 });
    });

    it("an answer that is not a clear refusal leaves the outcome unknown, and removes nothing", async () => {
      for (const answer of [
        () => linqError(404, 2007),
        () => new Response("oops", { status: 500 }),
        () => {
          throw new Error("socket closed");
        },
      ]) {
        const linq = fakeLinq({ send: answer });
        const error = await failure(adapter(linq.fn).send(message([picture(1)]), KEY));
        expect(error).not.toBeInstanceOf(DefiniteFailure);
        expect(error.message).toContain("not known whether the text went out");
        // The text may have gone out with the picture, so Linq's copy is left alone.
        expect(linq.counts).toMatchObject({ send: 1, drop: 0 });
      }
    });

    it("a slow message request is unknown, inside the same one time limit", async () => {
      const linq = fakeLinq({ send: () => new Promise<Response>(() => {}) });
      const error = await failure(adapter(linq.fn, 60).send(message([picture(1)]), KEY));
      expect(error).not.toBeInstanceOf(DefiniteFailure);
      expect(error.message).toBe(
        "Linq did not answer in time, so it is not known whether the text went out",
      );
      expect(linq.counts.drop).toBe(0);
    });
  });
});

describe("the texting stand-in", () => {
  it("names a copy for each picture given as bytes, and records what it is asked to forget", async () => {
    const stand = new FakeMessaging();
    const plain = await stand.send(message([{ url: "https://img.tirwen.test/p/a.jpg" }]), KEY);
    expect(plain.mediaRefs).toBeUndefined();
    const result = await stand.send(
      message([picture(1), { url: "https://img.tirwen.test/p/a.jpg" }, picture(2)]),
      KEY,
    );
    expect(result.mediaRefs?.map((held) => held.pictureId)).toEqual(["picture-1", "picture-2"]);
    const refs = result.mediaRefs?.map((held) => held.ref) ?? [];
    expect(new Set(refs).size).toBe(2);
    // It keeps the whole message it was given, pictures included.
    expect(stand.sent.at(-1)?.message.media).toHaveLength(3);

    await stand.forgetMedia(refs[0] ?? "");
    expect(stand.forgotten).toEqual([refs[0]]);
    stand.forgetMode = "fail";
    await expect(stand.forgetMedia(refs[1] ?? "")).rejects.toThrow();
    expect(stand.forgotten).toEqual([refs[0]]);
  });
});

describe("forgetMedia", () => {
  it("asks Linq to delete the attachment, and takes 204 and 404 as gone", async () => {
    for (const status of [204, 404]) {
      const linq = fakeLinq({ drop: () => new Response(null, { status }) });
      await adapter(linq.fn).forgetMedia(attachmentId(3));
      expect(linq.calls).toHaveLength(1);
      expect(linq.calls[0]).toMatchObject({
        method: "DELETE",
        url: `${ATTACHMENTS_URL}/${attachmentId(3)}`,
        headers: { Authorization: `Bearer ${API_KEY}` },
        redirect: "error",
      });
    }
  });

  it.each([500, 401, 403, 200, 302])("throws fixed wording for HTTP %i", async (status) => {
    const linq = fakeLinq({ drop: () => linqError(status, 2005) });
    const error = await failure(adapter(linq.fn).forgetMedia(attachmentId(3)));
    expect(error.message).toBe(`Linq did not remove its copy of a picture: HTTP ${status}`);
  });

  it("throws fixed wording when the request fails on the way or takes too long", async () => {
    const broken = fakeLinq({
      drop: () => {
        throw new Error(`ENOTFOUND ${BASE} ${API_KEY}`);
      },
    });
    const first = await failure(adapter(broken.fn).forgetMedia(attachmentId(3)));
    expect(first.message).toContain("failed on the way");
    const slow = fakeLinq({ drop: () => new Promise<Response>(() => {}) });
    const second = await failure(adapter(slow.fn, 40).forgetMedia(attachmentId(3)));
    expect(second.message).toContain("did not answer in time");
  });

  it.each([
    "",
    "not-a-uuid",
    "../chats",
    `${attachmentId(3)}/../../chats`,
    `${attachmentId(3)}?force=1`,
    "https://cdn.linqapp.com/x.jpg",
  ])("asks nothing of Linq for a name that is not a UUID: %j", async (ref) => {
    const linq = fakeLinq();
    const error = await failure(adapter(linq.fn).forgetMedia(ref));
    expect(error.message).toBe(
      "not asked of Linq: the name of its copy of a picture is not a UUID",
    );
    expect(linq.calls).toEqual([]);
  });
});
