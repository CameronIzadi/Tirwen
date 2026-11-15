// A walk through the whole loop on one machine, with nothing connected: an in-memory
// database, stand-in texting, voice and booking providers, and the scripted demo model.
// Part one books straight into a salon's calendar, with no call. Part two is the fallback:
// a phone call to a business she names. Part three moves the clock to the day before the
// appointment and lets housekeeping raise its reminder.
//
// Usage: npm run demo

import { comingSaturday } from "../src/agent/models/demo.js";
import { createMetis } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import type { Clock } from "../src/core/clock.js";
import { DEFAULT_TIMEZONE, mustWait, timerSettingsFrom } from "../src/timers/settings.js";

const config = loadConfig({ METIS_ENV: "development" } as NodeJS.ProcessEnv);
// The real time, plus an offset that part three moves. Until then it is the real clock.
let clockOffsetMs = 0;
const clock: Clock = { now: () => new Date(Date.now() + clockOffsetMs) };
const metis = createMetis(config, { clock });
await metis.migrate();
if (!metis.fakes || !metis.fakeBooking) {
  throw new Error("the demo expects the stand-in providers");
}
const { messaging, voice } = metis.fakes;
const calendar = metis.fakeBooking;

const HER_NUMBER = "+15550100111";
let shown = 0;

function showNewTexts(): void {
  for (const entry of messaging.sent.slice(shown)) {
    const [first, ...rest] = entry.message.body.split("\n");
    console.log(`  Metis -> her:  ${first}`);
    for (const line of rest) {
      console.log(`                 ${line}`);
    }
  }
  shown = messaging.sent.length;
}

async function sheTexts(body: string): Promise<void> {
  console.log(`  Her -> Metis:  ${body}`);
  await metis.router.ingestExternal({
    type: "message.received",
    source: "demo",
    externalId: `demo-${Date.now()}-${Math.random()}`,
    channel: "imessage",
    from: HER_NUMBER,
    body,
  });
  showNewTexts();
}

// Two made-up salons that have approved Metis on their booking platform, with open times
// on the coming Saturday. The stand-in calendar holds them in memory.
await metis.directory.connect({
  platform: calendar.platform,
  externalRef: "luna-salon",
  name: "Luna Salon",
  alsoCalled: "Luna",
});
await metis.directory.connect({
  platform: calendar.platform,
  externalRef: "studio-nine",
  name: "Studio Nine",
});
calendar.seedDemoSalons(comingSaturday(new Date(), "America/New_York").from);

console.log("\nPART ONE. Booking directly, with no call.");

console.log("\n1. She texts Metis for the first time. That text creates her account.\n");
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
console.log("\n2. Metis placed a call. This is what the voice agent was given:\n");
console.log(`  To:            ${placed.brief.businessName} (${placed.brief.toNumber})`);
console.log(`  Opening line:  ${placed.brief.openingLine}`);
console.log(`  Goal:          ${placed.brief.goal}`);
for (const fact of placed.brief.facts) {
  console.log(`  Fact:          ${fact.label}: ${fact.value}`);
}

console.log("\n3. The call ends. The report is outside content, so that run can only tell her.\n");
await metis.router.ingestExternal({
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
const first = await metis.housekeeping();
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
    const second = await metis.housekeeping();
    console.log(`  Timers raised:  ${second.timers.raised}`);
    if (messaging.sent.length === shown) {
      console.log("  No text was sent.");
    }
    showNewTexts();
  }
}

console.log(
  "\nNothing left this machine: the texting, voice and booking providers here are stand-ins.\n",
);
await metis.close();
