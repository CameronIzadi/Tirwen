// What the database itself allows on `pictures`, asked of a migrated database: the run
// role adds a row, marks it deleted once, and changes nothing else about it.

import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Database } from "../src/db/client.js";
import { pictures } from "../src/db/schema.js";
import type { Scope } from "../src/db/scope.js";
import { freshDatabase, harness, newPhone, refusal } from "./helpers.js";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

async function customer(): Promise<Scope> {
  const h = harness(database);
  const phone = newPhone();
  await h.text(phone, "hi");
  return h.scopeFor(phone);
}

function row(scope: Scope, id = randomUUID()) {
  return {
    id,
    customerId: scope.customerId,
    source: "hers" as const,
    mediaType: "image/jpeg",
    bytes: 1234,
    width: 64,
    height: 48,
    expiresAt: new Date("2026-11-20T15:00:00Z"),
  };
}

describe("the pictures table", () => {
  it("lets a run add her picture and read it back", async () => {
    const scope = await customer();
    const id = randomUUID();
    await scope.run((tx) => tx.insert(pictures).values(row(scope, id)));
    const [stored] = await scope.run((tx) => tx.select().from(pictures).where(eq(pictures.id, id)));
    expect(stored).toMatchObject({
      source: "hers",
      bytes: 1234,
      providerRefs: [],
      deletedAt: null,
    });
  });

  it("does not let a run change a picture's size, source, form, owner or time to run out", async () => {
    const scope = await customer();
    const id = randomUUID();
    await scope.run((tx) => tx.insert(pictures).values(row(scope, id)));
    const changes = [
      { width: 9999 },
      { height: 9999 },
      { bytes: 1 },
      { source: "made" as const },
      { mediaType: "image/png" },
      { expiresAt: new Date("2030-01-01T00:00:00Z") },
      { createdAt: new Date("2020-01-01T00:00:00Z") },
      { id: randomUUID() },
    ];
    for (const change of changes) {
      expect(
        await refusal(
          scope.run((tx) => tx.update(pictures).set(change).where(eq(pictures.id, id))),
        ),
        JSON.stringify(change),
      ).toContain("permission denied");
    }
    expect(
      await refusal(scope.run((tx) => tx.delete(pictures).where(eq(pictures.id, id)))),
    ).toContain("permission denied");
    const [stored] = await scope.run((tx) => tx.select().from(pictures).where(eq(pictures.id, id)));
    expect(stored).toMatchObject({ width: 64, height: 48, bytes: 1234, source: "hers" });
  });

  it("lets a run note the provider's copies and mark the picture deleted, once", async () => {
    const scope = await customer();
    const id = randomUUID();
    await scope.run((tx) => tx.insert(pictures).values(row(scope, id)));
    await scope.run((tx) =>
      tx
        .update(pictures)
        .set({ providerRefs: ["att-1"] })
        .where(eq(pictures.id, id)),
    );
    const first = new Date("2026-11-14T10:00:00Z");
    await scope.run((tx) =>
      tx.update(pictures).set({ deletedAt: first }).where(eq(pictures.id, id)),
    );
    // Not moved to another time, and not undone.
    expect(
      await refusal(
        scope.run((tx) =>
          tx
            .update(pictures)
            .set({ deletedAt: new Date("2026-11-15T10:00:00Z") })
            .where(eq(pictures.id, id)),
        ),
      ),
    ).toContain("a picture that was deleted stays deleted");
    expect(
      await refusal(
        scope.run((tx) => tx.update(pictures).set({ deletedAt: null }).where(eq(pictures.id, id))),
      ),
    ).toContain("a picture that was deleted stays deleted");
    const [stored] = await scope.run((tx) => tx.select().from(pictures).where(eq(pictures.id, id)));
    expect(stored?.deletedAt).toEqual(first);
    expect(stored?.providerRefs).toEqual(["att-1"]);
  });

  it("refuses a row that is written already deleted, of an unknown source, of another form or of no size", async () => {
    const scope = await customer();
    const bad = [
      { ...row(scope), deletedAt: new Date() },
      { ...row(scope), source: "found" as "hers" },
      { ...row(scope), mediaType: "image/gif" },
      { ...row(scope), bytes: 0 },
      { ...row(scope), width: 0 },
      // A picture she sent names no make, and a made one must.
      { ...row(scope), source: "made" as const },
    ];
    for (const values of bad) {
      expect(await refusal(scope.run((tx) => tx.insert(pictures).values(values)))).not.toBe(
        "nothing was refused",
      );
    }
  });

  it("shows a customer only her own rows, and lets her write none for anyone else", async () => {
    const hers = await customer();
    const other = await customer();
    const id = randomUUID();
    await hers.run((tx) => tx.insert(pictures).values(row(hers, id)));
    expect(await other.run((tx) => tx.select().from(pictures))).toEqual([]);
    expect(await other.run((tx) => tx.select().from(pictures).where(eq(pictures.id, id)))).toEqual(
      [],
    );
    // Marking it deleted from another scope touches nothing.
    await other.run((tx) =>
      tx.update(pictures).set({ deletedAt: new Date() }).where(eq(pictures.id, id)),
    );
    const [stored] = await hers.run((tx) => tx.select().from(pictures).where(eq(pictures.id, id)));
    expect(stored?.deletedAt).toBeNull();
    expect(await refusal(other.run((tx) => tx.insert(pictures).values(row(hers))))).toContain(
      "row-level security",
    );
  });
});
