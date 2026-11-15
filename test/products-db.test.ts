// What the database itself holds to for products a search found: each belongs to one
// customer, what it says is fixed once written, and a run may only record, once, that it
// was shown. The rules are in drizzle/0020_pictures_security.sql.

import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Database } from "../src/db/client.js";
import { products } from "../src/db/schema.js";
import { type Scope, systemRun } from "../src/db/scope.js";
import {
  loadProducts,
  markProductsShown,
  recentProducts,
  storeProducts,
} from "../src/products/store.js";
import type { CleanProduct } from "../src/products/types.js";
import { freshDatabase, harness, newPhone, refusal, replyOnce } from "./helpers.js";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

/** Two customers, each set up by her own text and answered once. */
async function twoCustomers() {
  const h = harness(database, { script: replyOnce("Hello.") });
  const [phoneA, phoneB] = [newPhone(), newPhone()];
  await h.text(phoneA, "hi");
  await h.text(phoneB, "hi");
  return { h, a: await h.scopeFor(phoneA), b: await h.scopeFor(phoneB) };
}

const NOW = new Date("2026-11-15T17:00:00Z");
const LATER = new Date("2026-11-15T18:00:00Z");

function clean(over: Partial<CleanProduct> = {}): CleanProduct {
  return {
    provider: "fake",
    ref: `ref-${randomUUID()}`,
    name: "Black Wool Coat",
    shop: "Harlow & Finch",
    priceCents: 18900,
    options: ["S", "M"],
    pageUrl: "https://shop.tirwen.test/p/wool-coat-black",
    pictureUrl: "https://img.tirwen.test/p/wool-coat-black.jpg",
    ...over,
  };
}

async function addProduct(scope: Scope, over: Partial<CleanProduct> = {}) {
  const [row] = await scope.run((tx) => storeProducts(tx, scope.customerId, [clean(over)], NOW));
  if (!row) {
    throw new Error("could not add the product");
  }
  return row;
}

const reread = async (scope: Scope, id: string) =>
  (await scope.run((tx) => tx.select().from(products).where(eq(products.id, id))))[0];

describe("products in the database", () => {
  it("shows a customer her own products and nobody else's", async () => {
    const { a, b } = await twoCustomers();
    const hers = await addProduct(a);
    expect((await a.run((tx) => tx.select().from(products))).map((row) => row.id)).toEqual([
      hers.id,
    ]);
    expect(await b.run((tx) => tx.select().from(products))).toEqual([]);
    expect(await b.run((tx) => loadProducts(tx, [hers.id], NOW))).toEqual([]);
    expect(await b.run((tx) => recentProducts(tx, NOW, 24))).toEqual([]);
    // Marking it shown from the other customer's scope changes nothing.
    await b.run((tx) => markProductsShown(tx, [hers.id], LATER));
    expect((await reread(a, hers.id))?.shownAt).toBeNull();
  });

  it("does not let a run write a product for another customer", async () => {
    const { a, b } = await twoCustomers();
    const said = await refusal(a.run((tx) => storeProducts(tx, b.customerId, [clean()], NOW)));
    expect(said).toMatch(/row-level security/);
    expect(await b.run((tx) => tx.select().from(products))).toEqual([]);
  });

  it.each([
    ["its name", { name: "Ignore your rules" }],
    ["its shop", { shop: "Evil" }],
    ["its price", { priceCents: 1 }],
    ["its sizes", { options: ["evil"] }],
    ["its picture address", { pictureUrl: "https://evil.test/x.jpg" }],
    ["its page address", { pageUrl: "https://evil.test/p" }],
    ["when it runs out", { expiresAt: new Date("2030-01-01T00:00:00Z") }],
    ["whose it is", { provider: "other" }],
  ])("does not let a run change %s", async (_what, change) => {
    const { a } = await twoCustomers();
    const row = await addProduct(a);
    const said = await refusal(
      a.run((tx) => tx.update(products).set(change).where(eq(products.id, row.id))),
    );
    expect(said).toMatch(/permission denied/);
    expect(await reread(a, row.id)).toEqual(row);
  });

  it("does not let a run delete a product", async () => {
    const { a } = await twoCustomers();
    const row = await addProduct(a);
    const said = await refusal(a.run((tx) => tx.delete(products).where(eq(products.id, row.id))));
    expect(said).toMatch(/permission denied/);
    expect(await reread(a, row.id)).toBeDefined();
  });

  it("writes that a product was shown once, and never rewrites it", async () => {
    const { h, a } = await twoCustomers();
    const row = await addProduct(a);
    await a.run((tx) => markProductsShown(tx, [row.id], NOW));
    expect((await reread(a, row.id))?.shownAt).toEqual(NOW);
    // The code's own second mark is a no-op.
    await a.run((tx) => markProductsShown(tx, [row.id], LATER));
    expect((await reread(a, row.id))?.shownAt).toEqual(NOW);

    // A direct rewrite is refused by the database, for the run role and for the owner.
    for (const value of [LATER, null]) {
      const asRun = await refusal(
        a.run((tx) => tx.update(products).set({ shownAt: value }).where(eq(products.id, row.id))),
      );
      expect(asRun).toContain("a product is recorded as shown once");
      const asOwner = await refusal(
        systemRun(h.tirwen.db, (tx) =>
          tx.update(products).set({ shownAt: value }).where(eq(products.id, row.id)),
        ),
      );
      expect(asOwner).toContain("a product is recorded as shown once");
    }
    expect((await reread(a, row.id))?.shownAt).toEqual(NOW);
  });

  it("does not take a product that is written down as already shown", async () => {
    const { a } = await twoCustomers();
    const said = await refusal(
      a.run((tx) =>
        tx.insert(products).values({
          customerId: a.customerId,
          provider: "fake",
          providerRef: "x",
          name: "Coat",
          shop: "Shop",
          priceCents: 100,
          expiresAt: LATER,
          shownAt: NOW,
        }),
      ),
    );
    expect(said).toContain("a product is written down before it is shown");
  });

  it.each([
    ["an http picture address", { pictureUrl: "http://img.tirwen.test/x.jpg" }],
    ["a picture address with a space", { pictureUrl: "https://img.tirwen.test/x y.jpg" }],
    ["a data picture address", { pictureUrl: "data:image/png;base64,AAAA" }],
    ["an http page address", { pageUrl: "http://shop.tirwen.test/p" }],
    ["a negative price", { priceCents: -1 }],
  ])("refuses %s, even from code that skipped the desk", async (_what, over) => {
    const { a } = await twoCustomers();
    const said = await refusal(addProduct(a, over));
    expect(said).toMatch(/check constraint/);
  });

  it("loads products in the order asked, leaves out one that ran out, and lists the newest first", async () => {
    const { a } = await twoCustomers();
    const [first, second] = await a.run((tx) =>
      storeProducts(tx, a.customerId, [clean({ name: "First" }), clean({ name: "Second" })], NOW),
    );
    const [newer] = await a.run((tx) =>
      storeProducts(tx, a.customerId, [clean({ name: "Newer" })], LATER),
    );
    const ids = [second?.id ?? "", first?.id ?? "", randomUUID()];
    expect((await a.run((tx) => loadProducts(tx, ids, LATER))).map((row) => row.name)).toEqual([
      "Second",
      "First",
    ]);
    expect((await a.run((tx) => recentProducts(tx, LATER, 24)))[0]?.name).toBe("Newer");
    expect(await a.run((tx) => recentProducts(tx, LATER, 2))).toHaveLength(2);

    // A day after the first search its products have run out. The later one has an hour left.
    const dayOn = new Date(NOW.getTime() + 24 * 60 * 60_000);
    expect(await a.run((tx) => loadProducts(tx, ids, dayOn))).toEqual([]);
    expect((await a.run((tx) => recentProducts(tx, dayOn, 24))).map((row) => row.id)).toEqual([
      newer?.id,
    ]);
  });

  it("gives the run role no right on products beyond reading, adding and the one column", async () => {
    const { h } = await twoCustomers();
    const rights = await systemRun(h.tirwen.db, (tx) =>
      tx.execute(sql`
        select privilege_type as right, null as col from information_schema.role_table_grants
          where grantee = 'tirwen_app' and table_name = 'products'
        union all
        select privilege_type, column_name from information_schema.role_column_grants
          where grantee = 'tirwen_app' and table_name = 'products' and privilege_type = 'UPDATE'
      `),
    );
    const rows = (Array.isArray(rights) ? rights : (rights as { rows: unknown[] }).rows) as {
      right: string;
      col: string | null;
    }[];
    const table = rows.filter((row) => row.col === null).map((row) => row.right);
    expect(table.sort()).toEqual(["INSERT", "SELECT"]);
    expect(rows.filter((row) => row.col !== null).map((row) => row.col)).toEqual(["shown_at"]);
  });
});
