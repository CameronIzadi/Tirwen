// A walk through the whole loop on one machine, with nothing connected: an in-memory
// database, stand-in texting, voice and booking providers, and the scripted demo model.
// Part one books straight into a salon's calendar, with no call. Part two is the fallback:
// a phone call to a business she names. Part three moves the clock to the day before the
// appointment and lets housekeeping raise its reminder.
// Part four finds places for her, and phones the one she picks from the list.
// Part five finds her things to buy and texts her the list with its pictures.
// Part six takes four photos from her and makes her a week of outfits, with the stand-in
// image maker: no picture is asked of anyone outside this machine.
//
// Usage: npm run demo

import { randomUUID } from "node:crypto";
import sharp from "sharp";
import { comingSaturday } from "../src/agent/models/demo.js";
import { createTirwen } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import type { Clock } from "../src/core/clock.js";
import { checkPicture } from "../src/pictures/check.js";
import { DEFAULT_TIMEZONE, mustWait, timerSettingsFrom } from "../src/timers/settings.js";

const config = loadConfig({
  TIRWEN_ENV: "development",
  // The demo's customer is made by her first text, with no website in front of it.
  SIGNUP_REQUIRED: "off",
} as NodeJS.ProcessEnv);
// The real time, plus an offset that part three moves. Until then it is the real clock.
let clockOffsetMs = 0;
const clock: Clock = { now: () => new Date(Date.now() + clockOffsetMs) };
// The making of pictures is held until the demo lets it run, so that the texts print in
// the order a real maker's minutes would give them.
const tirwen = createTirwen(config, { clock, pictureWorkMode: "manual" });
await tirwen.migrate();
if (
  !tirwen.fakes ||
  !tirwen.fakeBooking ||
  !tirwen.fakePlaces ||
  !tirwen.fakeCatalogue ||
  !tirwen.fakeImageMaker ||
  !tirwen.blobs
) {
  throw new Error("the demo expects the stand-in providers");
}
const imageMaker = tirwen.fakeImageMaker;
// Read through a function: the count changes while the background work runs.
const picturesAsked = () => imageMaker.attempts;
const blobs = tirwen.blobs;
const { messaging, voice } = tirwen.fakes;
const calendar = tirwen.fakeBooking;

const HER_NUMBER = "+15550100111";
let shown = 0;

function showNewTexts(): void {
  for (const entry of messaging.sent.slice(shown)) {
    const [first, ...rest] = entry.message.body.split("\n");
    console.log(`  Tirwen -> her:  ${first}`);
    for (const line of rest) {
      console.log(`                 ${line}`);
    }
    for (const picture of entry.message.media ?? []) {
      // A product's picture goes by its stored address. A made picture goes as bytes.
      console.log(
        "url" in picture
          ? `                 [picture: ${picture.url}]`
          : `                 [picture: ${picture.bytes.length} bytes, ${picture.mediaType}]`,
      );
    }
  }
  shown = messaging.sent.length;
}

/**
 * Her text with photos, the way the webhook route hands it on: each photo is checked and
 * re-encoded, put in the store's incoming area, and named on the event by its id.
 */
async function sheSendsPhotos(body: string, colours: [number, number, number][]): Promise<void> {
  console.log(
    `  Her -> Tirwen:  ${body}  [${colours.length} photo${colours.length === 1 ? "" : "s"}]`,
  );
  const pictures = [];
  for (const [r, g, b] of colours) {
    // A small test picture, built here. No file is read and nothing is downloaded.
    const raw = await sharp({
      create: { width: 240, height: 320, channels: 3, background: { r, g, b } },
    })
      .png()
      .toBuffer();
    const checked = await checkPicture(new Uint8Array(raw), {
      maxBytes: config.PICTURE_MAX_BYTES,
    });
    const id = randomUUID();
    await blobs.put("incoming", id, checked.bytes);
    pictures.push({
      id,
      bytes: checked.bytes.length,
      width: checked.width,
      height: checked.height,
    });
  }
  await tirwen.router.ingestExternal({
    type: "message.received",
    source: "demo",
    externalId: `demo-${Date.now()}-${Math.random()}`,
    channel: "imessage",
    from: HER_NUMBER,
    body,
    pictures,
  });
  showNewTexts();
}

async function sheTexts(body: string): Promise<void> {
  console.log(`  Her -> Tirwen:  ${body}`);
  await tirwen.router.ingestExternal({
    type: "message.received",
    source: "demo",
    externalId: `demo-${Date.now()}-${Math.random()}`,
    channel: "imessage",
    from: HER_NUMBER,
    body,
  });
  showNewTexts();
}

// Two made-up salons that have approved Tirwen on their booking platform, with open times
// on the coming Saturday. The stand-in calendar holds them in memory.
await tirwen.directory.connect({
  platform: calendar.platform,
  externalRef: "luna-salon",
  name: "Luna Salon",
  alsoCalled: "Luna",
  // A place that a search finds is this salon only when it has this number.
  phone: "+12015550100",
});
await tirwen.directory.connect({
  platform: calendar.platform,
  externalRef: "studio-nine",
  name: "Studio Nine",
});
calendar.seedDemoSalons(comingSaturday(new Date(), "America/New_York").from);

console.log("\nPART ONE. Booking directly, with no call.");

console.log("\n1. She texts Tirwen for the first time. That text creates her account.\n");
await sheTexts("Hi, I'm Maya");

console.log("\n2. She asks. Code looks in the connected salons' calendars and writes the text.\n");
await sheTexts("Can you get me a haircut this Saturday?");

console.log("\n3. She answers in her own words. Code checks them against the stored time.\n");
await sheTexts("Luna at 11 with Dana");

const booked = calendar.bookings[0];
if (!booked) {
  throw new Error("the demo expected a booking in the stand-in calendar");
}
if (voice.calls.length !== 0) {
  throw new Error("the demo expected no call in part one");
}
console.log("\n   No call was placed. This is what the stand-in calendar received:\n");
console.log(`  Business:      ${booked.connection.externalRef}`);
console.log(`  Service:       ${booked.request.serviceId}`);
console.log(`  Person:        ${booked.request.staffId}`);
console.log(`  Start:         ${booked.request.startsAt.toISOString()}`);
console.log(`  Client:        ${booked.request.client.name}, ${booked.request.client.phone}`);

console.log("\nPART TWO. The fallback: a phone call to a business she names.");

console.log("\n1. She names a business that is not connected, and gives its number.\n");
await sheTexts(
  "Can you get me a gel mani at Halo Nails this week? After 5 works. Their number is +15550100199",
);

const placed = voice.calls[0];
if (!placed) {
  throw new Error("the demo expected a call to be placed");
}
console.log("\n2. Tirwen placed a call. This is what the voice agent was given:\n");
console.log(`  To:            ${placed.brief.businessName} (${placed.brief.toNumber})`);
console.log(`  Opening line:  ${placed.brief.openingLine}`);
console.log(`  Goal:          ${placed.brief.goal}`);
for (const fact of placed.brief.facts) {
  console.log(`  Fact:          ${fact.label}: ${fact.value}`);
}

console.log("\n3. The call ends. The report is outside content, so that run can only tell her.\n");
await tirwen.router.ingestExternal({
  type: "call.ended",
  source: "demo",
  externalId: `ended-${placed.brief.callId}`,
  callId: placed.brief.callId,
  outcome: {
    result: "booked",
    summary: "Booked. Thursday at 5:30 with Kim, gel manicure, $45. No deposit needed.",
  },
});
showNewTexts();

console.log("\nPART THREE. The day before: a reminder that code sends unasked.");

// Nothing sets her timezone yet, so her clock is the default one.
const timerSettings = timerSettingsFrom(config);
const startsAt = booked.request.startsAt;
const leadMs = timerSettings.reminderLeadMinutes * 60_000;
const hours = timerSettings.reminderLeadMinutes / 60;

console.log(
  "\n1. Housekeeping runs, as it does every minute, and writes the timers that are owed.\n",
);
const first = await tirwen.housekeeping();
console.log(`  Timers written: ${first.timers.planned}`);

if (first.timers.planned === 0) {
  console.log(
    `\n   No reminder is due: the appointment starts less than ${hours} hours from now, and she has just been told of it.`,
  );
} else {
  // One minute after the reminder comes due, or the first minute after that in which she
  // may be texted: not in her quiet hours and not in the last minutes before them.
  let at = startsAt.getTime() - leadMs + 60_000;
  while (at < startsAt.getTime() && mustWait(new Date(at), DEFAULT_TIMEZONE, timerSettings)) {
    at += 60_000;
  }
  if (at >= startsAt.getTime()) {
    console.log(
      "\n   No reminder is due: from the time it comes due until the appointment, it is her quiet hours.",
    );
  } else {
    clockOffsetMs = at - Date.now();
    console.log(
      `\n2. The clock is moved to ${clock.now().toISOString()}, the day before the appointment. Housekeeping runs again.`,
    );
    console.log("   No model is asked: code checks the stored booking and sends fixed words.\n");
    const second = await tirwen.housekeeping();
    console.log(`  Timers raised:  ${second.timers.raised}`);
    if (messaging.sent.length === shown) {
      console.log("  No text was sent.");
    }
    showNewTexts();
  }
}

console.log("\nPART FOUR. Finding a place she did not name.");

// Four made-up places in the stand-in place search. One of them is Luna Salon, which is
// connected, so it is listed first as one that needs no call.
tirwen.fakePlaces.seedDemoPlaces();

console.log("\n1. She asks for a kind of place. Code searches, stores what it found and");
console.log("   writes the list.\n");
await sheTexts("Can you find me a nail salon near Hoboken? A gel mani on Friday after 5.");

const listed = messaging.sent.at(-1)?.message.body ?? "";
const choice = /^(\d+)\. Polish Bar Hoboken/m.exec(listed)?.[1];
if (!choice) {
  throw new Error("the demo expected Polish Bar Hoboken on the list of places");
}

console.log("\n2. She picks one by its number. Code checks her words against the stored place.\n");
await sheTexts(choice);

const toPlace = voice.calls[1];
if (!toPlace) {
  throw new Error("the demo expected a call to the place she picked");
}
console.log("\n3. The call goes to the number stored with that place. The model gave no number:\n");
console.log(`  To:            ${toPlace.brief.businessName} (${toPlace.brief.toNumber})`);
console.log(`  Opening line:  ${toPlace.brief.openingLine}`);
console.log(`  Goal:          ${toPlace.brief.goal}`);

console.log("\nPART FIVE. Things to buy, with their pictures.");

console.log("\n1. She asks. Code searches the stand-in catalogue and stores what it found.");
console.log("   The model names products by id. Code writes the text and attaches each");
console.log("   product's stored picture address.\n");
await sheTexts("Can you find me a black coat under $200?");
const shownProducts = messaging.sent.at(-1)?.message.media ?? [];
if (shownProducts.length === 0 || !shownProducts.every((picture) => "url" in picture)) {
  throw new Error("the demo expected a text of products with their picture addresses");
}

console.log("\nPART SIX. Dress me for the week.");

console.log("\n1. She sends photos of three things she owns, and one of herself. Each is");
console.log("   checked, re-encoded and kept sealed. The model is shown them by id.\n");
await sheSendsPhotos("Three things I own", [
  [28, 28, 30],
  [193, 95, 60],
  [240, 235, 220],
]);
await sheSendsPhotos("And this is me", [[150, 120, 100]]);

console.log("\n2. She asks. The model names her photos by id and describes seven outfits.");
console.log("   Code checks her limits, records the request and answers at once.\n");
await sheTexts("Dress me for the week");
if (tirwen.pictureWork.waiting !== 1 || picturesAsked() !== 0) {
  throw new Error("the demo expected one request for pictures, recorded and not yet made");
}

console.log("\n3. In the background, code asks the image maker once for each picture, and");
console.log("   then texts her the ones that were made, in fixed words.\n");
await tirwen.pictureWork.drain();
showNewTexts();
const carried = messaging.sent.at(-1)?.message.media ?? [];
if (carried.length !== 7 || picturesAsked() !== 7) {
  throw new Error("the demo expected one text carrying seven made pictures");
}
console.log(`\n  Pictures asked of the stand-in maker: ${picturesAsked()}`);
console.log(`  Pictures on that one text:            ${carried.length}`);

console.log(
  "\nNothing left this machine: the texting, voice, booking, place-search, catalogue and image-maker providers here are stand-ins.\n",
);
await tirwen.close();
