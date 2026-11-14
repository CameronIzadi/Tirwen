// A walk through the whole loop on one machine, with nothing connected:
// an in-memory database, stand-in texting and voice providers, and the scripted demo model.
//
// Usage: npm run demo

import { createMetis } from "../src/app.js";
import { loadConfig } from "../src/config.js";

const config = loadConfig({ METIS_ENV: "development" } as NodeJS.ProcessEnv);
const metis = createMetis(config);
await metis.migrate();
if (!metis.fakes) {
  throw new Error("the demo expects the stand-in providers");
}
const { messaging, voice } = metis.fakes;

const HER_NUMBER = "+15550100111";
let shown = 0;

function showNewTexts(): void {
  for (const entry of messaging.sent.slice(shown)) {
    console.log(`  Metis -> her:  ${entry.message.body}`);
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

console.log("\n1. She texts Metis for the first time. That text creates her account.\n");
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

console.log("\nNothing left this machine: the texting and voice providers here are stand-ins.\n");
await metis.close();
