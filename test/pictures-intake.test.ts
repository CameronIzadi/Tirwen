// The picture intake: what is fetched, from where, and what is left behind when a picture
// is not kept (docs/pictures.md, "What is kept of a picture she sends"). Every fetch here
// is one the test made.

import { randomUUID } from "node:crypto";
import sharp from "sharp";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryBlobs, SealedBlobs } from "../src/pictures/blobs.js";
import { PictureIntake, type PictureIntakeOptions } from "../src/pictures/intake.js";
import { Vault } from "../src/secrets/vault.js";
import {
  avif,
  avifCalledGenericHeif,
  avifWithSequenceBrand,
  gif,
  jpeg,
  noisyJpeg,
  png,
  startsLikeJpeg,
} from "./pictures-helpers.js";

const HOST = "cdn.linqapp.com";
const SIGNATURE = "signature=s3cr3t-Sig-9f8e7d6c5b4a";
const address = (name: string) => `https://${HOST}/attachments/abc12345/${name}?${SIGNATURE}`;

const realFetch = vi.fn(() => {
  throw new Error("a test reached the real fetch");
});
let logged: string[];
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

type Answer = (url: string, init: RequestInit) => Response | Promise<Response>;

function setup(answer: Answer, options: Partial<PictureIntakeOptions> = {}) {
  const raw = new MemoryBlobs();
  const blobs = new SealedBlobs(raw, Vault.ephemeral());
  const fetched: { url: string; init: RequestInit }[] = [];
  const fn = (async (input: unknown, init?: RequestInit) => {
    fetched.push({ url: String(input), init: init ?? {} });
    return answer(String(input), init ?? {});
  }) as typeof fetch;
  const intake = new PictureIntake({
    blobs,
    hosts: [HOST],
    maxBytes: 15_000_000,
    maxPerText: 6,
    fetch: fn,
    ...options,
  });
  return { intake, raw, blobs, fetched };
}

const photo = async (bytes?: Uint8Array) =>
  new Response(bytes ?? (await jpeg()), {
    status: 200,
    headers: { "content-type": "image/jpeg" },
  });

/** Nothing the intake said or handed back may hold any part of an address. */
function holdsNoAddress(...values: unknown[]): void {
  const text = JSON.stringify([...values, logged]);
  for (const piece of [HOST, "attachments/abc12345", "s3cr3t", "signature", "https:", ".jpg"]) {
    expect(text).not.toContain(piece);
  }
}

describe("taking the pictures of a text", () => {
  it("fetches each address once, exactly as it came, with no header of ours and no redirect followed", async () => {
    const { intake, raw, blobs, fetched } = setup(() => photo());
    const url = address("photo.jpg");
    const taken = await intake.take([{ url, id: randomUUID() }], 1);
    expect(fetched).toHaveLength(1);
    expect(fetched[0]?.url).toBe(url);
    expect(fetched[0]?.init.redirect).toBe("error");
    expect(fetched[0]?.init.method).toBe("GET");
    expect(fetched[0]?.init.headers).toBeUndefined();
    expect(fetched[0]?.init.body).toBeUndefined();
    expect(fetched[0]?.init.signal).toBeInstanceOf(AbortSignal);

    expect(taken.notKept).toBe(0);
    expect(taken.pictures).toHaveLength(1);
    const [picture] = taken.pictures;
    expect(Object.keys(picture ?? {}).sort()).toEqual(["bytes", "height", "id", "width"]);
    expect(picture?.id).toMatch(/^[0-9a-f-]{36}$/);
    expect([picture?.width, picture?.height]).toEqual([64, 48]);
    // In the incoming area, sealed, and a JPEG again once opened.
    expect(raw.count("incoming")).toBe(1);
    expect(raw.count("kept")).toBe(0);
    const kept = await blobs.get("incoming", picture?.id ?? "");
    expect(kept && startsLikeJpeg(kept)).toBe(true);
    expect(kept?.length).toBe(picture?.bytes);
    expect(startsLikeJpeg((await raw.get("incoming", picture?.id ?? "")) ?? new Uint8Array())).toBe(
      false,
    );
    expect(logged).toEqual(["pictures: 1 of 1 attachments kept"]);
    holdsNoAddress(taken);
  });

  it("keeps what was re-encoded, not what arrived", async () => {
    const original = new Uint8Array(
      await sharp({ create: { width: 60, height: 30, channels: 3, background: "#336699" } })
        .withExifMerge({ IFD0: { Make: "TestPhone" } })
        .jpeg()
        .toBuffer(),
    );
    const { intake, blobs } = setup(() => photo(original));
    const taken = await intake.take([{ url: address("p.jpg") }], 1);
    const kept = await blobs.get("incoming", taken.pictures[0]?.id ?? "");
    expect(Buffer.from(original).includes("TestPhone")).toBe(true);
    expect(Buffer.from(kept ?? []).includes("TestPhone")).toBe(false);
    expect((await sharp(kept).metadata()).exif).toBeUndefined();
  });

  it("keeps an AVIF, the kind of file a picture saved from a web page is, as a sealed JPEG", async () => {
    const original = await avif();
    const { intake, raw, blobs } = setup(
      () => new Response(original, { status: 200, headers: { "content-type": "image/avif" } }),
    );
    const taken = await intake.take([{ url: address("saved.avif"), id: randomUUID() }], 1);
    expect(taken.notKept).toBe(0);
    expect(taken.pictures).toHaveLength(1);
    const [picture] = taken.pictures;
    expect([picture?.width, picture?.height]).toEqual([64, 48]);
    expect(raw.count("incoming")).toBe(1);
    const kept = await blobs.get("incoming", picture?.id ?? "");
    expect(kept && startsLikeJpeg(kept)).toBe(true);
    expect(kept?.length).toBe(picture?.bytes);
    expect((await sharp(kept).metadata()).format).toBe("jpeg");
    expect(logged).toEqual(["pictures: 1 of 1 attachments kept"]);
    holdsNoAddress(taken);
  });

  it("keeps an AVIF that calls itself generic HEIF, and no library's words reach the console", async () => {
    const generic = avifCalledGenericHeif(await avif());
    const { intake, raw } = setup(() => new Response(generic, { status: 200 }));
    const taken = await intake.take([{ url: address("saved.heif") }], 1);
    expect(taken.notKept).toBe(0);
    expect(raw.count("incoming")).toBe(1);
    // It used to go to the HEIC decoder, which wrote libheif's own sentence here.
    expect(logged).toEqual(["pictures: 1 of 1 attachments kept"]);
  });

  it("does not keep an animated AVIF, and the log names what it was", async () => {
    const animated = avifWithSequenceBrand(await avif());
    const { intake, raw } = setup(() => new Response(animated, { status: 200 }));
    const taken = await intake.take([{ url: address("moving.avif") }], 1);
    expect(taken).toEqual({ pictures: [], notKept: 1, providerRefs: [] });
    expect(raw.count("incoming")).toBe(0);
    expect(logged).toEqual([
      `pictures: an attachment was not kept: not_a_photo_type, its bytes are image/avif-sequence (${animated.length} bytes)`,
      "pictures: 0 of 1 attachments kept",
    ]);
    holdsNoAddress(taken);
  });

  it("fetches only https on the allowed host: other hosts, http, a port and a user name are never fetched", async () => {
    const { intake, raw, fetched } = setup(() => photo());
    const refused = [
      "https://cdn.linqapp.com.evil.test/a.jpg",
      "https://evil.test/a.jpg",
      "http://cdn.linqapp.com/a.jpg",
      "https://cdn.linqapp.com:8443/a.jpg",
      "https://user@cdn.linqapp.com/a.jpg",
      "https://user:pass@cdn.linqapp.com/a.jpg",
      "https://169.254.169.254/latest/meta-data",
      "https://localhost/a.jpg",
      "file:///etc/passwd",
      "//cdn.linqapp.com/a.jpg",
      "not an address",
      "",
    ];
    for (const url of refused) {
      const taken = await intake.take([{ url }], 1);
      expect(taken, url).toEqual({ pictures: [], notKept: 1, providerRefs: [] });
    }
    expect(fetched).toEqual([]);
    expect(raw.count("incoming")).toBe(0);
    for (const url of refused.filter((entry) => entry.length > 8)) {
      expect(JSON.stringify(logged)).not.toContain(url);
    }
  });

  it("keeps nothing and leaves no blob for a redirect, a 404, a body over the limit, a body that is not a photo and a failed request", async () => {
    const big = await noisyJpeg(600, 400);
    const cases: [string, Answer, Partial<PictureIntakeOptions>][] = [
      [
        "a redirect",
        () => new Response(null, { status: 302, headers: { location: "https://evil.test/x.jpg" } }),
        {},
      ],
      ["a 404", () => new Response('{"error":"attachment not found"}', { status: 404 }), {}],
      ["a 500", () => new Response("oops", { status: 500 }), {}],
      [
        "a body that says it is over the limit",
        async () =>
          new Response(await jpeg(), {
            status: 200,
            headers: { "content-length": "999999999" },
          }),
        {},
      ],
      ["a body that is over the limit", () => photo(big), { maxBytes: big.length - 1 }],
      ["a GIF", async () => photo(await gif()), {}],
      ["a web page", () => new Response("<html>hello</html>", { status: 200 }), {}],
      ["an empty body", () => new Response(new Uint8Array(0), { status: 200 }), {}],
      [
        "a request that fails",
        () => {
          throw new TypeError(`fetch failed for ${address("photo.jpg")}`);
        },
        {},
      ],
    ];
    for (const [name, answer, options] of cases) {
      const { intake, raw, fetched } = setup(answer, options);
      const taken = await intake.take([{ url: address("photo.jpg"), id: randomUUID() }], 1);
      expect(taken, name).toEqual({ pictures: [], notKept: 1, providerRefs: [] });
      expect(fetched, name).toHaveLength(1);
      expect(raw.count("incoming"), name).toBe(0);
      expect(raw.count("kept"), name).toBe(0);
      holdsNoAddress(taken);
    }
  });

  it("counts the bytes as they come, so a body with no stated length cannot run past the limit", async () => {
    let pulled = 0;
    const endless = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            pulled += 1;
            controller.enqueue(new Uint8Array(1000));
          },
        }),
        { status: 200 },
      );
    const { intake, raw } = setup(endless, { maxBytes: 20_000 });
    const taken = await intake.take([{ url: address("photo.jpg") }], 1);
    expect(taken.pictures).toEqual([]);
    expect(taken.notKept).toBe(1);
    expect(raw.count("incoming")).toBe(0);
    // It stopped reading soon after the limit instead of draining the stream.
    expect(pulled).toBeLessThan(40);
  });

  it("gives up on a slow body and a slow answer when the time for the whole text runs out", async () => {
    const slowBody = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array([0xff, 0xd8, 0xff]));
            // Never closed.
          },
        }),
        { status: 200 },
      );
    const never = () => new Promise<Response>(() => {});
    for (const answer of [slowBody, never]) {
      const { intake, raw } = setup(answer, { totalTimeoutMs: 60 });
      const started = Date.now();
      const taken = await intake.take([{ url: address("a.jpg") }, { url: address("b.jpg") }], 2);
      expect(Date.now() - started).toBeLessThan(5000);
      expect(taken).toEqual({ pictures: [], notKept: 2, providerRefs: [] });
      expect(raw.count("incoming")).toBe(0);
    }
  });

  it("does not wait for a body whose cancel never answers", async () => {
    const stalled = () => {
      const response = new Response(null, { status: 200 });
      // A body that never ends and never answers its cancel, as a hung connection can.
      Object.defineProperty(response, "body", {
        value: {
          getReader: () => ({
            read: () => new Promise<never>(() => {}),
            cancel: () => new Promise<never>(() => {}),
          }),
        },
      });
      return response;
    };
    const { intake, raw } = setup(stalled, { totalTimeoutMs: 60 });
    const taken = await Promise.race([
      intake.take([{ url: address("a.jpg") }], 1),
      new Promise<"still waiting">((resolve) => setTimeout(() => resolve("still waiting"), 2000)),
    ]);
    expect(taken).toEqual({ pictures: [], notKept: 1, providerRefs: [] });
    expect(raw.count("incoming")).toBe(0);
  });

  it("fetches at most six pictures of one text and counts the rest as not kept", async () => {
    const { intake, raw, fetched } = setup(() => photo());
    const media = Array.from({ length: 9 }, (_, i) => ({ url: address(`p${i}.jpg`) }));
    // Eleven attachments in all: two had no address the adapter would hand on.
    const taken = await intake.take(media, 11);
    expect(fetched.map((entry) => entry.url)).toEqual(media.slice(0, 6).map((entry) => entry.url));
    expect(taken.pictures).toHaveLength(6);
    expect(taken.notKept).toBe(5);
    expect(raw.count("incoming")).toBe(6);
    expect(new Set(taken.pictures.map((picture) => picture.id)).size).toBe(6);
  });

  it("keeps the good ones of a mixed text, in the order they came", async () => {
    const { intake } = setup(async (url) =>
      url.includes("bad")
        ? new Response("no", { status: 404 })
        : photo(await png(30, url.includes("one") ? 10 : 20)),
    );
    const refs = [randomUUID(), randomUUID(), randomUUID()];
    const taken = await intake.take(
      [
        { url: address("one.png"), id: refs[0] },
        { url: address("bad.jpg"), id: refs[1] },
        { url: address("two.png"), id: refs[2] },
      ],
      3,
    );
    expect(taken.pictures.map((picture) => picture.height)).toEqual([10, 20]);
    expect(taken.notKept).toBe(1);
    // Only the copies of the pictures that were kept are named for forgetting.
    expect(taken.providerRefs).toEqual([refs[0], refs[2]]);
  });

  it("does nothing for a text with no attachments, and never throws when the store fails", async () => {
    const quiet = setup(() => photo());
    expect(await quiet.intake.take([], 0)).toEqual({ pictures: [], notKept: 0, providerRefs: [] });
    expect(quiet.fetched).toEqual([]);

    const broken = setup(() => photo());
    vi.spyOn(broken.blobs, "put").mockRejectedValue(new Error(`disk full at ${address("x.jpg")}`));
    const taken = await broken.intake.take([{ url: address("photo.jpg") }], 1);
    expect(taken).toEqual({ pictures: [], notKept: 1, providerRefs: [] });
    holdsNoAddress(taken);
  });
});

describe("settling the pictures of a text", () => {
  it("deletes the pictures of a text that was not taken, and asks the provider nothing", async () => {
    const forget = vi.fn(async () => {});
    const { intake, raw } = setup(() => photo(), { forget });
    const taken = await intake.take(
      [
        { url: address("a.jpg"), id: randomUUID() },
        { url: address("b.jpg"), id: randomUUID() },
      ],
      2,
    );
    expect(raw.count("incoming")).toBe(2);
    await intake.settle(taken, false);
    expect(raw.count("incoming")).toBe(0);
    expect(forget).not.toHaveBeenCalled();
  });

  it("asks the provider to forget each kept attachment that came with an id, and keeps the pictures", async () => {
    const forget = vi.fn(async (_ref: string) => {});
    const { intake, raw } = setup(() => photo(), { forget });
    const refs = [randomUUID(), randomUUID()];
    const taken = await intake.take(
      [
        { url: address("a.jpg"), id: refs[0] },
        { url: address("b.jpg") },
        { url: address("c.jpg"), id: refs[1] },
      ],
      3,
    );
    await intake.settle(taken, true);
    expect(forget.mock.calls.map(([ref]) => ref)).toEqual(refs);
    expect(raw.count("incoming")).toBe(3);
  });

  it("goes on when the provider fails or never answers, and logs fixed words only", async () => {
    const ref = randomUUID();
    const failing = setup(() => photo(), {
      forget: async () => {
        throw new Error(`Linq said no for ${ref} at ${address("a.jpg")}`);
      },
    });
    const hanging = setup(() => photo(), {
      forget: () => new Promise<void>(() => {}),
      forgetTimeoutMs: 40,
    });
    for (const { intake, raw } of [failing, hanging]) {
      const taken = await intake.take([{ url: address("a.jpg"), id: ref }], 1);
      await intake.settle(taken, true);
      expect(raw.count("incoming")).toBe(1);
    }
    expect(logged.filter((line) => !line.includes("attachments kept"))).toEqual([
      "pictures: the texting provider did not confirm deleting 1 of its copies",
      "pictures: the texting provider did not confirm deleting 1 of its copies",
    ]);
    expect(JSON.stringify(logged)).not.toContain(ref);
    holdsNoAddress();
  });

  it("asks nothing when no way to forget was given", async () => {
    const { intake } = setup(() => photo());
    const taken = await intake.take([{ url: address("a.jpg"), id: randomUUID() }], 1);
    await expect(intake.settle(taken, true)).resolves.toBeUndefined();
  });
});
