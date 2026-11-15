// Rules about the shape of the code itself. They fail when someone crosses a boundary that
// no behaviour test would notice.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("..", import.meta.url));

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      return sourceFiles(path);
    }
    return path.endsWith(".ts") ? [path] : [];
  });
}

const files = sourceFiles(join(root, "src")).map((path) => ({
  name: relative(root, path).replaceAll("\\", "/"),
  text: readFileSync(path, "utf8"),
}));

describe("boundaries in the code", () => {
  it("uses the cross-customer scope only where the customer cannot be known yet", () => {
    // Any mention counts, an import included, so a new use cannot slip past this list.
    const users = files.filter((file) => file.text.includes("systemRun")).map((file) => file.name);
    expect(users.sort()).toEqual([
      "src/account/service.ts", // the website: a sign-in link or a session is found by its hash before any customer is known, and its tables have no grant for the run role
      "src/actions/outbox.ts", // the sweeps, which look across customers for stuck work
      "src/agent/runner.ts", // claiming an event, before its customer's scope is opened
      "src/approvals/service.ts", // finding an approval by its token
      "src/booking/directory.ts", // connecting a business: the directory is written by the owner role only
      "src/db/scope.ts", // where it is defined
      "src/events/router.ts", // matching an event to a customer
      "src/http/dev-viewer.ts", // reading conversations on the developer's machine: development only, never registered in production
      "src/timers/sweep.ts", // finding timers that are due, across customers
    ]);
  });

  it("keeps tools and the context builder inside the customer's scope", () => {
    for (const name of ["src/agent/tools.ts", "src/agent/context.ts", "src/agent/policy.ts"]) {
      const file = files.find((candidate) => candidate.name === name);
      expect(file, name).toBeDefined();
      expect(file?.text, name).not.toContain("systemRun");
    }
  });

  it("opens the vault only where something is sent or matched, never where the model is fed", () => {
    const openers = files
      .filter((file) => /\bvault\.open\(|insertSecrets\(/.test(file.text))
      .map((file) => file.name);
    expect(openers.sort()).toEqual([
      "src/actions/outbox.ts", // at send time
      "src/booking/desk.ts", // opens a business's platform credentials at the moment of a request
      "src/events/router.ts", // to remove her details from a call report before it is stored
      "src/secrets/vault.ts", // where it is defined
    ]);
  });

  it("has a row-security policy for every table that holds a customer's data", () => {
    // Every migration is read, so a table added by a later one is held to the same rule.
    const migrations = readdirSync(join(root, "drizzle"))
      .filter((name) => name.endsWith(".sql"))
      .sort()
      .map((name) => readFileSync(join(root, "drizzle", name), "utf8"))
      .join("\n");
    // The one table that is not a customer's: the directory of businesses that approved
    // Metis. It is the same for every customer, read by runs and written only by the owner
    // role. So it has no customer_id, and its rule is "read, never write" instead.
    // This test reads SQL text, which can be spelled in ways it misses. The rights that are
    // actually in force are asked of a migrated database in test/direct-db.test.ts.
    const shared = ["connected_businesses"];
    // The tables behind the website that no run may touch at all. signups is nobody's yet
    // (a name waiting for a first text), so it has no customer_id and no policy to write.
    // Its rule is stricter than the shared table's: row security on, no policy, and no
    // grant of any kind. The two that do hold a customer id are held to the rule of every
    // customer table further down, and to "no grant" here as well.
    // turned_away is the same kind of table: a number that texted without signing up is
    // nobody's, and only the router, as the owner role, keeps count of it.
    //
    // A table with a customer's data must never be put on `closed`: that list takes a
    // table out of the rule that it has a customer id and a policy. Whatever is on it is
    // held to "no grant" as well, because that list is made from this one, so a table
    // cannot be closed here and still be handed to the run role.
    const closed = ["signups", "turned_away"];
    const noGrant = [...closed, "signin_links", "web_sessions"];
    const created = [...migrations.matchAll(/CREATE TABLE "(\w+)" \(([\s\S]*?)\n\);/g)];
    expect(created.length).toBeGreaterThan(10);
    expect(created.map(([, table]) => table)).toEqual(expect.arrayContaining(shared));
    expect(created.map(([, table]) => table)).toEqual(expect.arrayContaining(noGrant));
    for (const table of noGrant) {
      // Any GRANT that names the table, in any migration, to anyone.
      expect(migrations, table).not.toMatch(new RegExp(`GRANT[^;]* ON "?${table}"?(?!\\w)`));
    }
    for (const [, table, body] of created) {
      if (table !== undefined && closed.includes(table)) {
        expect(body, table).not.toContain('"customer_id"');
        expect(migrations, table).toContain(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;`);
        expect(migrations, table).not.toMatch(
          new RegExp(`CREATE POLICY [a-z_]+ ON ${table}(?!\\w)`),
        );
        continue;
      }
      if (table !== undefined && shared.includes(table)) {
        expect(body, table).not.toContain('"customer_id"');
        expect(migrations, table).toContain(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;`);
        expect(migrations, table).toContain(
          `CREATE POLICY shared_read ON ${table} FOR SELECT TO metis_app`,
        );
        expect(migrations, table).toContain(`GRANT SELECT ON ${table} TO metis_app;`);
        expect(migrations, table).not.toMatch(
          new RegExp(`GRANT[^;]*(INSERT|UPDATE|DELETE|ALL)[^;]* ON ${table}(?!\\w)`),
        );
        // One policy only. A second one could let the run role write.
        expect(
          migrations.match(new RegExp(`CREATE POLICY [a-z_]+ ON ${table}(?!\\w)`, "g")),
        ).toHaveLength(1);
        continue;
      }
      if (table !== "customers" && !body?.includes('"customer_id"')) {
        throw new Error(`table ${table} has no customer_id column`);
      }
      expect(migrations, table).toContain(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;`);
      expect(migrations, table).toContain(
        `CREATE POLICY customer_scope ON ${table} FOR ALL TO metis_app`,
      );
    }
  });

  it("lets the run role add messages and never change or delete them", () => {
    const security = readdirSync(join(root, "drizzle"))
      .filter((name) => name.endsWith(".sql"))
      .map((name) => readFileSync(join(root, "drizzle", name), "utf8"))
      .join("\n");
    expect(security).toContain("GRANT SELECT, INSERT ON messages TO metis_app;");
    expect(security).not.toMatch(/GRANT[^;]*(UPDATE|DELETE)[^;]* ON messages/);
  });
});
