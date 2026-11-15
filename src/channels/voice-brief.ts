import type { CallBrief } from "./types.js";

/**
 * The first words of every call. Fixed text: the model never writes or changes it.
 * Bump the version whenever the wording changes, so each call records which line it used.
 *
 * This is an instruction to the voice agent. Whether the line is really spoken first can
 * only be checked against a real voice provider, which is not connected yet.
 */
export const OPENING_LINE =
  "Hi, this is Tirwen, an AI assistant. I'm calling to book an appointment for a client.";
export const OPENING_LINE_VERSION = "2026-11-13.1";

/** Fixed rules given to the voice agent on every call. */
export const CALL_RULES: readonly string[] = [
  "Say the opening line first, word for word.",
  "If asked whether you are a person or an AI, say you are an AI assistant.",
  "Give out only the facts listed for this call. If asked for anything else, say you will check with the client.",
  "Never give a card number or agree to a charge. If a card or deposit is needed to hold the slot, say the client will follow up, and end the call.",
  "Do not agree to anything beyond the goal of this call.",
  "Before ending, repeat back the date, time, person and price you were given.",
  "In your report of the call, never repeat the client's date of birth or insurance details.",
];

export interface CallBriefInput {
  callId: string;
  business: { name: string; phone: string };
  customerName: string | undefined;
  callbackNumber: string | undefined;
  service: string;
  when: string;
  notes: string | undefined;
  /** Present only when she has approved sharing them with this office. */
  healthDetails: { dateOfBirth?: string | undefined; insurance?: string | undefined } | undefined;
}

/** Builds the brief for one booking call. Code decides which facts go in. */
export function buildCallBrief(input: CallBriefInput): CallBrief {
  const facts: { label: string; value: string }[] = [
    { label: "Service", value: input.service },
    { label: "Preferred time", value: input.when },
  ];
  if (input.customerName) {
    facts.push({ label: "Client's name", value: input.customerName });
  }
  if (input.callbackNumber) {
    facts.push({ label: "Client's phone number", value: input.callbackNumber });
  }
  if (input.notes) {
    facts.push({ label: "Notes", value: input.notes });
  }
  if (input.healthDetails?.dateOfBirth) {
    facts.push({ label: "Client's date of birth", value: input.healthDetails.dateOfBirth });
  }
  if (input.healthDetails?.insurance) {
    facts.push({ label: "Client's insurance", value: input.healthDetails.insurance });
  }
  return {
    callId: input.callId,
    toNumber: input.business.phone,
    businessName: input.business.name,
    openingLine: OPENING_LINE,
    openingLineVersion: OPENING_LINE_VERSION,
    goal: `Book ${input.service} at ${input.business.name}. Preferred time: ${input.when}.`,
    facts,
    rules: [...CALL_RULES],
  };
}
