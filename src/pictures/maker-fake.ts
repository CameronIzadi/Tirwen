import { type ImageMaker, type MadePicture, type MakeRequest, MakerRefused } from "./types.js";

/**
 * How the stand-in answers. "refuse" is a clear no with nothing made, "refuse_rules" is a
 * no under the maker's content rules, and "unknown" is what a timeout looks like.
 */
export type FakeMakerMode = "ok" | "refuse" | "refuse_rules" | "unknown";

/** A made-up cost for every stand-in picture, in millionths of a dollar. Not a price. */
export const FAKE_PICTURE_COST_MICROS = 34_000;

/**
 * The one picture the stand-in returns: a real JPEG, 96 by 144 pixels, a clay rectangle
 * on an off-white ground, made once with Pillow. It is real so that the code that checks
 * and sends a made picture meets a file it can read.
 */
const FAKE_PICTURE_BASE64 = [
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAA0JCgsKCA0LCgsODg0PEyAVExISEyccHhcgLikxMC4p",
  "LSwzOko+MzZGNywtQFdBRkxOUlNSMj5aYVpQYEpRUk//2wBDAQ4ODhMREyYVFSZPNS01T09PT09P",
  "T09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT0//wAARCACQAGADASIA",
  "AhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQA",
  "AAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3",
  "ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWm",
  "p6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEA",
  "AwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSEx",
  "BhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElK",
  "U1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3",
  "uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDvKKKK",
  "yLCiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACue/4Sb/pz",
  "/wDIv/1q6GvPqxqycbWOrDU4zvzI6D/hJv8Apz/8i/8A1qP+Em/6c/8AyL/9auforL2su51fVqXY",
  "6D/hJv8Apz/8i/8A1qP+Em/6c/8AyL/9aufoo9rLuH1al2Og/wCEm/6c/wDyL/8AWrdt5fPtoptu",
  "3zEDYznGRmuCrudP/wCQda/9cU/kK1pTcnqc2JpQglyosUUUVscgUUUUAFefV6DXn1YVuh24P7Xy",
  "CiiisDuCiiigArudP/5B1r/1xT+Qrhq7nT/+Qda/9cU/kK2o7s48Z8KLFFFFdBwBRRRQAV59XoNe",
  "fVhW6Hbg/tfIKKKKwO4KKKKACu50/wD5B1r/ANcU/kK4au50/wD5B1r/ANcU/kK2o7s48Z8KLFFF",
  "FdBwBRRRQAV59XoNefVhW6Hbg/tfIKKKKwO4KKKKACu50/8A5B1r/wBcU/kK4au50/8A5B1r/wBc",
  "U/kK2o7s48Z8KLFFFFdBwBRRRQAV59XoNct/wjl5/wA9bf8A76P+FY1Yt2sdeFnGN+ZmPRWx/wAI",
  "5ef89bf/AL6P+FH/AAjl5/z1t/8Avo/4Vj7OXY6/b0+5j0Vsf8I5ef8APW3/AO+j/hR/wjl5/wA9",
  "bf8A76P+FHs5dg9vT7mPXc6f/wAg61/64p/IVz3/AAjl5/z1t/8Avo/4V0lrG0NpDExBZEVTjpkC",
  "taUWnqcuKqRklyslooorc4wooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooA",
  "KKKKACiiigD/2Q==",
].join("");

/**
 * Stands in for the image maker in tests, the demo and local development. It makes no
 * request anywhere and returns the same small test picture every time.
 */
export class FakeImageMaker implements ImageMaker {
  readonly name = "fake-maker";
  readonly sizes = ["1024x1536", "1024x1024", "1536x1024"] as const;
  readonly maxReferences = 16;
  mode: FakeMakerMode = "ok";
  /**
   * Picks the mode for one request, so that a test can fail one picture of several. `n`
   * counts attempts from 1. When this is not set, `mode` is used.
   */
  modeFor: ((request: MakeRequest, n: number) => FakeMakerMode) | undefined;
  /** Every request that was answered with a picture, oldest first. */
  readonly made: { request: MakeRequest; idempotencyKey: string }[] = [];
  /** Every attempt, including ones that then timed out or were refused. */
  attempts = 0;
  /** Runs while the "provider" is still handling the request, before it answers. For tests. */
  whileMaking: ((request: MakeRequest) => Promise<void>) | undefined;

  async make(request: MakeRequest, idempotencyKey: string): Promise<MadePicture> {
    this.attempts += 1;
    const mode = this.modeFor ? this.modeFor(request, this.attempts) : this.mode;
    if (this.whileMaking) {
      await this.whileMaking(request);
    }
    if (mode === "refuse") {
      throw new MakerRefused("the image maker refused the request");
    }
    if (mode === "refuse_rules") {
      throw new MakerRefused("the image maker would not make the picture under its rules", true);
    }
    if (mode === "unknown") {
      throw new Error("the request timed out");
    }
    this.made.push({ request, idempotencyKey });
    return {
      // A fresh copy each time, so that one caller cannot change another's picture.
      bytes: new Uint8Array(Buffer.from(FAKE_PICTURE_BASE64, "base64")),
      mediaType: "image/jpeg",
      costMicros: FAKE_PICTURE_COST_MICROS,
    };
  }
}
