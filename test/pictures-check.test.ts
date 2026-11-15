// Checking a picture: only an ordinary photo is taken, and nothing but the picture is kept
// (docs/pictures.md). Every test image is made here with sharp.

import sharp from "sharp";
import { describe, expect, it } from "vitest";
import {
  checkMadePicture,
  checkPicture,
  KEPT_MAX_SIDE,
  MAX_INPUT_PIXELS,
  NotAPhoto,
  reencode,
} from "../src/pictures/check.js";
import { gif, JPEG_START, jpeg, png, SVG, startsLikeJpeg, tiff, webp } from "./pictures-helpers.js";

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
    ];
    const allowed = [
      "not a photo that can be kept: the file is empty",
      "not a photo that can be kept: the file is larger than the limit",
      "not a photo that can be kept: the file is not a JPEG, PNG, WebP or HEIC photo",
      "not a photo that can be kept: the picture has more pixels than the limit",
      "not a photo that can be kept: the picture could not be read",
    ];
    for (const error of errors) {
      expect(allowed).toContain(error.message);
      expect(error.cause).toBeUndefined();
      expect(JSON.stringify(error)).not.toMatch(/vips|sharp|buffer|Input/i);
    }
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
