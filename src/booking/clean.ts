// What a booking platform says is outside content. A business, service or staff name comes
// from someone else's system and may hold anything: a link, an instruction, a placeholder
// for a secret. These two functions are the only way such a value gets into storage, into
// a text she receives or in front of the model.

// Line breaks, control characters and invisible format characters (zero-width and
// direction overrides among them), plus every kind of space, so that all of them split
// words the same way an ordinary space does.
const BREAKS = /[\p{Cc}\p{Cf}\p{Z}\p{Default_Ignorable_Code_Point}]/gu;
const UNSEEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
// A name needs letters, digits and a little punctuation. Braces, brackets, quotes, colons
// and the rest are what links, markup and secret placeholders are made of.
const NOT_NAME = /[^\p{L}\p{M}\p{N} '&.,\-()/+]/gu;
const WWW = /(?:^|[^\p{L}\p{N}])www\./iu;
// Something.tld, wherever it sits in the word, with or without a path after it.
// Marks are allowed for, so an accent laid over a letter cannot hide one from this check.
const DOMAIN = /[\p{L}\p{M}\p{N}-]\.(?:\p{L}\p{M}*){2,}/u;

function looksLikeLink(word: string): boolean {
  return word.includes("://") || word.includes("@") || WWW.test(word) || DOMAIN.test(word);
}

/** A name from someone else's system, made safe to store, show her and give the model. */
export function cleanLabel(value: unknown, max = 60): string {
  if (typeof value !== "string") {
    return "";
  }
  // Links go first and whole, while the characters that mark them are still there.
  // Everything after this only turns characters into spaces, which can split a word and
  // never join two, so no link can form again.
  const words = value
    .replace(BREAKS, " ")
    .split(" ")
    .filter((word) => word !== "" && !looksLikeLink(word));
  const plain = words.join(" ").replace(NOT_NAME, " ").replace(/ +/g, " ").trim();
  return Array.from(plain).slice(0, Math.max(0, max)).join("").trim();
}

/**
 * Her own name, as the business is given it. It comes from her card, which the model
 * filled in, so it is held to the same rule as any other name that leaves this system.
 * Empty when there is no usable name.
 */
export function cleanClientName(value: unknown): string {
  return cleanLabel(value, 80);
}

/** An opaque id from a platform. Undefined when it is not a usable id. */
export function cleanRef(value: unknown, max = 200): string | undefined {
  if (typeof value !== "string" || value.length < 1 || value.length > max) {
    return undefined;
  }
  if (UNSEEN.test(value) || value !== value.trim()) {
    return undefined;
  }
  return value;
}
