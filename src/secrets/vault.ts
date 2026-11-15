import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from "node:crypto";

const IV_BYTES = 12;
const TAG_BYTES = 16;

/**
 * Encrypts the few things that must never sit in a conversation or reach the model:
 * date of birth, insurance details, payment details and approval links.
 *
 * Code opens a sealed value at the moment it is needed, such as when a message is sent.
 * AES-256-GCM, so a changed ciphertext fails to open.
 */
export class Vault {
  private readonly key: Buffer;

  constructor(key: Buffer) {
    if (key.length !== 32) {
      throw new Error("the vault key must be 32 bytes");
    }
    this.key = key;
  }

  static fromBase64(key: string): Vault {
    return new Vault(Buffer.from(key, "base64"));
  }

  /** A throwaway key. Anything sealed with it is unreadable after a restart. */
  static ephemeral(): Vault {
    return new Vault(randomBytes(32));
  }

  /**
   * A keyed hash (HMAC-SHA256, hex) of a value that has too few possible values for a
   * plain hash to hide, such as a network address. The key is derived from the vault key
   * for this one purpose (HKDF-SHA256), so the vault key itself is never used as a hash
   * key, and a hash made for one purpose says nothing about another. A hash cannot be
   * compared with one made under a different vault key.
   */
  keyedHash(purpose: string, value: string): string {
    const key = Buffer.from(hkdfSync("sha256", this.key, Buffer.alloc(0), purpose, 32));
    return createHmac("sha256", key).update(value, "utf8").digest("hex");
  }

  seal(plaintext: string): string {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    const body = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url");
  }

  open(sealed: string): string {
    const raw = Buffer.from(sealed, "base64url");
    if (raw.length < IV_BYTES + TAG_BYTES) {
      throw new Error("sealed value is too short");
    }
    const iv = raw.subarray(0, IV_BYTES);
    const tag = raw.subarray(IV_BYTES, IV_BYTES + TAG_BYTES);
    const body = raw.subarray(IV_BYTES + TAG_BYTES);
    const decipher = createDecipheriv("aes-256-gcm", this.key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8");
  }

  /**
   * The same sealing for raw bytes, such as a picture: the iv, the tag and the body, one
   * after another. Nothing is turned into text, so a picture costs no more room sealed
   * than it does plain, apart from those 28 bytes.
   */
  sealBytes(plain: Uint8Array): Uint8Array {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    const body = Buffer.concat([cipher.update(plain), cipher.final()]);
    return new Uint8Array(Buffer.concat([iv, cipher.getAuthTag(), body]));
  }

  /** Opens what sealBytes made. Throws when the bytes were changed or the key is another one. */
  openBytes(sealed: Uint8Array): Uint8Array {
    if (sealed.length < IV_BYTES + TAG_BYTES) {
      throw new Error("sealed value is too short");
    }
    const iv = sealed.subarray(0, IV_BYTES);
    const tag = sealed.subarray(IV_BYTES, IV_BYTES + TAG_BYTES);
    const body = sealed.subarray(IV_BYTES + TAG_BYTES);
    const decipher = createDecipheriv("aes-256-gcm", this.key, iv);
    decipher.setAuthTag(tag);
    return new Uint8Array(Buffer.concat([decipher.update(body), decipher.final()]));
  }
}

const PLACEHOLDER = /\{\{secret:([a-z_]+)\}\}/g;

/** The marker a stored message carries where a secret will go. */
export function secretPlaceholder(name: string): string {
  return `{{secret:${name}}}`;
}

/**
 * Puts secrets into a message at send time. The stored text keeps the placeholders, so the
 * secrets never enter the message history or the model's context.
 */
export function insertSecrets(
  text: string,
  sealed: Record<string, string> | undefined,
  vault: Vault,
): string {
  return text.replace(PLACEHOLDER, (_match, name: string) => {
    const value = sealed?.[name];
    if (value === undefined) {
      throw new Error(`no sealed value for placeholder "${name}"`);
    }
    return vault.open(value);
  });
}
