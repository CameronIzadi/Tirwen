// An AVIF still picture, decoded to raw pixels outside libvips. docs/pictures.md, "Only an
// ordinary photo". AVIF is what many websites serve, so a picture saved from the web is
// often one.
//
// libvips reads AVIF with its HEIF loader, which stays switched off (see check.ts). So,
// as for an iPhone's HEIC, two WebAssembly libraries do the work and sharp is handed
// pixels only:
//
// - `libheif-js` (libheif, already here under heic-decode) reads the file's boxes and
//   nothing else: its brand, whether it holds a sequence, the picture's size, and the
//   turn and mirror its boxes ask for. That build of libheif has no AV1 decoder, so it
//   cannot give the pixels. It is reached through libheif's C functions as the build
//   exports them, because the package's own JavaScript wrapper shows only the size.
// - `@jsquash/avif` (libavif 1.0.1 with the AOM decoder, from Squoosh) decodes the
//   pixels. It applies no turn, mirror or crop, so the turn read by libheif is handed on
//   with the pixels and sharp applies it.
//
// NO FILE FROM A REAL WEBSITE, APP OR PHONE HAS BEEN THROUGH THIS. Every AVIF it has met
// was written by sharp's own encoder in the tests. Not verified: a picture made of a grid
// of tiles (libavif joins the tiles itself; no such file could be made here), a real
// animated AVIF (only a still with the sequence brand was tried), a file with a clean
// aperture written by a real encoder, and how much memory and time a large picture takes.
//
// The tests run this under Vitest, which finds modules its own way. Under plain Node, as
// the built server runs, it was tried by hand once (a still, a turned one, a refusal):
// that is where the ".js" on the libheif import turned out to be needed.
//
// What is not bounded. The decode is synchronous work inside the library, exactly as the
// HEIC decode is: nothing can cut it off, and it blocks the whole server while it runs.
// The pixel limit is checked on the size libheif reads from the boxes, and the pixels are
// then decoded by another library that reads the boxes for itself: a file built so that
// the two disagree would be decoded at the size libavif finds, up to libavif's own limit
// of 16,384 by 16,384, and refused only afterwards. A worker thread with a time limit
// would close both and is not built.
//
// Refused on purpose: a sequence (an animation), and a picture with a clean-aperture crop
// or any transformation but a quarter turn and a mirror, because ignoring a crop would
// show what its maker cut away.

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

/** How raw pixels must be turned to stand the right way up: a left-right mirror first, then quarter turns clockwise. */
export interface Turn {
  quarterTurns: 0 | 1 | 2 | 3;
  mirror: boolean;
}

export type AvifRefusal = "sequence" | "too_many_pixels" | "unreadable";

export type AvifDecoded =
  | { pixels: Uint8Array; width: number; height: number; channels: 4; turn: Turn }
  | { refused: AvifRefusal };

interface Header {
  /** The size of the coded picture, before any turn. */
  width: number;
  height: number;
  turn: Turn;
}

// Four-character codes as libheif gives them: one number, the characters as bytes.
const BRAND_AVIS = 0x61766973;
const BOX_IROT = 0x69726f74;
const BOX_IMIR = 0x696d6972;
/** More transformations than any real picture carries. A file with more is refused. */
const MOST_TRANSFORMS = 8;
// libheif's heif_transform_mirror_direction.
const MIRROR_VERTICAL = 0;
const MIRROR_HORIZONTAL = 1;

/**
 * What the file's boxes say, read by libheif without decoding a pixel. Every pointer here
 * is an offset into libheif's own WebAssembly memory, and everything taken is given back.
 */
async function readHeader(bytes: Uint8Array, maxPixels: number): Promise<Header | AvifRefusal> {
  const { default: heif } = await import("libheif-js/wasm-bundle.js");
  await heif.ready;
  const file = heif._malloc(bytes.length);
  // An error (12 bytes), a handle (4) and the list of transformations (4 each).
  const scratch = heif._malloc(16 + 4 + 4 * MOST_TRANSFORMS);
  const context = heif._heif_context_alloc();
  let handle = 0;
  try {
    if (file === 0 || scratch === 0 || context === 0) {
      return "unreadable";
    }
    // Looked up after every call that can allocate: the memory can move when it grows.
    const int = (at: number) => new Int32Array(heif.HEAPU8.buffer, at, 1)[0] ?? -1;
    heif.HEAPU8.set(bytes, file);
    if (heif._heif_read_main_brand(file, bytes.length) >>> 0 === BRAND_AVIS) {
      return "sequence";
    }
    heif._heif_context_read_from_memory(scratch, context, file, bytes.length, 0);
    if (int(scratch) !== 0) {
      return "unreadable";
    }
    if (heif._heif_context_has_sequence(context) !== 0) {
      return "sequence";
    }
    const handleAt = scratch + 16;
    heif._heif_context_get_primary_image_handle(scratch, context, handleAt);
    if (int(scratch) !== 0) {
      return "unreadable";
    }
    handle = int(handleAt);
    if (handle <= 0) {
      handle = 0;
      return "unreadable";
    }
    const width = heif._heif_image_handle_get_ispe_width(handle);
    const height = heif._heif_image_handle_get_ispe_height(handle);
    if (
      !Number.isSafeInteger(width) ||
      !Number.isSafeInteger(height) ||
      width <= 0 ||
      height <= 0
    ) {
      return "unreadable";
    }
    if (width * height > maxPixels) {
      return "too_many_pixels";
    }
    const item = heif._heif_image_handle_get_item_id(handle);
    const listAt = scratch + 20;
    const count = heif._heif_item_get_transformation_properties(
      context,
      item,
      listAt,
      MOST_TRANSFORMS,
    );
    if (count < 0 || count > MOST_TRANSFORMS) {
      return "unreadable";
    }
    const properties = Array.from(new Uint32Array(heif.HEAPU8.buffer, listAt, count));
    // The transformations in the order the file lists them, folded into one mirror and
    // one turn. Any eight-way arrangement of a picture is perhaps a left-right mirror and
    // then some quarter turn clockwise.
    let quarterTurns = 0;
    let mirror = false;
    for (const property of properties) {
      const type = heif._heif_item_get_property_type(context, item, property) >>> 0;
      if (type === BOX_IROT) {
        const degrees = heif._heif_item_get_property_transform_rotation_ccw(
          context,
          item,
          property,
        );
        if (![0, 90, 180, 270].includes(degrees)) {
          return "unreadable";
        }
        quarterTurns -= degrees / 90;
      } else if (type === BOX_IMIR) {
        const direction = heif._heif_item_get_property_transform_mirror(context, item, property);
        // A mirror that comes after a turn, moved in front of it, makes the turn run the
        // other way. Top to bottom is a left-right mirror and a half turn.
        if (direction === MIRROR_HORIZONTAL) {
          quarterTurns = -quarterTurns;
          mirror = !mirror;
        } else if (direction === MIRROR_VERTICAL) {
          quarterTurns = 2 - quarterTurns;
          mirror = !mirror;
        } else {
          return "unreadable";
        }
      } else {
        // A clean-aperture crop, or anything newer. See the top of this file.
        return "unreadable";
      }
    }
    const turns = (((quarterTurns % 4) + 4) % 4) as 0 | 1 | 2 | 3;
    return { width, height, turn: { quarterTurns: turns, mirror } };
  } finally {
    if (handle !== 0) {
      heif._heif_image_handle_release(handle);
    }
    if (context !== 0) {
      heif._heif_context_free(context);
    }
    heif._free(scratch);
    heif._free(file);
  }
}

interface DecodedPixels {
  width: number;
  height: number;
  /** RGBA, four bytes a pixel. */
  data: Uint8ClampedArray;
}
type DecodePixels = (bytes: Uint8Array) => Promise<DecodedPixels | null>;

// The compiled decoder is kept. Its running copy is made again after any failure, because
// a WebAssembly program that stopped half way may not answer rightly afterwards.
let compiled: object | undefined;
let running: Promise<DecodePixels> | undefined;

async function start(): Promise<DecodePixels> {
  // Loaded only when an AVIF arrives: the decoder is a few megabytes of WebAssembly.
  const library = (await import("@jsquash/avif/decode.js")) as unknown as {
    default: DecodePixels;
    init(module: object): Promise<void>;
  };
  // Handed over as bytes read from the package's own folder: left to itself the library
  // fetches its WebAssembly by address, which Node cannot do for a file.
  // The project's types name WebAssembly's types and not its constructors.
  const { Module } = (
    globalThis as unknown as { WebAssembly: { Module: new (code: Uint8Array) => object } }
  ).WebAssembly;
  compiled ??= new Module(readFileSync(require.resolve("@jsquash/avif/codec/dec/avif_dec.wasm")));
  await library.init(compiled);
  return library.default;
}

/**
 * Decodes an AVIF still to raw pixels, or says why not. Never throws, and none of a
 * library's own words leaves it.
 */
export async function decodeAvif(bytes: Uint8Array, maxPixels: number): Promise<AvifDecoded> {
  try {
    const header = await readHeader(bytes, maxPixels);
    if (typeof header === "string") {
      return { refused: header };
    }
    let decoded: DecodedPixels | null;
    try {
      running ??= start();
      decoded = await (await running)(bytes);
    } catch {
      running = undefined;
      return { refused: "unreadable" };
    }
    // The two libraries each read the boxes. A picture is taken only when they agree on
    // its size, so the size that was checked against the limit is the size that is kept.
    if (
      !decoded ||
      decoded.width !== header.width ||
      decoded.height !== header.height ||
      decoded.data.length !== header.width * header.height * 4
    ) {
      return { refused: "unreadable" };
    }
    return {
      pixels: new Uint8Array(decoded.data.buffer, decoded.data.byteOffset, decoded.data.length),
      width: decoded.width,
      height: decoded.height,
      channels: 4,
      turn: header.turn,
    };
  } catch {
    return { refused: "unreadable" };
  }
}
