// Where the bytes of a picture are kept: in memory, in a folder on disk, and the wrapper
// that seals them before either sees them. Cloudflare R2 is in blobs-r2.ts.
//
// A store is always used through SealedBlobs, so what it holds is ciphertext. It never
// learns whose a picture is: the row in `pictures` says that.

import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Vault } from "../secrets/vault.js";
import type { BlobArea, BlobStore } from "./types.js";

/**
 * The only form a blob's id may have. A path, and an object's name in R2, is built from
 * an id, so nothing that is not a UUID gets that far: no dot, no slash, no backslash.
 */
const BLOB_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A temporary file of DiskBlobs.put: the blob's id, a fresh UUID, and ".tmp". */
const LEFT_BEHIND = /^[0-9a-f-]{36}\.[0-9a-f-]{36}\.tmp$/;

const AREAS: readonly BlobArea[] = ["incoming", "kept"];

/**
 * What a blob store fails with. The words are fixed, with the system's own short code
 * when it has one (ENOSPC, EACCES). Never a path, an address or the runtime's own words:
 * errors are stored and logged, and a path names a picture.
 */
export class BlobError extends Error {
  override readonly name = "BlobError";
}

/** Refuses an id or an area that a path must not be built from. */
export function checkBlobName(area: BlobArea, id: string): void {
  if (!AREAS.includes(area)) {
    throw new BlobError("the blob store was asked for an area it does not have");
  }
  if (typeof id !== "string" || !BLOB_ID.test(id)) {
    throw new BlobError("the blob store was given an id that is not a UUID");
  }
}

/** The stand-in when no folder is set. Everything is gone when the process stops. */
export class MemoryBlobs implements BlobStore {
  readonly name = "memory";
  private readonly areas: Record<BlobArea, Map<string, { bytes: Uint8Array; at: number }>> = {
    incoming: new Map(),
    kept: new Map(),
  };

  constructor(
    /** What time a blob is written at. Tests pass their own clock. */
    private readonly now: () => Date = () => new Date(),
  ) {}

  async put(area: BlobArea, id: string, bytes: Uint8Array): Promise<void> {
    checkBlobName(area, id);
    // A copy, so that the caller changing its buffer later does not change what is kept.
    this.areas[area].set(id, { bytes: new Uint8Array(bytes), at: this.now().getTime() });
  }

  async get(area: BlobArea, id: string): Promise<Uint8Array | undefined> {
    checkBlobName(area, id);
    const found = this.areas[area].get(id);
    return found ? new Uint8Array(found.bytes) : undefined;
  }

  async delete(area: BlobArea, id: string): Promise<void> {
    checkBlobName(area, id);
    this.areas[area].delete(id);
  }

  async promote(id: string): Promise<boolean> {
    checkBlobName("incoming", id);
    const waiting = this.areas.incoming.get(id);
    if (waiting) {
      this.areas.kept.set(id, waiting);
      this.areas.incoming.delete(id);
      return true;
    }
    return this.areas.kept.has(id);
  }

  async sweep(area: BlobArea, olderThan: Date): Promise<number> {
    checkBlobName(area, "00000000-0000-0000-0000-000000000000");
    let removed = 0;
    for (const [id, blob] of this.areas[area]) {
      if (blob.at < olderThan.getTime()) {
        this.areas[area].delete(id);
        removed += 1;
      }
    }
    return removed;
  }

  /** How many blobs an area holds. For tests. */
  count(area: BlobArea): number {
    return this.areas[area].size;
  }
}

function systemCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | undefined)?.code;
  return typeof code === "string" && /^E[A-Z0-9_]{2,30}$/.test(code) ? code : undefined;
}

function failed(what: string, error: unknown): BlobError {
  const code = systemCode(error);
  // No cause: the system's error holds the path, and the path holds the picture's id.
  return new BlobError(`the blob store could not ${what}${code ? ` (${code})` : ""}`);
}

/**
 * A folder on disk: one folder per area and one file per blob, named by its id. For local
 * development and a single server. Several servers need a shared store (blobs-r2.ts).
 */
export class DiskBlobs implements BlobStore {
  readonly name = "disk";
  private readonly dir: string;

  constructor(options: { dir: string }) {
    this.dir = options.dir;
  }

  /** The one place a path is built, and only from an area and an id that passed the check. */
  private path(area: BlobArea, id: string): string {
    checkBlobName(area, id);
    return join(this.dir, area, id);
  }

  async put(area: BlobArea, id: string, bytes: Uint8Array): Promise<void> {
    const target = this.path(area, id);
    // Written beside it and renamed, so a crash part-way never leaves half a blob under
    // the id. The temporary name is built from the checked id and a fresh UUID.
    const temporary = `${target}.${randomUUID()}.tmp`;
    try {
      await mkdir(join(this.dir, area), { recursive: true });
      await writeFile(temporary, bytes);
      await rename(temporary, target);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => {});
      throw failed("write a picture", error);
    }
  }

  async get(area: BlobArea, id: string): Promise<Uint8Array | undefined> {
    const target = this.path(area, id);
    try {
      return new Uint8Array(await readFile(target));
    } catch (error) {
      if (systemCode(error) === "ENOENT") {
        return undefined;
      }
      throw failed("read a picture", error);
    }
  }

  async delete(area: BlobArea, id: string): Promise<void> {
    const target = this.path(area, id);
    try {
      await rm(target, { force: true });
    } catch (error) {
      throw failed("delete a picture", error);
    }
  }

  async promote(id: string): Promise<boolean> {
    const from = this.path("incoming", id);
    const to = this.path("kept", id);
    try {
      await mkdir(join(this.dir, "kept"), { recursive: true });
      await rename(from, to);
      return true;
    } catch (error) {
      if (systemCode(error) !== "ENOENT") {
        throw failed("move a picture", error);
      }
    }
    // Not waiting. An earlier try may have moved it already.
    try {
      await stat(to);
      return true;
    } catch (error) {
      if (systemCode(error) === "ENOENT") {
        return false;
      }
      throw failed("move a picture", error);
    }
  }

  async sweep(area: BlobArea, olderThan: Date): Promise<number> {
    checkBlobName(area, "00000000-0000-0000-0000-000000000000");
    const folder = join(this.dir, area);
    let names: string[];
    try {
      names = await readdir(folder);
    } catch (error) {
      if (systemCode(error) === "ENOENT") {
        return 0;
      }
      throw failed("list its pictures", error);
    }
    let removed = 0;
    for (const name of names) {
      // Only names this class wrote: a blob, or a temporary file a crash left behind.
      const blob = BLOB_ID.test(name);
      if (!blob && !LEFT_BEHIND.test(name)) {
        continue;
      }
      const file = join(folder, name);
      try {
        const info = await stat(file);
        if (info.mtime.getTime() < olderThan.getTime()) {
          await rm(file, { force: true });
          removed += blob ? 1 : 0;
        }
      } catch {
        // Gone between the listing and the look, or not removable now. The next pass tries again.
      }
    }
    return removed;
  }
}

/**
 * Seals every blob with the vault's key before the store behind it sees it, and opens it
 * on the way out. Every store is used through this, so a folder or a bucket holds only
 * ciphertext.
 *
 * A blob that cannot be opened reads as not there: it was sealed with a key this process
 * does not have, such as the throwaway key of an earlier start, and nothing can be done
 * with it but let it be swept.
 */
export class SealedBlobs implements BlobStore {
  readonly name: string;

  constructor(
    private readonly inner: BlobStore,
    private readonly vault: Vault,
  ) {
    this.name = `sealed ${inner.name}`;
  }

  put(area: BlobArea, id: string, bytes: Uint8Array): Promise<void> {
    return this.inner.put(area, id, this.vault.sealBytes(bytes));
  }

  async get(area: BlobArea, id: string): Promise<Uint8Array | undefined> {
    const sealed = await this.inner.get(area, id);
    if (!sealed) {
      return undefined;
    }
    try {
      return this.vault.openBytes(sealed);
    } catch {
      return undefined;
    }
  }

  delete(area: BlobArea, id: string): Promise<void> {
    return this.inner.delete(area, id);
  }

  promote(id: string): Promise<boolean> {
    return this.inner.promote(id);
  }

  sweep(area: BlobArea, olderThan: Date): Promise<number> {
    return this.inner.sweep(area, olderThan);
  }
}
