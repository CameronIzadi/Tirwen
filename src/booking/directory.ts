import { eq } from "drizzle-orm";
import type { Clock } from "../core/clock.js";
import type { Db } from "../db/client.js";
import { type BusinessKind, connectedBusinesses } from "../db/schema.js";
import { systemRun } from "../db/scope.js";
import type { Vault } from "../secrets/vault.js";
import { cleanLabel, cleanRef } from "./clean.js";

const NAME_MAX = 60;

function isTimezone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
}

/**
 * Connecting a business. The directory of connected businesses is the same for every
 * customer, and no customer's run may write it, so this works as the table owner.
 * Nothing here is reachable from a tool.
 */
export class Directory {
  constructor(private readonly deps: { db: Db; vault: Vault; clock: Clock }) {}

  /**
   * Adds a business that approved Tirwen on its platform, or connects it again. Each call
   * states the whole connection: what is left out goes back to its default. Returns the row id.
   */
  async connect(input: {
    platform: string;
    externalRef: string;
    name: string;
    alsoCalled?: string;
    kind?: BusinessKind;
    timezone?: string;
    credentials?: string;
    /** The business's own phone number, in the form +12015550199. */
    phone?: string;
  }): Promise<string> {
    const platform = cleanRef(input.platform);
    const externalRef = cleanRef(input.externalRef);
    if (platform === undefined || externalRef === undefined) {
      throw new Error("a connected business needs a platform and its id on that platform");
    }
    // The name is shown to her and to the model, so it is held to the same rule as a
    // name that comes out of a platform.
    const name = cleanLabel(input.name, NAME_MAX);
    if (name === "") {
      throw new Error("a connected business needs a name");
    }
    const alsoCalled = cleanLabel(input.alsoCalled, NAME_MAX) || null;
    // A short name is one word, or a shortening made of the name's own words. The reader
    // of her answer holds to the same rule and ignores any other.
    const words = (text: string) =>
      text
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, " ")
        .trim()
        .split(" ");
    if (
      alsoCalled !== null &&
      words(alsoCalled).length > 1 &&
      !words(alsoCalled).every((word) => words(name).includes(word))
    ) {
      throw new Error(
        "a short name must be one word, or made of words from the business's own name",
      );
    }
    const timezone = input.timezone ?? "America/New_York";
    if (!isTimezone(timezone)) {
      throw new Error("a connected business needs a timezone that exists");
    }
    // A place that a search finds is taken to be this business only when the two numbers
    // are the same, so the number is held to one form.
    if (input.phone !== undefined && !/^\+[1-9]\d{6,14}$/.test(input.phone)) {
      throw new Error("a connected business's phone number must be in the form +12015550199");
    }
    const values = {
      name,
      alsoCalled,
      phone: input.phone ?? null,
      kind: input.kind ?? "salon",
      timezone,
      sealedCredentials:
        input.credentials === undefined ? null : this.deps.vault.seal(input.credentials),
      disconnectedAt: null,
    };
    const [row] = await systemRun(this.deps.db, (tx) =>
      tx
        .insert(connectedBusinesses)
        .values({ platform, externalRef, ...values })
        .onConflictDoUpdate({
          target: [connectedBusinesses.platform, connectedBusinesses.externalRef],
          set: values,
        })
        .returning({ id: connectedBusinesses.id }),
    );
    if (!row) {
      throw new Error("the business could not be connected");
    }
    return row.id;
  }

  async disconnect(connectedBusinessId: string): Promise<void> {
    const changed = await systemRun(this.deps.db, (tx) =>
      tx
        .update(connectedBusinesses)
        .set({ disconnectedAt: this.deps.clock.now() })
        .where(eq(connectedBusinesses.id, connectedBusinessId))
        .returning({ id: connectedBusinesses.id }),
    );
    if (changed.length === 0) {
      throw new Error("no connected business has that id");
    }
  }
}
