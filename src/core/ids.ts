import { createHash, randomBytes } from "node:crypto";

/** A random, URL-safe token with 256 bits of entropy. Used for approval links. */
export function newToken(): string {
  return randomBytes(32).toString("base64url");
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/**
 * One key per outgoing action. The same parts always give the same key, so recording the
 * same action twice hits the unique index and returns the first record.
 */
export function idempotencyKey(...parts: (string | number)[]): string {
  return sha256Hex(parts.join("\u001f")).slice(0, 40);
}

/** JSON with object keys in a fixed order, so equal values always give equal text. */
export function stableJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableJson).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${stableJson(entry)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** A fingerprint of what an action will do. An approval is tied to it. */
export function actionDigest(kind: string, payload: unknown): string {
  return sha256Hex(`${kind}\n${stableJson(payload)}`);
}
