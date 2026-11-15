// Rules about the shape of the code itself. They fail when someone crosses a boundary that
// no behaviour test would notice.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  executeTool,
  mustBeActing,
  propose,
  type ToolContext,
  type ToolDef,
  toolMarks,
} from "../src/agent/tools.js";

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
      "src/pictures/sweep.ts", // finding pictures that have run out, across customers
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
      .filter((file) => /\bvault\.open(Bytes)?\(|insertSecrets\(/.test(file.text))
      .map((file) => file.name);
    expect(openers.sort()).toEqual([
      "src/actions/outbox.ts", // at send time
      "src/booking/desk.ts", // opens a business's platform credentials at the moment of a request
      "src/events/router.ts", // to remove her details from a call report before it is stored
      "src/pictures/blobs.ts", // opens a kept picture's bytes on their way out of the blob store, so the store itself holds only ciphertext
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
    // Tirwen. It is the same for every customer, read by runs and written only by the owner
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

  it("marks every tool that can propose an outside action as one that acts", () => {
    // Read from the source, so the marks are not kept right by memory: a tool's
    // declaration runs from its name to the closing line at the declaration's own depth.
    // `propose` records calls, payments, bookings and cancellations and nothing else, so
    // a handler that reaches it is a tool that acts.
    const declared = files.flatMap((file) =>
      [...file.text.matchAll(/^( +)name: "([a-z_]+)",$/gm)].flatMap((match) => {
        const [, indent = "", name = ""] = match;
        const rest = file.text.slice(match.index);
        const close = new RegExp(`^ {${indent.length - 2}}\\}\\)?;$`, "m").exec(rest);
        // The description must follow the name: other objects have a `name` line too.
        if (!close || !/^\s+name: "[a-z_]+",\n\s+description:/.test(rest)) {
          return [];
        }
        const body = rest.slice(0, close.index);
        return [
          {
            name,
            proposes: /\bpropose\(/.test(body),
            marked: /^\s+acts: true,$/m.test(body),
          },
        ];
      }),
    );
    const marks = toolMarks();
    // Every tool the runner knows was found in the source once, so none escapes the check
    // by being declared in a way this test does not read.
    expect(declared.map((tool) => tool.name).sort()).toEqual(marks.map((tool) => tool.name).sort());
    // Two tools act without reaching `propose`, and are named here so that no third one
    // joins them unseen. make_pictures spends money on her word and records its own
    // action, with a grant from decidePictures. delete_my_pictures cannot be undone and
    // asks the texting provider to delete its copies. Both call mustBeActing themselves.
    const actWithoutProposing = ["delete_my_pictures", "make_pictures"];
    for (const tool of declared) {
      const acts = tool.proposes || actWithoutProposing.includes(tool.name);
      expect(tool.marked, `${tool.name} is marked as acting`).toBe(acts);
      expect(marks.find((mark) => mark.name === tool.name)?.acts, tool.name).toBe(acts);
    }
    expect(
      marks
        .filter((tool) => tool.acts)
        .map((tool) => tool.name)
        .sort(),
    ).toEqual(
      [
        ...declared.filter((tool) => tool.proposes).map((tool) => tool.name),
        ...actWithoutProposing,
      ].sort(),
    );
    expect(declared.filter((tool) => actWithoutProposing.includes(tool.name))).toEqual(
      actWithoutProposing.map((name) => ({ name, proposes: false, marked: true })),
    );
    const pictureTools = files.find((file) => file.name === "src/pictures/tools.ts")?.text ?? "";
    // One refusal for each of the two, the first thing its handler does.
    expect(
      pictureTools.match(/async run\(ctx(, args)?\) \{\n\s+kit\.mustBeActing\(ctx\);/g),
    ).toHaveLength(2);
    // Searching a catalogue and showing her stored products reach nobody but her.
    expect(marks.find((mark) => mark.name === "find_products")?.acts).toBe(false);
    expect(marks.find((mark) => mark.name === "show_products")?.acts).toBe(false);
    // Guards against the check passing because it found nothing.
    expect(declared.filter((tool) => tool.proposes).length).toBeGreaterThanOrEqual(5);
    expect(declared.find((tool) => tool.name === "book_offer")?.proposes).toBe(true);
    expect(declared.find((tool) => tool.name === "find_open_times")?.proposes).toBe(false);
  });

  it("refuses an unmarked tool whose handler reaches propose through a helper", async () => {
    // The scope stands in for the database: `propose` opens its deciding transaction
    // through it, so a call to it means the guard let the tool through.
    let opened = 0;
    const ctx = {
      trust: "customer",
      toolErrors: [] as string[],
      clock: { now: () => new Date() },
      scope: {
        customerId: "none",
        run: async () => {
          opened += 1;
          throw new Error("reached the deciding transaction");
        },
      },
    } as unknown as ToolContext;
    const helper = (inner: ToolContext) =>
      propose(inner, {
        kind: "call.place",
        key: "test",
        load: async () => {
          throw new Error("loaded a subject");
        },
      });
    const through = (acts: boolean): ToolDef<Record<string, never>> => ({
      name: acts ? "marked_helper_tool" : "unmarked_helper_tool",
      description: "test",
      args: z.strictObject({}),
      trust: ["customer"],
      ...(acts ? { acts: true as const } : {}),
      run: async (inner) => ({ proposal: await helper(inner) }),
    });
    const registry = [through(true), through(false)];

    // A marked tool first, on the same context: the mark must not carry over to the next call.
    expect(await executeTool(ctx, "marked_helper_tool", "{}", registry)).toEqual({
      ok: false,
      error: "the tool failed. Do not try it again in this run.",
    });
    expect(opened).toBe(1);
    expect(ctx.toolErrors.at(-1)).toContain("reached the deciding transaction");

    expect(await executeTool(ctx, "unmarked_helper_tool", "{}", registry)).toEqual({
      ok: false,
      error: "the tool failed. Do not try it again in this run.",
    });
    expect(opened).toBe(1);
    expect(ctx.toolErrors.at(-1)).toContain("not marked as acting");
  });

  it("refuses to propose an action from a tool that is not marked as acting", () => {
    // A handler that reaches `propose` through a helper is not seen by the test above.
    // This is what stops it at run time.
    expect(() => mustBeActing({})).toThrow("not marked as acting");
    expect(() => mustBeActing({ actingTool: false })).toThrow("not marked as acting");
    expect(() => mustBeActing({ actingTool: true })).not.toThrow();
  });

  it("asks which model answers of the tool's declaration, never of the model", () => {
    // The model's name must not reach a policy decision, and no tool is told which model
    // asked: code checks an action the same way whoever proposed it.
    for (const file of files) {
      if (file.name === "src/agent/policy.ts" || /\/tools\.ts$/.test(file.name)) {
        expect(file.text, file.name).not.toMatch(/models\.(talk|act|outside)|answering\.model/);
        expect(file.text, file.name).not.toMatch(/MODEL_(TALK|ACT|OUTSIDE)/);
      }
    }
  });
});
