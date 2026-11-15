// heic-decode ships no types. This is the part of it check.ts uses, read from its source
// at version 2.1.0 (index.js and lib.js). lib.js is the package's own decoder with the
// copy of libheif left for the caller to supply, which is how check.ts gives it one that
// prints nothing (decoders.ts). index.js is lib.js with a copy that prints to the console.

declare module "heic-decode/lib.js" {
  interface Decoded {
    width: number;
    height: number;
    /** RGBA, four bytes a pixel. */
    data: Uint8ClampedArray;
  }
  interface Found {
    width: number;
    height: number;
    decode(): Promise<Decoded>;
  }
  interface Decode {
    one(input: { buffer: Uint8Array }): Promise<Decoded>;
    /** Every image in the file, each decoded only when asked. `dispose` frees them all. */
    all(input: { buffer: Uint8Array }): Promise<Found[] & { dispose(): void }>;
  }
  const build: (libheif: object) => Decode;
  export default build;
}
