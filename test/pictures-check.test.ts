// Checking a picture: only an ordinary photo is taken, and nothing but the picture is kept
// (docs/pictures.md). Every test image is made here with sharp.

import sharp from "sharp";
import { describe, expect, it } from "vitest";
import {
  AVIF_MAX_PIXELS,
  brandsOf,
  checkMadePicture,
  checkPicture,
  KEPT_MAX_SIDE,
  MAX_INPUT_PIXELS,
  NotAPhoto,
  reencode,
} from "../src/pictures/check.js";
import {
  avif,
  avifCalledGenericHeif,
  avifGrid,
  avifStatingSize,
  avifWithProperty,
  avifWithSequenceBrand,
  cleanApertureBox,
  corneredPhoto,
  corners,
  gif,
  JPEG_START,
  jpeg,
  png,
  rotationBox,
  SVG,
  startsLikeJpeg,
  tiff,
  webp,
} from "./pictures-helpers.js";

const LIMITS = { maxBytes: 15_000_000 };

async function refusal(work: Promise<unknown>): Promise<NotAPhoto> {
  try {
    await work;
  } catch (error) {
    expect(error).toBeInstanceOf(NotAPhoto);
    return error as NotAPhoto;
  }
  throw new Error("the picture was not refused");
}

/** A photo as a phone writes it: a location, the camera's name, a turn of 90 degrees, a profile. */
async function phonePhoto(width: number, height: number): Promise<Uint8Array> {
  return new Uint8Array(
    await sharp({ create: { width, height, channels: 3, background: { r: 10, g: 120, b: 200 } } })
      .withMetadata({ orientation: 6 })
      .withExifMerge({
        IFD0: { Make: "TestPhone", Model: "Camera 1" },
        IFD3: {
          GPSLatitudeRef: "N",
          GPSLatitude: "40/1 44/1 5400/100",
          GPSLongitudeRef: "W",
          GPSLongitude: "73/1 59/1 800/100",
        },
      })
      .withIccProfile("p3")
      .jpeg()
      .toBuffer(),
  );
}

describe("checkPicture", () => {
  it("drops the location, the camera's details and every other block of metadata, and turns the picture the right way up", async () => {
    const original = await phonePhoto(400, 200);
    // The test image really carries what must go.
    const before = await sharp(original).metadata();
    expect(before.exif).toBeDefined();
    expect(Buffer.from(original).includes("TestPhone")).toBe(true);
    expect(before.icc).toBeDefined();
    expect(before.orientation).toBe(6);
    expect([before.width, before.height]).toEqual([400, 200]);

    const kept = await checkPicture(original, LIMITS);
    expect(kept.mediaType).toBe("image/jpeg");
    expect(startsLikeJpeg(kept.bytes)).toBe(true);
    const after = await sharp(kept.bytes).metadata();
    expect(after.format).toBe("jpeg");
    expect(after.exif).toBeUndefined();
    expect(after.xmp).toBeUndefined();
    expect(after.iptc).toBeUndefined();
    expect(after.icc).toBeUndefined();
    expect(after.orientation).toBeUndefined();
    expect(Buffer.from(kept.bytes).includes("TestPhone")).toBe(false);
    expect(Buffer.from(kept.bytes).includes("Exif")).toBe(false);
    // Orientation 6 is a quarter turn, so the sides change places.
    expect([kept.width, kept.height]).toEqual([200, 400]);
    expect([after.width, after.height]).toEqual([200, 400]);
  });

  it("shrinks a large photo to 1,536 pixels on its longer side and leaves a small one its size", async () => {
    const large = await checkPicture(await phonePhoto(4000, 3000), LIMITS);
    // Turned by its orientation, so the longer side is now the height.
    expect([large.width, large.height]).toEqual([1152, KEPT_MAX_SIDE]);
    const small = await checkPicture(await jpeg(64, 48), LIMITS);
    expect([small.width, small.height]).toEqual([64, 48]);
  });

  it("takes a PNG and a WebP and keeps each as a JPEG", async () => {
    for (const bytes of [await png(), await webp()]) {
      const kept = await checkPicture(bytes, LIMITS);
      expect(kept.mediaType).toBe("image/jpeg");
      expect((await sharp(kept.bytes).metadata()).format).toBe("jpeg");
      expect([kept.width, kept.height]).toEqual([64, 48]);
    }
  });

  it("refuses a GIF, an SVG, a PDF, a text file, an empty file and a file that only starts like a JPEG", async () => {
    const rubbish = Uint8Array.from({ length: 4000 }, (_, i) => (i * 37) % 251);
    const fakeJpeg = new Uint8Array([...JPEG_START, 0xe0, 0x00, 0x10, 0x4a, 0x46, ...rubbish]);
    const cases: [string, Uint8Array, string][] = [
      ["gif", await gif(), "not_a_photo_type"],
      ["tiff", await tiff(), "not_a_photo_type"],
      ["svg", SVG, "not_a_photo_type"],
      ["pdf", new TextEncoder().encode("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n"), "not_a_photo_type"],
      ["text", new TextEncoder().encode("call Halo Nails on +1 555 010 0199"), "not_a_photo_type"],
      ["empty", new Uint8Array(0), "empty"],
      ["a JPEG's first bytes and rubbish", fakeJpeg, "unreadable"],
    ];
    for (const [name, bytes, reason] of cases) {
      expect((await refusal(checkPicture(bytes, LIMITS))).reason, name).toBe(reason);
    }
  });

  it("refuses a file over the byte limit before anything reads it", async () => {
    const bytes = await jpeg();
    expect((await refusal(checkPicture(bytes, { maxBytes: bytes.length - 1 }))).reason).toBe(
      "too_many_bytes",
    );
    await expect(checkPicture(bytes, { maxBytes: bytes.length })).resolves.toBeDefined();
  });

  it("refuses a picture of more than 40 million pixels", async () => {
    // 42 million pixels of one colour: a small file that would be a large picture.
    const huge = await png(7000, 6000);
    expect(7000 * 6000).toBeGreaterThan(MAX_INPUT_PIXELS);
    expect(huge.length).toBeLessThan(1_000_000);
    expect((await refusal(checkPicture(huge, LIMITS))).reason).toBe("too_many_pixels");
    // The decoder holds the same limit on its own.
    expect((await refusal(reencode({ bytes: huge }))).reason).toBe("unreadable");
  });

  it("HEIC, wiring only: a file with a HEIC's first bytes and rubbish after is refused (no real HEIC can be made here)", async () => {
    const rubbish = Uint8Array.from({ length: 2000 }, (_, i) => (i * 53) % 256);
    const brand = (name: string) =>
      new Uint8Array([
        0,
        0,
        0,
        0x18,
        ...new TextEncoder().encode(`ftyp${name}`),
        0,
        0,
        0,
        0,
        ...new TextEncoder().encode(`${name}mif1`),
        ...rubbish,
      ]);
    expect((await refusal(checkPicture(brand("heic"), LIMITS))).reason).toBe("unreadable");
    expect((await refusal(checkPicture(brand("mif1"), LIMITS))).reason).toBe("unreadable");
    // The sequence types are short videos and are not photos.
    expect((await refusal(checkPicture(brand("hevc"), LIMITS))).reason).toBe("not_a_photo_type");
    expect((await refusal(checkPicture(brand("msf1"), LIMITS))).reason).toBe("not_a_photo_type");
  });

  it("hands raw pixels to the encoder, as the HEIC path does", async () => {
    const pixels = new Uint8Array(40 * 20 * 4).fill(200);
    const kept = await reencode({ pixels, width: 40, height: 20, channels: 4 });
    expect([kept.width, kept.height]).toEqual([40, 20]);
    expect((await sharp(kept.bytes).metadata()).format).toBe("jpeg");
  });

  it("never lets a library's own words into an error", async () => {
    const fakeJpeg = new Uint8Array([...JPEG_START, 0xe0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const errors = [
      await refusal(checkPicture(fakeJpeg, LIMITS)),
      await refusal(checkPicture(await gif(), LIMITS)),
      await refusal(checkPicture(new Uint8Array(0), LIMITS)),
      await refusal(reencode({ bytes: SVG })),
      await refusal(checkMadePicture(fakeJpeg)),
      await refusal(checkPicture(avifWithSequenceBrand(await avif()), LIMITS)),
      await refusal(checkPicture((await avif()).subarray(0, 200), LIMITS)),
      await refusal(checkPicture(avifStatingSize(await avif(), 7000, 6000), LIMITS)),
    ];
    const allowed = [
      "not a photo that can be kept: the file is empty",
      "not a photo that can be kept: the file is larger than the limit",
      "not a photo that can be kept: the file is not a JPEG, PNG, WebP, HEIC or AVIF photo",
      "not a photo that can be kept: the picture has more pixels than the limit",
      "not a photo that can be kept: the picture could not be read",
    ];
    for (const error of errors) {
      expect(allowed).toContain(error.message);
      expect(error.cause).toBeUndefined();
      expect(JSON.stringify(error)).not.toMatch(/vips|sharp|buffer|Input|heif|decod/i);
    }
  });
});

// Every AVIF here was written by sharp's own encoder, which works while the loaders are
// off. None came from a website, an app or a phone.
describe("an AVIF", () => {
  /** An AVIF with noise in it, so that its data is more than a few bytes. */
  async function noisyAvif(): Promise<Uint8Array> {
    const pixels = Buffer.from(Array.from({ length: 300 * 200 * 3 }, (_, i) => (i * 7919) % 251));
    return new Uint8Array(
      await sharp(pixels, { raw: { width: 300, height: 200, channels: 3 } })
        .avif()
        .toBuffer(),
    );
  }

  it("is kept as a JPEG of the same size with no metadata", async () => {
    const original = await corneredPhoto("avif", 1);
    // The test file really is an AVIF and really carries what must go.
    expect(Buffer.from(original).toString("latin1", 4, 12)).toBe("ftypavif");
    expect(Buffer.from(original).includes("Exif")).toBe(true);
    expect(Buffer.from(original).includes("TestPhone")).toBe(true);

    const kept = await checkPicture(original, LIMITS);
    expect(kept.mediaType).toBe("image/jpeg");
    expect(startsLikeJpeg(kept.bytes)).toBe(true);
    expect([kept.width, kept.height]).toEqual([64, 48]);
    const after = await sharp(kept.bytes).metadata();
    expect(after.format).toBe("jpeg");
    expect([after.width, after.height]).toEqual([64, 48]);
    expect(after.exif).toBeUndefined();
    expect(after.xmp).toBeUndefined();
    expect(after.iptc).toBeUndefined();
    expect(after.icc).toBeUndefined();
    expect(after.orientation).toBeUndefined();
    expect(Buffer.from(kept.bytes).includes("TestPhone")).toBe(false);
    expect(Buffer.from(kept.bytes).includes("Exif")).toBe(false);
    // The picture itself, and not a blank of the right size.
    expect(await corners(kept.bytes)).toBe("64x48 RGBW");
  });

  it("comes out the right way up for each of the eight turns and mirrors, as a JPEG does", async () => {
    for (const orientation of [1, 2, 3, 4, 5, 6, 7, 8]) {
      const fromJpeg = await checkPicture(await corneredPhoto("jpeg", orientation), LIMITS);
      const fromAvif = await checkPicture(await corneredPhoto("avif", orientation), LIMITS);
      expect(await corners(fromAvif.bytes), `orientation ${orientation}`).toBe(
        await corners(fromJpeg.bytes),
      );
    }
    // Spot checks that do not lean on the JPEG path: a quarter turn changes the sides,
    // and a mirror alone does not.
    expect(await corners((await checkPicture(await corneredPhoto("avif", 6), LIMITS)).bytes)).toBe(
      "48x64 BRWG",
    );
    expect(await corners((await checkPicture(await corneredPhoto("avif", 2), LIMITS)).bytes)).toBe(
      "64x48 GRWB",
    );
  });

  it("folds several turns in the order the file lists them", async () => {
    // A left-right mirror (orientation 2), then two quarter turns added to the file: the
    // same as a top-to-bottom mirror.
    const turnedTwice = avifWithProperty(
      avifWithProperty(await corneredPhoto("avif", 2), rotationBox(1)),
      rotationBox(1),
    );
    expect(await corners((await checkPicture(turnedTwice, LIMITS)).bytes)).toBe("64x48 BWRG");
    // One quarter turn anticlockwise added to a plain file.
    const turnedOnce = avifWithProperty(await corneredPhoto("avif", 1), rotationBox(1));
    expect(await corners((await checkPicture(turnedOnce, LIMITS)).bytes)).toBe("48x64 GWRB");
  });

  it("with see-through parts is kept with those parts black, as a PNG is", async () => {
    const clear = { r: 255, g: 255, b: 255, alpha: 0 };
    const create = { width: 64, height: 48, channels: 4, background: clear } as const;
    const fromAvif = await checkPicture(
      new Uint8Array(await sharp({ create }).avif({ lossless: true }).toBuffer()),
      LIMITS,
    );
    const fromPng = await checkPicture(
      new Uint8Array(await sharp({ create }).png().toBuffer()),
      LIMITS,
    );
    for (const kept of [fromAvif, fromPng]) {
      const { data } = await sharp(kept.bytes).raw().toBuffer({ resolveWithObject: true });
      expect([data[0], data[1], data[2]]).toEqual([0, 0, 0]);
    }
  });

  it("of ten bits a colour is kept, and a large one is shrunk to 1,536 pixels", async () => {
    const deep = new Uint8Array(
      await sharp({ create: { width: 64, height: 48, channels: 3, background: "#ff0000" } })
        .avif({ bitdepth: 10, lossless: true })
        .toBuffer(),
    );
    expect(await corners((await checkPicture(deep, LIMITS)).bytes)).toBe("64x48 RRRR");
    const large = new Uint8Array(
      await sharp({ create: { width: 3200, height: 2400, channels: 3, background: "#804020" } })
        .avif({ effort: 0 })
        .toBuffer(),
    );
    const kept = await checkPicture(large, LIMITS);
    expect([kept.width, kept.height]).toEqual([KEPT_MAX_SIDE, 1152]);
  });

  it("has a pixel limit of its own, 8 million, and the other types keep theirs", async () => {
    expect(AVIF_MAX_PIXELS).toBe(8_000_000);
    expect(AVIF_MAX_PIXELS).toBeLessThan(MAX_INPUT_PIXELS);
    // Nine million pixels: over the limit for an AVIF, and an ordinary photo otherwise.
    const create = { width: 3000, height: 3000, channels: 3, background: "#804020" } as const;
    const asAvif = new Uint8Array(await sharp({ create }).avif({ effort: 0 }).toBuffer());
    expect((await refusal(checkPicture(asAvif, LIMITS))).reason).toBe("too_many_pixels");
    for (const same of [
      await sharp({ create }).jpeg().toBuffer(),
      await sharp({ create }).png().toBuffer(),
      await sharp({ create }).webp().toBuffer(),
    ]) {
      await expect(checkPicture(new Uint8Array(same), LIMITS)).resolves.toMatchObject({
        width: KEPT_MAX_SIDE,
        height: KEPT_MAX_SIDE,
      });
    }
    // Just under the limit, an AVIF is taken.
    const under = new Uint8Array(
      await sharp({ create: { ...create, width: 2828, height: 2828 } })
        .avif({ effort: 0 })
        .toBuffer(),
    );
    expect(2828 * 2828).toBeLessThanOrEqual(AVIF_MAX_PIXELS);
    await expect(checkPicture(under, LIMITS)).resolves.toMatchObject({ width: KEPT_MAX_SIDE });
  });

  it("made of a grid of tiles is refused before it is decoded, and the refusal names what it was", async () => {
    // A reviewer's file: a grid that states 64 by 48 over one tile of 42 million pixels.
    // The decoder alone takes it and decodes the whole tile.
    const tile = new Uint8Array(
      await sharp({ create: { width: 7000, height: 6000, channels: 3, background: "#123456" } })
        .avif({ effort: 0 })
        .toBuffer(),
    );
    const small = avifGrid(tile, 1, 1, 64, 48);
    expect(small.length).toBeLessThan(4000);
    expect(Buffer.from(small).includes("grid")).toBe(true);
    const started = Date.now();
    const error = await refusal(checkPicture(small, LIMITS));
    expect(error.reason).toBe("not_a_photo_type");
    expect(error.detected).toBe("image/avif-grid");
    // Decoding that tile takes most of a second. Reading the boxes takes none of it.
    expect(Date.now() - started).toBeLessThan(300);

    // And a plain grid of four small tiles, which nothing is wrong with.
    const four = avifGrid(await avif(64, 64), 2, 2, 128, 128);
    const plain = await refusal(checkPicture(four, LIMITS));
    expect(plain.reason).toBe("not_a_photo_type");
    expect(plain.detected).toBe("image/avif-grid");
    // The tile both were built from is a good picture by itself.
    await expect(checkPicture(await avif(64, 64), LIMITS)).resolves.toMatchObject({ width: 64 });
  });

  it("that calls itself generic HEIF goes to the AVIF decoder, not the HEIC one", async () => {
    // A reviewer's file: a 10-bit AVIF from sharp with its major brand changed to mif1,
    // and avif still among its compatible brands.
    const deep = new Uint8Array(
      await sharp({ create: { width: 64, height: 48, channels: 3, background: "#ff0000" } })
        .avif({ bitdepth: 10, lossless: true })
        .toBuffer(),
    );
    const generic = avifCalledGenericHeif(deep);
    expect(Buffer.from(generic).toString("latin1", 4, 12)).toBe("ftypmif1");
    expect(brandsOf(generic)).toEqual({ major: "mif1", compatible: ["mif1", "avif", "miaf"] });
    expect(await corners((await checkPicture(generic, LIMITS)).bytes)).toBe("64x48 RRRR");
    // Every rule for an AVIF holds for it: the limit of its own, and no grid.
    const large = new Uint8Array(
      await sharp({ create: { width: 3000, height: 3000, channels: 3, background: "#804020" } })
        .avif({ effort: 0 })
        .toBuffer(),
    );
    expect((await refusal(checkPicture(avifCalledGenericHeif(large), LIMITS))).reason).toBe(
      "too_many_pixels",
    );
    const grid = avifCalledGenericHeif(avifGrid(await avif(64, 64), 2, 2, 128, 128));
    expect((await refusal(checkPicture(grid, LIMITS))).detected).toBe("image/avif-grid");
  });

  it("is told by its brands only when its first box is laid out exactly", () => {
    const ftyp = (size: number, ...brands: string[]) => {
      const bytes = Buffer.alloc(8 + brands.length * 4 + 8);
      bytes.writeUInt32BE(size, 0);
      bytes.write("ftyp", 4, "latin1");
      // The major brand, four bytes of version, then the compatible brands.
      bytes.write(brands[0] ?? "", 8, "latin1");
      brands.slice(1).forEach((brand, i) => {
        bytes.write(brand, 16 + i * 4, "latin1");
      });
      return new Uint8Array(bytes);
    };
    expect(brandsOf(ftyp(24, "mif1", "avif", "miaf"))).toEqual({
      major: "mif1",
      compatible: ["avif", "miaf"],
    });
    expect(brandsOf(ftyp(16, "mif1"))).toEqual({ major: "mif1", compatible: [] });
    // A size that is too small, not a whole number of brands, past the end of the file,
    // or longer than any real list; and a first box of another type.
    expect(brandsOf(ftyp(12, "mif1", "avif"))).toBeUndefined();
    expect(brandsOf(ftyp(22, "mif1", "avif", "miaf"))).toBeUndefined();
    expect(brandsOf(ftyp(4000, "mif1", "avif"))).toBeUndefined();
    expect(
      brandsOf(new Uint8Array(Buffer.concat([ftyp(16 + 65 * 4, "mif1"), Buffer.alloc(400)]))),
    ).toBeUndefined();
    const other = ftyp(24, "mif1", "avif", "miaf");
    other.set(Buffer.from("free", "latin1"), 4);
    expect(brandsOf(other)).toBeUndefined();
    expect(brandsOf(new Uint8Array(8))).toBeUndefined();
  });

  it("over the pixel limit by its header is refused before it is decoded", async () => {
    // A real one: 42 million pixels of one colour in a small file.
    const huge = new Uint8Array(
      await sharp({ create: { width: 7000, height: 6000, channels: 3, background: "#123456" } })
        .avif({ effort: 0 })
        .toBuffer(),
    );
    expect(7000 * 6000).toBeGreaterThan(MAX_INPUT_PIXELS);
    expect(huge.length).toBeLessThan(1_000_000);
    expect((await refusal(checkPicture(huge, LIMITS))).reason).toBe("too_many_pixels");
    // And a small one whose header only states that size.
    expect(
      (await refusal(checkPicture(avifStatingSize(await avif(), 7000, 6000), LIMITS))).reason,
    ).toBe("too_many_pixels");
    // One pixel row over the AVIF limit by its header is refused the same way.
    expect(
      (await refusal(checkPicture(avifStatingSize(await avif(), 4000, 2001), LIMITS))).reason,
    ).toBe("too_many_pixels");
    // Right at the limit by its header, it gets as far as the decoder, which finds a
    // picture of another size.
    expect(4000 * 2000).toBe(AVIF_MAX_PIXELS);
    expect(
      (await refusal(checkPicture(avifStatingSize(await avif(), 4000, 2000), LIMITS))).reason,
    ).toBe("unreadable");
  });

  it("whose header and picture disagree on the size is refused", async () => {
    // The size checked against the limit must be the size that is kept.
    expect(
      (await refusal(checkPicture(avifStatingSize(await avif(), 32, 24), LIMITS))).reason,
    ).toBe("unreadable");
    expect(
      (await refusal(checkPicture(avifStatingSize(await avif(), 48, 64), LIMITS))).reason,
    ).toBe("unreadable");
  });

  it("with a clean-aperture crop is refused, so that nothing its maker cut away is kept", async () => {
    const whole = await avif();
    const cropped = avifWithProperty(whole, cleanApertureBox(32, 24));
    expect(Buffer.from(cropped).includes("clap")).toBe(true);
    expect((await refusal(checkPicture(cropped, LIMITS))).reason).toBe("unreadable");
    // The file it was built from is a good one, and so is one built the same way with a
    // box that is understood: the refusal is for the crop.
    await expect(checkPicture(whole, LIMITS)).resolves.toBeDefined();
    await expect(
      checkPicture(avifWithProperty(whole, rotationBox(0)), LIMITS),
    ).resolves.toBeDefined();
  });

  it("that is cut short is refused wherever the cut falls", async () => {
    const whole = await noisyAvif();
    expect(whole.length).toBeGreaterThan(5000);
    await expect(checkPicture(whole, LIMITS)).resolves.toMatchObject({ width: 300, height: 200 });
    for (const cut of [16, 20, 60, 300, whole.length >> 1, whole.length - 10]) {
      expect((await refusal(checkPicture(whole.subarray(0, cut), LIMITS))).reason, `${cut}`).toBe(
        "unreadable",
      );
    }
    // A good one is still taken afterwards: a failed decode leaves nothing broken behind.
    await expect(checkPicture(whole, LIMITS)).resolves.toMatchObject({ width: 300, height: 200 });
  });

  it("that only starts like one is refused: rubbish, a JPEG and a WebP behind an AVIF's first bytes", async () => {
    const start = (await avif()).subarray(0, 32);
    expect(Buffer.from(start).toString("latin1", 4, 12)).toBe("ftypavif");
    const rubbish = Uint8Array.from({ length: 2000 }, (_, i) => (i * 53) % 256);
    for (const [name, rest] of [
      ["rubbish", rubbish],
      ["a JPEG", await jpeg()],
      ["a WebP", await webp()],
    ] as const) {
      const bytes = new Uint8Array([...start, ...rest]);
      expect((await refusal(checkPicture(bytes, LIMITS))).reason, name).toBe("unreadable");
    }
  });

  it("with the brand of an animation is refused as not a photo, and the refusal names what it was", async () => {
    // No animated AVIF can be made here: this is a still with an animation's major brand,
    // which is what the type library and the decoder go by.
    const error = await refusal(checkPicture(avifWithSequenceBrand(await avif()), LIMITS));
    expect(error.reason).toBe("not_a_photo_type");
    expect(error.detected).toBe("image/avif-sequence");
  });

  it("never reaches a libvips loader: it is kept while that loader stays switched off", async () => {
    const bytes = await avif();
    await expect(checkPicture(bytes, LIMITS)).resolves.toMatchObject({ mediaType: "image/jpeg" });
    // After an AVIF was kept, libvips still cannot read one: not its header, not its
    // pixels, and not through this project's own sharp step.
    await expect(sharp(bytes).metadata()).rejects.toThrow();
    await expect(sharp(bytes).jpeg().toBuffer()).rejects.toThrow();
    expect((await refusal(reencode({ bytes }))).reason).toBe("unreadable");
  });

  it("is the only new type: a JPEG XL, a GIF and a TIFF are refused as before, each named", async () => {
    const jxl = new Uint8Array([0xff, 0x0a, ...Array.from({ length: 64 }, (_, i) => i)]);
    for (const [bytes, detected] of [
      [jxl, "image/jxl"],
      [await gif(), "image/gif"],
      [await tiff(), "image/tiff"],
    ] as const) {
      const error = await refusal(checkPicture(bytes, LIMITS));
      expect(error.reason, detected).toBe("not_a_photo_type");
      expect(error.detected, detected).toBe(detected);
    }
    expect((await refusal(checkPicture(SVG, LIMITS))).reason).toBe("not_a_photo_type");
  });
});

describe("the decoders that may run", () => {
  it("refuses a GIF, a TIFF, an SVG and an AVIF handed straight to the sharp step", async () => {
    const avif = new Uint8Array(
      await sharp({ create: { width: 16, height: 16, channels: 3, background: "#123456" } })
        .avif()
        .toBuffer(),
    );
    for (const [name, bytes] of [
      ["gif", await gif()],
      ["tiff", await tiff()],
      ["svg", SVG],
      ["avif", avif],
    ] as const) {
      expect((await refusal(reencode({ bytes }))).reason, name).toBe("unreadable");
      // And not by this project's wrapper: the loader itself is switched off in sharp.
      await expect(sharp(bytes).metadata(), name).rejects.toThrow();
      await expect(sharp(bytes).jpeg().toBuffer(), name).rejects.toThrow();
    }
    // The three that are allowed still decode.
    for (const bytes of [await jpeg(), await png(), await webp()]) {
      await expect(reencode({ bytes })).resolves.toMatchObject({ mediaType: "image/jpeg" });
    }
  });
});

describe("checkMadePicture", () => {
  it("hands back a made JPEG or PNG exactly as it came", async () => {
    for (const [bytes, type] of [
      [await jpeg(1024, 1536), "image/jpeg"],
      [await png(512, 512), "image/png"],
    ] as const) {
      const checked = await checkMadePicture(bytes);
      // The same bytes, not a new encoding: the maker's provenance marks stay in the file.
      expect(checked.bytes).toBe(bytes);
      expect(checked.mediaType).toBe(type);
    }
    expect(await checkMadePicture(await jpeg(1024, 1536))).toMatchObject({
      width: 1024,
      height: 1536,
    });
  });

  it("refuses anything else, a picture wider than 4,096 pixels, and one over 20 MB", async () => {
    expect((await refusal(checkMadePicture(await webp()))).reason).toBe("not_a_photo_type");
    expect((await refusal(checkMadePicture(SVG))).reason).toBe("not_a_photo_type");
    expect((await refusal(checkMadePicture(new Uint8Array(0)))).reason).toBe("empty");
    expect((await refusal(checkMadePicture(await png(4097, 8)))).reason).toBe("too_many_pixels");
    const padded = new Uint8Array(20_000_001);
    padded.set(await jpeg());
    expect((await refusal(checkMadePicture(padded))).reason).toBe("too_many_bytes");
  });
});
