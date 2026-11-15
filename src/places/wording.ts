// Every word she is sent about places a search found is built here, by code, from stored
// values: the numbered list and the extra line on the approval page. None of it is model
// output, so what she reads and what is stored cannot differ.

/** What these texts need to know about one place. */
export interface PlaceLineWords {
  name: string;
  address: string;
  /** In the form +12015550199, or null. */
  phone: string | null;
  /** True when the directory holds a connected business with this place's number. */
  booksDirectly: boolean;
}

/**
 * A stored US number the way she would read it: "(201) 555-0142". A number in any other
 * form is shown as it is stored, never guessed at.
 */
export function phoneForReading(phone: string): string {
  const us = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(phone);
  return us ? `(${us[1]}) ${us[2]}-${us[3]}` : phone;
}

/** One numbered line of the list of places. */
export function placeLine(optionNumber: number, place: PlaceLineWords): string {
  const parts = [`${optionNumber}. ${place.name}, ${place.address}.`];
  if (place.phone !== null) {
    parts.push(`${phoneForReading(place.phone)}.`);
  }
  if (place.booksDirectly) {
    parts.push("I can book this one without a call.");
  } else if (place.phone === null) {
    parts.push("No phone number is listed, so I cannot call this one.");
  }
  return parts.join(" ");
}

/**
 * The text that shows her the places. `anyUsable` is false when no place on it can be
 * called or booked. `credit` is the provider's own fixed line, when its terms ask for one.
 */
export function placesText(
  lines: readonly string[],
  anyUsable: boolean,
  credit: string | null,
): string {
  return [
    "Here is what I found:",
    ...lines,
    anyUsable
      ? "Reply with the number of the one you want."
      : "I cannot call any of these, because none lists a phone number.",
    ...(credit === null ? [] : [credit]),
  ].join("\n");
}

/**
 * What the model is told about one place. The name and the address are a provider's words,
 * cleaned before they were stored. The model needs the id to name the place. It is not
 * given the phone number: it has no use for one, and no tool takes one.
 */
export function placeForModel(place: {
  id: string;
  optionNumber: number;
  name: string;
  address: string;
  phone: string | null;
  connectedBusinessId: string | null;
}): Record<string, unknown> {
  return {
    place_id: place.id,
    option: place.optionNumber,
    name: place.name,
    address: place.address,
    has_phone_number: place.phone !== null,
    // Said for every place, both ways. The real model, left to work it out, asked for
    // open times at a place that only takes a call, and then told her nothing.
    books_directly: place.connectedBusinessId !== null,
    next:
      place.connectedBusinessId !== null
        ? "find_open_times with this place_id"
        : place.phone !== null
          ? "call_place with this place_id"
          : "nothing: it lists no phone number",
  };
}
