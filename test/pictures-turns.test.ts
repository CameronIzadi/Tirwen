// HEIC and AVIF decodes take turns: several photos in one text, or several customers at
// once, must not each hold a decoder's memory at the same moment (docs/pictures.md, "Only
// an ordinary photo"). The two decoders are stand-ins here that only record when they
// were at work, so this file is about the order of the work and nothing else.

import { describe, expect, it, vi } from "vitest";

const work = vi.hoisted(() => {
  const state = {
    running: 0,
    most: 0,
    seen: [] as string[],
    startedWith: [] as unknown[],
    // When set, the stand-in AVIF decode waits for this and not for the clock, so a test
    // can say exactly when it ends.
    held: null as Promise<void> | null,
  };
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  return {
    state,
    pause,
    begin(name: string): void {
      state.running += 1;
      state.most = Math.max(state.most, state.running);
      state.seen.push(`${name} starts`);
    },
    end(name: string): void {
      state.seen.push(`${name} ends`);
      state.running -= 1;
    },
  };
});

vi.mock("../src/pictures/avif.js", () => ({
  decodeAvif: async () => {
    work.begin("avif");
    await (work.state.held ?? work.pause(25));
    work.end("avif");
    return {
      pixels: new Uint8Array(8 * 8 * 4).fill(200),
      width: 8,
      height: 8,
      channels: 4,
      turn: { quarterTurns: 0, mirror: false },
    };
  },
}));

// The real libheif, with a note of what it was started with.
vi.mock("libheif-js/libheif-wasm/libheif-bundle.js", async (original) => {
  const real = await original<{ default: (options?: object) => object }>();
  return {
    default: (options?: object) => {
      work.state.startedWith.push(options);
      return real.default(options);
    },
  };
});

vi.mock("heic-decode/lib.js", () => ({
  default: () => ({
    all: async () => {
      work.begin("heic");
      await work.pause(25);
      const found = [
        {
          width: 8,
          height: 8,
          decode: async () => {
            await work.pause(5);
            return { width: 8, height: 8, data: new Uint8ClampedArray(8 * 8 * 4).fill(200) };
          },
        },
      ];
      // heic-decode frees the file when the caller is done with it.
      return Object.assign(found, { dispose: () => work.end("heic") });
    },
  }),
}));

const { checkPicture } = await import("../src/pictures/check.js");
const { avif, jpeg } = await import("./pictures-helpers.js");

const LIMITS = { maxBytes: 15_000_000 };

/** A file with a HEIC's first box. The stand-in decoder does not read past it. */
function heicStart(): Uint8Array {
  const text = new TextEncoder();
  return new Uint8Array([
    ...[0, 0, 0, 0x18],
    ...text.encode("ftypheic"),
    ...[0, 0, 0, 0],
    ...text.encode("heicmif1"),
    ...new Uint8Array(64),
  ]);
}

describe("decodes started together", () => {
  it("do not overlap: two AVIFs and a HEIC are each finished before the next begins", async () => {
    const still = await avif();
    const kept = await Promise.all([
      checkPicture(still, LIMITS),
      checkPicture(heicStart(), LIMITS),
      checkPicture(still, LIMITS),
    ]);
    expect(kept.map((picture) => picture.mediaType)).toEqual([
      "image/jpeg",
      "image/jpeg",
      "image/jpeg",
    ]);
    expect(work.state.most).toBe(1);
    expect(work.state.seen).toEqual([
      "avif starts",
      "avif ends",
      "heic starts",
      "heic ends",
      "avif starts",
      "avif ends",
    ]);
  });

  it("use one copy of libheif, started so that what it prints goes nowhere", async () => {
    // The HEIC above started it. heic-decode's own entry point would have started a
    // copy that prints to the console.
    expect(work.state.startedWith).toHaveLength(1);
    const options = work.state.startedWith[0] as Record<string, (words: string) => void>;
    expect(Object.keys(options).sort()).toEqual(["print", "printErr"]);
    const said: unknown[] = [];
    for (const level of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        said.push(args);
      });
    }
    options.print?.("PRIVATE_TEST_DETAIL");
    options.printErr?.("PRIVATE_TEST_DETAIL");
    vi.restoreAllMocks();
    expect(said).toEqual([]);
  });

  it("do not hold up a JPEG, which is not decoded in WebAssembly", async () => {
    work.state.seen.length = 0;
    // The AVIF's turn is held open by hand. Left to the clock, a busy machine sometimes
    // finished it before the JPEG, and this test failed about one run in three.
    let letGo = (): void => {};
    work.state.held = new Promise<void>((resolve) => {
      letGo = resolve;
    });
    try {
      const slow = checkPicture(await avif(), LIMITS);
      await vi.waitFor(() => expect(work.state.seen).toEqual(["avif starts"]));
      const quick = await checkPicture(await jpeg(), LIMITS);
      expect(quick.mediaType).toBe("image/jpeg");
      // The JPEG was kept while the AVIF's turn was still running.
      expect(work.state.seen).toEqual(["avif starts"]);
      letGo();
      await slow;
      expect(work.state.seen).toEqual(["avif starts", "avif ends"]);
    } finally {
      letGo();
      work.state.held = null;
    }
  });
});
