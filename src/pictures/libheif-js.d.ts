// libheif-js ships no types for its WebAssembly bundle. This is the part of it avif.ts
// uses, read from the bundle at version 1.23.5: libheif's own C functions as the build
// exports them (libheif's heif.h and its header files for items and properties describe
// each one). A pointer is a number, an offset into HEAPU8. A function that returns a
// heif_error in C takes, first, the place to write its twelve bytes: the error code is
// the first four, and zero means no error.

declare module "libheif-js/wasm-bundle.js" {
  interface LibHeif {
    /** Settles once the WebAssembly is ready. */
    ready: Promise<unknown>;
    /** The program's memory. Look it up again after any call that may allocate. */
    HEAPU8: Uint8Array;
    _malloc(bytes: number): number;
    _free(pointer: number): void;
    /** The file's major brand as one number, its four characters as bytes. */
    _heif_read_main_brand(data: number, length: number): number;
    _heif_context_alloc(): number;
    _heif_context_free(context: number): void;
    _heif_context_read_from_memory(
      error: number,
      context: number,
      data: number,
      length: number,
      options: number,
    ): void;
    /** Not zero when the file holds a sequence of pictures: an animation. */
    _heif_context_has_sequence(context: number): number;
    _heif_context_get_primary_image_handle(error: number, context: number, handle: number): void;
    _heif_image_handle_release(handle: number): void;
    _heif_image_handle_get_item_id(handle: number): number;
    /** The size of the coded picture, before any turn or crop. */
    _heif_image_handle_get_ispe_width(handle: number): number;
    _heif_image_handle_get_ispe_height(handle: number): number;
    /** Writes up to `count` property ids to `list` and returns how many the item has. */
    _heif_item_get_transformation_properties(
      context: number,
      item: number,
      list: number,
      count: number,
    ): number;
    /** The property's four-character box type, as one number. */
    _heif_item_get_property_type(context: number, item: number, property: number): number;
    /** Degrees anticlockwise: 0, 90, 180 or 270. */
    _heif_item_get_property_transform_rotation_ccw(
      context: number,
      item: number,
      property: number,
    ): number;
    /** 0 for top to bottom, 1 for left to right, -1 for neither. */
    _heif_item_get_property_transform_mirror(
      context: number,
      item: number,
      property: number,
    ): number;
  }
  const libheif: LibHeif;
  export default libheif;
}
