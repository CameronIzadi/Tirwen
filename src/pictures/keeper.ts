// Keeps her pictures: claims the ones that came with a text as hers, hands their bytes to
// one model request, and deletes them when their time runs out or she asks.
// docs/pictures.md, "What is kept of a picture she sends" and "How she deletes her photos".
//
// Everything here works inside her own scope. The database holds a row for each picture
// and never its bytes: those are in the blob store, sealed, under the row's id.

import { and, eq, inArray, isNull, lte } from "drizzle-orm";
import type { Clock } from "../core/clock.js";
import { pictures } from "../db/schema.js";
import { ClaimLost, type Scope } from "../db/scope.js";
import { type BlobStore, KEPT_MEDIA_TYPE } from "./types.js";

const DAY_MS = 86_400_000;
/** The most pictures loaded for one model request, whatever is asked for. */
const MAX_LOADED = 20;
/** How long one request to the texting provider to forget a copy may take. */
const FORGET_TIMEOUT_MS = 5000;

/** What a stored message says of the attachments that came with it. */
export type MessageMedia = ({ picture: string } | { notKept: number })[];

export interface PictureKeeperDeps {
  /** The sealed store. */
  blobs: BlobStore;
  clock: Clock;
  /** How many days a picture is kept from its arrival. */
  keepDays: number;
  /** Asks the texting provider to delete a copy it holds. Left out, nothing is asked. */
  forget?: ((ref: string) => Promise<void>) | undefined;
}

export class PictureKeeper {
  constructor(private readonly deps: PictureKeeperDeps) {}

  /** The blob store, for the parts of the app that sweep it. */
  get blobs(): BlobStore {
    return this.deps.blobs;
  }

  /**
   * Makes the pictures of one of her texts hers: each is moved out of the incoming area
   * and gets its row. Returns what the stored message says of its attachments.
   *
   * A second try at the same event changes nothing: a picture already moved stays where
   * it is, and its row is written once. A picture that is in neither area (swept, or
   * deleted when an earlier request failed) counts as not kept, and so does one the
   * store could not move.
   */
  async claim(
    scope: Scope,
    message: {
      pictures?:
        | readonly { id: string; bytes: number; width: number; height: number }[]
        | undefined;
      attachmentsNotKept?: number | undefined;
    },
    arrivedAt: Date,
  ): Promise<MessageMedia> {
    const arrived = message.pictures ?? [];
    let notKept = message.attachmentsNotKept ?? 0;
    const moved: (typeof arrived)[number][] = [];
    for (const picture of arrived) {
      let there = false;
      try {
        there = await this.deps.blobs.promote(picture.id);
      } catch {
        console.warn("pictures: the blob store could not move a picture that came with a text");
      }
      if (there) {
        moved.push(picture);
      } else {
        notKept += 1;
      }
    }
    const kept: string[] = [];
    if (moved.length > 0) {
      const expiresAt = new Date(arrivedAt.getTime() + this.deps.keepDays * DAY_MS);
      const hers = await scope.run(async (tx) => {
        await tx
          .insert(pictures)
          .values(
            moved.map((picture) => ({
              id: picture.id,
              customerId: scope.customerId,
              source: "hers" as const,
              mediaType: KEPT_MEDIA_TYPE,
              bytes: picture.bytes,
              width: picture.width,
              height: picture.height,
              expiresAt,
              createdAt: arrivedAt,
            })),
          )
          .onConflictDoNothing({ target: pictures.id });
        // Read back, so that only an id with a row in her own scope is named on her message.
        return tx
          .select({ id: pictures.id })
          .from(pictures)
          .where(
            inArray(
              pictures.id,
              moved.map((picture) => picture.id),
            ),
          );
      });
      const found = new Set(hers.map((row) => row.id));
      for (const picture of moved) {
        if (found.has(picture.id)) {
          kept.push(picture.id);
        } else {
          notKept += 1;
        }
      }
    }
    return [
      ...kept.map((id) => ({ picture: id })),
      ...(notKept > 0 ? [{ notKept: Math.min(notKept, 1000) }] : []),
    ];
  }

  /**
   * Deletes her pictures whose time has run out: the bytes, the texting provider's
   * copies, and then the mark on the row. Never throws: a picture that could not be
   * deleted now is tried again at her next text or the next housekeeping pass, and is
   * not shown in the meantime, because every reader goes by the time on the row.
   */
  async expire(scope: Scope): Promise<number> {
    try {
      const now = this.deps.clock.now();
      const due = await scope.run((tx) =>
        tx
          .select({ id: pictures.id, providerRefs: pictures.providerRefs })
          .from(pictures)
          .where(and(isNull(pictures.deletedAt), lte(pictures.expiresAt, now)))
          .limit(200),
      );
      return await this.remove(scope, due, now);
    } catch (error) {
      if (error instanceof ClaimLost) {
        throw error;
      }
      console.warn("pictures: pictures past their time could not be deleted in this run");
      return 0;
    }
  }

  /**
   * The bytes of her own kept pictures, by id, for one model request. Only a picture she
   * sent, that is not deleted and has not run out. An id that fails any of that, or whose
   * bytes cannot be opened, is simply not in the answer.
   */
  async load(
    scope: Scope,
    ids: readonly string[],
  ): Promise<Map<string, { bytes: Uint8Array; mediaType: string }>> {
    const wanted = [...new Set(ids)].slice(0, MAX_LOADED);
    const loaded = new Map<string, { bytes: Uint8Array; mediaType: string }>();
    if (wanted.length === 0) {
      return loaded;
    }
    const now = this.deps.clock.now();
    const rows = await scope.run((tx) =>
      tx
        .select({
          id: pictures.id,
          mediaType: pictures.mediaType,
          expiresAt: pictures.expiresAt,
          deletedAt: pictures.deletedAt,
        })
        .from(pictures)
        .where(and(inArray(pictures.id, wanted), eq(pictures.source, "hers"))),
    );
    for (const id of wanted) {
      const row = rows.find((candidate) => candidate.id === id);
      if (!row || row.deletedAt || row.expiresAt.getTime() <= now.getTime()) {
        continue;
      }
      const bytes = await this.deps.blobs.get("kept", id);
      if (bytes) {
        loaded.set(id, { bytes, mediaType: row.mediaType });
      }
    }
    return loaded;
  }

  /**
   * Deletes every picture kept for her, the ones she sent and the ones made for her.
   * For each: the bytes first, then the texting provider's copies, then the mark on the
   * row. Returns how many were deleted. Throws in fixed words if the store could not
   * delete one: the ones before it are deleted and marked, and the rest are as they were.
   */
  async deleteAll(scope: Scope): Promise<number> {
    const now = this.deps.clock.now();
    const all = await scope.run((tx) =>
      tx
        .select({ id: pictures.id, providerRefs: pictures.providerRefs })
        .from(pictures)
        .where(isNull(pictures.deletedAt)),
    );
    return this.remove(scope, all, now);
  }

  private async remove(
    scope: Scope,
    rows: readonly { id: string; providerRefs: string[] }[],
    now: Date,
  ): Promise<number> {
    let removed = 0;
    for (const row of rows) {
      // A picture claimed a moment ago is in "kept". The other area is cleared as well,
      // in case a move was cut short between its two steps.
      await this.deps.blobs.delete("kept", row.id);
      await this.deps.blobs.delete("incoming", row.id);
      await this.forgetAll(row.providerRefs);
      const marked = await scope.run((tx) =>
        tx
          .update(pictures)
          .set({ deletedAt: now })
          .where(and(eq(pictures.id, row.id), isNull(pictures.deletedAt)))
          .returning({ id: pictures.id }),
      );
      removed += marked.length;
    }
    return removed;
  }

  /** Best effort. The provider's copy is not ours to guarantee, and the row is marked either way. */
  private async forgetAll(refs: readonly string[]): Promise<void> {
    const forget = this.deps.forget;
    if (!forget || !Array.isArray(refs) || refs.length === 0) {
      return;
    }
    const results = await Promise.allSettled(
      refs.map((ref) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        return Promise.race([
          forget(ref),
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error("took too long")), FORGET_TIMEOUT_MS);
          }),
        ]).finally(() => clearTimeout(timer));
      }),
    );
    const failed = results.filter((result) => result.status === "rejected").length;
    if (failed > 0) {
      console.warn(
        `pictures: the texting provider did not confirm deleting ${failed} of its copies`,
      );
    }
  }
}
