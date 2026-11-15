// heic-decode ships no types. This is the part of it check.ts uses, read from its source
// at version 2.1.0 (index.js and lib.js).

declare module "heic-decode" {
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
    (input: { buffer: Uint8Array }): Promise<Decoded>;
    /** Every image in the file, each decoded only when asked. `dispose` frees them all. */
    all(input: { buffer: Uint8Array }): Promise<Found[] & { dispose(): void }>;
  }
  const decode: Decode;
  export default decode;
}
