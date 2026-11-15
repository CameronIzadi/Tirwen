// The WebAssembly decoders behind HEIC and AVIF: that a start-up fault prints nothing of
// a library's own, that a decoder's answer is held to what the file's boxes said, and that
// work handed to the queue takes turns (docs/pictures.md, "Only an ordinary photo").
//
// The first test must stay first: it needs a process in which no decoder has started.

import { afterEach, describe, expect, it, vi } from "vitest";
import { avifDecoderIsKept, decodeAvif } from "../src/pictures/avif.js";
import { AVIF_MAX_PIXELS, checkPicture, NotAPhoto } from "../src/pictures/check.js";
import { inTurn } from "../src/pictures/decoders.js";
import { avif, avifStatingSize, avifWithSequenceBrand } from "./pictures-helpers.js";

const LIMITS = { maxBytes: 15_000_000 };
const MARK = "PRIVATE_TEST_DETAIL";

type Wasm = Record<
  "Instance" | "instantiate" | "instantiateStreaming",
  (...args: unknown[]) => unknown
>;
const wasm = (globalThis as unknown as { WebAssembly: Wasm }).WebAssembly;

/** Everything written to the console or straight to the process's two streams. */
function captureOutput(): string[] {
  const said: string[] = [];
  for (const level of ["log", "info", "warn", "error", "debug", "trace"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      said.push(args.map((arg) => (arg instanceof Error ? `${arg.stack}` : String(arg))).join(" "));
    });
  }
  for (const stream of [process.stdout, process.stderr]) {
    vi.spyOn(stream, "write").mockImplementation((chunk: unknown) => {
      said.push(String(chunk));
      return true;
    });
  }
  return said;
}

/** Makes every way of starting a WebAssembly program fail with a marked error. */
function breakStartUp(): { tries: () => number } {
  let tries = 0;
  const fail = function fail(): never {
    tries += 1;
    throw new Error(MARK);
  };
  for (const name of ["Instance", "instantiate", "instantiateStreaming"] as const) {
    vi.spyOn(wasm, name).mockImplementation(fail);
  }
  return { tries: () => tries };
}

async function reasonOf(work: Promise<unknown>): Promise<string> {
  try {
    await work;
  } catch (error) {
    expect(error).toBeInstanceOf(NotAPhoto);
    expect(JSON.stringify(error)).not.toContain(MARK);
    expect(String((error as Error).message)).not.toContain(MARK);
    return (error as NotAPhoto).reason;
  }
  return "kept";
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("a decoder that fails to start", () => {
  it("prints none of its own words, for libheif and for the AVIF decoder, and works again afterwards", async () => {
    const said = captureOutput();
    const still = await avif();

    // Nothing has started yet, so the first thing to start, and fail, is libheif.
    let broken = breakStartUp();
    expect(await reasonOf(checkPicture(still, LIMITS))).toBe("unreadable");
    expect(broken.tries()).toBeGreaterThan(0);
    vi.restoreAllMocks();
    expect(said.join("\n")).not.toContain(MARK);

    // libheif starts for a file it then refuses by its boxes, which starts nothing else.
    const again = captureOutput();
    expect(await reasonOf(checkPicture(avifWithSequenceBrand(still), LIMITS))).toBe(
      "not_a_photo_type",
    );
    // So the next thing to start, and fail, is the AVIF decoder.
    broken = breakStartUp();
    expect(await reasonOf(checkPicture(still, LIMITS))).toBe("unreadable");
    expect(broken.tries()).toBeGreaterThan(0);
    vi.restoreAllMocks();
    expect(again.join("\n")).not.toContain(MARK);

    // A start that failed is not remembered: the same picture is now kept.
    expect(await reasonOf(checkPicture(still, LIMITS))).toBe("kept");
  });
});

describe("an AVIF decoder's answer", () => {
  it("is refused when it disagrees with the size the file's boxes state", async () => {
    const still = await avif(64, 48);
    const answer =
      (width: number, height: number, bytes = width * height * 4) =>
      async () => ({
        width,
        height,
        data: new Uint8ClampedArray(bytes),
      });
    // The seam itself takes a true answer, so the refusals below are for the disagreement.
    const kept = await decodeAvif(still, AVIF_MAX_PIXELS, answer(64, 48));
    expect(kept).toMatchObject({ width: 64, height: 48, channels: 4 });

    for (const [name, decoder] of [
      ["smaller", answer(32, 24)],
      ["larger", answer(640, 480)],
      ["its sides changed over", answer(48, 64)],
      ["wider only", answer(65, 48)],
      ["taller only", answer(64, 49)],
      // Each of the three comparisons alone: the other two agree with the header.
      ["wider, with the bytes the header's size has", answer(65, 48, 64 * 48 * 4)],
      ["taller, with the bytes the header's size has", answer(64, 49, 64 * 48 * 4)],
      ["too few pixels for its size", answer(64, 48, 64 * 48 * 4 - 4)],
      ["too many pixels for its size", answer(64, 48, 64 * 48 * 4 + 4)],
      ["three bytes a pixel", answer(64, 48, 64 * 48 * 3)],
      ["nothing", async () => null],
    ] as const) {
      expect(await decodeAvif(still, AVIF_MAX_PIXELS, decoder), name).toEqual({
        refused: "unreadable",
      });
    }
    const thrown = await decodeAvif(still, AVIF_MAX_PIXELS, async () => {
      throw new Error(MARK);
    });
    expect(thrown).toEqual({ refused: "unreadable" });
  });

  it("costs the decoder its program when the real decoder disagrees with the boxes", async () => {
    // A program's memory grows to its largest picture and is never given back, and a
    // file whose boxes understate its size was decoded at its true size before it was
    // refused. So the program is let go, and the next picture starts a fresh one.
    const still = await avif(64, 48);
    expect(await decodeAvif(still, AVIF_MAX_PIXELS)).toMatchObject({ width: 64, height: 48 });
    expect(avifDecoderIsKept()).toBe(true);

    const understated = avifStatingSize(still, 32, 24);
    expect(await decodeAvif(understated, AVIF_MAX_PIXELS)).toEqual({ refused: "unreadable" });
    expect(avifDecoderIsKept()).toBe(false);

    expect(await decodeAvif(still, AVIF_MAX_PIXELS)).toMatchObject({ width: 64, height: 48 });
    expect(avifDecoderIsKept()).toBe(true);
  });

  it("is never asked for when the boxes already refuse the file", async () => {
    let asked = 0;
    const decoder = async () => {
      asked += 1;
      return null;
    };
    expect(await decodeAvif(avifWithSequenceBrand(await avif()), AVIF_MAX_PIXELS, decoder)).toEqual(
      {
        refused: "sequence",
      },
    );
    expect(await decodeAvif(await avif(), 64 * 48 - 1, decoder)).toEqual({
      refused: "too_many_pixels",
    });
    expect(asked).toBe(0);
    await decodeAvif(await avif(), 64 * 48, decoder);
    expect(asked).toBe(1);
  });
});

describe("the queue the decoders share", () => {
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it("runs work one piece at a time, in the order it was handed in", async () => {
    const seen: string[] = [];
    let running = 0;
    let most = 0;
    const work = (name: string, ms: number) => async () => {
      running += 1;
      most = Math.max(most, running);
      seen.push(`${name} starts`);
      await pause(ms);
      seen.push(`${name} ends`);
      running -= 1;
      return name;
    };
    const results = await Promise.all([
      inTurn(work("a", 30)),
      inTurn(work("b", 1)),
      inTurn(work("c", 10)),
    ]);
    expect(results).toEqual(["a", "b", "c"]);
    expect(most).toBe(1);
    expect(seen).toEqual(["a starts", "a ends", "b starts", "b ends", "c starts", "c ends"]);
  });

  it("goes on after work that failed, and hands each failure to its own caller", async () => {
    const failed = inTurn(async () => {
      await pause(5);
      throw new Error("first");
    });
    const next = inTurn(async () => "second");
    await expect(failed).rejects.toThrow("first");
    await expect(next).resolves.toBe("second");
    await expect(inTurn(async () => "third")).resolves.toBe("third");
  });
});
