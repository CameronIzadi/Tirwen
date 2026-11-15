// WRITTEN FROM CLOUDFLARE'S DOCUMENTATION, NEVER RUN. No bucket was made, no token was
// issued and no request was sent. The documentation was read on 2026-11-15
// (developers.cloudflare.com/r2: the S3 API compatibility page, the tokens page, the
// aws4fetch example and the object lifecycles page). Before this is used for real
// customers, someone must run every method here against a real bucket.
//
// Cloudflare R2 through its S3 API. Objects are named "<area>/<id>", in one private bucket.
//
// EXPIRY IS NOT DONE HERE. `sweep` does nothing and returns 0. In R2 a picture's bytes are
// removed by a lifecycle rule on each prefix, set once on the bucket (in the dashboard, or
// with `npx wrangler r2 bucket lifecycle add`): "incoming/" after one day, the shortest a
// rule allows, and "kept/" after PICTURE_KEEP_DAYS plus one day. Sweeping from here would
// mean listing the bucket, and a listing comes back as XML that this file would have to
// parse. Until those two rules exist on the bucket, nothing in R2 runs out.
//
// Not known from the pages read: whether a copy can answer 200 with an error inside, as
// S3's can. This file treats such an answer as a failure by looking for the opening of an
// error element in it, which is a plain search and not a parse.

import { AwsClient } from "aws4fetch";
import { checkBlobName } from "./blobs.js";
import type { BlobArea, BlobStore } from "./types.js";

export interface R2BlobsOptions {
  accountId: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
  /** Defaults to https://<accountId>.r2.cloudflarestorage.com. A bucket in a jurisdiction has its own. */
  endpoint?: string;
  timeoutMs?: number;
  /** What requests are sent with. Tests pass their own, so nothing reaches the network. */
  fetch?: typeof fetch;
}

/**
 * What the R2 store fails with: fixed wording and the HTTP status when there was one.
 * Never Cloudflare's or the runtime's own words, which can hold the object's address.
 */
export class R2Error extends Error {
  override readonly name = "R2Error";
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

export class R2Blobs implements BlobStore {
  readonly name = "r2";
  private readonly client: AwsClient;
  private readonly base: string;
  private readonly bucket: string;
  private readonly timeoutMs: number;

  constructor(private readonly options: R2BlobsOptions) {
    this.client = new AwsClient({
      accessKeyId: options.accessKeyId,
      secretAccessKey: options.secretAccessKey,
      service: "s3",
      region: "auto",
      // The library repeats a failed request ten times by default. Nothing here is ever
      // repeated without our own record of it. This file also only asks the library to
      // sign, and sends the request itself, so the library has no chance to repeat one.
      retries: 0,
    });
    const endpoint = (
      options.endpoint ?? `https://${options.accountId}.r2.cloudflarestorage.com`
    ).replace(/\/$/, "");
    this.bucket = options.bucket;
    this.base = `${endpoint}/${options.bucket}`;
    this.timeoutMs = options.timeoutMs ?? 15_000;
  }

  /** One signed request, sent once. Fails in fixed words when it could not be completed. */
  private async send(
    what: string,
    area: BlobArea,
    id: string,
    init: { method: string; body?: Uint8Array; headers?: Record<string, string> },
  ): Promise<Response> {
    // Checked before the address is built: only a UUID is ever part of one.
    checkBlobName(area, id);
    const send = this.options.fetch ?? globalThis.fetch;
    let response: Response | undefined;
    try {
      const signed = await this.client.sign(`${this.base}/${area}/${id}`, {
        method: init.method,
        ...(init.headers ? { headers: init.headers } : {}),
        ...(init.body ? { body: init.body } : {}),
      });
      response = await send(signed, { signal: AbortSignal.timeout(this.timeoutMs) });
    } catch {
      response = undefined;
    }
    if (!response) {
      throw new R2Error(`R2 could not be reached to ${what}`);
    }
    return response;
  }

  async put(area: BlobArea, id: string, bytes: Uint8Array): Promise<void> {
    const response = await this.send("write a picture", area, id, {
      method: "PUT",
      body: bytes,
      // What is stored is ciphertext, so it is named as plain bytes and not as a picture.
      headers: { "content-type": "application/octet-stream" },
    });
    await response.body?.cancel().catch(() => {});
    if (!response.ok) {
      throw new R2Error("R2 did not take a picture", response.status);
    }
  }

  async get(area: BlobArea, id: string): Promise<Uint8Array | undefined> {
    const response = await this.send("read a picture", area, id, { method: "GET" });
    if (response.status === 404) {
      await response.body?.cancel().catch(() => {});
      return undefined;
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new R2Error("R2 did not give a picture", response.status);
    }
    try {
      return new Uint8Array(await response.arrayBuffer());
    } catch {
      throw new R2Error("R2's answer with a picture could not be read", response.status);
    }
  }

  async delete(area: BlobArea, id: string): Promise<void> {
    const response = await this.send("delete a picture", area, id, { method: "DELETE" });
    await response.body?.cancel().catch(() => {});
    // Deleting an object that is not there answers 204 in the S3 API. A 404 is taken the
    // same way: the object is gone either way.
    if (!response.ok && response.status !== 404) {
      throw new R2Error("R2 did not delete a picture", response.status);
    }
  }

  async promote(id: string): Promise<boolean> {
    const copy = await this.send("move a picture", "kept", id, {
      method: "PUT",
      headers: { "x-amz-copy-source": `/${this.bucket}/incoming/${id}` },
    });
    if (copy.ok) {
      const said = await copy.text().catch(() => "<Error");
      if (said.includes("<Error")) {
        throw new R2Error("R2 answered a copy with an error", copy.status);
      }
      // The copy is what matters. If this fails, the incoming one is left for the
      // bucket's lifecycle rule.
      await this.delete("incoming", id).catch(() => {});
      return true;
    }
    await copy.body?.cancel().catch(() => {});
    if (copy.status !== 404) {
      throw new R2Error("R2 did not move a picture", copy.status);
    }
    // Nothing is waiting under this id. An earlier try may have moved it already.
    const there = await this.send("look for a picture", "kept", id, { method: "HEAD" });
    await there.body?.cancel().catch(() => {});
    if (there.ok) {
      return true;
    }
    if (there.status === 404) {
      return false;
    }
    throw new R2Error("R2 did not say whether a picture is kept", there.status);
  }

  /** Nothing: see the top of this file. Expiry in R2 is a lifecycle rule on the bucket. */
  async sweep(area: BlobArea, _olderThan: Date): Promise<number> {
    checkBlobName(area, "00000000-0000-0000-0000-000000000000");
    return 0;
  }
}
