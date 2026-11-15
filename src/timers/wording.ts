// Every word of a text that a timer sends is built here, by code, from stored values. None
// of it is model output. No relative words such as "tomorrow": a timer can be raised late,
// after quiet hours or a crash, and the text must still be true when she reads it.

import { whenText } from "../booking/wording.js";

/** What a reminder says about one appointment. The names were cleaned when they were stored. */
export interface ReminderWords {
  serviceName: string;
  staffName: string;
  businessName: string;
  startsAt: Date | string;
  /** The business's own timezone. A time at a salon is read on the salon's clock. */
  timezone: string;
}

/** The reminder she gets before an appointment. */
export function reminderText(a: ReminderWords): string {
  return `Reminder: ${a.serviceName} with ${a.staffName} at ${a.businessName}, ${whenText(a.startsAt, a.timezone)}.`;
}

/** The nudge she gets when something she does regularly is due. The label is cleaned by the caller. */
export function upkeepText(label: string): string {
  return `It is about time for your next ${label}. Want me to look for a time? Tell me when suits you.`;
}
