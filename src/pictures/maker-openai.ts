/**
 * OpenAI's image model, asked to make one picture from her own pictures, over plain HTTPS.
 *
 * WRITTEN FROM OPENAI'S DOCUMENTATION AS READ ON 2026-11-15 AND NEVER RUN. No request has
 * been made to this endpoint from this file or from anything else here. The request and
 * response shapes follow the edits reference (POST /v1/images/edits) as a research helper
 * read it that day. Not known:
 *
 * - Which image model is recommended. The pages disagree: the guide's cost section points
 *   new work to the 2.6 models, and the guide's opening, the models page and the edits
 *   reference point to 2.5. The default here is the default of the edits reference.
 * - How input pictures are counted in tokens. No rule is given for these models, so what a
 *   request costs is known only from the counts in its own answer.
 * - Whether the organisation must be verified first. The guide says it may have to be
 *   before the image models answer, and does not say what an unverified one is told.
 * - Which formats an input picture may have. No list is given: the three taken here are
 *   the ones the examples and the vision guide use.
 * - The shape of an error body beyond `error.code`.
 *
 * No idempotency key is documented for this endpoint, so a request is never repeated: a
 * second one would be a second picture and a second charge. Anything short of a clear
 * refusal is reported as an outcome nobody knows.
 */

import { createHash } from "node:crypto";
import { type ImageMaker, type MadePicture, type MakeRequest, MakerRefused } from "./types.js";

export const OPENAI_IMAGES_DEFAULT_BASE_URL = "https://api.openai.com/v1";
export const OPENAI_IMAGES_DEFAULT_MODEL = "gpt-image-2.5-sunburst";

/**
 * Prices in millionths of a dollar a token, which is dollars a million tokens, as the
 * pricing page gave them on 2026-11-15 for the 2.5 and 2.6 image models: $5 text in,
 * $8 picture in, $30 picture out. A changed price needs a change here.
 */
export const OPENAI_IMAGE_TEXT_IN_MICROS = 5;
export const OPENAI_IMAGE_PICTURE_IN_MICROS = 8;
export const OPENAI_IMAGE_PICTURE_OUT_MICROS = 30;

/**
 * What a picture is recorded as costing when the answer gives no usable token counts.
 * These are stand-in figures and not prices: round numbers above what the pricing page's
 * calculator gives for the output alone, so that a missing count is never recorded as free.
 */
export const OPENAI_IMAGE_FALLBACK_MICROS = { low: 20_000, medium: 40_000, high: 60_000 } as const;

/** The documented limits of the edits reference. */
const MAX_PROMPT_CHARS = 32_000;
const MAX_REFERENCES = 16;
const MAX_DATA_ADDRESS_CHARS = 20_971_520;
const REFERENCE_TYPES = ["image/jpeg", "image/png", "image/webp"];

/** A portrait picture in base64 is a few million characters. Anything near this is not one. */
const MAX_ANSWER_BYTES = 64_000_000;
/** An error body is a few hundred bytes. Only its error code is ever looked at. */
const MAX_ERROR_BYTES = 100_000;
/** No single request comes near this many tokens. A count above it is not a count. */
const MAX_SANE_TOKENS = 10_000_000;

/** Statuses that say plainly that the request was turned away and nothing was made. */
const REFUSED_STATUSES = [400, 401, 403, 404, 413, 422, 429];

const NOT_SENT = "the image request was not sent";
const UNREADABLE =
  "the image service's answer could not be read, so it is not known whether a picture was made";
const UNREACHABLE =
  "the image service could not be reached, so it is not known whether a picture was made";
const TOO_LONG =
  "the image service did not answer in time, so it is not known whether a picture was made";

export interface OpenAIImageMakerOptions {
  apiKey: string;
  /** Defaults to https://api.openai.com/v1 */
  baseUrl?: string;
  model?: string;
  /** For the whole request, the reading of its answer included. */
  timeoutMs?: number;
  /** Tests pass their own, so nothing reaches the network. */
  fetch?: typeof fetch;
}

/** How one request ended. Words in it are this file's own and never the provider's. */
type Outcome =
  | { kind: "picture"; picture: MadePicture }
  | { kind: "refused"; message: string; underItsRules: boolean }
  | { kind: "unknown"; message: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCount(value: unknown): value is number {
  return (
    typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MAX_SANE_TOKENS
  );
}

/** The body as text, or undefined once it has passed the cap. Never more than the cap is held. */
async function readCapped(response: Response, cap: number): Promise<string | undefined> {
  const stream = response.body;
  if (!stream) {
    const all = new Uint8Array(await response.arrayBuffer());
    return all.byteLength > cap ? undefined : new TextDecoder().decode(all);
  }
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      return text + decoder.decode();
    }
    bytes += value.byteLength;
    if (bytes > cap) {
      // Stop the download. Whether that works does not change the answer.
      await reader.cancel().catch(() => {});
      return undefined;
    }
    text += decoder.decode(value, { stream: true });
  }
}

/** Whether the whole string is base64 with its padding, and nothing else. */
function isBase64(value: string): boolean {
  return value.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(value);
}

/** How long the data address of these bytes would be, without building it. */
function dataAddressLength(mediaType: string, byteLength: number): number {
  return `data:${mediaType};base64,`.length + Math.ceil(byteLength / 3) * 4;
}

/**
 * The cost of one answered request in millionths of a dollar, from the token counts the
 * answer gave. Input with no split is counted at the picture rate, the dearer of the two,
 * because nearly all of it is her pictures.
 */
function costOf(usage: unknown, quality: MakeRequest["quality"]): number {
  const fallback = OPENAI_IMAGE_FALLBACK_MICROS[quality];
  if (!isRecord(usage) || !isCount(usage.output_tokens)) {
    return fallback;
  }
  const out = usage.output_tokens * OPENAI_IMAGE_PICTURE_OUT_MICROS;
  const details = usage.input_tokens_details;
  if (isRecord(details) && isCount(details.text_tokens) && isCount(details.image_tokens)) {
    return (
      details.text_tokens * OPENAI_IMAGE_TEXT_IN_MICROS +
      details.image_tokens * OPENAI_IMAGE_PICTURE_IN_MICROS +
      out
    );
  }
  if (isCount(usage.input_tokens)) {
    return usage.input_tokens * OPENAI_IMAGE_PICTURE_IN_MICROS + out;
  }
  return fallback;
}

export class OpenAIImageMaker implements ImageMaker {
  readonly name = "openai-images";
  readonly sizes = ["1024x1536", "1024x1024", "1536x1024"] as const;
  readonly maxReferences = MAX_REFERENCES;

  private readonly url: string;
  private readonly model: string;
  private readonly timeoutMs: number;
  private readonly fetch: typeof fetch;

  constructor(private readonly options: OpenAIImageMakerOptions) {
    const base = (options.baseUrl ?? OPENAI_IMAGES_DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.url = `${base}/images/edits`;
    this.model = options.model ?? OPENAI_IMAGES_DEFAULT_MODEL;
    // The documentation says a picture can take two minutes.
    this.timeoutMs = options.timeoutMs ?? 180_000;
    this.fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  }

  /**
   * One request and never a second.
   *
   * A MakerRefused means nothing was made or charged for. Any other error means nobody
   * knows. Every message is fixed wording, with the HTTP status when there is one. Nothing
   * OpenAI or the runtime wrote is repeated: an error body can quote the key or the
   * prompt, and errors are stored.
   */
  async make(request: MakeRequest, idempotencyKey: string): Promise<MadePicture> {
    this.refuseBeforeSending(request);

    const body: Record<string, unknown> = {
      model: this.model,
      prompt: request.prompt,
      images: request.references.map((reference) => ({
        image_url: `data:${reference.mediaType};base64,${Buffer.from(reference.bytes).toString("base64")}`,
      })),
      n: 1,
      size: request.size,
      quality: request.quality,
      // A JPEG is what Tirwen keeps and what the texting provider takes.
      output_format: "jpeg",
      // Written out so that a changed default at OpenAI cannot loosen the filter.
      moderation: "auto",
    };
    if (request.safetyId !== undefined) {
      body.safety_identifier = request.safetyId;
    }
    const sent = JSON.stringify(body);

    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Ends the wait even if the transport ignores the abort signal.
    const tooLong = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        abort.abort();
        reject(new Error("timed out"));
      }, this.timeoutMs);
    });
    let outcome: Outcome;
    try {
      // The signal stays live until the body has been read, so the timeout covers both.
      outcome = await Promise.race([
        this.ask(sent, idempotencyKey, request.quality, abort.signal),
        tooLong,
      ]);
    } catch {
      // The transport's own error is dropped here and never kept as a cause.
      outcome = { kind: "unknown", message: abort.signal.aborted ? TOO_LONG : UNREACHABLE };
    } finally {
      clearTimeout(timer);
    }

    if (outcome.kind === "picture") {
      return outcome.picture;
    }
    if (outcome.kind === "refused") {
      throw new MakerRefused(outcome.message, outcome.underItsRules);
    }
    throw new Error(outcome.message);
  }

  /** The documented limits, checked here so that a request that cannot work costs nothing. */
  private refuseBeforeSending(request: MakeRequest): void {
    if (typeof request.prompt !== "string" || request.prompt.trim().length === 0) {
      throw new MakerRefused(`${NOT_SENT}: it has no description`);
    }
    if (request.prompt.length > MAX_PROMPT_CHARS) {
      throw new MakerRefused(`${NOT_SENT}: its description is too long`);
    }
    if (request.references.length === 0) {
      throw new MakerRefused(`${NOT_SENT}: it has no picture to work from`);
    }
    if (request.references.length > MAX_REFERENCES) {
      throw new MakerRefused(`${NOT_SENT}: it has too many pictures to work from`);
    }
    for (const reference of request.references) {
      if (!REFERENCE_TYPES.includes(reference.mediaType)) {
        throw new MakerRefused(`${NOT_SENT}: one of its pictures is of a kind that is not taken`);
      }
      if (
        dataAddressLength(reference.mediaType, reference.bytes.byteLength) > MAX_DATA_ADDRESS_CHARS
      ) {
        throw new MakerRefused(`${NOT_SENT}: one of its pictures is too large`);
      }
    }
    if (!(this.sizes as readonly string[]).includes(request.size)) {
      throw new MakerRefused(`${NOT_SENT}: its size is not one that is taken`);
    }
    if (!Object.hasOwn(OPENAI_IMAGE_FALLBACK_MICROS, request.quality)) {
      throw new MakerRefused(`${NOT_SENT}: its quality is not one that is taken`);
    }
  }

  /** Sends the request and reads the answer. A transport failure is thrown, to be dropped. */
  private async ask(
    sent: string,
    idempotencyKey: string,
    quality: MakeRequest["quality"],
    signal: AbortSignal,
  ): Promise<Outcome> {
    const response = await this.fetch(this.url, {
      method: "POST",
      headers: {
        // The key goes here and nowhere else.
        Authorization: `Bearer ${this.options.apiKey}`,
        "Content-Type": "application/json",
        // For tracing a request with OpenAI's support, and nothing more. OpenAI documents
        // no idempotency key, so this header does not stop a repeat. It is a hash because
        // the header is limited in length and our key need not be shown to anyone.
        "X-Client-Request-Id": createHash("sha256")
          .update(idempotencyKey)
          .digest("hex")
          .slice(0, 32),
      },
      body: sent,
      redirect: "error",
      signal,
    });
    const status = response.status;
    const shown = Number.isInteger(status) ? ` (HTTP ${status})` : "";

    if (status === 200) {
      return this.readPicture(response, quality);
    }
    if (status === 400) {
      // The one error body that is read, and only for its code.
      const underItsRules = await this.blockedUnderItsRules(response);
      return underItsRules
        ? {
            kind: "refused",
            message: `the image service would not make the picture under its rules${shown}`,
            underItsRules: true,
          }
        : {
            kind: "refused",
            message: `the image service refused the request${shown}`,
            underItsRules: false,
          };
    }
    // No other body is read at all: nothing in it is used. It is closed, so that a body
    // that never ends does not hold the connection open.
    await response.body?.cancel().catch(() => {});
    if (REFUSED_STATUSES.includes(status)) {
      return {
        kind: "refused",
        message: `the image service refused the request${shown}`,
        underItsRules: false,
      };
    }
    // A 408, a 409 or a 5xx can follow work that was done, so nobody knows.
    return {
      kind: "unknown",
      message: `the image service failed, so it is not known whether a picture was made${shown}`,
    };
  }

  /**
   * A 200 that cannot be read is not a refusal: a picture may have been made and charged
   * for, so the outcome is unknown.
   */
  private async readPicture(response: Response, quality: MakeRequest["quality"]): Promise<Outcome> {
    const unreadable: Outcome = { kind: "unknown", message: UNREADABLE };
    const text = await readCapped(response, MAX_ANSWER_BYTES);
    if (text === undefined) {
      return unreadable;
    }
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return unreadable;
    }
    if (!isRecord(body) || !Array.isArray(body.data)) {
      return unreadable;
    }
    const first: unknown = body.data[0];
    if (!isRecord(first) || typeof first.b64_json !== "string" || !isBase64(first.b64_json)) {
      return unreadable;
    }
    return {
      kind: "picture",
      picture: {
        bytes: new Uint8Array(Buffer.from(first.b64_json, "base64")),
        mediaType: "image/jpeg",
        costMicros: costOf(body.usage, quality),
      },
    };
  }

  /**
   * Whether a 400's body carries the code OpenAI documents for a request turned down under
   * its content rules. A body that cannot be read is an ordinary refusal: the status alone
   * already says nothing was made.
   */
  private async blockedUnderItsRules(response: Response): Promise<boolean> {
    try {
      const text = await readCapped(response, MAX_ERROR_BYTES);
      if (text === undefined) {
        return false;
      }
      const body: unknown = JSON.parse(text);
      return isRecord(body) && isRecord(body.error) && body.error.code === "moderation_blocked";
    } catch {
      return false;
    }
  }
}
