// Checks that bytes are an ordinary photo and builds a new file from the pixels alone.
// docs/pictures.md is the contract: "Only an ordinary photo" and "Nothing but the picture
// is kept".
//
// Nothing here reads a picture's bytes by hand. The type comes from `file-type`, the
// decode and the new JPEG from `sharp` (libvips), and an iPhone's HEIC from `heic-decode`
// (libheif compiled to WebAssembly), because sharp's prebuilt binaries do not read HEIC.
// An AVIF, which is what many websites serve, is decoded in WebAssembly too: avif.ts says
// how, and what of that path has never met a real file. The one thing read by hand is the
// list of brands in a file's first box, to tell an AVIF that calls itself generic HEIF
// from an iPhone's photo (`brandsOf`).
//
// HEIC and AVIF decodes take turns, one at a time for the whole process, and libheif is
// started so that it prints nothing: decoders.ts. heic-decode's own code still writes a
// line to the console for a file it cannot parse: the line holds libheif's words and
// nothing of hers.
//
// THE HEIC PATH HAS NEVER BEEN RUN ON A REAL iPHONE PHOTO. Its tests cover the wiring
// only: no HEIC file can be made here to test with. Not verified: that a real photo
// decodes at all, that it comes out the right way up (the turn is stored in the file's
// own boxes, and whether heic-decode applies it is not documented), and how much memory
// a full-size photo takes. The decode is synchronous work inside the library: it blocks
// the whole server for as long as it takes, which for a 12-megapixel photo may be a
// second or more. libheif's WebAssembly memory grows to what the largest photo so far
// needed and is never given back: how much that is for an iPhone's photo is not known,
// because none could be decoded here. A separate process for decoding would fix all of
// this and is not built: the README lists it as something to do before real customers.
//
// Known and accepted: a PNG or WebP with see-through parts comes out with those parts
// black, because a JPEG has no transparency.

import { fileTypeFromBuffer } from "file-type";
import sharp, { type Sharp } from "sharp";
import { decodeAvif, type Turn } from "./avif.js";
import { inTurn, loadLibheif } from "./decoders.js";
import { type CheckedPicture, KEPT_MEDIA_TYPE } from "./types.js";

/** The most pixels a photo may have, width times height. An iPhone's largest is 48 million in ProRAW and 12 or 24 otherwise. */
export const MAX_INPUT_PIXELS = 40_000_000;
/**
 * The most pixels an AVIF may have. Far lower than the rest, because of what its decoder
 * costs: a reviewer measured a valid AVIF of 40 million pixels blocking the process for
 * 2.1 to 4.4 seconds with 934 to 1,755 MiB in use at the peak. Pictures on web pages are
 * well under 8 million, and no camera writes AVIF.
 */
export const AVIF_MAX_PIXELS = 8_000_000;
/** The longer side of a kept picture, in pixels. */
export const KEPT_MAX_SIDE = 1536;
/** How long one decode and encode may take. */
const WORK_SECONDS = 15;
/** The most bytes a picture from an image maker may have. */
export const MADE_MAX_BYTES = 20_000_000;
/** The longest side a picture from an image maker may have. */
export const MADE_MAX_SIDE = 4096;

// Only three of libvips's loaders may ever run in this process: JPEG, PNG and WebP, each
// from a buffer. Every other loader is switched off by its parent's name, so a GIF, a
// TIFF, an SVG, an AVIF or a PDF is never decoded by libvips whatever the bytes claim. Three
// advisories against sharp in 2026 were in loaders that are off here (GIF and TIFF, HEIF,
// SVG). Raw pixels are not a loader, so the hand-over from the HEIC and the AVIF paths,
// which decode in WebAssembly and never in libvips, still works.
// This is set once for the whole process, as soon as this file is loaded.
sharp.block({ operation: ["VipsForeignLoad"] });
sharp.unblock({
  operation: ["VipsForeignLoadJpegBuffer", "VipsForeignLoadPngBuffer", "VipsForeignLoadWebpBuffer"],
});

export type NotAPhotoReason =
  | "empty"
  | "too_many_bytes"
  | "not_a_photo_type"
  | "too_many_pixels"
  | "unreadable";

const REASON_WORDS: Record<NotAPhotoReason, string> = {
  empty: "the file is empty",
  too_many_bytes: "the file is larger than the limit",
  not_a_photo_type: "the file is not a JPEG, PNG, WebP, HEIC or AVIF photo",
  too_many_pixels: "the picture has more pixels than the limit",
  unreadable: "the picture could not be read",
};

/**
 * Why bytes were not taken as a photo. The words are fixed and chosen by the reason: none
 * of a library's own words is ever in one, and no cause is kept, because a decoder's
 * error can quote what it was reading.
 */
export class NotAPhoto extends Error {
  override readonly name = "NotAPhoto";
  constructor(
    readonly reason: NotAPhotoReason,
    /**
     * For a file of the wrong type: the type its own bytes showed, as the type library
     * names it, or undefined when it could not tell. It is one of that library's fixed
     * names, or one of the two fixed names this file gives an animated AVIF and an AVIF
     * made of tiles, never anything read out of the file, so it is safe in a log line.
     */
    readonly detected?: string | undefined,
  ) {
    super(`not a photo that can be kept: ${REASON_WORDS[reason]}`);
  }
}

export interface PictureLimits {
  /** The most bytes the file as it arrived may have. */
  maxBytes: number;
}

const DECODED_BY_SHARP = new Set(["image/jpeg", "image/png", "image/webp"]);
// The single-picture members of the HEIF family. The sequence types are short videos.
const DECODED_BY_LIBHEIF = new Set(["image/heic", "image/heif"]);
// The type library gives a still AVIF and an animated one the same name.
const AVIF = "image/avif";
/** What an animated AVIF is called in a refusal. A name fixed here, on the pattern of the HEIF sequence types. */
const AVIF_SEQUENCE = "image/avif-sequence";
/** What an AVIF made of a grid of tiles, or derived from other pictures, is called in a refusal. */
const AVIF_GRID = "image/avif-grid";

/** More brands than any real file lists. */
const MOST_BRANDS = 64;

/**
 * The brands a file of the HEIF family states in its first box: the major one and the
 * compatible ones. Undefined unless the box is exactly as the format lays it out, whole
 * and inside the file. Exported for its tests.
 */
export function brandsOf(bytes: Uint8Array): { major: string; compatible: string[] } | undefined {
  if (bytes.length < 16) {
    return undefined;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const size = view.getUint32(0);
  const word = (at: number) => String.fromCharCode(...bytes.subarray(at, at + 4));
  // A size, "ftyp", the major brand, a version, then compatible brands of four bytes each.
  if (
    size < 16 ||
    size > bytes.length ||
    (size - 16) % 4 !== 0 ||
    (size - 16) / 4 > MOST_BRANDS ||
    word(4) !== "ftyp"
  ) {
    return undefined;
  }
  const compatible: string[] = [];
  for (let at = 16; at < size; at += 4) {
    compatible.push(word(at));
  }
  return { major: word(8), compatible };
}

/**
 * An AVIF may name the whole HEIF family as its major brand (`mif1`) and AVIF only among
 * its compatible ones, and the type library goes by the major brand alone. Such a file
 * went to the HEIC decoder, which cannot read AV1.
 */
function isAvifByItsBrands(bytes: Uint8Array): boolean {
  const brands = brandsOf(bytes);
  return (
    brands !== undefined &&
    brands.major === "mif1" &&
    (brands.compatible.includes("avif") || brands.compatible.includes("avis"))
  );
}

type Input =
  | { bytes: Uint8Array }
  | {
      pixels: Uint8Array;
      width: number;
      height: number;
      channels: 4;
      /** For pixels that are not yet the right way up. Left out, they are kept as they lie. */
      turn?: Turn;
    };

/**
 * The sharp step by itself: decodes, turns the picture the right way up, shrinks it and
 * writes a new JPEG. No metadata is asked to be kept, and sharp's output then carries
 * none: no EXIF (so no location and no embedded thumbnail), no XMP, no IPTC, no colour
 * profile. Exported so that tests can hand it a file the type check would have stopped.
 */
export async function reencode(input: Input): Promise<CheckedPicture> {
  const options = { limitInputPixels: MAX_INPUT_PIXELS, failOn: "error" } as const;
  try {
    let image: Sharp;
    if ("bytes" in input) {
      image = sharp(input.bytes, options).autoOrient();
    } else {
      image = sharp(input.pixels, {
        ...options,
        raw: { width: input.width, height: input.height, channels: input.channels },
      });
      // Raw pixels carry no orientation of their own, so the caller says how they lie.
      // sharp mirrors before it turns, whatever order the two are asked for in, and a
      // Turn is written that way round. The tests hold every one of the eight ways.
      if (input.turn && input.turn.quarterTurns !== 0) {
        image = image.rotate(input.turn.quarterTurns * 90);
      }
      if (input.turn?.mirror) {
        image = image.flop();
      }
    }
    const { data, info } = await image
      .resize({
        width: KEPT_MAX_SIDE,
        height: KEPT_MAX_SIDE,
        fit: "inside",
        withoutEnlargement: true,
      })
      .jpeg({ quality: 88 })
      .timeout({ seconds: WORK_SECONDS })
      .toBuffer({ resolveWithObject: true });
    if (info.format !== "jpeg" || !(info.width > 0) || !(info.height > 0) || data.length === 0) {
      throw new NotAPhoto("unreadable");
    }
    return {
      bytes: new Uint8Array(data),
      mediaType: KEPT_MEDIA_TYPE,
      width: info.width,
      height: info.height,
    };
  } catch {
    throw new NotAPhoto("unreadable");
  }
}

/** Width and height from the file's header, without decoding the pixels. */
async function headerSize(bytes: Uint8Array): Promise<{ width: number; height: number }> {
  try {
    const { width, height } = await sharp(bytes).metadata();
    if (Number.isSafeInteger(width) && Number.isSafeInteger(height) && width > 0 && height > 0) {
      return { width, height };
    }
  } catch {
    // Falls through: a header that cannot be read is not a photo.
  }
  throw new NotAPhoto("unreadable");
}

/** An iPhone's HEIC, decoded to raw pixels. See the notice at the top of this file. */
async function decodeHeic(
  bytes: Uint8Array,
): Promise<{ pixels: Uint8Array; width: number; height: number; channels: 4 }> {
  let tooLarge = false;
  try {
    // Loaded only when a HEIC arrives: the decoder is several megabytes of WebAssembly.
    // heic-decode is given the copy of libheif that prints nothing.
    const { default: build } = await import("heic-decode/lib.js");
    const found = await build(await loadLibheif()).all({ buffer: bytes });
    try {
      const first = found[0];
      if (!first || !(first.width > 0) || !(first.height > 0)) {
        throw new NotAPhoto("unreadable");
      }
      // Checked on the sizes the file states, before any pixel is decoded.
      if (first.width * first.height > MAX_INPUT_PIXELS) {
        tooLarge = true;
        throw new NotAPhoto("too_many_pixels");
      }
      const decoded = await first.decode();
      if (decoded.data.length !== decoded.width * decoded.height * 4) {
        throw new NotAPhoto("unreadable");
      }
      return {
        pixels: new Uint8Array(decoded.data.buffer, decoded.data.byteOffset, decoded.data.length),
        width: decoded.width,
        height: decoded.height,
        channels: 4,
      };
    } finally {
      found.dispose();
    }
  } catch {
    throw new NotAPhoto(tooLarge ? "too_many_pixels" : "unreadable");
  }
}

/** An AVIF still, decoded to raw pixels outside libvips. See avif.ts. */
async function decodeAvifStill(bytes: Uint8Array): Promise<Extract<Input, { pixels: Uint8Array }>> {
  const decoded = await decodeAvif(bytes, AVIF_MAX_PIXELS);
  if (!("refused" in decoded)) {
    return decoded;
  }
  if (decoded.refused === "sequence") {
    // An animation is not a photo, as the HEIF sequence types are not.
    throw new NotAPhoto("not_a_photo_type", AVIF_SEQUENCE);
  }
  if (decoded.refused === "grid") {
    throw new NotAPhoto("not_a_photo_type", AVIF_GRID);
  }
  throw new NotAPhoto(decoded.refused);
}

/**
 * Takes bytes that arrived as an attachment and returns a picture that is safe to keep,
 * or throws NotAPhoto. What the sender or the provider said the file is plays no part.
 */
export async function checkPicture(
  bytes: Uint8Array,
  limits: PictureLimits,
): Promise<CheckedPicture> {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) {
    throw new NotAPhoto("empty");
  }
  if (bytes.length > limits.maxBytes) {
    throw new NotAPhoto("too_many_bytes");
  }
  const mime = await realType(bytes);
  // The pixels of a decoded photo are held until its JPEG is written, so the turn covers
  // both steps.
  if (mime === AVIF || (mime === "image/heif" && isAvifByItsBrands(bytes))) {
    return inTurn(async () => reencode(await decodeAvifStill(bytes)));
  }
  if (mime !== undefined && DECODED_BY_LIBHEIF.has(mime)) {
    return inTurn(async () => reencode(await decodeHeic(bytes)));
  }
  if (mime === undefined || !DECODED_BY_SHARP.has(mime)) {
    throw new NotAPhoto("not_a_photo_type", mime);
  }
  const size = await headerSize(bytes);
  if (size.width * size.height > MAX_INPUT_PIXELS) {
    throw new NotAPhoto("too_many_pixels");
  }
  return reencode({ bytes });
}

/** What the bytes themselves say they are, or undefined. */
async function realType(bytes: Uint8Array): Promise<string | undefined> {
  try {
    return (await fileTypeFromBuffer(bytes))?.mime;
  } catch {
    return undefined;
  }
}

/** A picture an image maker returned, checked and otherwise untouched. */
export interface CheckedMadePicture {
  /** The same bytes that came in. */
  bytes: Uint8Array;
  mediaType: "image/jpeg" | "image/png";
  width: number;
  height: number;
}

/**
 * Checks a picture an image maker returned: a JPEG or a PNG by its own bytes, of sane
 * size, with a header that reads. The bytes are handed back as they came and are NOT
 * encoded again, so the provenance marks the maker puts in its files stay in the one she
 * receives.
 */
export async function checkMadePicture(bytes: Uint8Array): Promise<CheckedMadePicture> {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) {
    throw new NotAPhoto("empty");
  }
  if (bytes.length > MADE_MAX_BYTES) {
    throw new NotAPhoto("too_many_bytes");
  }
  const mime = await realType(bytes);
  if (mime !== "image/jpeg" && mime !== "image/png") {
    throw new NotAPhoto("not_a_photo_type");
  }
  const size = await headerSize(bytes);
  if (size.width > MADE_MAX_SIDE || size.height > MADE_MAX_SIDE) {
    throw new NotAPhoto("too_many_pixels");
  }
  return { bytes, mediaType: mime, width: size.width, height: size.height };
}
