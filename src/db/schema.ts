// Database tables. Keep this file free of local imports: drizzle-kit loads it by itself.
//
// Every table that holds a customer's data has a customer_id column. Row security on that
// column, grants and CHECK constraints are added in a hand-written migration
// (drizzle/*_row_security.sql), not here.

import {
  type AnyPgColumn,
  bigint,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

const id = () => uuid("id").primaryKey().defaultRandom();
const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();
const ts = (name: string) => timestamp(name, { withTimezone: true });

export type Trust = "customer" | "third_party" | "system";
export type Channel = "imessage" | "sms";
export type BusinessKind = "salon" | "medical" | "retail" | "other";
export type ActionKind =
  | "message.send"
  | "call.place"
  | "payment.make"
  | "booking.make"
  | "booking.cancel"
  | "signin.link"
  | "contact.share"
  | "picture.make";
export type ActionStatus =
  | "awaiting_approval"
  | "approved"
  | "sending"
  | "sent"
  | "unknown"
  | "failed"
  | "cancelled";
export type EventStatus = "received" | "processing" | "done" | "failed" | "dropped";
export type BasisRef = { type: "message" | "action" | "event" | "call"; id: string };

/** One person who texts Tirwen. */
export const customers = pgTable("customers", {
  id: id(),
  timezone: text("timezone").notNull().default("America/New_York"),
  /**
   * When she switched off the use of her conversations to improve Tirwen. Null means it
   * is on. While it is set, no run_steps rows are written for her runs.
   */
  improvementOffAt: ts("improvement_off_at"),
  createdAt: createdAt(),
});

/** A verified phone number or email address that identifies a customer. */
export const customerIdentities = pgTable(
  "customer_identities",
  {
    id: id(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id),
    kind: text("kind").$type<"phone" | "email">().notNull(),
    value: text("value").notNull(),
    verifiedAt: ts("verified_at"),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("customer_identities_kind_value").on(t.kind, t.value)],
);

/** What she has told Tirwen about herself. Only her own words change it. */
export const customerCards = pgTable("customer_cards", {
  customerId: uuid("customer_id")
    .primaryKey()
    .references(() => customers.id),
  data: jsonb("data").$type<Record<string, unknown>>().notNull().default({}),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

/** Date of birth, insurance and payment details. Encrypted, and kept out of conversations. */
export const sensitiveDetails = pgTable(
  "sensitive_details",
  {
    id: id(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id),
    kind: text("kind").$type<"date_of_birth" | "insurance" | "payment">().notNull(),
    ciphertext: text("ciphertext").notNull(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("sensitive_details_customer_kind").on(t.customerId, t.kind)],
);

/** Her people: salons, stylists, doctors' offices and shops. */
export const businesses = pgTable(
  "businesses",
  {
    id: id(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id),
    name: text("name").notNull(),
    kind: text("kind").$type<BusinessKind>().notNull().default("other"),
    phone: text("phone"),
    notes: text("notes"),
    /**
     * Set by code only when the business's name was found in her own messages.
     * Tirwen contacts no business without it.
     */
    namedByCustomerAt: ts("named_by_customer_at"),
    /** Set on the approval page when she allows her health details to go to this office. */
    healthSharingApprovedAt: ts("health_sharing_approved_at"),
    createdAt: createdAt(),
  },
  (t) => [index("businesses_customer").on(t.customerId)],
);

/** Something she does again and again, such as a manicure or an eye exam. */
export const upkeepItems = pgTable(
  "upkeep_items",
  {
    id: id(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id),
    businessId: uuid("business_id").references(() => businesses.id),
    label: text("label").notNull(),
    cadenceDays: integer("cadence_days").notNull(),
    lastDoneAt: ts("last_done_at"),
    nextDueAt: ts("next_due_at"),
    createdAt: createdAt(),
  },
  (t) => [index("upkeep_items_customer_due").on(t.customerId, t.nextDueAt)],
);

/** The thread between Tirwen and the customer, one per channel she uses. */
export const conversations = pgTable(
  "conversations",
  {
    id: id(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id),
    channel: text("channel").$type<Channel>().notNull(),
    /**
     * The texting provider's own id for this chat, as her latest text carried it. The
     * line's contact card is shared into a chat by this id. Null until a text brings one.
     */
    providerChatId: text("provider_chat_id"),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("conversations_customer_channel").on(t.customerId, t.channel)],
);

/**
 * Every message, kept as stored: nothing is edited or deleted later. Card numbers and
 * approval links are removed from an incoming text before it is stored (see redact.ts).
 */
export const messages = pgTable(
  "messages",
  {
    id: id(),
    /** The order messages were stored in. Two messages can share a timestamp, never a seq. */
    seq: bigint("seq", { mode: "number" }).generatedAlwaysAsIdentity(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id),
    direction: text("direction").$type<"in" | "out">().notNull(),
    senderKind: text("sender_kind").$type<"customer" | "tirwen">().notNull(),
    /** For outgoing messages this is the text with secrets left as placeholders. */
    body: text("body").notNull(),
    /**
     * The pictures that came with or went out with this message, by the id of their row in
     * `pictures`, and a count of the attachments that came with it and were not kept.
     * Never an address and never bytes (docs/pictures.md).
     */
    media: jsonb("media")
      .$type<({ picture: string } | { notKept: number })[]>()
      .notNull()
      .default([]),
    externalId: text("external_id"),
    createdAt: createdAt(),
  },
  (t) => [
    index("messages_conversation_seq").on(t.conversationId, t.seq),
    uniqueIndex("messages_customer_external").on(t.customerId, t.externalId),
  ],
);

/** Every inbound event, stored once. The dedupe key stops a repeat from running twice. */
export const events = pgTable(
  "events",
  {
    id: id(),
    customerId: uuid("customer_id").references(() => customers.id),
    type: text("type").notNull(),
    source: text("source").notNull(),
    dedupeKey: text("dedupe_key").notNull(),
    trust: text("trust").$type<Trust>().notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
    status: text("status").$type<EventStatus>().notNull().default("received"),
    /** How many times a run has been started for this event. */
    attempts: integer("attempts").notNull().default(0),
    /** When the latest run claimed it. A claim that goes stale can be taken over. */
    claimedAt: ts("claimed_at"),
    error: text("error"),
    receivedAt: ts("received_at").notNull().defaultNow(),
    /**
     * The order events were stored in, given by the database and never by code. Two
     * events can share a time of arrival, and the clock can be set back. This cannot tie
     * and only grows, so it is what "her oldest unfinished event" is read from.
     */
    arrival: bigint("arrival", { mode: "number" }).notNull().generatedAlwaysAsIdentity(),
    processedAt: ts("processed_at"),
  },
  (t) => [
    uniqueIndex("events_dedupe_key").on(t.dedupeKey),
    index("events_customer_arrival").on(t.customerId, t.arrival),
  ],
);

export interface TokenCounts {
  inputTokens: number;
  outputTokens: number;
  /**
   * Input tokens the provider read from its prompt cache, and input tokens it wrote there.
   * Both are parts of inputTokens. Left out on runs from before 2026-11-16, and when the
   * model's answers did not say.
   */
  cachedInputTokens?: number;
  cacheWriteTokens?: number;
}

export interface RunUsage extends Partial<TokenCounts> {
  /** Left out on runs from before 2026-11-15, which had one model each. */
  byModel?: Record<string, TokenCounts>;
}

/** One short model run for one event. */
export const runs = pgTable(
  "runs",
  {
    id: id(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id),
    eventId: uuid("event_id")
      .notNull()
      .references(() => events.id),
    model: text("model").notNull(),
    trust: text("trust").$type<Trust>().notNull(),
    steps: integer("steps").notNull().default(0),
    outcome: text("outcome"),
    /** Token totals for the run, and under `byModel` the same counts for each model that answered. */
    usage: jsonb("usage").$type<RunUsage>(),
    startedAt: ts("started_at").notNull().defaultNow(),
    finishedAt: ts("finished_at"),
  },
  (t) => [index("runs_customer").on(t.customerId)],
);

/**
 * "model_set_aside" is an answer from the first model that asked for a tool that acts.
 * None of it was carried out or sent: the step was asked again of the acting model. It
 * has a kind of its own so that nothing reading "model" steps takes its tool calls for
 * ones that ran.
 */
export type RunStepKind = "context" | "model" | "model_set_aside" | "tool_result";

/**
 * How a run got to its reply: what the model was given, each answer it gave and what code
 * handed back for each tool call, in order. Only what the model saw and said: sealed
 * values and approval links never reach the model, so they are never here. Rows are added
 * and never changed. None is written while she has the use of her conversations off.
 */
export const runSteps = pgTable(
  "run_steps",
  {
    id: id(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id),
    runId: uuid("run_id")
      .notNull()
      .references(() => runs.id),
    /** The step's place within its run, from 1. */
    step: integer("step").notNull(),
    kind: text("kind").$type<RunStepKind>().notNull(),
    /** The tool a result belongs to. Null for the context and for the model's answers. */
    toolName: text("tool_name"),
    content: jsonb("content").$type<Record<string, unknown>>().notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("run_steps_run_step").on(t.runId, t.step),
    index("run_steps_customer").on(t.customerId),
  ],
);

/** What businesses, emails and web pages say. Kept apart from her card until she confirms it. */
export const observations = pgTable(
  "observations",
  {
    id: id(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id),
    /** Which kind of run wrote it. Anything but "customer" is someone else's claim. */
    source: text("source").$type<Trust>().notNull(),
    content: text("content").notNull(),
    confirmedAt: ts("confirmed_at"),
    createdAt: createdAt(),
  },
  (t) => [index("observations_customer").on(t.customerId)],
);

/**
 * Standing permission. Narrow by design: one business, one kind of action, a cap and an end
 * date. Policy reads these. Nothing creates one yet: that belongs on the approval page.
 */
export const agreements = pgTable(
  "agreements",
  {
    id: id(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id),
    businessId: uuid("business_id")
      .notNull()
      .references(() => businesses.id),
    actionKind: text("action_kind").$type<ActionKind>().notNull(),
    capCents: integer("cap_cents").notNull(),
    expiresAt: ts("expires_at").notNull(),
    revokedAt: ts("revoked_at"),
    createdAt: createdAt(),
  },
  (t) => [index("agreements_customer").on(t.customerId)],
);

/** Open items. Each one records what it rests on, so a change underneath can cancel it. */
export const tasks = pgTable(
  "tasks",
  {
    id: id(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id),
    title: text("title").notNull(),
    status: text("status").$type<"open" | "done" | "cancelled">().notNull().default("open"),
    /** Which kind of run wrote it. Anything but "customer" is not her request. */
    source: text("source").$type<Trust>().notNull(),
    dueAt: ts("due_at"),
    basis: jsonb("basis").$type<BasisRef[]>().notNull().default([]),
    createdAt: createdAt(),
  },
  (t) => [index("tasks_customer_status").on(t.customerId, t.status)],
);

/** The action record. Every outgoing action is written here, with one key, before it is sent. */
export const actions = pgTable(
  "actions",
  {
    id: id(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id),
    runId: uuid("run_id").references(() => runs.id),
    kind: text("kind").$type<ActionKind>().notNull(),
    /** The business a call or payment is for. Null for a text to the customer. */
    businessId: uuid("business_id").references(() => businesses.id),
    idempotencyKey: text("idempotency_key").notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
    status: text("status").$type<ActionStatus>().notNull(),
    /** Why policy allowed it, or why it had to wait for her. */
    policyReason: text("policy_reason").notNull(),
    providerRef: text("provider_ref"),
    error: text("error"),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    sentAt: ts("sent_at"),
    /**
     * Set when a provider took a text and later reported that it did not reach her. The
     * action still went out, once, and its status stays "sent": this is a later fact about
     * it, kept beside the record and not written over it. Only the owner role sets it on
     * an action that exists: the run role's right to update does not name this column.
     */
    undeliveredAt: ts("undelivered_at"),
  },
  (t) => [
    uniqueIndex("actions_idempotency_key").on(t.idempotencyKey),
    index("actions_customer_status").on(t.customerId, t.status),
    index("actions_business").on(t.businessId, t.createdAt),
  ],
);

/** One approval releases one stored action. Only a hash of the link's token is kept. */
export const approvals = pgTable(
  "approvals",
  {
    id: id(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id),
    actionId: uuid("action_id")
      .notNull()
      .references(() => actions.id),
    tokenHash: text("token_hash").notNull(),
    /** A hash of the action as it stood when the link was made. A changed action cannot be released. */
    actionDigest: text("action_digest").notNull(),
    summary: jsonb("summary")
      .$type<{ title: string; lines: string[]; amountCents?: number }>()
      .notNull(),
    expiresAt: ts("expires_at").notNull(),
    usedAt: ts("used_at"),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("approvals_token_hash").on(t.tokenHash),
    index("approvals_action").on(t.actionId),
  ],
);

/** One booking call. The row is written before the call is placed, so its result can always be matched. */
export const calls = pgTable(
  "calls",
  {
    id: id(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id),
    actionId: uuid("action_id")
      .notNull()
      .references(() => actions.id),
    businessId: uuid("business_id")
      .notNull()
      .references(() => businesses.id),
    providerCallId: text("provider_call_id"),
    openingLineVersion: text("opening_line_version").notNull(),
    /**
     * The sealed details that were given out in this call. Kept so they can be removed from
     * the call's report even if she has changed them in the meantime.
     */
    sharedSealed: jsonb("shared_sealed").$type<string[]>().notNull().default([]),
    status: text("status")
      .$type<"queued" | "in_progress" | "ended" | "failed">()
      .notNull()
      .default("queued"),
    outcome: jsonb("outcome").$type<Record<string, unknown>>(),
    createdAt: createdAt(),
    endedAt: ts("ended_at"),
  },
  (t) => [
    uniqueIndex("calls_action").on(t.actionId),
    index("calls_business_status").on(t.businessId, t.status),
  ],
);

export type AppointmentStatus =
  | "requested"
  | "booked"
  | "failed"
  | "unknown"
  | "cancelled"
  | "cancel_unknown";

/**
 * The directory of businesses that approved Tirwen on their booking platform. Not customer
 * data: it has no customer_id and is the same for everyone. Runs read it and never write it.
 */
export const connectedBusinesses = pgTable(
  "connected_businesses",
  {
    id: id(),
    /** Which adapter serves it, such as "fake" or "square". */
    platform: text("platform").notNull(),
    /** The business's id on that platform. */
    externalRef: text("external_ref").notNull(),
    /** Our own name for it, cleaned when written. */
    name: text("name").notNull(),
    /** One short name she may use for it, such as "Luna" for "Luna Salon". */
    alsoCalled: text("also_called"),
    kind: text("kind").$type<BusinessKind>().notNull().default("salon"),
    timezone: text("timezone").notNull().default("America/New_York"),
    /** Platform credentials, sealed by the vault. Null when the platform needs none. */
    sealedCredentials: text("sealed_credentials"),
    /**
     * The business's own phone number, in the form +12015550199, when it gave one. A place
     * that a search finds is this business only when the two numbers are the same.
     */
    phone: text("phone"),
    disconnectedAt: ts("disconnected_at"),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("connected_businesses_platform_ref").on(t.platform, t.externalRef)],
);

/**
 * One open time that code found and showed her. A booking is made only from one of these,
 * so what she saw and what is booked cannot differ.
 */
export const offers = pgTable(
  "offers",
  {
    id: id(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id),
    connectedBusinessId: uuid("connected_business_id")
      .notNull()
      .references(() => connectedBusinesses.id),
    /** The options text that showed it. */
    textActionId: uuid("text_action_id")
      .notNull()
      .references(() => actions.id),
    optionNumber: integer("option_number").notNull(),
    businessName: text("business_name").notNull(),
    businessAlsoCalled: text("business_also_called"),
    serviceId: text("service_id").notNull(),
    serviceName: text("service_name").notNull(),
    staffId: text("staff_id").notNull(),
    staffName: text("staff_name").notNull(),
    startsAt: ts("starts_at").notNull(),
    endsAt: ts("ends_at").notNull(),
    /** The business's timezone, as used to write the line. */
    timezone: text("timezone").notNull(),
    priceCents: integer("price_cents"),
    depositCents: integer("deposit_cents").notNull().default(0),
    cancellationFeeCents: integer("cancellation_fee_cents").notNull().default(0),
    /** The numbered line that showed it, exactly as sent. */
    line: text("line").notNull(),
    expiresAt: ts("expires_at").notNull(),
    /** Set by code when the options text is recorded as sent. */
    shownAt: ts("shown_at"),
    /** Where the options text sits in the stored order of messages. */
    shownSeq: bigint("shown_seq", { mode: "number" }),
    retiredAt: ts("retired_at"),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("offers_text_option").on(t.textActionId, t.optionNumber),
    index("offers_customer_retired").on(t.customerId, t.retiredAt),
  ],
);

/** One direct booking. The row is written before the request goes out, so its result can always be matched. */
export const appointments = pgTable(
  "appointments",
  {
    id: id(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id),
    actionId: uuid("action_id")
      .notNull()
      .references(() => actions.id),
    offerId: uuid("offer_id")
      .notNull()
      .references(() => offers.id),
    connectedBusinessId: uuid("connected_business_id")
      .notNull()
      .references(() => connectedBusinesses.id),
    businessName: text("business_name").notNull(),
    serviceId: text("service_id").notNull(),
    serviceName: text("service_name").notNull(),
    staffId: text("staff_id").notNull(),
    staffName: text("staff_name").notNull(),
    startsAt: ts("starts_at").notNull(),
    endsAt: ts("ends_at").notNull(),
    timezone: text("timezone").notNull(),
    priceCents: integer("price_cents"),
    cancellationFeeCents: integer("cancellation_fee_cents").notNull().default(0),
    status: text("status").$type<AppointmentStatus>().notNull().default("requested"),
    providerRef: text("provider_ref"),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("appointments_action").on(t.actionId),
    index("appointments_customer_starts").on(t.customerId, t.startsAt),
  ],
);

export type OwnEntryStatus = "pending" | "confirmed" | "replaced" | "removed";

/**
 * Something she booked herself and told Tirwen about. What it says never changes once it is
 * written: a correction is a new row that names the one it replaces. It counts as on her
 * list only from the moment the text that read it back to her is recorded as sent.
 */
export const ownEntries = pgTable(
  "own_entries",
  {
    id: id(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id),
    title: text("title").notNull(),
    place: text("place"),
    startsAt: ts("starts_at").notNull(),
    /** Her own timezone when the entry was written, so every text about it reads the same clock. */
    timezone: text("timezone").notNull(),
    /** A phone call this entry records. The time is then the business's report, not a fact. */
    callId: uuid("call_id").references(() => calls.id),
    /** The entry this one corrects. */
    replacesId: uuid("replaces_id").references((): AnyPgColumn => ownEntries.id),
    status: text("status").$type<OwnEntryStatus>().notNull().default("pending"),
    /** Where the text that read it back sits in the stored order of messages. */
    readBackSeq: bigint("read_back_seq", { mode: "number" }),
    confirmedAt: ts("confirmed_at"),
    /** When it was replaced or removed. */
    endedAt: ts("ended_at"),
    createdAt: createdAt(),
  },
  (t) => [index("own_entries_customer_starts").on(t.customerId, t.startsAt)],
);

export type TimerKind = "appointment_reminder" | "upkeep_due" | "watch_found" | "watch_ended";

/**
 * A stretch of time at one connected business that she asked to be told about if a time
 * opens in it. Code polls it and compares each answer with the last one. A run makes one
 * and may end it. Only the owner role, in the housekeeping pass, writes what a poll found.
 */
export const watches = pgTable(
  "watches",
  {
    id: id(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id),
    connectedBusinessId: uuid("connected_business_id")
      .notNull()
      .references(() => connectedBusinesses.id),
    /** The directory's name for it, cleaned, as used in any text about this watch. */
    businessName: text("business_name").notNull(),
    /** The platform's own ids for the services watched, resolved when the watch was made. */
    serviceIds: jsonb("service_ids").$type<string[]>().notNull(),
    windowFrom: ts("window_from").notNull(),
    /** The end of the stretch of time, and so the end of the watch. */
    windowTo: ts("window_to").notNull(),
    /** The message of hers that asked for it. */
    createdByEventId: uuid("created_by_event_id").references(() => events.id),
    /** The open times the last poll saw, as "service|person|start" keys. */
    snapshot: jsonb("snapshot").$type<string[]>().notNull().default([]),
    /** Counts polls. A poll claims the watch by moving this on, so two workers never both poll. */
    pollCount: integer("poll_count").notNull().default(0),
    nextPollAt: ts("next_poll_at").notNull(),
    lastPolledAt: ts("last_polled_at"),
    lastFoundAt: ts("last_found_at"),
    endedAt: ts("ended_at"),
    endReason: text("end_reason").$type<"expired" | "stopped" | "booked" | "disconnected">(),
    createdAt: createdAt(),
  },
  (t) => [
    index("watches_customer_ended").on(t.customerId, t.endedAt),
    index("watches_next_poll").on(t.nextPollAt),
  ],
);

/**
 * Something to tell one customer at or after a time. Written only by the owner role in the
 * housekeeping pass, and handed to the router once as a timer.fired event whose id is this
 * row's id. See docs/timers.md.
 */
export const timers = pgTable(
  "timers",
  {
    id: id(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id),
    kind: text("kind").$type<TimerKind>().notNull(),
    dueAt: ts("due_at").notNull(),
    /** Unique for the thing the timer is about, so that planning it twice writes one row. */
    dedupeKey: text("dedupe_key").notNull(),
    appointmentId: uuid("appointment_id").references(() => appointments.id),
    /**
     * Emptied when the item is deleted. The timer row stays: the count of what she was
     * sent in a day is made from these rows.
     */
    upkeepItemId: uuid("upkeep_item_id").references(() => upkeepItems.id, { onDelete: "set null" }),
    watchId: uuid("watch_id").references(() => watches.id),
    /**
     * The instant the timer was made for: the appointment's start or the item's due time
     * as it stood then. If the row underneath has moved since, the timer says nothing.
     */
    subjectAt: ts("subject_at"),
    /** Facts code fixed when it wrote the timer, such as the keys of the times a poll found. */
    data: jsonb("data").$type<Record<string, unknown>>().notNull().default({}),
    /** Set when the event has been handed to the router. */
    raisedAt: ts("raised_at"),
    /** How it ended: "sent", or why nothing was sent. Written by the run that handled it. */
    outcome: text("outcome"),
    handledAt: ts("handled_at"),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("timers_dedupe_key").on(t.dedupeKey),
    index("timers_due").on(t.raisedAt, t.dueAt),
    index("timers_customer_raised").on(t.customerId, t.raisedAt),
    index("timers_appointment").on(t.appointmentId),
  ],
);

/**
 * One business that a search found and code showed her. A call to a business she did not
 * name is made only from one of these, to the number stored here, so what she saw and what
 * is called cannot differ. Every word in it came from a provider and was cleaned first.
 */
export const places = pgTable(
  "places",
  {
    id: id(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id),
    /** The text that showed it. */
    textActionId: uuid("text_action_id")
      .notNull()
      .references(() => actions.id),
    optionNumber: integer("option_number").notNull(),
    /** Which provider found it, such as "fake" or "google". */
    provider: text("provider").notNull(),
    /** The provider's own id for the place. */
    providerRef: text("provider_ref").notNull(),
    /** Set when the directory holds a connected business with this place's phone number. */
    connectedBusinessId: uuid("connected_business_id").references(() => connectedBusinesses.id),
    name: text("name").notNull(),
    address: text("address").notNull(),
    /** In the form +12015550199. Null when the listing held no usable number. */
    phone: text("phone"),
    /** The numbered line that showed it, exactly as sent. */
    line: text("line").notNull(),
    expiresAt: ts("expires_at").notNull(),
    /** Set by code when the list's text is recorded as sent. */
    shownAt: ts("shown_at"),
    /** Where that text sits in the stored order of messages. */
    shownSeq: bigint("shown_seq", { mode: "number" }),
    /** Set when she has picked it, or when a newer list replaced it. */
    retiredAt: ts("retired_at"),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("places_text_option").on(t.textActionId, t.optionNumber),
    index("places_customer_retired").on(t.customerId, t.retiredAt),
  ],
);

/**
 * A sign-up on the website: the name she gave and a hash of the short code her first text
 * carries. No customer exists yet, so there is no customer id here. Never read or written
 * by a run. Kept for a day.
 */
export const signups = pgTable(
  "signups",
  {
    id: id(),
    /** A hash of the code. The code itself is shown once, on the page, and never stored. */
    codeHash: text("code_hash").notNull(),
    /** Cleaned and cut to length when it was taken. */
    name: text("name").notNull(),
    /** A hash of the network address that signed up, for the limit. Null when it is not known. */
    addressHash: text("address_hash"),
    expiresAt: ts("expires_at").notNull(),
    usedAt: ts("used_at"),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("signups_code_hash").on(t.codeHash),
    index("signups_created").on(t.createdAt),
  ],
);

/** One texted sign-in link. Only a hash of its token is kept. Never read or written by a run. */
export const signinLinks = pgTable(
  "signin_links",
  {
    id: id(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id),
    tokenHash: text("token_hash").notNull(),
    expiresAt: ts("expires_at").notNull(),
    usedAt: ts("used_at"),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("signin_links_token_hash").on(t.tokenHash),
    index("signin_links_customer_created").on(t.customerId, t.createdAt),
  ],
);

/** One signed-in browser. Only a hash of the cookie's value is kept. Never read or written by a run. */
export const webSessions = pgTable(
  "web_sessions",
  {
    id: id(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id),
    secretHash: text("secret_hash").notNull(),
    expiresAt: ts("expires_at").notNull(),
    lastUsedAt: ts("last_used_at").notNull(),
    endedAt: ts("ended_at"),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("web_sessions_secret_hash").on(t.secretHash),
    index("web_sessions_customer").on(t.customerId),
  ],
);

export type TurnedAwayStatus = "sending" | "sent" | "failed" | "unknown";

/**
 * A number that texted without having signed up. It is nobody's: no customer exists, and
 * none of its words are kept. What is kept is the number, when it was last answered and a
 * count, so that it is answered at most once a day. Never read or written by a run.
 * Swept thirty days after the last answer.
 */
export const turnedAway = pgTable(
  "turned_away",
  {
    phone: text("phone").primaryKey(),
    /** When the fixed answer was last written down to be sent. */
    lastAnsweredAt: ts("last_answered_at").notNull(),
    /** The key of that answer, recorded before it was sent. */
    answerKey: text("answer_key").notNull(),
    /** What became of that answer. "sending" that never changes is an unknown outcome. */
    answerStatus: text("answer_status").$type<TurnedAwayStatus>().notNull(),
    /** How many texts have come from this number without a sign-up. */
    texts: integer("texts").notNull().default(1),
    lastTextAt: ts("last_text_at").notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("turned_away_last_answered").on(t.lastAnsweredAt)],
);

/**
 * A product a search found for her, as cleaned by the product desk. Stored before anything
 * is shown: a text can show her a product only by naming its row here, and the picture
 * that goes with it is the address stored on that row (docs/pictures.md).
 */
export const products = pgTable(
  "products",
  {
    id: id(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id),
    /** Which provider found it, such as "fake". */
    provider: text("provider").notNull(),
    /** The provider's own id for the product. */
    providerRef: text("provider_ref").notNull(),
    name: text("name").notNull(),
    shop: text("shop").notNull(),
    priceCents: integer("price_cents").notNull(),
    /** Sizes or shades, each a short cleaned label. */
    options: jsonb("options").$type<string[]>().notNull().default([]),
    /** The product's page: https, on a host the provider's adapter names. Null when it had none that passed. */
    pageUrl: text("page_url"),
    /** The product's picture, under the same rule. Null when it had none that passed. */
    pictureUrl: text("picture_url"),
    expiresAt: ts("expires_at").notNull(),
    /** Set by code, once, when a text that shows it is recorded as sent. */
    shownAt: ts("shown_at"),
    createdAt: createdAt(),
  },
  (t) => [index("products_customer_created").on(t.customerId, t.createdAt)],
);

export type PictureMakeStatus = "planned" | "asking" | "made" | "failed" | "unknown";

/**
 * One picture asked of the image maker. Written, as "planned", in the step that records
 * the request, and marked "asking" before the maker is asked. A row that reached "asking"
 * is never asked for again, whatever became of it.
 */
export const pictureMakes = pgTable(
  "picture_makes",
  {
    id: id(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id),
    /** The picture.make action this is one part of. */
    actionId: uuid("action_id")
      .notNull()
      .references(() => actions.id),
    /** Its place in the request, from 1. Pictures are sent to her in this order. */
    position: integer("position").notNull(),
    /** The model's short name for it, such as a day of the week. Cleaned by code. */
    label: text("label").notNull(),
    /** The model's description of the picture. The maker is given it inside fixed wording. */
    description: text("description").notNull(),
    /** The ids of her own pictures that are handed to the maker with it. */
    uses: jsonb("uses").$type<string[]>().notNull(),
    status: text("status").$type<PictureMakeStatus>().notNull(),
    /** Why it failed, in fixed words. Never the maker's own words. */
    error: text("error"),
    /** What it cost, in millionths of a US dollar. Null until the maker has answered. */
    costMicros: bigint("cost_micros", { mode: "number" }),
    createdAt: createdAt(),
    askedAt: ts("asked_at"),
    settledAt: ts("settled_at"),
  },
  (t) => [
    uniqueIndex("picture_makes_action_position").on(t.actionId, t.position),
    index("picture_makes_customer_created").on(t.customerId, t.createdAt),
  ],
);

export type PictureSource = "hers" | "made";

/**
 * A picture Tirwen keeps for her: one she sent, or one it made for her. This row holds no
 * bytes and no address. The bytes are in the blob store, sealed, under this row's id.
 */
export const pictures = pgTable(
  "pictures",
  {
    /** Also the name of the blob. For a picture she sent, the intake chose it on arrival. */
    id: id(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id),
    source: text("source").$type<PictureSource>().notNull(),
    /** For one Tirwen made: the row in picture_makes that made it. */
    makeId: uuid("make_id").references(() => pictureMakes.id),
    mediaType: text("media_type").notNull(),
    bytes: integer("bytes").notNull(),
    width: integer("width").notNull(),
    height: integer("height").notNull(),
    /**
     * The texting provider's own names for copies it holds of this picture, such as an
     * attachment id, so that they can be removed when the picture is.
     */
    providerRefs: jsonb("provider_refs").$type<string[]>().notNull().default([]),
    /** When the bytes are due to be deleted. */
    expiresAt: ts("expires_at").notNull(),
    /** Set once, when the bytes were deleted: at her word, or because the time ran out. */
    deletedAt: ts("deleted_at"),
    createdAt: createdAt(),
  },
  (t) => [
    index("pictures_customer_created").on(t.customerId, t.createdAt),
    uniqueIndex("pictures_make").on(t.makeId),
  ],
);
