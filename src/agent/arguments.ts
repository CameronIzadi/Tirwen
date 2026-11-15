// Optional tool arguments, at both ends: how one is declared to a model that must give a
// value for every argument, and how "nothing" is read when it comes back.
//
// The first run on the real model (2026-11-15) showed why this is needed. OpenAI's
// Responses API turns a function's schema into strict mode when it can, and in strict mode
// every property is required. An optional id declared as a plain string therefore had to
// be filled with something, and the model filled it with the all-zeros id, which the tools
// then took for a real one.
//
// Each tool's zod schema stays the one statement of its arguments. Both functions here work
// from the JSON Schema made from it, so a new tool is covered without doing anything.

type Schema = Record<string, unknown>;

/** The id a model writes when it has none to give. No row here ever has it. */
export const PLACEHOLDER_ID = "00000000-0000-0000-0000-000000000000";

function isRecord(value: unknown): value is Schema {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface Shape {
  properties: Record<string, Schema>;
  required: string[];
}

/**
 * What a list in a tool's arguments holds: plain values, or objects whose own shape can be
 * read. Undefined for anything else, a list of lists included.
 */
function entriesOf(list: Schema): { plain: Schema } | { shape: Shape; items: Schema } | undefined {
  const items = list.items;
  if (!isRecord(items) || items.type === "array") {
    return undefined;
  }
  if (items.type === "object") {
    const shape = flatShape(items);
    return shape ? { shape, items } : undefined;
  }
  return { plain: items };
}

/**
 * The properties of a tool's schema and which of them must be given. Undefined when the
 * schema is not an object of plain values and of lists the steps below can read: a list of
 * plain values (the ids show_products takes) or a list of such objects (the pictures
 * make_pictures takes). An object straight inside the arguments, or a list of lists, would
 * need the steps below to go deeper. No tool has one, and test/tool-args.test.ts fails
 * when one does, so that this file is taught about it first.
 */
export function flatShape(parameters: Schema): Shape | undefined {
  if (parameters.type !== "object" || !isRecord(parameters.properties)) {
    return undefined;
  }
  const properties: Record<string, Schema> = {};
  for (const [key, property] of Object.entries(parameters.properties)) {
    if (!isRecord(property) || property.type === "object") {
      return undefined;
    }
    if (property.type === "array" && !entriesOf(property)) {
      return undefined;
    }
    properties[key] = property;
  }
  const required = Array.isArray(parameters.required)
    ? parameters.required.filter((key): key is string => typeof key === "string")
    : [];
  return { properties, required };
}

/** The same property, allowed to be null as well. */
function orNull(property: Schema): Schema {
  const type = property.type;
  if (typeof type !== "string" && !Array.isArray(type)) {
    return { anyOf: [property, { type: "null" }] };
  }
  const types = typeof type === "string" ? [type] : (type as unknown[]);
  return {
    ...property,
    type: types.includes("null") ? types : [...types, "null"],
    // A list of allowed values must allow null too, or null would still be refused.
    ...(Array.isArray(property.enum) && !property.enum.includes(null)
      ? { enum: [...property.enum, null] }
      : {}),
  };
}

/**
 * A tool's schema as a model in strict mode is given it: every property required, and each
 * optional one allowed to be null. That is how OpenAI's documentation says an optional
 * argument is declared, and null is what `readArguments` then takes for absent.
 */
export function declareForStrictMode(parameters: Schema): Schema {
  const shape = flatShape(parameters);
  if (!shape) {
    // Sent as it is. Throwing here would fail every model request.
    return parameters;
  }
  const { properties, required } = shape;
  const declared: Record<string, Schema> = {};
  for (const [key, property] of Object.entries(properties)) {
    // The objects inside a list are declared the same way as the arguments themselves.
    const entries = property.type === "array" ? entriesOf(property) : undefined;
    const deep =
      entries && "shape" in entries
        ? { ...property, items: declareForStrictMode(entries.items) }
        : property;
    declared[key] = required.includes(key) ? deep : orNull(deep);
  }
  return {
    ...parameters,
    properties: declared,
    required: Object.keys(declared),
    additionalProperties: false,
  };
}

export type ReadArguments = { ok: true; value: unknown } | { ok: false; error: string };

/**
 * The one step every tool call's arguments go through before the tool's own schema checks
 * them. For an optional argument, each way a model says "nothing" becomes absent: null, an
 * empty or blank text, and the all-zeros id. A required id that is all zeros is refused in
 * fixed words. An argument left out is never replaced by a guess, and no other value is
 * read as a placeholder: free text has no reserved word for "none".
 *
 * An id in a list is always a required one: a list has no place for "none", so the
 * all-zeros id among a list's ids is refused, and is never looked up. An object in a list
 * is read by these same rules.
 */
export function readArguments(parameters: Schema, value: unknown): ReadArguments {
  if (!isRecord(value)) {
    // Not an object at all. The tool's schema refuses it in its own words.
    return { ok: true, value };
  }
  const shape = flatShape(parameters);
  if (!shape) {
    return { ok: true, value };
  }
  const { properties, required } = shape;
  const read: Record<string, unknown> = { ...value };
  for (const [key, property] of Object.entries(properties)) {
    if (!(key in read)) {
      continue;
    }
    const given = read[key];
    const placeholderId = isPlaceholderId(property, given);
    const refused: ReadArguments = {
      ok: false,
      error: `${key} was the all-zeros placeholder, which is never a real id. Give an id from what you know or from a tool's answer, or do not use this tool.`,
    };
    if (required.includes(key)) {
      if (placeholderId) {
        return refused;
      }
    } else if (
      given === null ||
      placeholderId ||
      (typeof given === "string" && given.trim() === "")
    ) {
      delete read[key];
      continue;
    }
    const entries = property.type === "array" ? entriesOf(property) : undefined;
    if (!entries || !Array.isArray(given)) {
      // Not a list, or not given as one. The tool's schema refuses the second.
      continue;
    }
    if ("plain" in entries) {
      if (given.some((entry) => isPlaceholderId(entries.plain, entry))) {
        return refused;
      }
      continue;
    }
    const inside: unknown[] = [];
    for (const entry of given) {
      const entryRead = readArguments(entries.items, entry);
      if (!entryRead.ok) {
        return entryRead;
      }
      inside.push(entryRead.value);
    }
    read[key] = inside;
  }
  return { ok: true, value: read };
}

/** Whether a value given for a property that is an id is the all-zeros id. */
function isPlaceholderId(property: Schema, given: unknown): boolean {
  return property.format === "uuid" && typeof given === "string" && given.trim() === PLACEHOLDER_ID;
}
