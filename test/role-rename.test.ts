// The run role's rename (drizzle/0021_rename_run_role.sql). The migration builds its
// grants when it runs, so no reading of its text can say what it leaves: these tests ask
// a database. They always use the in-process database, never the server that
// TEST_DATABASE_URL names, because they rename and create roles, and a role belongs to
// the whole server.
//
// The old name is written in this file on purpose: it is what the migration renames.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabase, type Database } from "../src/db/client.js";
import { conversations, customers, messages } from "../src/db/schema.js";
import { customerScope } from "../src/db/scope.js";

const MIGRATION = readFileSync(
  fileURLToPath(new URL("../drizzle/0021_rename_run_role.sql", import.meta.url)),
  "utf8",
);

let database: Database;

beforeAll(async () => {
  database = createDatabase();
  await database.migrate();
});
afterAll(async () => {
  await database.close();
});

async function ask(text: string): Promise<Record<string, unknown>[]> {
  const result: unknown = await database.db.execute(sql.raw(text));
  return (result as { rows: Record<string, unknown>[] }).rows;
}

/** The migration's statements, run again by hand, as the migrator runs them. */
async function runMigrationAgain(): Promise<void> {
  await database.db.transaction(async (tx) => {
    for (const statement of MIGRATION.split("--> statement-breakpoint")) {
      await tx.execute(sql.raw(statement));
    }
  });
}

async function roles(): Promise<string[]> {
  const rows = await ask(
    "select rolname::text as name from pg_roles where rolname in ('metis_app', 'tirwen_app') order by 1",
  );
  return rows.map((row) => String(row.name));
}

/** Everything a role may do in this database and every policy that names it. */
async function rightsOf(role: string): Promise<string[]> {
  const rows = await ask(`
    select 'table ' || c.relname || ' ' || a.privilege_type as line
      from pg_class c, aclexplode(c.relacl) a
     where a.grantee = '${role}'::regrole
    union all
    select 'column ' || c.relname || '.' || t.attname || ' ' || a.privilege_type
      from pg_attribute t join pg_class c on c.oid = t.attrelid, aclexplode(t.attacl) a
     where a.grantee = '${role}'::regrole
    union all
    select 'function ' || p.proname || ' ' || a.privilege_type
      from pg_proc p, aclexplode(p.proacl) a
     where a.grantee = '${role}'::regrole
    union all
    select 'schema ' || n.nspname || ' ' || a.privilege_type
      from pg_namespace n, aclexplode(n.nspacl) a
     where a.grantee = '${role}'::regrole
    union all
    select 'policy ' || tablename || '.' || policyname || ' ' || cmd || ' ' || roles::text
      from pg_policies
     where '${role}' = any (roles)
    order by 1
  `);
  return rows.map((row) => String(row.line));
}

async function ownerIsMember(): Promise<boolean> {
  const [row] = await ask("select pg_has_role(current_user, 'tirwen_app', 'MEMBER') as held");
  return row?.held === true;
}

async function newCustomer(): Promise<string> {
  const [row] = await database.db.insert(customers).values({}).returning({ id: customers.id });
  if (!row) {
    throw new Error("no customer was made");
  }
  return row.id;
}

/** Who a run is, and whose rows it sees, as the database itself answers. */
async function asARun(customerId: string) {
  return customerScope(database.db, customerId).run(async (tx) => {
    const who = (await tx.execute(sql`select current_user::text as name`)) as unknown as {
      rows: { name: string }[];
    };
    const seen = await tx.select({ id: customers.id }).from(customers);
    return { name: who.rows[0]?.name, seen: seen.map((row) => row.id) };
  });
}

describe("the run role after the migrations", () => {
  it("is called tirwen_app, and the old name is gone", async () => {
    expect(await roles()).toEqual(["tirwen_app"]);
    expect(await ownerIsMember()).toBe(true);
  });

  it("kept its rights and its policies through the rename", async () => {
    const rights = await rightsOf("tirwen_app");
    // One policy for each table with row security that a run may reach, and each names
    // the role under its new name only.
    const policies = rights.filter((line) => line.startsWith("policy "));
    expect(policies.length).toBeGreaterThan(25);
    for (const line of policies) {
      expect(line).toMatch(/\{tirwen_app\}$/);
    }
    expect(rights).toContain("table messages SELECT");
    expect(rights).toContain("table messages INSERT");
    expect(rights).not.toContain("table messages UPDATE");
    expect(rights).toContain("schema public USAGE");
    expect(rights).toContain("function app_customer_id EXECUTE");
    expect(rights.some((line) => line.startsWith("column "))).toBe(true);
  });

  it("lets a run open its scope and see only its own customer", async () => {
    const [hers, other] = [await newCustomer(), await newCustomer()];
    const run = await asARun(hers);
    expect(run.name).toBe("tirwen_app");
    expect(run.seen).toEqual([hers]);
    expect(run.seen).not.toContain(other);
  });
});

describe("the rename migration, run where the new name is already there", () => {
  it("changes nothing when the role was already renamed", async () => {
    const before = await rightsOf("tirwen_app");
    await runMigrationAgain();
    expect(await roles()).toEqual(["tirwen_app"]);
    expect(await rightsOf("tirwen_app")).toEqual(before);
    expect(await ownerIsMember()).toBe(true);
  });

  it("moves every right and policy when both names exist, and drops the old role", async () => {
    // What a second database on one server looks like when this migration reaches it:
    // the name tirwen_app was taken by the first database's rename, and migration 0001
    // made a new metis_app that holds all of this database's grants and policies.
    const before = await rightsOf("tirwen_app");
    expect(before.length).toBeGreaterThan(80);
    await ask("alter role tirwen_app rename to metis_app");
    await ask("create role tirwen_app nologin");
    // The new role starts with nothing. (Membership cannot be shown missing here: the
    // in-process database's user is a superuser, which counts as a member of every role.)
    expect(await rightsOf("tirwen_app")).toEqual([]);

    const hers = await newCustomer();
    const [thread] = await database.db
      .insert(conversations)
      .values({ customerId: hers, channel: "sms" })
      .returning({ id: conversations.id });
    if (!thread) {
      throw new Error("no conversation was made");
    }
    // A message of ours stored under the old word, as a database from before the rename
    // holds it. Written as SQL because the code no longer has that word.
    await ask(
      `insert into messages (customer_id, conversation_id, direction, sender_kind, body)
       values ('${hers}', '${thread.id}', 'out', 'metis', 'Booked.'),
              ('${hers}', '${thread.id}', 'in', 'customer', 'Thanks')`,
    );

    await runMigrationAgain();

    expect(await roles()).toEqual(["tirwen_app"]);
    expect(await rightsOf("tirwen_app")).toEqual(before);
    expect(await ownerIsMember()).toBe(true);
    const run = await asARun(hers);
    expect(run).toEqual({ name: "tirwen_app", seen: [hers] });
    const kinds = await database.db
      .select({ kind: messages.senderKind })
      .from(messages)
      .orderBy(messages.seq);
    expect(kinds.filter((row) => row.kind !== "customer").map((row) => row.kind)).toEqual([
      "tirwen",
    ]);
  });
});
