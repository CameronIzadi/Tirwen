// The limits on texting her unasked, and on watches. Every one is a setting (see
// src/config.ts), and code checks them: the model is never asked whether to interrupt her.

/** Her clock when a customer's own timezone cannot be read. The column's default as well. */
export const DEFAULT_TIMEZONE = "America/New_York";

export interface TimerSettings {
  /** How long before an appointment its reminder is due. */
  reminderLeadMinutes: number;
  /** The hour, on her clock, from which no timer is raised. */
  quietStartHour: number;
  /** The hour, on her clock, from which timers are raised again. */
  quietEndHour: number;
  /** The most timers raised for one customer in any 24 hours. */
  unaskedPerDay: number;
  /** The most live watches one customer may have. */
  watchMaxLive: number;
  /** The least time between two polls of one watch. */
  watchPollMinutes: number;
  /** How far ahead a watch's stretch of time may end when it is made. */
  watchMaxDays: number;
}

export const DEFAULT_TIMER_SETTINGS: TimerSettings = {
  reminderLeadMinutes: 24 * 60,
  quietStartHour: 21,
  quietEndHour: 8,
  unaskedPerDay: 3,
  watchMaxLive: 3,
  watchPollMinutes: 15,
  watchMaxDays: 14,
};

/** Limits that are not settings. Each is a judgment written down in docs/timers.md. */
export const TIMER_LIMITS = {
  /** After a watch reports, it is left alone this long. */
  watchRestAfterReportMinutes: 120,
  /** The most new times one text from a watch shows. */
  watchTimesPerText: 3,
  /** The most watches polled in one housekeeping pass, oldest first. */
  watchPollsPerPass: 20,
  /** The most timers raised in one housekeeping pass, oldest first. */
  timersRaisedPerPass: 50,
  /** The most rows one planning query takes in one pass. The rest wait for the next. */
  plannedPerPass: 200,
  /** The most customers with a timer waiting that one pass looks at, longest waiting first. */
  customersPerPass: 5000,
  /**
   * Nothing is raised this close to the start of her quiet hours. A raised timer is sent
   * by a run that the queue starts a moment later, and that moment must not carry the
   * text past the hour.
   */
  quietMarginMinutes: 10,
} as const;

/** The settings as the rest of the code uses them, read from the checked configuration. */
export function timerSettingsFrom(config: {
  APPOINTMENT_REMINDER_HOURS: number;
  QUIET_HOURS_START: number;
  QUIET_HOURS_END: number;
  UNASKED_TEXTS_PER_DAY: number;
  WATCH_MAX_LIVE: number;
  WATCH_POLL_MINUTES: number;
  WATCH_MAX_DAYS: number;
}): TimerSettings {
  return {
    reminderLeadMinutes: config.APPOINTMENT_REMINDER_HOURS * 60,
    quietStartHour: config.QUIET_HOURS_START,
    quietEndHour: config.QUIET_HOURS_END,
    unaskedPerDay: config.UNASKED_TEXTS_PER_DAY,
    watchMaxLive: config.WATCH_MAX_LIVE,
    watchPollMinutes: config.WATCH_POLL_MINUTES,
    watchMaxDays: config.WATCH_MAX_DAYS,
  };
}

/** The hour of the day, 0 to 23, that a clock in this timezone shows at an instant. */
export function localHour(at: Date, timezone: string): number {
  const read = (zone: string): number => {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hourCycle: "h23",
      hour: "numeric",
    }).formatToParts(at);
    return Number(parts.find((part) => part.type === "hour")?.value);
  };
  try {
    const hour = read(timezone);
    if (Number.isInteger(hour) && hour >= 0 && hour <= 23) {
      return hour;
    }
  } catch {
    // A timezone that cannot be read. The default below is used instead.
  }
  return read(DEFAULT_TIMEZONE);
}

/**
 * Whether it is quiet hours on her clock: from the start hour up to, and not including, the
 * end hour. The stretch usually runs over midnight (21 to 8). A start equal to the end
 * means there are no quiet hours.
 */
export function isQuiet(at: Date, timezone: string, settings: TimerSettings): boolean {
  const { quietStartHour: start, quietEndHour: end } = settings;
  if (start === end) {
    return false;
  }
  const hour = localHour(at, timezone);
  return start < end ? hour >= start && hour < end : hour >= start || hour < end;
}

/**
 * Whether a timer must wait: it is quiet hours on her clock, or will be within the margin.
 * This is what the housekeeping pass asks before it raises a timer or polls a watch.
 */
export function mustWait(at: Date, timezone: string, settings: TimerSettings): boolean {
  const soon = new Date(at.getTime() + TIMER_LIMITS.quietMarginMinutes * 60_000);
  return isQuiet(at, timezone, settings) || isQuiet(soon, timezone, settings);
}
