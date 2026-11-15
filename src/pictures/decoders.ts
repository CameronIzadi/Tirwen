// What the two WebAssembly decoders share: one queue, one libheif, and silence.
//
// A photo that is not a JPEG, PNG or WebP is decoded in WebAssembly inside the server's
// own process (check.ts and avif.ts say what and why). That costs memory by the hundred
// megabytes for a large picture, so this file makes the decodes take turns.

/**
 * What a decoder is started with, so that nothing it prints reaches the console. An
 * Emscripten program writes its own diagnostics there unless told otherwise, and those
 * can quote a runtime error: a reviewer made a start-up fail with a marked error and
 * found the mark in the console. The server says what went wrong in its own fixed words.
 */
export const QUIET = {
  print: (): void => {},
  printErr: (): void => {},
} as const;

let last: Promise<unknown> = Promise.resolve();

/**
 * Runs the work when every piece of work handed in before it has ended, whether it ended
 * well or not. HEIC and AVIF decodes all go through here, each with the encoding that
 * follows it, so that several photos in one text, or several customers at once, hold the
 * memory of one decode and not of each. It bounds how much is held at a time and not how
 * long: the decode itself still blocks the process while it runs.
 */
export function inTurn<T>(work: () => Promise<T>): Promise<T> {
  const mine = last.then(work, work);
  last = mine.catch(() => {});
  return mine;
}

/** The part of libheif that is used here. src/pictures/libheif-js.d.ts describes each. */
export type LibHeif = ReturnType<
  typeof import("libheif-js/libheif-wasm/libheif-bundle.js").default
>;

let heif: Promise<LibHeif> | undefined;

/**
 * libheif in WebAssembly, started once with QUIET and kept. heic-decode's own entry
 * point starts a copy that prints to the console, so check.ts hands heic-decode this one
 * instead. A start that failed is tried again at the next picture.
 */
export function loadLibheif(): Promise<LibHeif> {
  heif ??= (async () => {
    try {
      const { default: start } = await import("libheif-js/libheif-wasm/libheif-bundle.js");
      const library = start({ ...QUIET });
      // Today the start is finished when `start` returns and there is no `ready`. The
      // package's own users wait for it all the same, in case that changes.
      await library.ready;
      return library;
    } catch {
      heif = undefined;
      throw new Error("the HEIF library did not start");
    }
  })();
  return heif;
}
