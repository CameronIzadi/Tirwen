// The blob stores: memory, a folder on disk, the sealing wrapper and Cloudflare R2. The
// R2 tests pass their own fetch: nothing here reaches the network.

import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { BlobError, DiskBlobs, MemoryBlobs, SealedBlobs } from "../src/pictures/blobs.js";
import { R2Blobs, R2Error } from "../src/pictures/blobs-r2.js";
import type { BlobStore } from "../src/pictures/types.js";
import { Vault } from "../src/secrets/vault.js";
import { jpeg, startsLikeJpeg } from "./pictures-helpers.js";

const folders: string[] = [];
async function folder(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "tirwen-blobs-"));
  folders.push(dir);
  return dir;
}
afterAll(async () => {
  for (const dir of folders) {
    await rm(dir, { recursive: true, force: true });
  }
});

const BAD_IDS = [
  "../x",
  "a/b",
  "..\\x",
  "",
  "not-a-uuid",
  `${randomUUID()}/../x`,
  `${randomUUID()}.tmp`,
  randomUUID().toUpperCase(),
  ` ${randomUUID()}`,
];

async function message(work: Promise<unknown>): Promise<string> {
  try {
    await work;
  } catch (error) {
    expect(error).toBeInstanceOf(BlobError);
    return (error as Error).message;
  }
  throw new Error("nothing was refused");
}

describe("the vault's sealing of bytes", () => {
  it("opens what it sealed, and nothing that was changed or sealed with another key", async () => {
    const vault = Vault.ephemeral();
    const plain = await jpeg();
    const sealed = vault.sealBytes(plain);
    expect(sealed.length).toBe(plain.length + 28);
    expect(Buffer.from(sealed).includes(Buffer.from(plain.subarray(0, 16)))).toBe(false);
    expect(Buffer.from(vault.openBytes(sealed)).equals(Buffer.from(plain))).toBe(true);
    // Sealing twice gives different bytes, so two copies of one picture cannot be matched.
    expect(Buffer.from(vault.sealBytes(plain)).equals(Buffer.from(sealed))).toBe(false);
    const changed = new Uint8Array(sealed);
    changed[40] = (changed[40] ?? 0) ^ 1;
    expect(() => vault.openBytes(changed)).toThrow();
    expect(() => Vault.ephemeral().openBytes(sealed)).toThrow();
    expect(() => vault.openBytes(new Uint8Array(5))).toThrow();
  });
});

describe.each([
  ["MemoryBlobs", async (): Promise<BlobStore> => new MemoryBlobs()],
  ["DiskBlobs", async (): Promise<BlobStore> => new DiskBlobs({ dir: await folder() })],
  [
    "SealedBlobs over DiskBlobs",
    async (): Promise<BlobStore> =>
      new SealedBlobs(new DiskBlobs({ dir: await folder() }), Vault.ephemeral()),
  ],
])("%s as a blob store", (_name, make) => {
  it("puts, gets, replaces and deletes by id, each area apart", async () => {
    const store = await make();
    const id = randomUUID();
    const one = await jpeg(10, 10);
    const two = await jpeg(20, 20);
    expect(await store.get("incoming", id)).toBeUndefined();
    await store.put("incoming", id, one);
    expect(Buffer.from((await store.get("incoming", id)) ?? []).equals(Buffer.from(one))).toBe(
      true,
    );
    expect(await store.get("kept", id)).toBeUndefined();
    await store.put("incoming", id, two);
    expect(Buffer.from((await store.get("incoming", id)) ?? []).equals(Buffer.from(two))).toBe(
      true,
    );
    await store.delete("incoming", id);
    expect(await store.get("incoming", id)).toBeUndefined();
    // Deleting what is not there is not an error.
    await store.delete("incoming", id);
    await store.delete("kept", randomUUID());
  });

  it("promotes an incoming blob once, says so again on a second try, and says no for one in neither place", async () => {
    const store = await make();
    const id = randomUUID();
    const bytes = await jpeg();
    await store.put("incoming", id, bytes);
    expect(await store.promote(id)).toBe(true);
    expect(await store.get("incoming", id)).toBeUndefined();
    expect(Buffer.from((await store.get("kept", id)) ?? []).equals(Buffer.from(bytes))).toBe(true);
    expect(await store.promote(id)).toBe(true);
    expect(await store.promote(randomUUID())).toBe(false);
  });

  it("refuses an id that is not a UUID in every method, in fixed words", async () => {
    const store = await make();
    for (const id of BAD_IDS) {
      const said = [
        await message(store.put("incoming", id, new Uint8Array([1]))),
        await message(store.get("kept", id)),
        await message(store.delete("kept", id)),
        await message(store.promote(id)),
      ];
      expect(new Set(said)).toEqual(new Set(["the blob store was given an id that is not a UUID"]));
    }
    await message(store.put("elsewhere" as "kept", randomUUID(), new Uint8Array([1])));
  });
});

describe("MemoryBlobs", () => {
  it("sweeps an area by the time each blob was written", async () => {
    let now = new Date("2026-11-13T10:00:00Z");
    const store = new MemoryBlobs(() => now);
    const old = randomUUID();
    const fresh = randomUUID();
    const kept = randomUUID();
    await store.put("incoming", old, new Uint8Array([1]));
    await store.put("kept", kept, new Uint8Array([1]));
    now = new Date("2026-11-13T12:00:00Z");
    await store.put("incoming", fresh, new Uint8Array([2]));
    expect(await store.sweep("incoming", new Date("2026-11-13T11:00:00Z"))).toBe(1);
    expect(await store.get("incoming", old)).toBeUndefined();
    expect(await store.get("incoming", fresh)).toBeDefined();
    // The other area was not touched.
    expect(await store.get("kept", kept)).toBeDefined();
  });

  it("keeps its own copy of what it was given", async () => {
    const store = new MemoryBlobs();
    const id = randomUUID();
    const bytes = new Uint8Array([1, 2, 3]);
    await store.put("kept", id, bytes);
    bytes[0] = 9;
    expect([...((await store.get("kept", id)) ?? [])]).toEqual([1, 2, 3]);
  });
});

describe("DiskBlobs", () => {
  it("never builds a path from an id that is not a UUID, so nothing is written outside its folder", async () => {
    const outer = await folder();
    const dir = join(outer, "store");
    const store = new DiskBlobs({ dir });
    for (const id of BAD_IDS) {
      await message(store.put("incoming", id, new Uint8Array([1, 2, 3])));
    }
    // Not even the store's own folder was made, and nothing landed beside it.
    expect(await readdir(outer)).toEqual([]);
  });

  it("sweeps by a file's modified time, removes what a crash left half written, and leaves other files alone", async () => {
    const dir = await folder();
    const store = new DiskBlobs({ dir });
    const old = randomUUID();
    const fresh = randomUUID();
    await store.put("incoming", old, new Uint8Array([1]));
    await store.put("incoming", fresh, new Uint8Array([2]));
    const leftBehind = join(dir, "incoming", `${randomUUID()}.${randomUUID()}.tmp`);
    const stranger = join(dir, "incoming", "notes.txt");
    await writeFile(leftBehind, "half");
    await writeFile(stranger, "not ours");
    const longAgo = new Date(Date.now() - 3 * 3_600_000);
    for (const path of [join(dir, "incoming", old), leftBehind, stranger]) {
      await utimes(path, longAgo, longAgo);
    }
    expect(await store.sweep("incoming", new Date(Date.now() - 3_600_000))).toBe(1);
    expect((await readdir(join(dir, "incoming"))).sort()).toEqual([fresh, "notes.txt"].sort());
    // An area that was never written to has nothing to sweep.
    expect(await store.sweep("kept", new Date())).toBe(0);
  });

  it("leaves no temporary file behind after a write", async () => {
    const dir = await folder();
    const store = new DiskBlobs({ dir });
    const id = randomUUID();
    await store.put("kept", id, await jpeg());
    expect(await readdir(join(dir, "kept"))).toEqual([id]);
  });

  it("fails in fixed words that hold no path", async () => {
    const dir = await folder();
    // A file where the store's folder should be, so that nothing can be written under it.
    const blocked = join(dir, "blocked");
    await writeFile(blocked, "x");
    const store = new DiskBlobs({ dir: blocked });
    const said = await message(store.put("kept", randomUUID(), new Uint8Array([1])));
    expect(said).toMatch(/^the blob store could not write a picture( \(E[A-Z]+\))?$/);
    expect(said).not.toContain("blocked");
    expect(said).not.toContain(dir);
  });
});

describe("SealedBlobs", () => {
  it("writes ciphertext to disk: what is in the folder is not the picture", async () => {
    const dir = await folder();
    const store = new SealedBlobs(new DiskBlobs({ dir }), Vault.ephemeral());
    const id = randomUUID();
    const picture = await jpeg(200, 100);
    expect(startsLikeJpeg(picture)).toBe(true);
    await store.put("kept", id, picture);
    const onDisk = new Uint8Array(await readFile(join(dir, "kept", id)));
    expect(Buffer.from(onDisk).equals(Buffer.from(picture))).toBe(false);
    expect(startsLikeJpeg(onDisk)).toBe(false);
    expect(Buffer.from(onDisk).includes(Buffer.from(picture.subarray(0, 24)))).toBe(false);
    expect(Buffer.from(onDisk).includes(Buffer.from(picture.subarray(-24)))).toBe(false);
    // And it still reads back whole.
    expect(Buffer.from((await store.get("kept", id)) ?? []).equals(Buffer.from(picture))).toBe(
      true,
    );
  });

  it("reads a blob sealed under another key, or one that was changed, as not there", async () => {
    const inner = new MemoryBlobs();
    const first = new SealedBlobs(inner, Vault.ephemeral());
    const second = new SealedBlobs(inner, Vault.ephemeral());
    const id = randomUUID();
    await first.put("kept", id, await jpeg());
    expect(await first.get("kept", id)).toBeDefined();
    expect(await second.get("kept", id)).toBeUndefined();
    // Bytes that were never sealed at all.
    const plain = randomUUID();
    await inner.put("kept", plain, await jpeg());
    expect(await first.get("kept", plain)).toBeUndefined();
  });
});

// ---- Cloudflare R2 ----

const R2 = {
  accountId: "0123456789abcdef0123456789abcdef",
  accessKeyId: "test-access-key-id",
  secretAccessKey: "test-secret-that-must-not-leak",
  bucket: "tirwen-pictures-test",
};
const R2_BASE = `https://${R2.accountId}.r2.cloudflarestorage.com/${R2.bucket}`;

interface Sent {
  method: string;
  url: string;
  headers: Headers;
  body: Uint8Array;
}

function r2(answer: (sent: Sent, n: number) => Response | Promise<Response>) {
  const sent: Sent[] = [];
  const fn = (async (input: unknown, init?: RequestInit) => {
    const request = input as Request;
    const record = {
      method: request.method,
      url: request.url,
      headers: request.headers,
      body: new Uint8Array(await request.clone().arrayBuffer()),
    };
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    sent.push(record);
    return answer(record, sent.length);
  }) as typeof fetch;
  return { store: new R2Blobs({ ...R2, fetch: fn }), sent };
}

function signed(sent: Sent | undefined): void {
  expect(sent?.headers.get("authorization")).toMatch(
    /^AWS4-HMAC-SHA256 Credential=test-access-key-id\/\d{8}\/auto\/s3\/aws4_request, SignedHeaders=[a-z0-9;-]+, Signature=[0-9a-f]{64}$/,
  );
  expect(sent?.headers.get("authorization")).not.toContain(R2.secretAccessKey);
}

async function r2Failure(work: Promise<unknown>): Promise<R2Error> {
  try {
    await work;
  } catch (error) {
    expect(error).toBeInstanceOf(R2Error);
    return error as R2Error;
  }
  throw new Error("the request did not fail");
}

describe("R2Blobs (written from documentation, never run against Cloudflare)", () => {
  it("puts with one signed PUT to <bucket>/<area>/<id>", async () => {
    const { store, sent } = r2(() => new Response(null, { status: 200 }));
    const id = randomUUID();
    await store.put("incoming", id, new Uint8Array([1, 2, 3]));
    expect(sent).toHaveLength(1);
    expect(sent[0]?.method).toBe("PUT");
    expect(sent[0]?.url).toBe(`${R2_BASE}/incoming/${id}`);
    expect([...(sent[0]?.body ?? [])]).toEqual([1, 2, 3]);
    signed(sent[0]);
  });

  it("gets with one signed GET, and reads a 404 as not there", async () => {
    const id = randomUUID();
    const found = r2(() => new Response(new Uint8Array([7, 8]), { status: 200 }));
    expect([...((await found.store.get("kept", id)) ?? [])]).toEqual([7, 8]);
    expect(found.sent).toHaveLength(1);
    expect(found.sent[0]?.method).toBe("GET");
    expect(found.sent[0]?.url).toBe(`${R2_BASE}/kept/${id}`);
    signed(found.sent[0]);
    const missing = r2(
      () => new Response("<Error><Code>NoSuchKey</Code></Error>", { status: 404 }),
    );
    expect(await missing.store.get("kept", id)).toBeUndefined();
    expect(missing.sent).toHaveLength(1);
  });

  it("deletes with one signed DELETE", async () => {
    const { store, sent } = r2(() => new Response(null, { status: 204 }));
    const id = randomUUID();
    await store.delete("kept", id);
    expect(sent.map((entry) => [entry.method, entry.url])).toEqual([
      ["DELETE", `${R2_BASE}/kept/${id}`],
    ]);
    signed(sent[0]);
  });

  it("promotes with a copy and then a delete of the incoming object", async () => {
    const { store, sent } = r2((_sent, n) =>
      n === 1
        ? new Response("<CopyObjectResult><ETag>x</ETag></CopyObjectResult>", { status: 200 })
        : new Response(null, { status: 204 }),
    );
    const id = randomUUID();
    expect(await store.promote(id)).toBe(true);
    expect(sent.map((entry) => [entry.method, entry.url])).toEqual([
      ["PUT", `${R2_BASE}/kept/${id}`],
      ["DELETE", `${R2_BASE}/incoming/${id}`],
    ]);
    expect(sent[0]?.headers.get("x-amz-copy-source")).toBe(`/${R2.bucket}/incoming/${id}`);
    expect(sent[0]?.headers.get("authorization")).toContain("x-amz-copy-source");
    signed(sent[0]);
    signed(sent[1]);
  });

  it("says whether a picture that is no longer incoming is kept or in neither place", async () => {
    const id = randomUUID();
    const moved = r2((_sent, n) => new Response(null, { status: n === 1 ? 404 : 200 }));
    expect(await moved.store.promote(id)).toBe(true);
    expect(moved.sent.map((entry) => entry.method)).toEqual(["PUT", "HEAD"]);
    expect(moved.sent[1]?.url).toBe(`${R2_BASE}/kept/${id}`);
    const gone = r2(() => new Response(null, { status: 404 }));
    expect(await gone.store.promote(id)).toBe(false);
    // A copy that answers 200 with an error inside is a failure, and nothing is deleted.
    const bad = r2(
      () => new Response("<Error><Code>InternalError</Code></Error>", { status: 200 }),
    );
    await r2Failure(bad.store.promote(id));
    expect(bad.sent).toHaveLength(1);
  });

  it("never repeats a request that failed, and fails in fixed words with the status", async () => {
    const id = randomUUID();
    for (const status of [500, 503, 429, 403]) {
      const { store, sent } = r2(
        () => new Response(`<Error><Message>secret detail ${id}</Message></Error>`, { status }),
      );
      const errors = [
        await r2Failure(store.put("kept", id, new Uint8Array([1]))),
        await r2Failure(store.get("kept", id)),
        await r2Failure(store.delete("kept", id)),
        await r2Failure(store.promote(id)),
      ];
      // One request for each call: nothing was tried a second time.
      expect(sent).toHaveLength(4);
      for (const error of errors) {
        expect(error.status).toBe(status);
        expect(error.message).toMatch(/^R2 did not (take|give|delete|move) a picture$/);
        expect(error.cause).toBeUndefined();
      }
    }
    const down = r2(() => {
      throw new Error(
        `connect ECONNREFUSED ${R2_BASE}/kept/${id} with test-secret-that-must-not-leak`,
      );
    });
    const error = await r2Failure(down.store.get("kept", id));
    expect(down.sent).toHaveLength(1);
    expect(error.message).toBe("R2 could not be reached to read a picture");
    expect(error.cause).toBeUndefined();
    expect(error.status).toBeUndefined();
  });

  it("builds no address from an id that is not a UUID, and sweeps nothing", async () => {
    const { store, sent } = r2(() => new Response(null, { status: 200 }));
    for (const id of BAD_IDS) {
      await message(store.put("kept", id, new Uint8Array([1])));
      await message(store.get("kept", id));
      await message(store.delete("kept", id));
      await message(store.promote(id));
    }
    expect(await store.sweep("incoming", new Date())).toBe(0);
    expect(await store.sweep("kept", new Date())).toBe(0);
    expect(sent).toEqual([]);
  });

  it("reaches a bucket in a jurisdiction through the endpoint it is given", async () => {
    const sent: string[] = [];
    const store = new R2Blobs({
      ...R2,
      endpoint: "https://acct.eu.r2.cloudflarestorage.com/",
      fetch: (async (input: unknown) => {
        sent.push((input as Request).url);
        return new Response(null, { status: 200 });
      }) as typeof fetch,
    });
    const id = randomUUID();
    await store.put("kept", id, new Uint8Array([1]));
    expect(sent).toEqual([`https://acct.eu.r2.cloudflarestorage.com/${R2.bucket}/kept/${id}`]);
  });
});
