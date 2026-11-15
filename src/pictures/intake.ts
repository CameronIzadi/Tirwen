// Takes the photos that came with a text, once, at the moment the webhook arrives.
// docs/pictures.md, "What is kept of a picture she sends".
//
// The address of an attachment is a place someone else chose, and it can be a signed one
// that works for whoever holds it. So it is used exactly as it came, for one request, and
// is never stored, logged, returned or put in an error. What leaves this file is a
// picture's id in the blob store and its size.
//
// NEVER RUN AGAINST LINQ. Written from Linq's documentation as read on 2026-11-15. Not
// known: whether its host answers a plain request with no header (the documentation shows
// none), whether an iPhone's photo arrives as HEIC, and how large one can be.

import { randomUUID } from "node:crypto";
import { checkPicture, NotAPhoto } from "./check.js";
import type { BlobStore } from "./types.js";

/** One attachment as the texting provider's adapter hands it over. */
export interface IncomingMedia {
  /** Where the provider says the file is. Fetched only if it passes this file's own check. */
  url: string;
  /** The provider's own id for its copy, when it gave one. */
  id?: string | undefined;
}

/** A picture that was kept, as the event names it. No address and no bytes. */
export interface TakenPicture {
  id: string;
  /** The size of the kept file. */
  bytes: number;
  width: number;
  height: number;
}

export interface Taken {
  pictures: TakenPicture[];
  /** How many attachments came with the text and were not kept, whatever the reason. */
  notKept: number;
  /** The provider's ids for its copies of the pictures that were kept. Not for storing. */
  providerRefs: string[];
}

export interface PictureIntakeOptions {
  /** Where a kept picture goes. Must be the sealed store. */
  blobs: BlobStore;
  /** The only hosts a picture is fetched from: the texting provider's own. */
  hosts: readonly string[];
  /** The most bytes one attachment may have. */
  maxBytes: number;
  /** The most pictures taken from one text. The rest are not fetched. */
  maxPerText: number;
  /** How long all the pictures of one text may take to fetch. */
  totalTimeoutMs?: number;
  /** Asks the texting provider to delete its own copy of an attachment. Left out, nothing is asked. */
  forget?: ((ref: string) => Promise<void>) | undefined;
  /** How long one such request may take. */
  forgetTimeoutMs?: number;
  /** What pictures are fetched with. Tests pass their own, so nothing reaches the network. */
  fetch?: typeof fetch;
}

const NOTHING: Taken = { pictures: [], notKept: 0, providerRefs: [] };

export class PictureIntake {
  private readonly totalTimeoutMs: number;
  private readonly forgetTimeoutMs: number;

  constructor(private readonly options: PictureIntakeOptions) {
    this.totalTimeoutMs = options.totalTimeoutMs ?? 20_000;
    this.forgetTimeoutMs = options.forgetTimeoutMs ?? 5000;
  }

  /**
   * Fetches, checks and keeps the pictures of one text. `attachments` is how many the text
   * had in all, fetchable or not. Never throws: whatever goes wrong, an attachment is
   * counted as not kept and the text itself goes on.
   */
  async take(media: readonly IncomingMedia[], attachments: number): Promise<Taken> {
    try {
      const total = Math.max(Number.isSafeInteger(attachments) ? attachments : 0, media.length);
      if (total <= 0) {
        return NOTHING;
      }
      const stop = new AbortController();
      const timer = setTimeout(() => stop.abort(), this.totalTimeoutMs);
      let kept: ({ picture: TakenPicture; ref: string | undefined } | undefined)[];
      try {
        kept = await Promise.all(
          media
            .slice(0, Math.max(0, this.options.maxPerText))
            .map((entry) => this.takeOne(entry, stop.signal).catch(() => undefined)),
        );
      } finally {
        clearTimeout(timer);
      }
      const taken = kept.flatMap((entry) => (entry ? [entry] : []));
      console.info(`pictures: ${taken.length} of ${total} attachments kept`);
      return {
        pictures: taken.map((entry) => entry.picture),
        notKept: total - taken.length,
        providerRefs: taken.flatMap((entry) => (entry.ref === undefined ? [] : [entry.ref])),
      };
    } catch {
      console.warn("pictures: the attachments of a text could not be taken");
      const total = Number.isSafeInteger(attachments) && attachments > 0 ? attachments : 0;
      return { pictures: [], notKept: Math.max(total, media.length), providerRefs: [] };
    }
  }

  /**
   * Finishes what `take` began, once the router has said whether the text was taken.
   * Not taken (a repeat, or a sender who was turned away): the pictures are
   * deleted, in the same request. Taken: the texting provider is asked to delete its own
   * copies, which changes nothing here if it fails. Never throws.
   */
  async settle(taken: Taken, accepted: boolean): Promise<void> {
    try {
      if (!accepted) {
        const results = await Promise.allSettled(
          taken.pictures.map((picture) => this.options.blobs.delete("incoming", picture.id)),
        );
        const failed = results.filter((result) => result.status === "rejected").length;
        if (failed > 0) {
          // Left for the sweep of the incoming area, which removes it within the hour.
          console.warn(
            `pictures: ${failed} pictures of a text that was not taken stay until swept`,
          );
        }
        return;
      }
      const forget = this.options.forget;
      if (!forget || taken.providerRefs.length === 0) {
        return;
      }
      const results = await Promise.allSettled(
        taken.providerRefs.map((ref) => within(this.forgetTimeoutMs, () => forget(ref))),
      );
      const failed = results.filter((result) => result.status === "rejected").length;
      if (failed > 0) {
        console.warn(
          `pictures: the texting provider did not confirm deleting ${failed} of its copies`,
        );
      }
    } catch {
      console.warn("pictures: the pictures of a text could not be settled");
    }
  }

  /** Whether an address may be fetched: https, one of our hosts, nothing else in it. */
  private allowed(address: string): boolean {
    let url: URL;
    try {
      url = new URL(address);
    } catch {
      return false;
    }
    return (
      url.protocol === "https:" &&
      this.options.hosts.includes(url.hostname) &&
      url.port === "" &&
      url.username === "" &&
      url.password === ""
    );
  }

  private async takeOne(
    entry: IncomingMedia,
    signal: AbortSignal,
  ): Promise<{ picture: TakenPicture; ref: string | undefined } | undefined> {
    // The adapter filters addresses too. This is the second lock, at the door itself.
    // Each way out says why in the log, in words fixed here: a photo that is quietly not
    // kept cannot be told from one that never arrived. Nothing of the photo or its address
    // is in these lines.
    if (typeof entry.url !== "string" || !this.allowed(entry.url)) {
      console.warn(
        "pictures: an attachment was not fetched: its address is not one that is fetched",
      );
      return undefined;
    }
    const bytes = await this.fetchOnce(entry.url, signal);
    if (!bytes || signal.aborted) {
      console.warn(
        `pictures: an attachment could not be fetched whole${signal.aborted ? ", in the time allowed" : ""}`,
      );
      return undefined;
    }
    let checked: Awaited<ReturnType<typeof checkPicture>>;
    try {
      checked = await checkPicture(bytes, { maxBytes: this.options.maxBytes });
    } catch (error) {
      console.warn(
        `pictures: an attachment was not kept: ${error instanceof NotAPhoto ? error.reason : "the check failed"}${error instanceof NotAPhoto && error.reason === "not_a_photo_type" ? `, its bytes are ${/^[a-z0-9.+/-]{1,60}$/.test(error.detected ?? "") ? error.detected : "of no type that could be told"}` : ""} (${bytes.length} bytes)`,
      );
      return undefined;
    }
    if (signal.aborted) {
      console.warn("pictures: an attachment was checked too late to keep");
      return undefined;
    }
    const id = randomUUID();
    await this.options.blobs.put("incoming", id, checked.bytes);
    return {
      picture: {
        id,
        bytes: checked.bytes.length,
        width: checked.width,
        height: checked.height,
      },
      ref: typeof entry.id === "string" ? entry.id : undefined,
    };
  }

  /** One request, never a second. Undefined for anything but a whole body within the limit. */
  private async fetchOnce(address: string, signal: AbortSignal): Promise<Uint8Array | undefined> {
    const send = this.options.fetch ?? globalThis.fetch;
    // No header of ours: a token sent here would go to whoever the address names. A
    // redirect is refused, because it leads to a place nobody checked.
    // The time limit is kept here as well as by the signal: what answers may ignore it.
    const stopped = new Promise<"stopped">((resolve) => {
      if (signal.aborted) {
        resolve("stopped");
      }
      signal.addEventListener("abort", () => resolve("stopped"), { once: true });
    });
    const asked = send(address, { method: "GET", redirect: "error", signal });
    // If the limit wins the race, a late failure of the request has nobody listening.
    asked.catch(() => {});
    const response = await Promise.race([asked, stopped]);
    if (response === "stopped") {
      return undefined;
    }
    const reader = response.body?.getReader();
    // Not waited for: a body that never answers its cancel would hold the webhook open
    // past the time limit.
    const giveUp = () => {
      reader?.cancel().catch(() => {});
      return undefined;
    };
    if (response.status !== 200 || response.redirected || !reader) {
      console.warn(
        `pictures: fetching an attachment answered ${response.status}${response.redirected ? ", after a redirect" : ""}`,
      );
      return giveUp();
    }
    const stated = Number(response.headers.get("content-length") ?? "");
    if (Number.isFinite(stated) && stated > this.options.maxBytes) {
      return giveUp();
    }
    // The stated length can be missing or false, so the bytes are counted as they come.
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const next = await Promise.race([reader.read(), stopped]);
      if (next === "stopped") {
        return giveUp();
      }
      if (next.done) {
        break;
      }
      size += next.value.length;
      if (size > this.options.maxBytes) {
        return giveUp();
      }
      chunks.push(next.value);
    }
    const whole = new Uint8Array(size);
    let at = 0;
    for (const chunk of chunks) {
      whole.set(chunk, at);
      at += chunk.length;
    }
    return whole;
  }
}

/** Runs the work, and fails in fixed words if it takes longer than the limit. */
async function within<T>(ms: number, work: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("took too long")), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
