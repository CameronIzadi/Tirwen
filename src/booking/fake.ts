import { randomUUID } from "node:crypto";
import type { FakeMode } from "../channels/fake.js";
import { DefiniteFailure } from "../channels/types.js";
import type {
  BookingAdapter,
  BookingConnection,
  BookingRequest,
  OfferedService,
  OpenSlot,
  OpenTimesQuery,
  SlotTerms,
} from "./types.js";

export interface FakeSlot {
  serviceId: string;
  staffId: string;
  staffName: string;
  startsAt: Date;
  /** Left out, the slot lasts as long as its service does. */
  endsAt?: Date;
  /** Left out, the slot costs what its service does. */
  priceCents?: number | null;
  terms?: Partial<SlotTerms>;
}

interface HeldSlot extends FakeSlot {
  /** The booking that holds this slot. Undefined while it is free. */
  takenBy: string | undefined;
}

interface FakeBusiness {
  services: OfferedService[];
  slots: HeldSlot[];
}

const DEMO_ZONE = "America/New_York";

/** The calendar date an instant falls on in New York. */
function newYorkDate(instant: Date): { year: number; month: number; day: number } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: DEMO_ZONE,
    year: "numeric",
    month: "numeric",
    day: "numeric",
  }).formatToParts(instant);
  const read = (type: string) => Number(parts.find((part) => part.type === type)?.value);
  return { year: read("year"), month: read("month"), day: read("day") };
}

/** How far New York's clock is from UTC at an instant, in milliseconds. */
function newYorkOffset(instant: Date): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: DEMO_ZONE,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
  }).formatToParts(instant);
  const read = (type: string) => Number(parts.find((part) => part.type === type)?.value);
  const shown = Date.UTC(
    read("year"),
    read("month") - 1,
    read("day"),
    read("hour"),
    read("minute"),
    read("second"),
  );
  return shown - Math.floor(instant.getTime() / 1000) * 1000;
}

/** The instant at which New York's clocks show this time on this date. */
function newYorkInstant(
  date: { year: number; month: number; day: number },
  hour: number,
  minute: number,
): Date {
  const asIfUtc = Date.UTC(date.year, date.month - 1, date.day, hour, minute);
  // The offset is looked up twice, because the first guess can sit on the other side of
  // a clock change from the time that is wanted.
  const first = asIfUtc - newYorkOffset(new Date(asIfUtc));
  return new Date(asIfUtc - newYorkOffset(new Date(first)));
}

/**
 * Stands in for a booking platform in tests and local development. A few made-up
 * businesses with services, people and open times, held in memory. Books nothing anywhere.
 */
export class FakeBooking implements BookingAdapter {
  readonly platform = "fake";
  readonly idempotent = false;
  /** How `book` answers. */
  mode: FakeMode = "ok";
  /** How `listServices` and `openTimes` answer. "hang" never answers at all. */
  readMode: "ok" | "fail" | "hang" = "ok";
  readonly bookings: {
    connection: BookingConnection;
    request: BookingRequest;
    idempotencyKey: string;
    providerRef: string;
  }[] = [];
  /** Every attempt to book, including ones that then timed out or were refused. */
  attempts = 0;
  /** Every booking request received, including ones that were then refused. */
  readonly requests: BookingRequest[] = [];
  /** Runs while the "platform" is still handling the request, before it answers. For tests. */
  whileBooking: ((request: BookingRequest) => Promise<void>) | undefined;
  /** How `cancel` answers. */
  cancelMode: FakeMode = "ok";
  /** Every attempt to cancel, including ones that then timed out or were refused. */
  cancelAttempts = 0;
  /** The cancellations that went through. */
  readonly cancellations: {
    connection: BookingConnection;
    providerRef: string;
    idempotencyKey: string;
  }[] = [];
  /** Runs while the "platform" is still handling a cancellation, before it answers. For tests. */
  whileCancelling: ((providerRef: string) => Promise<void>) | undefined;

  private readonly businesses = new Map<string, FakeBusiness>();

  addBusiness(externalRef: string, business: { services: OfferedService[]; slots: FakeSlot[] }) {
    this.businesses.set(externalRef, {
      services: business.services.map((service) => ({ ...service })),
      slots: business.slots.map((slot) => ({ ...slot, takenBy: undefined })),
    });
  }

  /** Takes a slot away, as when someone else books it between the offer and the booking. */
  removeSlot(externalRef: string, startsAt: Date, staffId: string): boolean {
    const business = this.businesses.get(externalRef);
    if (!business) {
      return false;
    }
    const at = business.slots.findIndex(
      (slot) => slot.staffId === staffId && slot.startsAt.getTime() === startsAt.getTime(),
    );
    if (at < 0) {
      return false;
    }
    business.slots.splice(at, 1);
    return true;
  }

  /** Opens a time, as when someone cancels or the business adds hours. */
  addSlot(externalRef: string, slot: FakeSlot): boolean {
    const business = this.businesses.get(externalRef);
    if (!business) {
      return false;
    }
    business.slots.push({ ...slot, takenBy: undefined });
    return true;
  }

  /**
   * Two made-up salons for the demo and the tests. `saturday` is any instant on the wanted
   * day in New York, and the times are New York clock times on that day.
   */
  seedDemoSalons(saturday: Date): void {
    const day = newYorkDate(saturday);
    this.addBusiness("luna-salon", {
      services: [{ serviceId: "haircut", name: "Haircut", durationMinutes: 45, priceCents: 6500 }],
      slots: [
        {
          serviceId: "haircut",
          staffId: "dana",
          staffName: "Dana",
          startsAt: newYorkInstant(day, 11, 0),
        },
        {
          serviceId: "haircut",
          staffId: "priya",
          staffName: "Priya",
          startsAt: newYorkInstant(day, 14, 30),
        },
      ],
    });
    this.addBusiness("studio-nine", {
      services: [{ serviceId: "haircut", name: "Haircut", durationMinutes: 45, priceCents: 7000 }],
      slots: [
        {
          serviceId: "haircut",
          staffId: "jo",
          staffName: "Jo",
          startsAt: newYorkInstant(day, 13, 0),
        },
      ],
    });
  }

  private async read(connection: BookingConnection): Promise<FakeBusiness> {
    if (this.readMode === "hang") {
      await new Promise<never>(() => {});
    }
    if (this.readMode === "fail") {
      throw new Error("the platform could not be reached");
    }
    const business = this.businesses.get(connection.externalRef);
    if (!business) {
      throw new Error("the platform does not know that business");
    }
    return business;
  }

  async listServices(connection: BookingConnection): Promise<OfferedService[]> {
    const business = await this.read(connection);
    return business.services.map((service) => ({ ...service }));
  }

  async openTimes(connection: BookingConnection, query: OpenTimesQuery): Promise<OpenSlot[]> {
    const business = await this.read(connection);
    const service = business.services.find((candidate) => candidate.serviceId === query.serviceId);
    if (!service) {
      return [];
    }
    return business.slots
      .filter(
        (slot) =>
          slot.takenBy === undefined &&
          slot.serviceId === query.serviceId &&
          slot.startsAt.getTime() >= query.from.getTime() &&
          slot.startsAt.getTime() < query.to.getTime() &&
          (query.staffId === undefined || slot.staffId === query.staffId),
      )
      .map((slot) => ({
        serviceId: slot.serviceId,
        serviceName: service.name,
        staffId: slot.staffId,
        staffName: slot.staffName,
        startsAt: new Date(slot.startsAt),
        endsAt: slot.endsAt
          ? new Date(slot.endsAt)
          : new Date(slot.startsAt.getTime() + service.durationMinutes * 60_000),
        priceCents: slot.priceCents === undefined ? service.priceCents : slot.priceCents,
        terms: {
          depositCents: slot.terms?.depositCents ?? 0,
          cancellationFeeCents: slot.terms?.cancellationFeeCents ?? 0,
        },
      }));
  }

  async book(
    connection: BookingConnection,
    request: BookingRequest,
    idempotencyKey: string,
  ): Promise<{ providerRef: string }> {
    this.attempts += 1;
    this.requests.push(request);
    if (this.whileBooking) {
      await this.whileBooking(request);
    }
    if (this.mode === "refuse") {
      throw new DefiniteFailure("the platform refused the booking");
    }
    if (this.mode === "unknown") {
      throw new Error("the request timed out");
    }
    const slot = this.businesses
      .get(connection.externalRef)
      ?.slots.find(
        (candidate) =>
          candidate.takenBy === undefined &&
          candidate.serviceId === request.serviceId &&
          candidate.staffId === request.staffId &&
          candidate.startsAt.getTime() === request.startsAt.getTime(),
      );
    if (!slot) {
      throw new DefiniteFailure("that time is no longer open");
    }
    const providerRef = `appt_${randomUUID()}`;
    slot.takenBy = providerRef;
    this.bookings.push({ connection, request, idempotencyKey, providerRef });
    return { providerRef };
  }

  async cancel(
    connection: BookingConnection,
    providerRef: string,
    idempotencyKey: string,
  ): Promise<void> {
    this.cancelAttempts += 1;
    if (this.whileCancelling) {
      await this.whileCancelling(providerRef);
    }
    if (this.cancelMode === "refuse") {
      throw new DefiniteFailure("the platform refused the cancellation");
    }
    if (this.cancelMode === "unknown") {
      throw new Error("the request timed out");
    }
    const slot = this.businesses
      .get(connection.externalRef)
      ?.slots.find((candidate) => candidate.takenBy === providerRef);
    if (!slot) {
      throw new DefiniteFailure("the platform has no such booking");
    }
    slot.takenBy = undefined;
    this.cancellations.push({ connection, providerRef, idempotencyKey });
  }
}
