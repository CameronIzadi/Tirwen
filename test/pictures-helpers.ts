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

/**
 * A real AVIF, written by sharp's encoder (libheif and AOM). Writing one is allowed while
 * the loaders are off: only reading is switched off.
 */
export const avif = async (width = 64, height = 48): Promise<Uint8Array> =>
  new Uint8Array(await base(width, height).avif().toBuffer());

/**
 * A picture whose four corners differ (red, green, blue, white), written as an AVIF or a
 * JPEG with the given EXIF orientation. sharp writes the orientation into an AVIF's own
 * boxes as a turn and a mirror, and its EXIF block beside them.
 */
export async function corneredPhoto(
  type: "avif" | "jpeg",
  orientation: number,
  width = 64,
  height = 48,
): Promise<Uint8Array> {
  const pixels = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const left = x < width / 2;
      const top = y < height / 2;
      const colour = top
        ? left
          ? [255, 0, 0]
          : [0, 255, 0]
        : left
          ? [0, 0, 255]
          : [255, 255, 255];
      pixels.set(colour, (y * width + x) * 3);
    }
  }
  const image = sharp(pixels, { raw: { width, height, channels: 3 } })
    .withMetadata({ orientation })
    .withExifMerge({ IFD0: { Make: "TestPhone" } });
  return new Uint8Array(
    await (type === "avif"
      ? image.avif({ lossless: true })
      : image.jpeg({ quality: 100, chromaSubsampling: "4:4:4" })
    ).toBuffer(),
  );
}

/** The corners of a kept JPEG, read back: its size and a letter for each corner's colour. */
export async function corners(bytes: Uint8Array): Promise<string> {
  const { data, info } = await sharp(bytes).raw().toBuffer({ resolveWithObject: true });
  const at = (x: number, y: number): string => {
    const i = (y * info.width + x) * info.channels;
    const [r, g, b] = [data[i] ?? 0, data[i + 1] ?? 0, data[i + 2] ?? 0];
    return r > 128 && g > 128 ? "W" : r > 128 ? "R" : g > 128 ? "G" : b > 128 ? "B" : "?";
  };
  const right = info.width - 5;
  const bottom = info.height - 5;
  return `${info.width}x${info.height} ${at(4, 4)}${at(right, 4)}${at(4, bottom)}${at(right, bottom)}`;
}

/** Where a box of the given type starts among the boxes between two places in a file. */
function findBox(
  file: Buffer,
  from: number,
  to: number,
  type: string,
): { at: number; size: number } {
  let at = from;
  while (at + 8 <= to) {
    const size = file.readUInt32BE(at);
    if (size < 8) {
      break;
    }
    if (file.toString("latin1", at + 4, at + 8) === type) {
      return { at, size };
    }
    at += size;
  }
  throw new Error(`the test AVIF has no ${type} box where one was looked for`);
}

/** An AVIF's own boxes, found in a file sharp wrote. Only for building test files. */
function avifBoxes(file: Buffer) {
  const meta = findBox(file, 0, file.length, "meta");
  // A meta box has four bytes of version and flags before its children.
  const inMeta = [meta.at + 12, meta.at + meta.size] as const;
  const iprp = findBox(file, ...inMeta, "iprp");
  const inIprp = [iprp.at + 8, iprp.at + iprp.size] as const;
  return {
    meta,
    iprp,
    ipco: findBox(file, ...inIprp, "ipco"),
    ipma: findBox(file, ...inIprp, "ipma"),
    pitm: findBox(file, ...inMeta, "pitm"),
    iloc: findBox(file, ...inMeta, "iloc"),
  };
}

/**
 * A copy of an AVIF sharp wrote, with one more property box given to its main picture and
 * marked as one a reader must not ignore. This is how the tests get a file with a
 * clean-aperture crop, which sharp cannot write. It moves the picture's data along and
 * corrects every size and offset that the added bytes change.
 */
export function avifWithProperty(original: Uint8Array, property: Uint8Array): Uint8Array {
  const file = Buffer.from(original);
  const { meta, iprp, ipco, ipma, pitm, iloc } = avifBoxes(file);
  const fail = (what: string): never => {
    throw new Error(`the test AVIF is not laid out as expected: ${what}`);
  };
  const added = property.length + 1;

  // The new property's place in the list, counted from one.
  let index = 1;
  for (let at = ipco.at + 8; at < ipco.at + ipco.size; at += file.readUInt32BE(at)) {
    index += 1;
  }
  if (index > 127) {
    fail("too many properties");
  }

  // The main picture's entry in the list of which item has which properties.
  if (file[ipma.at + 8] !== 0 || (file[ipma.at + 11] ?? 1) & 1 || file[pitm.at + 8] !== 0) {
    fail("a newer ipma or pitm");
  }
  const mainItem = file.readUInt16BE(pitm.at + 12);
  let entry = ipma.at + 16;
  let entryEnd = -1;
  for (let left = file.readUInt32BE(ipma.at + 12); left > 0; left -= 1) {
    const count = file[entry + 2] ?? 0;
    if (file.readUInt16BE(entry) === mainItem) {
      file[entry + 2] = count + 1;
      entryEnd = entry + 3 + count;
      break;
    }
    entry += 3 + count;
  }
  if (entryEnd < 0 || ipco.at > ipma.at) {
    fail("no entry for the main picture");
  }

  // Where each item's data is. It sits after the meta box, so it moves by what is added.
  const version = file[iloc.at + 8] ?? 0;
  const offsetSize = (file[iloc.at + 12] ?? 0) >> 4;
  const lengthSize = (file[iloc.at + 12] ?? 0) & 15;
  const baseSize = (file[iloc.at + 13] ?? 0) >> 4;
  const indexSize = version > 0 ? (file[iloc.at + 13] ?? 0) & 15 : 0;
  if (version > 1 || offsetSize !== 4 || (baseSize !== 0 && baseSize !== 4)) {
    fail("an iloc box of another shape");
  }
  let at = iloc.at + 16;
  for (let items = file.readUInt16BE(iloc.at + 14); items > 0; items -= 1) {
    at += 2;
    const inFile = version === 0 || file.readUInt16BE(at) === 0;
    at += version === 0 ? 2 : 4;
    const move = (place: number) => {
      if (inFile) {
        file.writeUInt32BE(file.readUInt32BE(place) + added, place);
      }
    };
    if (baseSize === 4) {
      move(at);
    }
    at += baseSize;
    const extents = file.readUInt16BE(at);
    at += 2;
    for (let extent = 0; extent < extents; extent += 1) {
      at += indexSize;
      if (baseSize === 0) {
        move(at);
      }
      at += offsetSize + lengthSize;
    }
  }

  for (const [box, more] of [
    [meta, added],
    [iprp, added],
    [ipco, property.length],
    [ipma, 1],
  ] as const) {
    file.writeUInt32BE(box.size + more, box.at);
  }
  const ipcoEnd = ipco.at + ipco.size;
  return new Uint8Array(
    Buffer.concat([
      file.subarray(0, ipcoEnd),
      property,
      file.subarray(ipcoEnd, entryEnd),
      // The high bit marks the property as essential.
      Buffer.from([0x80 | index]),
      file.subarray(entryEnd),
    ]),
  );
}

/** A clean-aperture box that crops a picture to the given size about its middle. */
export function cleanApertureBox(width: number, height: number): Uint8Array {
  const box = Buffer.alloc(40);
  box.writeUInt32BE(40, 0);
  box.write("clap", 4, "latin1");
  // Eight numbers: width, height and the two offsets of the middle, each as a fraction.
  [width, 1, height, 1, 0, 1, 0, 1].forEach((value, i) => {
    box.writeUInt32BE(value, 8 + i * 4);
  });
  return new Uint8Array(box);
}

/** A box that turns a picture by quarter turns anticlockwise. */
export function rotationBox(quarterTurns: number): Uint8Array {
  return new Uint8Array([0, 0, 0, 9, ...Buffer.from("irot", "latin1"), quarterTurns & 3]);
}

/** A copy of an AVIF whose header states another size than its picture has. */
export function avifStatingSize(original: Uint8Array, width: number, height: number): Uint8Array {
  const file = Buffer.from(original);
  const { ipco } = avifBoxes(file);
  const ispe = findBox(file, ipco.at + 8, ipco.at + ipco.size, "ispe");
  file.writeUInt32BE(width, ispe.at + 12);
  file.writeUInt32BE(height, ispe.at + 16);
  return new Uint8Array(file);
}

/** A copy of an AVIF with the major brand of an animated one. */
export function avifWithSequenceBrand(original: Uint8Array): Uint8Array {
  const file = Buffer.from(original);
  file.write("avis", 8, "latin1");
  return new Uint8Array(file);
}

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
