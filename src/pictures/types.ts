// The seams for pictures: where their bytes are kept, and who makes new ones. Each has a
// stand-in and a real adapter behind these interfaces. docs/pictures.md is the contract.
//
// A picture she sends is of her body and her face. Its bytes live only in a BlobStore,
// sealed, and in memory for the moment they are needed. They are never written to the
// database, a log, an error or the trace of a run: everything else holds the picture's id.

/** The one form every kept picture has: code re-encodes whatever arrived before keeping it. */
export const KEPT_MEDIA_TYPE = "image/jpeg";

/**
 * Where the blob store keeps a picture. "incoming" is a picture that arrived with a text
 * and has not yet been claimed by its customer's run. "kept" is everything else. An
 * incoming picture that is never claimed is swept after a short while.
 */
export type BlobArea = "incoming" | "kept";

/**
 * A store of sealed bytes, by id. It knows nothing of customers: the row in `pictures`
 * says whose a blob is, and a blob with no row is swept by age.
 *
 * Every method's errors carry fixed wording and never a path, an address or a key.
 */
export interface BlobStore {
  readonly name: string;
  /** Writes the bytes. Writing an id that exists replaces it. */
  put(area: BlobArea, id: string, bytes: Uint8Array): Promise<void>;
  /** The bytes, or undefined when there is no such blob. */
  get(area: BlobArea, id: string): Promise<Uint8Array | undefined>;
  /** Removes it. Removing one that is not there is not an error. */
  delete(area: BlobArea, id: string): Promise<void>;
  /**
   * Moves an incoming blob to "kept". True when it is in "kept" afterwards, also when an
   * earlier try had already moved it. False when it is in neither place.
   */
  promote(id: string): Promise<boolean>;
  /** Removes every blob in the area written before this time. Returns how many. */
  sweep(area: BlobArea, olderThan: Date): Promise<number>;
}

/** A picture after code has checked it and re-encoded it. Safe to keep. */
export interface CheckedPicture {
  /** Re-encoded by code: no location, no camera details, no embedded thumbnail. */
  bytes: Uint8Array;
  mediaType: typeof KEPT_MEDIA_TYPE;
  width: number;
  height: number;
}

/** One picture asked of an image maker. */
export interface MakeRequest {
  /** The whole written request: fixed wording from code round the model's description. */
  prompt: string;
  /** Her own pictures to work from, in the order the prompt speaks of them. */
  references: { bytes: Uint8Array; mediaType: string }[];
  /** Width and height in pixels, one of the sizes the adapter says it takes. */
  size: string;
  quality: "low" | "medium" | "high";
  /**
   * A value that stands for the customer and says nothing about her: a hash of her id.
   * The provider asks for one so that it can tell one end user's requests from another's.
   */
  safetyId?: string | undefined;
}

export interface MadePicture {
  bytes: Uint8Array;
  mediaType: string;
  /** What this one request cost, in millionths of a US dollar, by the adapter's own price table. */
  costMicros: number;
}

/**
 * Thrown by a maker when it clearly refused or failed and no picture was made or charged
 * for: a refusal under its rules, a request it would not take. Its message is fixed
 * wording set in the adapter, with the HTTP status when there is one, and never the
 * provider's or the runtime's own words. Any other error means the outcome is unknown.
 */
export class MakerRefused extends Error {
  override readonly name = "MakerRefused";
  constructor(
    message: string,
    /** True when the provider turned the request down under its content rules. */
    readonly underItsRules = false,
  ) {
    super(message);
  }
}

export interface ImageMaker {
  readonly name: string;
  /** The sizes it takes, such as "1024x1536". The first is the default. */
  readonly sizes: readonly string[];
  /** The most reference pictures one request may carry. */
  readonly maxReferences: number;
  /**
   * Makes one picture. One request to the provider and never a second: a retry is the
   * caller's decision, and the caller never makes one (rule 4).
   */
  make(request: MakeRequest, idempotencyKey: string): Promise<MadePicture>;
}

/** The settings a request for pictures is held to and made with. */
export interface PictureMakeSettings {
  /** The most pictures one request may ask for. */
  perRequestMax: number;
  /** The most pictures planned for her in any 24 hours, and in any 30 days. */
  perDayMax: number;
  perMonthMax: number;
  /** What every picture of a request is asked for in. */
  size: string;
  quality: "low" | "medium" | "high";
}

/** What the tool that asks for pictures is given. It exists only where a maker is wired. */
export interface PictureMaking extends PictureMakeSettings {
  /**
   * Starts the making of one recorded request, in the background, and returns at once.
   * It takes the action's id and nothing else: whose it is was fixed by code.
   */
  start(actionId: string): void;
}
