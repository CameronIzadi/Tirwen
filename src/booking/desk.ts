import { DefiniteFailure } from "../channels/types.js";
import type { connectedBusinesses } from "../db/schema.js";
import { safeErrorText } from "../secrets/redact.js";
import type { Vault } from "../secrets/vault.js";
import { cleanLabel, cleanRef } from "./clean.js";
import type {
  BookingAdapter,
  BookingAdapters,
  BookingConnection,
  BookingRequest,
  OfferedService,
  OpenSlot,
  OpenTimesQuery,
} from "./types.js";

export type ConnectedBusinessRow = typeof connectedBusinesses.$inferSelect;

const NAME_MAX = 60;
export const MOST_RETURNED = 50;
const MOST_REF = 500;
// The widest whole number the database's integer columns hold.
const MOST_CENTS = 2_147_483_647;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isMoney(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MOST_CENTS;
}

/**
 * Whether a value from a platform's answer holds one of the secrets that went into the
 * request. A platform's error is scrubbed of them. A platform's answer is refused instead:
 * a name with a credential in it would be stored, shown to her and given to the model.
 */
function holdsSecret(value: unknown, secrets: readonly string[]): boolean {
  if (typeof value === "string") {
    // However short the secret is. A short one will also throw out an honest name that
    // happens to hold it, and that is the price of never storing a credential.
    return secrets.some((secret) => secret.length > 0 && value.includes(secret));
  }
  if (isRecord(value)) {
    return Object.values(value).some((inner) => holdsSecret(inner, secrets));
  }
  return false;
}

function isInstant(value: unknown): value is Date {
  return value instanceof Date && !Number.isNaN(value.getTime());
}

/**
 * The one place that talks to booking adapters. It opens a business's credentials at the
 * moment of a request, and it treats everything an adapter returns as outside content:
 * names are cleaned, and anything malformed is dropped before the rest of the code sees it.
 */
export class BookingDesk {
  private readonly readTimeoutMs: number;

  constructor(
    private readonly deps: { adapters: BookingAdapters; vault: Vault; readTimeoutMs?: number },
  ) {
    this.readTimeoutMs = deps.readTimeoutMs ?? 10_000;
  }

  /** The opened credentials, so a caller can strip them from an error before it is stored. */
  secretsFor(business: ConnectedBusinessRow): string[] {
    if (business.sealedCredentials === null) {
      return [];
    }
    try {
      return [this.deps.vault.open(business.sealedCredentials)];
    } catch {
      // Credentials that cannot be opened were not sent anywhere, so there is nothing to strip.
      return [];
    }
  }

  /**
   * Whether a booking could be sent for this business at all: it is connected, its platform
   * is wired in and its credentials open. Asked before a booking is sent, so that "we could
   * not even ask" is never mistaken for the business saying no.
   */
  canBook(business: ConnectedBusinessRow): boolean {
    if (!this.deps.adapters[business.platform] || business.disconnectedAt !== null) {
      return false;
    }
    try {
      this.connectionFor(business);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * What to look for in a platform's answer: each secret as it is, and as the cleaner
   * would leave it, so that a credential is recognised in a name after cleaning as well
   * as before.
   */
  private secretsToLookFor(business: ConnectedBusinessRow): string[] {
    return this.secretsFor(business).flatMap((secret) => {
      const cleaned = cleanLabel(secret, secret.length);
      return cleaned !== "" && cleaned !== secret ? [secret, cleaned] : [secret];
    });
  }

  async services(business: ConnectedBusinessRow): Promise<OfferedService[]> {
    const found = await this.read(business, (adapter, connection) =>
      adapter.listServices(connection),
    );
    const secrets = this.secretsToLookFor(business);
    const services: OfferedService[] = [];
    for (const raw of Array.isArray(found) ? found : []) {
      if (services.length >= MOST_RETURNED) {
        break;
      }
      if (!isRecord(raw) || holdsSecret(raw, secrets)) {
        continue;
      }
      const serviceId = cleanRef(raw.serviceId);
      const name = cleanLabel(raw.name, NAME_MAX);
      const { durationMinutes, priceCents } = raw;
      if (
        serviceId === undefined ||
        name === "" ||
        typeof durationMinutes !== "number" ||
        !Number.isInteger(durationMinutes) ||
        durationMinutes <= 0 ||
        !(priceCents === null || isMoney(priceCents))
      ) {
        continue;
      }
      // Checked again as it will be stored: closing up two spaces can make a credential
      // appear that the raw answer did not hold.
      const service = { serviceId, name, durationMinutes, priceCents };
      if (holdsSecret(service, secrets)) {
        continue;
      }
      services.push(service);
    }
    return services;
  }

  async openTimes(business: ConnectedBusinessRow, query: OpenTimesQuery): Promise<OpenSlot[]> {
    const found = await this.read(business, (adapter, connection) =>
      adapter.openTimes(connection, query),
    );
    const secrets = this.secretsToLookFor(business);
    const slots: OpenSlot[] = [];
    for (const raw of Array.isArray(found) ? found : []) {
      if (slots.length >= MOST_RETURNED) {
        break;
      }
      if (!isRecord(raw) || holdsSecret(raw, secrets)) {
        continue;
      }
      const serviceId = cleanRef(raw.serviceId);
      const staffId = cleanRef(raw.staffId);
      const serviceName = cleanLabel(raw.serviceName, NAME_MAX);
      const staffName = cleanLabel(raw.staffName, NAME_MAX);
      const { startsAt, endsAt, priceCents, terms } = raw;
      if (
        serviceId === undefined ||
        staffId === undefined ||
        serviceName === "" ||
        staffName === "" ||
        // She was shown one service, and asked for one person if she named one. A slot
        // for anything else is not an answer to the question that was asked.
        serviceId !== query.serviceId ||
        (query.staffId !== undefined && staffId !== query.staffId) ||
        !isInstant(startsAt) ||
        !isInstant(endsAt) ||
        endsAt.getTime() <= startsAt.getTime() ||
        startsAt.getTime() < query.from.getTime() ||
        startsAt.getTime() >= query.to.getTime() ||
        !(priceCents === null || isMoney(priceCents)) ||
        !isRecord(terms) ||
        !isMoney(terms.depositCents) ||
        !isMoney(terms.cancellationFeeCents)
      ) {
        continue;
      }
      // Checked again as it will be stored, for the same reason as a service.
      if (holdsSecret({ serviceId, serviceName, staffId, staffName }, secrets)) {
        continue;
      }
      slots.push({
        serviceId,
        serviceName,
        staffId,
        staffName,
        startsAt: new Date(startsAt),
        endsAt: new Date(endsAt),
        priceCents,
        terms: {
          depositCents: terms.depositCents,
          cancellationFeeCents: terms.cancellationFeeCents,
        },
      });
    }
    return slots;
  }

  /**
   * Sends one booking. It adds no time limit of its own: the outbox has one, and decides
   * what an error means. A DefiniteFailure from here means nothing was sent.
   */
  async book(
    business: ConnectedBusinessRow,
    request: BookingRequest,
    idempotencyKey: string,
  ): Promise<{ providerRef: string }> {
    const adapter = this.deps.adapters[business.platform];
    if (!adapter) {
      throw new DefiniteFailure("no booking platform is wired in for this business");
    }
    if (business.disconnectedAt !== null) {
      throw new DefiniteFailure("this business is no longer connected");
    }
    let connection: BookingConnection;
    try {
      connection = this.connectionFor(business);
    } catch {
      throw new DefiniteFailure("the credentials for this business could not be opened");
    }
    const result = await adapter.book(connection, request, idempotencyKey);
    // A platform's booking reference can be longer than its ids for services and people.
    const providerRef = cleanRef(result?.providerRef, MOST_REF);
    // A reference with the business's credentials in it is not kept either. The platform
    // may well have booked, so this too is an unknown outcome and not a refusal.
    if (providerRef === undefined || holdsSecret(providerRef, this.secretsToLookFor(business))) {
      // The platform answered, but not with a booking we can point at. Whether it booked
      // is not known, so this is an ordinary error: the outcome is unknown, she is told to
      // check, and nothing is tried again. It is never reported to her as booked.
      throw new Error("the booking platform's answer held no usable booking reference");
    }
    return { providerRef };
  }

  /**
   * Sends one cancellation, for a booking named by the platform's own reference. Like
   * `book` it adds no time limit of its own, and a DefiniteFailure from here means nothing
   * was sent. A platform's answer to a cancellation holds nothing that is kept.
   */
  async cancel(
    business: ConnectedBusinessRow,
    providerRef: string,
    idempotencyKey: string,
  ): Promise<void> {
    const adapter = this.deps.adapters[business.platform];
    if (!adapter) {
      throw new DefiniteFailure("no booking platform is wired in for this business");
    }
    if (business.disconnectedAt !== null) {
      throw new DefiniteFailure("this business is no longer connected");
    }
    let connection: BookingConnection;
    try {
      connection = this.connectionFor(business);
    } catch {
      throw new DefiniteFailure("the credentials for this business could not be opened");
    }
    await adapter.cancel(connection, providerRef, idempotencyKey);
  }

  private connectionFor(business: ConnectedBusinessRow): BookingConnection {
    return {
      connectedBusinessId: business.id,
      platform: business.platform,
      externalRef: business.externalRef,
      credentials:
        business.sealedCredentials === null
          ? null
          : this.deps.vault.open(business.sealedCredentials),
    };
  }

  /** One read from a platform, with a time limit, and with any error made safe to keep. */
  private async read<T>(
    business: ConnectedBusinessRow,
    ask: (adapter: BookingAdapter, connection: BookingConnection) => Promise<T>,
  ): Promise<T> {
    const adapter = this.deps.adapters[business.platform];
    if (!adapter) {
      throw new Error("no booking platform is wired in for this business");
    }
    if (business.disconnectedAt !== null) {
      throw new Error("this business is no longer connected");
    }
    let secrets: string[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const connection = this.connectionFor(business);
      secrets = connection.credentials === null ? [] : [connection.credentials];
      const gaveUp = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error("the booking platform did not answer in time")),
          this.readTimeoutMs,
        );
      });
      return await Promise.race([ask(adapter, connection), gaveUp]);
    } catch (error) {
      // A platform's error can echo what it was sent, the credentials included.
      throw new Error(safeErrorText(error, secrets));
    } finally {
      clearTimeout(timer);
    }
  }
}
