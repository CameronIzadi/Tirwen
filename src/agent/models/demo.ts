import {
  lastSaid,
  type ModelClient,
  type ModelRequest,
  type ModelResponse,
  stateNoteOf,
  type ToolCall,
  withoutSentLine,
} from "../model.js";

let counter = 0;
function toolCall(name: string, args: Record<string, unknown>): ToolCall {
  counter += 1;
  return { id: `demo_${counter}`, name, arguments: JSON.stringify(args) };
}

/**
 * A stand-in for the language model, for the local demo only. It follows a few fixed
 * patterns so the plumbing can be seen working without an API key. It is not smart and it
 * is never used when OPENAI_API_KEY is set.
 */
export class DemoModel implements ModelClient {
  async respond(request: ModelRequest): Promise<ModelResponse> {
    // The note code wrote stands last in a run's first question. It is not what was said.
    const last = lastSaid(request);
    const known = stateNoteOf(request);
    const offered = new Set(request.tools.map((tool) => tool.name));

    // After a tool result: decide the next step from what the tool said.
    if (last?.role === "tool") {
      const result = safeParse(last.content);
      const previous = findLastCalls(request);
      const added = previous.find((call) => call.name === "add_business");
      if (added && typeof result.business_id === "string") {
        const ask = lastUserText(request);
        return {
          toolCalls: [
            toolCall("book_by_phone", {
              business_id: result.business_id,
              service: /mani/i.test(ask) ? "gel manicure" : "an appointment",
              when: /after 5/i.test(ask) ? "this week, after 5 pm" : "this week",
              share_health_details: /doctor|dr\.|eye exam|physical|gyn/i.test(ask),
            }),
          ],
        };
      }
      const booked = previous.find(
        (call) => call.name === "book_by_phone" || call.name === "call_place",
      );
      if (booked && result.status === "calling") {
        return {
          toolCalls: [
            toolCall("reply_to_customer", { text: "On it. Calling now.", finished: true }),
          ],
        };
      }
      // Her name was saved a moment ago: greet her by it.
      const saved = previous.find((call) => call.name === "update_card");
      if (saved && result.ok === true) {
        const name = safeParse(saved.arguments).value;
        return {
          toolCalls: [
            toolCall("reply_to_customer", {
              text: `Nice to meet you, ${typeof name === "string" ? name : "there"}. What can I do for you?`,
              finished: true,
            }),
          ],
        };
      }
      // Products were found and stored: show her the first few. Code writes the text.
      const searched = previous.find((call) => call.name === "find_products");
      if (searched && offered.has("show_products") && Array.isArray(result.products)) {
        const ids = result.products.flatMap((entry: unknown) => {
          const id = (entry as { product_id?: unknown } | null)?.product_id;
          return typeof id === "string" ? [id] : [];
        });
        if (ids.length > 0) {
          return { toolCalls: [toolCall("show_products", { product_ids: ids.slice(0, 3) })] };
        }
        return {
          toolCalls: [
            toolCall("reply_to_customer", { text: "I could not find one. Sorry.", finished: true }),
          ],
        };
      }
      // The pictures were recorded and are being made: say so, and never that they are done.
      const asked = previous.find((call) => call.name === "make_pictures");
      if (asked && result.status === "being_made") {
        return {
          toolCalls: [
            toolCall("reply_to_customer", {
              text: "On it. Your week of outfits is on the way. It will take a few minutes.",
              finished: true,
            }),
          ],
        };
      }
      // After find_open_times, book_offer, find_places and show_products there is nothing
      // to add: code texts her the open times, the result and the lists itself.
      return { toolCalls: [] };
    }

    // Her words, without the line code puts in front of them to say when she sent them.
    const text = last?.role === "user" ? withoutSentLine(last.content) : "";

    // A report from outside (a call that ended): tell her what happened.
    if (text.startsWith("[A booking call has ended")) {
      const outcome = safeParse(text.slice(text.indexOf("{")));
      const summary = typeof outcome.summary === "string" ? outcome.summary : "The call ended.";
      return { toolCalls: [toolCall("reply_to_customer", { text: summary, finished: true })] };
    }

    const phone = /\+[1-9]\d{6,14}/.exec(text);

    // "Dress me for the week": one picture a day, from the photos she sent. Her own photo
    // is the one she said is her, and every other photo is taken to be clothes.
    if (offered.has("make_pictures") && /\bdress me for the week\b/i.test(text)) {
      // A photo is shown only with the message it came with. On her earlier messages a
      // line code wrote names the picture by its id, and make_pictures works from ids.
      const sent = request.messages.flatMap((message) => {
        if (message.role !== "user") {
          return [];
        }
        const named = [...message.content.matchAll(/\[She sent picture ([0-9a-f-]{36}) here\./g)];
        const ids = [...(message.pictures ?? []), ...named.flatMap((match) => match[1] ?? [])];
        return ids.length > 0 ? [{ content: message.content, ids }] : [];
      });
      const her = sent.find((message) => /\bthis is me\b/i.test(message.content))?.ids[0];
      const clothes = sent.flatMap((message) => message.ids).filter((id) => id !== her);
      if (her && clothes.length > 0) {
        return {
          toolCalls: [
            toolCall("make_pictures", {
              pictures: WEEK.map((day, index) => ({
                label: day,
                description: `Her outfit for ${day}, standing in a bright room.`,
                uses: [her, clothes[index % clothes.length]],
              })),
            }),
          ],
        };
      }
      return {
        toolCalls: [
          toolCall("reply_to_customer", {
            text: "Send me a photo of you and photos of the clothes, and I will.",
            finished: true,
          }),
        ],
      };
    }

    // A text that came with photos: say they arrived. Nothing is read from a picture.
    if (last?.role === "user" && last.pictures && offered.has("reply_to_customer")) {
      return { toolCalls: [toolCall("reply_to_customer", { text: "Got them.", finished: true })] };
    }

    // The three patterns below are the direct-booking walk-through. Each needs something
    // the phone-call messages do not have, so those still fall through to the patterns
    // after them: no phone number in her text, and a word-for-word cue.

    // "Hi, I'm Maya": save her name, then greet her (next turn).
    const named = /\bI(?:'m| am) ([A-Z][a-z]+)\b/.exec(text);
    if (offered.has("update_card") && named?.[1] && !phone) {
      return { toolCalls: [toolCall("update_card", { field: "name", value: named[1] })] };
    }

    // "... a haircut this Saturday?": look in connected calendars for that one day.
    if (
      offered.has("find_open_times") &&
      !phone &&
      /\bhaircut\b/i.test(text) &&
      /\bsaturday\b/i.test(text)
    ) {
      const saturday = comingSaturday(nowIn(known), timezoneIn(known));
      return {
        toolCalls: [
          toolCall("find_open_times", {
            service: "haircut",
            from: saturday.from.toISOString(),
            to: saturday.to.toISOString(),
          }),
        ],
      };
    }

    // "Luna at 11 with Dana": name the one open time whose place and person she wrote.
    // This only matches words. Code decides for itself whether her words pick that time.
    if (offered.has("book_offer") && !phone) {
      const said = text.toLowerCase();
      const picked = openTimesIn(known).filter((offer) => {
        const place = offer.business.toLowerCase().split(" ")[0] ?? "";
        const person = offer.person.toLowerCase();
        return place !== "" && person !== "" && said.includes(place) && said.includes(person);
      });
      if (picked.length === 1 && picked[0]) {
        return { toolCalls: [toolCall("book_offer", { offer_id: picked[0].offer_id })] };
      }
    }

    // "... find me a nail salon near Hoboken ...": search for places there. Code texts
    // her the numbered list.
    const search = /\bfind me an? ([a-z ]+?) (?:near|in) ([A-Z][A-Za-z ]+?)(?:[?.,!]|$)/.exec(text);
    if (offered.has("find_places") && !phone && search?.[1] && search[2]) {
      return {
        toolCalls: [toolCall("find_places", { what: search[1].trim(), near: search[2].trim() })],
      };
    }

    // "... find me a black coat under $200?": search the catalogue, then show (next turn).
    const product = /\bfind me an? ([a-z ]+?)(?: under \$(\d+))?[?.!]*$/i.exec(text);
    if (offered.has("find_products") && !phone && product?.[1]) {
      return {
        toolCalls: [
          toolCall("find_products", {
            what: product[1].trim(),
            ...(product[2] ? { max_price_dollars: Number(product[2]) } : {}),
          }),
        ],
      };
    }

    // "6": name the place with that number on the list she was shown. This only matches
    // the number. Code decides for itself whether her words pick that place.
    const option = /^\s*#?([1-9]\d?)\s*$/.exec(text);
    if (offered.has("call_place") && option) {
      const picked = placesIn(known).find((place) => place.option === Number(option[1]));
      const ask = userTexts(request).find((said) => /\bfind me\b/i.test(said)) ?? "";
      if (picked) {
        return {
          toolCalls: [
            toolCall("call_place", {
              place_id: picked.place_id,
              service: /mani/i.test(ask) ? "gel manicure" : "an appointment",
              when: /after 5/i.test(ask) ? "Friday, after 5 pm" : "this week",
            }),
          ],
        };
      }
    }

    // "book ... at <name> ... <phone>": add the business, then book (next turn).
    const booking = /\bat ([A-Z][\w' ]+?)(?: this| next| on|[?.,]|$)/.exec(text);
    if (offered.has("add_business") && booking?.[1] && phone) {
      return {
        toolCalls: [
          toolCall("add_business", {
            name: booking[1].trim(),
            kind: /doctor|dr\.|eye exam|physical|gyn/i.test(text) ? "medical" : "salon",
            phone: phone[0],
          }),
        ],
      };
    }

    if (offered.has("reply_to_customer")) {
      return {
        toolCalls: [
          toolCall("reply_to_customer", {
            text: "I can book that. Which place, and what is their phone number?",
            finished: true,
          }),
        ],
      };
    }
    return { toolCalls: [] };
  }
}

const WEEK = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];

/**
 * The coming Saturday on the clock of a timezone, as the instants its day starts and ends.
 * On a Saturday it is the Saturday a week on. The day is taken to be 24 hours long, which
 * is an hour out on the two days a year the clocks change. Good enough for a demo.
 */
export function comingSaturday(now: Date, timezone: string): { from: Date; to: Date } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    hourCycle: "h23",
    weekday: "short",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
  }).formatToParts(now);
  const read = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  const weekday = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(read("weekday"));
  const ahead = (6 - weekday + 7) % 7 || 7;
  // The same wall-clock reading taken as if it were UTC shows how far the zone is from UTC.
  const asIfUtc = Date.UTC(
    Number(read("year")),
    Number(read("month")) - 1,
    Number(read("day")),
    Number(read("hour")),
    Number(read("minute")),
    Number(read("second")),
  );
  const offset = asIfUtc - Math.floor(now.getTime() / 1000) * 1000;
  const midnight =
    Date.UTC(Number(read("year")), Number(read("month")) - 1, Number(read("day")) + ahead) - offset;
  return { from: new Date(midnight), to: new Date(midnight + 86_400_000) };
}

/** The time on the "Now:" line of the note code wrote. */
function nowIn(system: string): Date {
  const stamp = /^Now: (\S+)/m.exec(system)?.[1];
  const now = stamp ? new Date(stamp) : new Date();
  return Number.isNaN(now.getTime()) ? new Date() : now;
}

/** Her timezone from the same line, or New York when it is not given or not a real one. */
function timezoneIn(system: string): string {
  const zone = /\(her timezone: ([^)]+)\)/.exec(system)?.[1] ?? "";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return zone;
  } catch {
    return "America/New_York";
  }
}

/** The open times the note code wrote says she was shown and can still pick from. */
function openTimesIn(system: string): { offer_id: string; business: string; person: string }[] {
  const marker = "What you know, as JSON:";
  const at = system.indexOf(marker);
  if (at < 0) {
    return [];
  }
  const shown = safeParse(system.slice(at + marker.length)).open_times_she_was_shown;
  if (!Array.isArray(shown)) {
    return [];
  }
  return shown.flatMap((entry: unknown) => {
    if (typeof entry !== "object" || entry === null) {
      return [];
    }
    const { offer_id, business, person } = entry as Record<string, unknown>;
    return typeof offer_id === "string" &&
      typeof business === "string" &&
      typeof person === "string"
      ? [{ offer_id, business, person }]
      : [];
  });
}

/** The places the note code wrote says she was shown and can still pick from. */
function placesIn(system: string): { place_id: string; option: number }[] {
  const marker = "What you know, as JSON:";
  const at = system.indexOf(marker);
  if (at < 0) {
    return [];
  }
  const shown = safeParse(system.slice(at + marker.length)).places_she_was_shown;
  if (!Array.isArray(shown)) {
    return [];
  }
  return shown.flatMap((entry: unknown) => {
    if (typeof entry !== "object" || entry === null) {
      return [];
    }
    const { place_id, option } = entry as Record<string, unknown>;
    return typeof place_id === "string" && typeof option === "number" ? [{ place_id, option }] : [];
  });
}

/** Everything she has said in this thread, newest first. */
function userTexts(request: ModelRequest): string[] {
  return request.messages
    .flatMap((message) => (message.role === "user" ? [withoutSentLine(message.content)] : []))
    .reverse();
}

function safeParse(text: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function findLastCalls(request: ModelRequest): ToolCall[] {
  for (let i = request.messages.length - 1; i >= 0; i -= 1) {
    const message = request.messages[i];
    if (message?.role === "assistant_tool_calls") {
      return message.calls;
    }
  }
  return [];
}

function lastUserText(request: ModelRequest): string {
  for (let i = request.messages.length - 1; i >= 0; i -= 1) {
    const message = request.messages[i];
    if (message?.role === "user") {
      return withoutSentLine(message.content);
    }
  }
  return "";
}
