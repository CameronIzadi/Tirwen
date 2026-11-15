// What the database itself allows on `picture_makes`, asked of a migrated database: a
// row is written as planned, goes to asking and then to its outcome, and never back, and
// what was asked for is fixed once written. This is what makes "never asked for twice"
// hold whatever the code above it does (docs/pictures.md, "Making pictures").

import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { decidePictures } from "../src/agent/policy.js";
import type { Database } from "../src/db/client.js";
import { actions, pictureMakes, pictures } from "../src/db/schema.js";
import type { Scope } from "../src/db/scope.js";
import { systemRun } from "../src/db/scope.js";
import { freshDatabase, type Harness, harness, newPhone, refusal } from "./helpers.js";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

const NOW = new Date("2026-11-13T15:00:00Z");
const PHOTO = "0c7b5a3e-6f1d-4e2a-9b8c-1d2e3f4a5b6c";

async function customer(): Promise<{ h: Harness; scope: Scope }> {
  const h = harness(database);
  const phone = newPhone();
  await h.text(phone, "hi");
  return { h, scope: await h.scopeFor(phone) };
}

/** A recorded request for pictures, with a grant from policy, and nothing started. */
async function request(h: Harness, scope: Scope): Promise<string> {
  const verdict = decidePictures({
    trust: "customer",
    asked: 1,
    perRequestMax: 7,
    perDayMax: 14,
    perMonthMax: 60,
    plannedLastDay: 0,
    plannedLastMonth: 0,
    earlierUnsettled: false,
  });
  if (verdict.decision !== "allow") {
    throw new Error("expected policy to allow this request");
  }
  const { action } = await scope.run((tx) =>
    h.tirwen.outbox.record(tx, {
      customerId: scope.customerId,
      kind: "picture.make",
      idempotencyKey: `test-${randomUUID()}`,
      payload: {
        conversationId: randomUUID(),
        makeIds: [randomUUID()],
        size: "1024x1536",
        quality: "medium",
      },
      status: "approved",
      grant: verdict.grant,
    }),
  );
  return action.id;
}

function row(scope: Scope, actionId: string, position = 1) {
  return {
    id: randomUUID(),
    customerId: scope.customerId,
    actionId,
    position,
    label: "Monday",
    description: "A camel coat over a white shirt.",
    uses: [PHOTO],
    status: "planned" as const,
    createdAt: NOW,
  };
}

/** A planned row of a new request of a new customer. */
async function planned() {
  const { h, scope } = await customer();
  const actionId = await request(h, scope);
  const values = row(scope, actionId);
  await scope.run((tx) => tx.insert(pictureMakes).values(values));
  const set = (change: Partial<typeof pictureMakes.$inferInsert>) =>
    scope.run((tx) => tx.update(pictureMakes).set(change).where(eq(pictureMakes.id, values.id)));
  const read = async () =>
    (
      await scope.run((tx) => tx.select().from(pictureMakes).where(eq(pictureMakes.id, values.id)))
    )[0];
  return { h, scope, actionId, id: values.id, set, read };
}

describe("the picture_makes table", () => {
  it("takes a row only as planned, with nothing of an outcome on it", async () => {
    const { h, scope } = await customer();
    const actionId = await request(h, scope);
    const bad = [
      { ...row(scope, actionId), status: "asking" as const, askedAt: NOW },
      { ...row(scope, actionId), status: "made" as const, askedAt: NOW },
      { ...row(scope, actionId), status: "failed" as const },
      { ...row(scope, actionId), status: "unknown" as const, askedAt: NOW },
      { ...row(scope, actionId), askedAt: NOW },
      { ...row(scope, actionId), settledAt: NOW },
      { ...row(scope, actionId), costMicros: 100 },
      { ...row(scope, actionId), error: "something" },
    ];
    for (const values of bad) {
      expect(
        await refusal(scope.run((tx) => tx.insert(pictureMakes).values(values))),
        JSON.stringify(values),
      ).toContain("a picture is written down as planned");
    }
    expect(
      await refusal(
        scope.run((tx) =>
          tx.insert(pictureMakes).values({ ...row(scope, actionId), status: "done" as "planned" }),
        ),
      ),
    ).not.toBe("nothing was refused");
    expect(
      await refusal(
        scope.run((tx) => tx.insert(pictureMakes).values({ ...row(scope, actionId), position: 0 })),
      ),
    ).not.toBe("nothing was refused");
    await scope.run((tx) => tx.insert(pictureMakes).values(row(scope, actionId)));
    // One row a place in a request.
    expect(
      await refusal(scope.run((tx) => tx.insert(pictureMakes).values(row(scope, actionId)))),
    ).not.toBe("nothing was refused");
    expect(await scope.run((tx) => tx.select().from(pictureMakes))).toHaveLength(1);
  });

  it("lets nothing lead back from asking, so no picture is asked for twice", async () => {
    const make = await planned();
    // Asking needs the time it was asked.
    expect(await refusal(make.set({ status: "asking" }))).not.toBe("nothing was refused");
    await make.set({ status: "asking", askedAt: NOW });
    expect(await refusal(make.set({ status: "planned" }))).toContain(
      "a picture goes from planned to asking to its outcome, and never back",
    );
    expect(await refusal(make.set({ askedAt: new Date("2026-11-14T15:00:00Z") }))).toContain(
      "the time the maker was asked is written once",
    );
    expect(await make.read()).toMatchObject({ status: "asking", askedAt: NOW });
    // The table owner is held to it as well.
    expect(
      await refusal(
        systemRun(database.db, (tx) =>
          tx.update(pictureMakes).set({ status: "planned" }).where(eq(pictureMakes.id, make.id)),
        ),
      ),
    ).toContain("never back");
  });

  it("writes an outcome once and lets it lead nowhere", async () => {
    for (const outcome of ["made", "failed", "unknown"] as const) {
      const make = await planned();
      await make.set({ status: "asking", askedAt: NOW });
      await make.set({ status: outcome, settledAt: NOW, costMicros: 34_000, error: null });
      for (const change of [
        { status: "planned" as const },
        { status: "asking" as const },
        { status: outcome === "made" ? ("failed" as const) : ("made" as const) },
        { costMicros: 1 },
        { error: "rewritten" },
        { settledAt: new Date("2026-11-14T15:00:00Z") },
        { askedAt: new Date("2026-11-14T15:00:00Z") },
      ]) {
        expect(await refusal(make.set(change)), `${outcome} ${JSON.stringify(change)}`).toContain(
          "the outcome of a picture is written once and not rewritten",
        );
      }
      expect(await make.read()).toMatchObject({ status: outcome, costMicros: 34_000 });
    }
  });

  it("lets a planned picture fail without having been asked for, and go nowhere else unasked", async () => {
    const make = await planned();
    for (const status of ["made", "unknown"] as const) {
      expect(await refusal(make.set({ status })), status).not.toBe("nothing was refused");
    }
    await make.set({ status: "failed", error: "never asked", settledAt: NOW });
    expect(await make.read()).toMatchObject({ status: "failed", askedAt: null });
    expect(await refusal(make.set({ status: "asking", askedAt: NOW }))).toContain(
      "the outcome of a picture is written once",
    );
  });

  it("does not let a run change what was asked for, or delete the row", async () => {
    const make = await planned();
    const other = await customer();
    const changes: Partial<typeof pictureMakes.$inferInsert>[] = [
      { description: "Something else entirely." },
      { label: "Tuesday" },
      { uses: [randomUUID()] },
      { position: 2 },
      { actionId: await request(make.h, make.scope) },
      { customerId: other.scope.customerId },
      { createdAt: new Date("2020-01-01T00:00:00Z") },
      { id: randomUUID() },
    ];
    for (const change of changes) {
      expect(await refusal(make.set(change)), JSON.stringify(change)).toContain(
        "permission denied",
      );
    }
    expect(
      await refusal(
        make.scope.run((tx) => tx.delete(pictureMakes).where(eq(pictureMakes.id, make.id))),
      ),
    ).toContain("permission denied");
    expect(await make.read()).toMatchObject({
      label: "Monday",
      description: "A camel coat over a white shirt.",
      uses: [PHOTO],
      position: 1,
      actionId: make.actionId,
    });
  });

  it("shows a customer only her own rows, and ties a row to an action and a picture of hers", async () => {
    const hers = await planned();
    const other = await customer();
    expect(await other.scope.run((tx) => tx.select().from(pictureMakes))).toEqual([]);
    // Marking it from another scope touches nothing.
    await other.scope.run((tx) =>
      tx
        .update(pictureMakes)
        .set({ status: "asking", askedAt: NOW })
        .where(eq(pictureMakes.id, hers.id)),
    );
    expect(await hers.read()).toMatchObject({ status: "planned" });
    // Nor can another customer write a row for her, or hang one of her own on her action.
    expect(
      await refusal(
        other.scope.run((tx) => tx.insert(pictureMakes).values(row(hers.scope, hers.actionId, 2))),
      ),
    ).toContain("row-level security");
    expect(
      await refusal(
        other.scope.run((tx) => tx.insert(pictureMakes).values(row(other.scope, hers.actionId, 2))),
      ),
    ).not.toBe("nothing was refused");
    // A made picture names a make of the same customer.
    expect(
      await refusal(
        other.scope.run((tx) =>
          tx.insert(pictures).values({
            id: randomUUID(),
            customerId: other.scope.customerId,
            source: "made",
            makeId: hers.id,
            mediaType: "image/jpeg",
            bytes: 10,
            width: 4,
            height: 4,
            expiresAt: new Date("2026-11-20T15:00:00Z"),
          }),
        ),
      ),
    ).not.toBe("nothing was refused");
  });

  it("lets a run record only the kinds of action the database knows, picture.make among them", async () => {
    const { h, scope } = await customer();
    const id = await request(h, scope);
    const [stored] = await scope.run((tx) => tx.select().from(actions).where(eq(actions.id, id)));
    expect(stored).toMatchObject({ kind: "picture.make", status: "approved" });
    expect(stored?.policyReason).toContain("her own message asked for these pictures");
  });
});
