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
      "src/actions/outbox.ts", // the sweeps, which look across customers for stuck work
      "src/agent/runner.ts", // claiming an event, before its customer's scope is opened
      "src/approvals/service.ts", // finding an approval by its token
      "src/db/scope.ts", // where it is defined
      "src/events/router.ts", // matching an event to a customer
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
    const tables = migrations;
    const security = migrations;
    const created = [...tables.matchAll(/CREATE TABLE "(\w+)" \(([\s\S]*?)\n\);/g)];
    expect(created.length).toBeGreaterThan(10);
    for (const [, table, body] of created) {
      if (table !== "customers" && !body?.includes('"customer_id"')) {
        throw new Error(`table ${table} has no customer_id column`);
      }
      expect(security, table).toContain(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;`);
      expect(security, table).toContain(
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
