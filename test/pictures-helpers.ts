// What the picture tests share: test images made here with sharp (no binary fixtures and
// no downloads), and a way to deliver a text with photos to the test harness.

import { randomUUID } from "node:crypto";
import sharp from "sharp";
import type { IngestResult } from "../src/events/router.js";
import type { Harness } from "./helpers.js";

const base = (width: number, height: number, colour = { r: 200, g: 30, b: 60 }) =>
  sharp({ create: { width, height, channels: 3, background: colour } });

export const jpeg = async (width = 64, height = 48): Promise<Uint8Array> =>
  new Uint8Array(await base(width, height).jpeg().toBuffer());
export const png = async (width = 64, height = 48): Promise<Uint8Array> =>
  new Uint8Array(await base(width, height).png().toBuffer());
export const webp = async (width = 64, height = 48): Promise<Uint8Array> =>
  new Uint8Array(await base(width, height).webp().toBuffer());
export const gif = async (): Promise<Uint8Array> =>
  new Uint8Array(await base(32, 32).gif().toBuffer());
export const tiff = async (): Promise<Uint8Array> =>
  new Uint8Array(await base(32, 32).tiff().toBuffer());

/** A picture with noise in it, so that its file is not tiny and its base64 is distinctive. */
export async function noisyJpeg(width = 320, height = 240): Promise<Uint8Array> {
  const pixels = Buffer.alloc(width * height * 3);
  let seed = 12345;
  for (let i = 0; i < pixels.length; i += 1) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    pixels[i] = seed % 256;
  }
  return new Uint8Array(
    await sharp(pixels, { raw: { width, height, channels: 3 } })
      .jpeg({ quality: 90 })
      .toBuffer(),
  );
}

export const SVG = new TextEncoder().encode(
  '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>',
);

/** The first bytes of a JPEG. */
export const JPEG_START = [0xff, 0xd8, 0xff];

export function startsLikeJpeg(bytes: Uint8Array): boolean {
  return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
}

/** Every stretch of base64 a picture's bytes could appear as, cut to a length worth searching for. */
export function base64Pieces(bytes: Uint8Array): string[] {
  const buffer = Buffer.from(bytes);
  // The three alignments a run of bytes can have inside a longer base64 text.
  return [0, 1, 2].map((offset) => buffer.subarray(offset, offset + 60).toString("base64"));
}

/**
 * Delivers a text of hers with photos, as the webhook route would after the intake kept
 * them: each picture is put in the store's incoming area and the event names it by id.
 */
export async function textWithPictures(
  h: Harness,
  from: string,
  options: { body?: string; pictures?: Uint8Array[]; notKept?: number } = {},
): Promise<{ result: IngestResult; ids: string[] }> {
  const blobs = h.metis.blobs;
  if (!blobs) {
    throw new Error("this harness keeps no pictures");
  }
  const pictures = [];
  for (const bytes of options.pictures ?? []) {
    const id = randomUUID();
    await blobs.put("incoming", id, bytes);
    const { width, height } = await sharp(bytes).metadata();
    pictures.push({ id, bytes: bytes.length, width, height });
  }
  h.clock.advanceMinutes(1 / 60);
  const result = await h.metis.router.ingestExternal({
    type: "message.received",
    source: "test",
    externalId: `picture-text-${randomUUID()}`,
    channel: "imessage",
    from,
    body: options.body ?? "[attachment, no text]",
    ...(pictures.length > 0 ? { pictures } : {}),
    ...(options.notKept ? { attachmentsNotKept: options.notKept } : {}),
  });
  return { result, ids: pictures.map((picture) => picture.id) };
}
