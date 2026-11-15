// An AVIF still picture, decoded to raw pixels outside libvips. docs/pictures.md, "Only an
// ordinary photo". AVIF is what many websites serve, so a picture saved from the web is
// often one.
//
// libvips reads AVIF with its HEIF loader, which stays switched off (see check.ts). So,
// as for an iPhone's HEIC, two WebAssembly libraries do the work and sharp is handed
// pixels only:
//
// - `libheif-js` (libheif, already here under heic-decode) reads the file's boxes and
//   nothing else: its brand, whether it holds a sequence, what kind of item each of its
//   items is, the picture's size, and the turn and mirror its boxes ask for. That build
//   of libheif has no AV1 decoder, so it cannot give the pixels. It is reached through
//   libheif's C functions as the build exports them, because the package's own
//   JavaScript wrapper shows only the size.
// - `@jsquash/avif` (libavif 1.0.1, from 2023, with the AOM decoder, from Squoosh)
//   decodes the pixels. It applies no turn, mirror or crop, so the turn read by libheif
//   is handed on with the pixels and sharp applies it. Its Emscripten program is started
//   here and not through the package's own `decode`, so that it can be started quiet
//   (decoders.ts) and replaced.
//
// NO FILE FROM A REAL WEBSITE, APP OR PHONE HAS BEEN THROUGH THIS. Every AVIF it has met
// was written by sharp's own encoder in the tests, some with boxes changed by hand
// there. Not verified: a real animated AVIF made by an encoder (the tests use a still
// with the sequence brand; a reviewer's two-frame file was refused), a file with a clean
// aperture written by a real encoder, and the time and memory of real pictures.
//
// The tests run this under Vitest, which finds modules its own way. Under plain Node, as
// the built server runs, it was tried by hand (a still, a turned one, a refusal).
//
// What is not bounded. The decode is synchronous work inside the library, exactly as the
// HEIC decode is: nothing can cut it off, and it blocks the whole server while it runs.
// The pixel limit is checked on the size the boxes state, and libavif decodes what is
// coded: a file whose boxes understate its coded size is decoded whole and refused only
// afterwards, up to libavif's own limit of 16,384 by 16,384. A reviewer measured 885 ms
// and 640 MiB for one that stated 64 by 48 over a coded 40 million pixels. Only decoding
// in a separate process, with a limit on its time and memory, closes these: the README
// lists it as something to do before there are real customers.
//
// The decoder's memory is kept, not given back. Its WebAssembly memory grows to what the
// largest picture so far needed (146 MiB after an 8-million-pixel picture of eight bits
// and no alpha, measured here) and cannot shrink. Starting a new copy for every picture
// was measured and is worse: the old copy's memory is freed only when the JavaScript
// engine next collects, the engine held on to the copy last used whatever was done, and
// in twelve decodes in a row up to five dead copies stood at once (896 MiB against 334
// MiB with one copy kept). So one copy is kept and reused, the decodes take turns
// (decoders.ts), and the copy is replaced only after a failure, because a program that
// stopped half way may not answer rightly afterwards.
//
// Refused on purpose:
// - a sequence (an animation);
// - a grid of tiles, or any other picture that is derived from other items. The size of
//   a grid is the size of its output, and its tiles can be far larger: a reviewer's
//   1,820-byte file, a 64 by 48 grid over one tile of 7000 by 6000, was decoded at 42
//   million pixels. Until each tile is held to the limit, no grid is taken;
// - a picture with a clean-aperture crop or any transformation but a quarter turn and a
//   mirror, because ignoring a crop would show what its maker cut away.

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { type LibHeif, loadLibheif, QUIET } from "./decoders.js";

const require = createRequire(import.meta.url);

/** How raw pixels must be turned to stand the right way up: a left-right mirror first, then quarter turns clockwise. */
export interface Turn {
  quarterTurns: 0 | 1 | 2 | 3;
  mirror: boolean;
}

export type AvifRefusal = "sequence" | "grid" | "too_many_pixels" | "unreadable";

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
const ITEM_AV01 = 0x61763031;
// The kinds of picture that are made from other items: a grid of tiles, an overlay, and
// a picture that is another one transformed.
const DERIVED_ITEMS = [0x67726964, 0x696f766c, 0x6964656e];
/** More transformations than any real picture carries. A file with more is refused. */
const MOST_TRANSFORMS = 8;
/** More items than a still picture has: the picture, its alpha, a gain map, metadata. */
const MOST_ITEMS = 32;
// libheif's heif_transform_mirror_direction.
const MIRROR_VERTICAL = 0;
const MIRROR_HORIZONTAL = 1;

/**
 * What the file's boxes say, read by libheif without decoding a pixel. Every pointer here
 * is an offset into libheif's own WebAssembly memory, and everything taken is given back.
 */
function readHeader(heif: LibHeif, bytes: Uint8Array, maxPixels: number): Header | AvifRefusal {
  const file = heif._malloc(bytes.length);
  // An error (12 bytes), a handle (4) and a list of ids (4 each): items, then transformations.
  const scratch = heif._malloc(20 + 4 * Math.max(MOST_ITEMS, MOST_TRANSFORMS));
  const context = heif._heif_context_alloc();
  let handle = 0;
  try {
    if (file === 0 || scratch === 0 || context === 0) {
      return "unreadable";
    }
    // Looked up at every use: the memory can move when it grows.
    const int = (at: number) => new Int32Array(heif.HEAPU8.buffer, at, 1)[0] ?? -1;
    const list = (at: number, count: number) =>
      Array.from(new Uint32Array(heif.HEAPU8.buffer, at, count));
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
    // Every item, not only the main picture: the alpha of a picture can be a grid too.
    const listAt = scratch + 20;
    const items = heif._heif_context_get_number_of_items(context);
    if (items <= 0 || items > MOST_ITEMS) {
      return "unreadable";
    }
    const itemIds = list(listAt, heif._heif_context_get_list_of_item_IDs(context, listAt, items));
    if (itemIds.length !== items) {
      return "unreadable";
    }
    for (const id of itemIds) {
      if (DERIVED_ITEMS.includes(heif._heif_item_get_item_type(context, id) >>> 0)) {
        return "grid";
      }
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
    const item = heif._heif_image_handle_get_item_id(handle);
    // The main picture must itself be coded AV1: the size read next is then the size of
    // what the decoder decodes for it.
    if (heif._heif_item_get_item_type(context, item) >>> 0 !== ITEM_AV01) {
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
    const count = heif._heif_item_get_transformation_properties(
      context,
      item,
      listAt,
      MOST_TRANSFORMS,
    );
    if (count < 0 || count > MOST_TRANSFORMS) {
      return "unreadable";
    }
    // The transformations in the order the file lists them, folded into one mirror and
    // one turn. Any eight-way arrangement of a picture is perhaps a left-right mirror and
    // then some quarter turn clockwise.
    let quarterTurns = 0;
    let mirror = false;
    for (const property of list(listAt, count)) {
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

export interface DecodedPixels {
  width: number;
  height: number;
  /** RGBA, four bytes a pixel. */
  data: Uint8ClampedArray;
}
/** Decodes an AVIF's pixels, or gives null or throws when it cannot. */
export type DecodePixels = (bytes: Uint8Array) => Promise<DecodedPixels | null>;

interface AvifProgram {
  decode(bytes: Uint8Array, bitDepth: 8): DecodedPixels | null;
}
type StartAvifProgram = (options: object) => Promise<AvifProgram>;

// See "The decoder's memory is kept" at the top of this file.
let compiled: object | undefined;
let running: Promise<AvifProgram> | undefined;

async function start(): Promise<AvifProgram> {
  // Loaded only when an AVIF arrives: the decoder is a few megabytes of WebAssembly.
  const library = (await import("@jsquash/avif/codec/dec/avif_dec.js")) as unknown as {
    default: StartAvifProgram;
  };
  // The project's types name WebAssembly's types and not its constructors.
  const { Module, Instance } = (
    globalThis as unknown as {
      WebAssembly: {
        Module: new (code: Uint8Array) => object;
        Instance: new (module: object, imports: object) => { exports: object };
      };
    }
  ).WebAssembly;
  // Handed over as bytes read from the package's own folder: left to itself the library
  // fetches its WebAssembly by address, which Node cannot do for a file.
  compiled ??= new Module(readFileSync(require.resolve("@jsquash/avif/codec/dec/avif_dec.wasm")));
  const code = compiled;
  return library.default({
    ...QUIET,
    noInitialRun: true,
    instantiateWasm: (imports: object, started: (instance: object) => void) => {
      const instance = new Instance(code, imports);
      started(instance);
      return instance.exports;
    },
  });
}

/** The pixels of an AVIF, decoded by libavif at eight bits a colour whatever the file has. */
const decodeWithLibavif: DecodePixels = async (bytes) => {
  try {
    running ??= start();
    const decoded = (await running).decode(bytes, 8);
    if (!decoded) {
      // No picture came out. Treated as a failure, so that the program is let go below.
      throw new Error("no picture");
    }
    return decoded;
  } catch {
    running = undefined;
    throw new Error("the AVIF decoder failed");
  }
};

/**
 * Lets the decoder's program go, so that the next picture starts a fresh one. A program's
 * memory only ever grows, to what its largest picture needed, and a file that was refused
 * after it was decoded may have been far larger than its boxes said: keeping the program
 * would keep that memory for as long as the process lives.
 */
function letDecoderGo(): void {
  running = undefined;
}

/** Whether a decoder's program is being kept for the next picture. For tests. */
export function avifDecoderIsKept(): boolean {
  return running !== undefined;
}

/**
 * Decodes an AVIF still to raw pixels, or says why not. Never throws, and none of a
 * library's own words leaves it. `decodePixels` is for tests: it stands in for libavif.
 */
export async function decodeAvif(
  bytes: Uint8Array,
  maxPixels: number,
  decodePixels: DecodePixels = decodeWithLibavif,
): Promise<AvifDecoded> {
  try {
    const header = readHeader(await loadLibheif(), bytes, maxPixels);
    if (typeof header === "string") {
      return { refused: header };
    }
    const decoded = await decodePixels(bytes);
    // The boxes were read by one library and the pixels decoded by another. A picture is
    // taken only when they agree on its size, so the size that was checked against the
    // limit is the size that is kept.
    if (
      !decoded ||
      decoded.width !== header.width ||
      decoded.height !== header.height ||
      decoded.data.length !== header.width * header.height * 4
    ) {
      if (decodePixels === decodeWithLibavif) {
        letDecoderGo();
      }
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
