import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import {
  failureText,
  loadConfig,
  loadEnvFile,
  runEntryPoint,
  SettingsError,
} from "../src/config.js";
import { freshDatabase, testDatabaseUrl } from "./helpers.js";

// Made up for these tests. They only look like keys.
const LOOKS_SECRET = "sk-live-9f8e7d6c5b4a-looks-like-a-key";
const SIGNING = `whsec_${Buffer.alloc(32, 9).toString("base64")}`;

const folder = mkdtempSync(join(tmpdir(), "tirwen-config-test-"));
afterAll(() => {
  rmSync(folder, { recursive: true, force: true });
});
afterEach(() => {
  vi.restoreAllMocks();
});

function settingsFile(name: string, text: string): string {
  const path = join(folder, name);
  writeFileSync(path, text, "utf8");
  return path;
}

/** Everything an error shows: its message, its printed form and whatever it wraps. */
function whatItSays(work: () => unknown): string {
  try {
    work();
  } catch (error) {
    const said: string[] = [];
    for (let at: unknown = error; at instanceof Error; at = at.cause) {
      said.push(at.message, String(at), at.stack ?? "");
    }
    return said.join("\n");
  }
  throw new Error("nothing was thrown");
}

const env = (values: Record<string, string>) => values as NodeJS.ProcessEnv;

describe("settings", () => {
  it("leaves Linq off when none of its settings is given", () => {
    const config = loadConfig(env({}));
    expect(config.LINQ_API_KEY).toBeUndefined();
    expect(config.LINQ_WEBHOOK_SECRET).toBeUndefined();
    expect(config.LINQ_FROM_NUMBER).toBeUndefined();
    expect(config.LINQ_BASE_URL).toBe("https://api.linqapp.com/api/partner");
  });

  it("takes all three Linq settings together", () => {
    const config = loadConfig(
      env({ LINQ_API_KEY: "k", LINQ_WEBHOOK_SECRET: SIGNING, LINQ_FROM_NUMBER: "+15550109999" }),
    );
    expect(config.LINQ_FROM_NUMBER).toBe("+15550109999");
  });

  it("refuses part of the Linq settings, naming what is missing and no value", () => {
    const all = {
      LINQ_API_KEY: LOOKS_SECRET,
      LINQ_WEBHOOK_SECRET: SIGNING,
      LINQ_FROM_NUMBER: "+15550109999",
    };
    for (const left of Object.keys(all) as (keyof typeof all)[]) {
      const one = whatItSays(() => loadConfig(env({ [left]: all[left] })));
      for (const name of Object.keys(all)) {
        expect(one.includes(name)).toBe(name !== left);
      }
      const { [left]: _dropped, ...two } = all;
      const said = whatItSays(() => loadConfig(env(two)));
      expect(said).toContain(left);
      for (const value of Object.values(all)) {
        expect(one).not.toContain(value);
        expect(said).not.toContain(value);
      }
    }
  });

  it("refuses a malformed signing secret at start, without printing it", () => {
    for (const secret of [
      "whsec_not-base64-at-all-xxxxxxxxxxxxxxxxxxxxxx",
      "whsec_c2hvcnQ=",
      LOOKS_SECRET,
    ]) {
      const said = whatItSays(() =>
        loadConfig(
          env({ LINQ_API_KEY: "k", LINQ_WEBHOOK_SECRET: secret, LINQ_FROM_NUMBER: "+15550109999" }),
        ),
      );
      expect(said).toContain("LINQ_WEBHOOK_SECRET");
      expect(said).not.toContain(secret);
      expect(said).not.toContain(secret.slice(6));
    }
  });

  it("names a setting that is not valid and never prints its value", () => {
    const cases: [string, string][] = [
      ["PORT", LOOKS_SECRET],
      ["TIRWEN_ENV", LOOKS_SECRET],
      ["QUEUE", LOOKS_SECRET],
      ["PUBLIC_BASE_URL", LOOKS_SECRET],
      ["APPROVAL_TTL_MINUTES", LOOKS_SECRET],
      ["LINQ_FROM_NUMBER", LOOKS_SECRET],
      ["LINQ_FROM_NUMBER", "5550109999"],
      ["LINQ_BASE_URL", `http://${LOOKS_SECRET}.test/api`],
      ["LINQ_BASE_URL", "https://"],
      ["LINQ_API_KEY", ""],
    ];
    for (const [name, value] of cases) {
      const said = whatItSays(() => loadConfig(env({ [name]: value })));
      expect(said).toContain(name);
      if (value) {
        expect(said).not.toContain(value);
      }
      expect(said).not.toContain(LOOKS_SECRET);
    }
    const both = whatItSays(() => loadConfig(env({ PORT: "x", QUEUE: "y" })));
    expect(both).toContain("these settings are not valid: PORT, QUEUE");
  });
});

describe("keys", () => {
  const KEYS = [
    "OPENAI_API_KEY",
    "LINQ_API_KEY",
    "INNGEST_EVENT_KEY",
    "INNGEST_SIGNING_KEY",
    "GOOGLE_PLACES_API_KEY",
  ];
  // A newline, a space, a tab and a letter outside ASCII, each inside an otherwise good key.
  const SPOILERS = ["\n", " ", "\t", "\u00e9"];

  it.each(KEYS)("refuses %s with an odd character, by name and without its value", (name) => {
    for (const spoiler of SPOILERS) {
      const said = whatItSays(() => loadConfig(env({ [name]: `sk-PRIVATE77${spoiler}tail88` })));
      expect(said).toContain(`these settings are not valid: ${name}`);
      expect(said).not.toContain("PRIVATE77");
      expect(said).not.toContain("tail88");
    }
  });

  it("accepts keys of the usual shapes", () => {
    const config = loadConfig(
      env({
        OPENAI_API_KEY: LOOKS_SECRET,
        INNGEST_EVENT_KEY: "aB3_-xyz.Q",
        INNGEST_SIGNING_KEY: "signkey-prod-00ff",
      }),
    );
    expect(config.OPENAI_API_KEY).toBe(LOOKS_SECRET);
  });

  it("leaves Google place search off when its key is not given, and takes a key by itself", () => {
    expect(loadConfig(env({})).GOOGLE_PLACES_API_KEY).toBeUndefined();
    const config = loadConfig(env({ GOOGLE_PLACES_API_KEY: "AIzaSy-made_up.For-Tests_0123" }));
    expect(config.GOOGLE_PLACES_API_KEY).toBe("AIzaSy-made_up.For-Tests_0123");
  });

  it("refuses an empty Google key by name, as a SettingsError", () => {
    expect(() => loadConfig(env({ GOOGLE_PLACES_API_KEY: "" }))).toThrow(SettingsError);
    const said = whatItSays(() => loadConfig(env({ GOOGLE_PLACES_API_KEY: "AIza PRIVATE77" })));
    expect(said).toContain("these settings are not valid: GOOGLE_PLACES_API_KEY");
    expect(said).not.toContain("PRIVATE77");
    expect(said).not.toContain("AIza");
  });
});

describe("the test database address", () => {
  it("is refused without being printed when it cannot be read", async () => {
    vi.stubEnv(
      "TEST_DATABASE_URL",
      "postgres://review_user:DUMMY_PASSWORD@host1:5432,host2:5432/postgres",
    );
    let caught: unknown;
    try {
      await freshDatabase();
    } catch (error) {
      caught = error;
    } finally {
      vi.unstubAllEnvs();
    }
    expect(caught).toBeInstanceOf(Error);
    const error = caught as Error & { input?: unknown };
    expect(error.message).toBe("TEST_DATABASE_URL is not a valid connection address");
    expect(error.cause).toBeUndefined();
    expect(`${error.stack} ${JSON.stringify(error)} ${String(error.input)}`).not.toContain(
      "DUMMY_PASSWORD",
    );
  });
});

describe("the address of a new test database", () => {
  const SERVER = "postgres://review_user:DUMMY_PASSWORD@db-host.invalid:5432/postgres";

  it("keeps the server and swaps in the new database's name", () => {
    expect(testDatabaseUrl(SERVER, "tirwen_test_1")).toBe(
      "postgres://review_user:DUMMY_PASSWORD@db-host.invalid:5432/tirwen_test_1",
    );
  });

  it("gives an address that reads back as the new database", () => {
    for (const scheme of ["postgres", "postgresql"]) {
      const made = new URL(
        testDatabaseUrl(`${scheme}://u:PLACEHOLDER@db-host.invalid:5432/existing`, "tirwen_test_2"),
      );
      expect(made.pathname).toBe("/tirwen_test_2");
      expect(made.hostname).toBe("db-host.invalid");
      expect(made.username).toBe("u");
    }
  });

  // new URL accepts each of these, and the driver would read a database out of it.
  it.each([
    "x:u:PLACEHOLDER@db-host.invalid/existing_database",
    "postgres:u:PLACEHOLDER@db-host.invalid/existing_database",
    "mailto:u:PLACEHOLDER@db-host.invalid/existing_database",
    "file://u:PLACEHOLDER@db-host.invalid/existing_database",
    "https://u:PLACEHOLDER@db-host.invalid/existing_database",
  ])("refuses the oddly formed address %s without showing it", (address) => {
    const said = whatItSays(() => testDatabaseUrl(address, "tirwen_test_1"));
    expect(said).toContain("TEST_DATABASE_URL is not a valid connection address");
    for (const part of ["PLACEHOLDER", "db-host", "existing_database"]) {
      expect(said).not.toContain(part);
    }
  });

  it("keeps a setting the driver uses for the connection itself", () => {
    expect(testDatabaseUrl(`${SERVER}?sslmode=require`, "tirwen_test_1")).toBe(
      "postgres://review_user:DUMMY_PASSWORD@db-host.invalid:5432/tirwen_test_1?sslmode=require",
    );
  });

  // Each of these would be copied into the message that opens the connection.
  it.each([
    "database=existing_db",
    "DATABASE=existing_db",
    "user=owner",
    "options=-c%20role%3Downer",
    "role=owner",
    "search_path=elsewhere",
    "session_authorization=owner",
    "sslmode=require&database=existing_db",
  ])("refuses ?%s without showing any part of the address", (query) => {
    const said = whatItSays(() => testDatabaseUrl(`${SERVER}?${query}`, "tirwen_test_1"));
    expect(said).toContain("TEST_DATABASE_URL has a setting after the ?");
    for (const part of ["DUMMY_PASSWORD", "review_user", "db-host", "existing_db", "owner"]) {
      expect(said).not.toContain(part);
    }
  });
});

describe("what an entry point prints when it fails", () => {
  const ADDRESS = "postgres://u:PLACEHOLDER@host/db";

  function recorded() {
    const lines: string[] = [];
    const exits: number[] = [];
    return {
      lines,
      exits,
      io: { error: (line: string) => lines.push(line), exit: (code: number) => exits.push(code) },
    };
  }

  it("shows a settings problem in its own words", async () => {
    const seen = recorded();
    await runEntryPoint(
      "The migration",
      async () => {
        loadConfig(env({ TIRWEN_ENV: "production" }));
      },
      seen.io,
    );
    expect(seen.lines).toEqual([
      "The migration failed: production needs these settings: DATABASE_URL, TIRWEN_VAULT_KEY, OPENAI_API_KEY",
    ]);
    expect(seen.exits).toEqual([1]);
  });

  it("shows only the class of any other error", async () => {
    const seen = recorded();
    await runEntryPoint(
      "Starting the server",
      async () => {
        throw new TypeError(`channel_binding ${ADDRESS} is not supported`);
      },
      seen.io,
    );
    expect(seen.lines).toEqual(["Starting the server failed: TypeError"]);
    expect(seen.exits).toEqual([1]);
  });

  it("adds the database's code when the error or what it wraps has one", () => {
    const inner = Object.assign(new Error(`permission denied for ${ADDRESS}`), { code: "42501" });
    const outer = new Error(`Failed query: insert ${ADDRESS}`, { cause: inner });
    expect(failureText(outer)).toBe("Error, code 42501");
    expect(failureText(inner)).toBe("Error, code 42501");
  });

  it("adds the system's name for the failure when the error or what it wraps has one", () => {
    const taken = Object.assign(new Error("listen EADDRINUSE: address already in use :::3000"), {
      code: "EADDRINUSE",
    });
    expect(failureText(taken)).toBe("Error, code EADDRINUSE");
    const refused = Object.assign(new Error("connect ECONNREFUSED 10.0.0.9:5432"), {
      code: "ECONNREFUSED",
    });
    class DrizzleQueryError extends Error {}
    expect(failureText(new DrizzleQueryError(`Failed query ${ADDRESS}`, { cause: refused }))).toBe(
      "DrizzleQueryError, code ECONNREFUSED",
    );
  });

  it("leaves out a code of any other shape", () => {
    const shapes = [
      "4250",
      "42501 x",
      ADDRESS,
      42501,
      "abcde",
      "eaddrinuse",
      "E",
      "EA",
      `E${"A".repeat(39)}`,
      "EADDR INUSE",
      "EADDRINUSE:3000",
    ];
    for (const code of shapes) {
      const error = Object.assign(new Error("failed"), { code });
      expect(failureText(error)).toBe("Error");
    }
  });

  it("never shows the message, the stack or the cause, whatever was thrown", () => {
    class Odd extends Error {}
    Object.defineProperty(Odd, "name", { value: `Odd ${ADDRESS}` });
    const thrown: unknown[] = [
      new Error(ADDRESS, { cause: new Error(ADDRESS) }),
      new Odd(ADDRESS),
      ADDRESS,
      { message: ADDRESS, code: ADDRESS },
      undefined,
    ];
    for (const error of thrown) {
      expect(failureText(error)).not.toContain("PLACEHOLDER");
      expect(failureText(error)).toMatch(/^\w{1,60}$/);
    }
  });

  it("still prints and exits once when looking at the error throws", async () => {
    const boom = () => {
      throw new Error(`getter ${ADDRESS}`);
    };
    const oddClass = new Error("failed");
    Object.defineProperty(oddClass, "constructor", {
      value: Object.defineProperty({}, "name", { get: boom }),
    });
    const oddCode = Object.defineProperty(new Error("failed"), "code", { get: boom });
    const oddCause = Object.defineProperty(new Error("failed"), "cause", { get: boom });
    const oddSettings = Object.defineProperty(new SettingsError("x"), "message", { get: boom });
    for (const thrown of [oddClass, oddCode, oddCause, oddSettings]) {
      const seen = recorded();
      await runEntryPoint(
        "The migration",
        async () => {
          throw thrown;
        },
        seen.io,
      );
      expect(seen.lines).toEqual(["The migration failed: Error"]);
      expect(seen.exits).toEqual([1]);
    }
  });

  it("exits even when the line cannot be printed", async () => {
    const exits: number[] = [];
    const io = {
      error: () => {
        throw new Error("the console is gone");
      },
      exit: (code: number) => void exits.push(code),
    };
    const run = runEntryPoint(
      "The migration",
      async () => {
        throw new Error("failed");
      },
      io,
    );
    await expect(run).rejects.toThrow("the console is gone");
    expect(exits).toEqual([1]);
  });

  it("is a SettingsError for every refusal the settings make", () => {
    const refusals = [
      () => loadConfig(env({ PORT: "x" })),
      () => loadConfig(env({ TIRWEN_ENV: "production" })),
      () => loadConfig(env({ MODEL_ACT_EFFORT: "none" })),
      () => loadConfig(env({ MODEL_MAIN: "gpt-6.1-sol" })),
      () => loadConfig(env({ LINQ_API_KEY: "k" })),
      () =>
        loadConfig(
          env({
            LINQ_API_KEY: "k",
            LINQ_FROM_NUMBER: "+15550100000",
            LINQ_WEBHOOK_SECRET: "short",
          }),
        ),
      () => loadEnvFile(folder, env({})),
    ];
    for (const refusal of refusals) {
      expect(refusal).toThrow(SettingsError);
    }
  });

  it("prints nothing and does not exit when the work succeeds", async () => {
    const seen = recorded();
    await runEntryPoint("Anything", async () => {}, seen.io);
    expect(seen.lines).toEqual([]);
    expect(seen.exits).toEqual([]);
  });
});

describe("the migration script, run with a stand-in database", () => {
  /** Runs src/db/migrate.ts once and reports what it printed and how it ended. */
  async function migrateWith(database: { migrate(): Promise<void>; close(): Promise<void> }) {
    vi.resetModules();
    vi.doMock("../src/db/client.js", () => ({ createDatabase: () => database }));
    vi.doMock("../src/config.js", async (original) => ({
      ...(await original<typeof import("../src/config.js")>()),
      // A developer's .env must not reach a test.
      loadEnvFile: () => "missing",
    }));
    vi.stubEnv("TIRWEN_ENV", "test");
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const logs = vi.spyOn(console, "log").mockImplementation(() => {});
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    try {
      await import("../src/db/migrate.js");
      return {
        errors: errors.mock.calls.map((call) => call.join(" ")),
        logs: logs.mock.calls.map((call) => call.join(" ")),
        exits: exit.mock.calls.map((call) => call[0]),
      };
    } finally {
      vi.doUnmock("../src/db/client.js");
      vi.doUnmock("../src/config.js");
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  }

  it("says the migrations were applied only after the database closed", async () => {
    const order: string[] = [];
    const ran = await migrateWith({
      migrate: async () => void order.push("migrate"),
      close: async () => void order.push("close"),
    });
    expect(order).toEqual(["migrate", "close"]);
    expect(ran).toEqual({ errors: [], logs: ["Migrations applied."], exits: [] });
  });

  it("fails when the database will not close after a migration that worked", async () => {
    const ran = await migrateWith({
      migrate: async () => {},
      close: async () => {
        throw new Error("could not flush postgres://u:PLACEHOLDER@host/db");
      },
    });
    expect(ran).toEqual({ errors: ["The migration failed: Error"], logs: [], exits: [1] });
  });

  it("reports a failed migration by class and code, and still closes the database", async () => {
    let closed = 0;
    const ran = await migrateWith({
      migrate: async () => {
        throw Object.assign(new Error("denied on postgres://u:PLACEHOLDER@host/db"), {
          code: "42501",
        });
      },
      close: async () => {
        closed += 1;
        throw new Error("close failed too");
      },
    });
    expect(closed).toBe(1);
    expect(ran).toEqual({
      errors: ["The migration failed: Error, code 42501"],
      logs: [],
      exits: [1],
    });
  });
});

describe("the server, started with stand-ins for its parts", () => {
  it("reports a port that is already taken in one line, and exits", async () => {
    const server = new EventEmitter();
    vi.resetModules();
    vi.doMock("@hono/node-server", () => ({ serve: () => server }));
    vi.doMock("../src/app.js", () => ({
      createTirwen: () => ({
        http: { fetch: () => new Response() },
        migrate: async () => {},
        housekeeping: async () => ({}),
      }),
    }));
    vi.doMock("../src/config.js", async (original) => ({
      ...(await original<typeof import("../src/config.js")>()),
      // A developer's .env must not reach a test.
      loadEnvFile: () => "missing",
    }));
    // Inngest's queue, so that the server sets no housekeeping timer of its own.
    vi.stubEnv("TIRWEN_ENV", "test");
    vi.stubEnv("QUEUE", "inngest");
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    try {
      await import("../src/server.js");
      expect(server.listenerCount("error")).toBe(1);
      server.emit(
        "error",
        Object.assign(new Error("listen EADDRINUSE: address already in use 127.0.0.1:3000"), {
          code: "EADDRINUSE",
        }),
      );
      expect(errors.mock.calls).toEqual([["The server failed: Error, code EADDRINUSE"]]);
      expect(exit.mock.calls).toEqual([[1]]);
    } finally {
      vi.doUnmock("@hono/node-server");
      vi.doUnmock("../src/app.js");
      vi.doUnmock("../src/config.js");
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });
});

describe("the structure of the two entry files", () => {
  it("is imports and one runEntryPoint call, with no error object given to the console (source text only)", () => {
    const root = new URL("../", import.meta.url);
    for (const path of ["src/server.ts", "src/db/migrate.ts"]) {
      const text = readFileSync(new URL(path, root), "utf8");
      // Top-level lines are the ones that are not indented, comments and blanks aside.
      const top = text
        .split(/\r?\n/)
        .filter((line) => /^\S/.test(line) && !line.startsWith("//"))
        .filter((line) => !/^import .* from "[^"]+";$/.test(line));
      expect(top).toHaveLength(2);
      expect(top[0]).toMatch(/^await runEntryPoint\("[^"]+", async \(\) => \{$/);
      expect(top[1]).toBe("});");
      // What each console call is given, with the plain strings and the one allowed
      // use of an error taken out. A template stays, so an error inside one is seen.
      const calls = text.match(/console\.\w+\([^;]*\);/g) ?? [];
      expect(calls.length).toBeGreaterThan(0);
      for (const call of calls) {
        const given = call
          .replace(/^console\.\w+/, "")
          .replace(/"[^"]*"/g, "")
          .replaceAll("failureText(error)", "");
        expect(given).not.toMatch(/\b(?:error|err|cause|reason)\b/);
      }
      expect(text).not.toMatch(/\.(?:message|stack)\b/);
    }
  });
});

const EFFORT_SETTINGS = ["MODEL_TALK_EFFORT", "MODEL_ACT_EFFORT", "MODEL_OUTSIDE_EFFORT"];

describe("model effort and output cap", () => {
  it("defaults to Terra for talking, Sol for acting and for outside words, all at medium", () => {
    const config = loadConfig(env({}));
    expect(config.MODEL_TALK).toBe("gpt-6.1-terra");
    expect(config.MODEL_ACT).toBe("gpt-6.1-sol");
    expect(config.MODEL_OUTSIDE).toBe("gpt-6.1-sol");
    expect(config.MODEL_TALK_EFFORT).toBe("medium");
    expect(config.MODEL_ACT_EFFORT).toBe("medium");
    expect(config.MODEL_OUTSIDE_EFFORT).toBe("medium");
    expect(config.MODEL_MAX_OUTPUT_TOKENS).toBe(8000);
  });

  it("refuses an effort a model does not accept, naming that setting and no other", () => {
    const sol =
      "gpt-6.1-sol does not accept this effort. It accepts: low, medium, high, xhigh, max";
    const terra =
      "gpt-6.1-terra does not accept this effort. It accepts: none, low, medium, high, xhigh, max";
    const cases = [
      ["MODEL_TALK_EFFORT", "minimal", terra],
      ["MODEL_ACT_EFFORT", "none", sol],
      ["MODEL_ACT_EFFORT", "minimal", sol],
      ["MODEL_OUTSIDE_EFFORT", "none", sol],
      ["MODEL_OUTSIDE_EFFORT", "minimal", sol],
    ] as const;
    for (const [setting, effort, words] of cases) {
      const said = whatItSays(() => loadConfig(env({ [setting]: effort })));
      expect(said).toContain(`${setting}: ${words}`);
      for (const other of EFFORT_SETTINGS.filter((name) => name !== setting)) {
        expect(said).not.toContain(other);
      }
    }
  });

  it("accepts every effort each default model lists", () => {
    for (const effort of ["none", "low", "medium", "high", "xhigh", "max"]) {
      expect(loadConfig(env({ MODEL_TALK_EFFORT: effort })).MODEL_TALK_EFFORT).toBe(effort);
    }
    for (const effort of ["low", "medium", "high", "xhigh", "max"]) {
      expect(loadConfig(env({ MODEL_ACT_EFFORT: effort })).MODEL_ACT_EFFORT).toBe(effort);
      expect(loadConfig(env({ MODEL_OUTSIDE_EFFORT: effort })).MODEL_OUTSIDE_EFFORT).toBe(effort);
    }
  });

  it("checks by model, not by the work the model does", () => {
    const swapped = loadConfig(env({ MODEL_ACT: "gpt-6.1-terra", MODEL_ACT_EFFORT: "none" }));
    expect(swapped.MODEL_ACT_EFFORT).toBe("none");
    const outside = loadConfig(
      env({ MODEL_OUTSIDE: "gpt-6.1-terra", MODEL_OUTSIDE_EFFORT: "none" }),
    );
    expect(outside.MODEL_OUTSIDE_EFFORT).toBe("none");
    const said = whatItSays(() =>
      loadConfig(env({ MODEL_TALK: "gpt-6.1-sol", MODEL_TALK_EFFORT: "none" })),
    );
    expect(said).toContain("MODEL_TALK_EFFORT: gpt-6.1-sol does not accept this effort");
  });

  it("takes the same model for talking and acting", () => {
    const config = loadConfig(env({ MODEL_TALK: "gpt-6.1-sol", MODEL_ACT: "gpt-6.1-sol" }));
    expect(config.MODEL_TALK).toBe(config.MODEL_ACT);
  });

  it("refuses each setting name from before the models were split, saying what replaced it", () => {
    const retired = {
      MODEL_MAIN: "MODEL_MAIN: this setting was renamed. Use MODEL_TALK and MODEL_ACT",
      MODEL_MAIN_EFFORT:
        "MODEL_MAIN_EFFORT: this setting was renamed. Use MODEL_TALK_EFFORT and MODEL_ACT_EFFORT",
      MODEL_ROUTINE: "MODEL_ROUTINE: this setting was renamed. Use MODEL_OUTSIDE",
      MODEL_ROUTINE_EFFORT:
        "MODEL_ROUTINE_EFFORT: this setting was renamed. Use MODEL_OUTSIDE_EFFORT",
    };
    for (const [name, words] of Object.entries(retired)) {
      const said = whatItSays(() => loadConfig(env({ [name]: LOOKS_SECRET })));
      expect(said).toContain(words);
      expect(said).not.toContain(LOOKS_SECRET);
      // Present and empty is the same as absent, as for every other setting file line.
      expect(() => loadConfig(env({ [name]: "" }))).not.toThrow();
    }
  });

  it("refuses the environment setting's name from before the product was renamed", () => {
    // The old name is written here on purpose: it is the thing being refused.
    const said = whatItSays(() => loadConfig(env({ METIS_ENV: "production" })));
    expect(said).toContain("METIS_ENV: this setting was renamed. Use TIRWEN_ENV");
    // Refused first, even when the new name is there too and everything else is in order.
    expect(
      whatItSays(() => loadConfig(env({ METIS_ENV: "development", TIRWEN_ENV: "development" }))),
    ).toContain("METIS_ENV: this setting was renamed. Use TIRWEN_ENV");
    expect(() => loadConfig(env({ METIS_ENV: "" }))).not.toThrow();
  });

  it("refuses the vault key's name from before the product was renamed, and never prints the key", () => {
    // Left alone, the old name would be ignored and the server would seal with a fresh key.
    const said = whatItSays(() => loadConfig(env({ METIS_VAULT_KEY: LOOKS_SECRET })));
    expect(said).toContain("METIS_VAULT_KEY: this setting was renamed. Use TIRWEN_VAULT_KEY");
    expect(said).not.toContain(LOOKS_SECRET);
    expect(
      whatItSays(() =>
        loadConfig(env({ METIS_VAULT_KEY: LOOKS_SECRET, TIRWEN_VAULT_KEY: LOOKS_SECRET })),
      ),
    ).toContain("METIS_VAULT_KEY: this setting was renamed. Use TIRWEN_VAULT_KEY");
    expect(() => loadConfig(env({ METIS_VAULT_KEY: "" }))).not.toThrow();
  });

  it("refuses a model name with a control character, a space or anything outside visible ASCII", () => {
    // A NUL got through start and then failed the first text: the database cannot hold
    // it in runs.model. The others would fail at the provider, or hide in a log.
    const bad = [
      `bad${String.fromCharCode(0)}model`,
      "gpt-6.1-sol\n",
      "gpt-6.1\tsol",
      "gpt 6.1 sol",
      `gpt${String.fromCharCode(0x7f)}`,
      `gpt-${String.fromCharCode(0xe9)}`,
      `gpt-${String.fromCharCode(0xd83d)}`,
    ];
    for (const name of ["MODEL_TALK", "MODEL_ACT", "MODEL_OUTSIDE"]) {
      for (const value of bad) {
        const said = whatItSays(() => loadConfig(env({ [name]: value })));
        expect(said).toContain(`these settings are not valid: ${name}`);
      }
      expect(loadConfig(env({ [name]: "org/some_model:v2.1-preview" }))[name as "MODEL_TALK"]).toBe(
        "org/some_model:v2.1-preview",
      );
    }
  });

  it("refuses an empty model name", () => {
    for (const name of ["MODEL_TALK", "MODEL_ACT", "MODEL_OUTSIDE"]) {
      expect(whatItSays(() => loadConfig(env({ [name]: "" })))).toContain(
        `these settings are not valid: ${name}`,
      );
    }
  });

  it("lets a model it does not know through with any of the seven efforts", () => {
    for (const model of ["some-other-model", "constructor", "toString", "GPT-6.1-SOL"]) {
      for (const effort of ["none", "minimal", "low", "medium", "high", "xhigh", "max"]) {
        const config = loadConfig(
          env({
            MODEL_TALK: model,
            MODEL_TALK_EFFORT: effort,
            MODEL_ACT: model,
            MODEL_ACT_EFFORT: effort,
            MODEL_OUTSIDE: model,
            MODEL_OUTSIDE_EFFORT: effort,
          }),
        );
        expect(config.MODEL_TALK_EFFORT).toBe(effort);
        expect(config.MODEL_ACT_EFFORT).toBe(effort);
        expect(config.MODEL_OUTSIDE_EFFORT).toBe(effort);
      }
    }
  });

  it("refuses an effort outside the seven by name, for a known model and an unknown one", () => {
    for (const name of EFFORT_SETTINGS) {
      for (const value of [LOOKS_SECRET, "Medium", "medium ", "", "ultra"]) {
        const unknown = {
          MODEL_TALK: "some-other-model",
          MODEL_ACT: "another",
          MODEL_OUTSIDE: "a-third",
        };
        for (const models of [{}, unknown] as Record<string, string>[]) {
          const said = whatItSays(() => loadConfig(env({ ...models, [name]: value })));
          expect(said).toContain(`these settings are not valid: ${name}`);
          expect(said).not.toContain(LOOKS_SECRET);
          expect(said).not.toContain("ultra");
        }
      }
    }
  });

  it("refuses a cap that is too small, too large or not a whole number, by name", () => {
    for (const value of ["15", "128001", "abc", "0", "-8000", "16.5", "", LOOKS_SECRET]) {
      const said = whatItSays(() => loadConfig(env({ MODEL_MAX_OUTPUT_TOKENS: value })));
      expect(said).toContain("these settings are not valid: MODEL_MAX_OUTPUT_TOKENS");
      expect(said).not.toContain(LOOKS_SECRET);
    }
    expect(loadConfig(env({ MODEL_MAX_OUTPUT_TOKENS: "16" })).MODEL_MAX_OUTPUT_TOKENS).toBe(16);
    expect(loadConfig(env({ MODEL_MAX_OUTPUT_TOKENS: "128000" })).MODEL_MAX_OUTPUT_TOKENS).toBe(
      128000,
    );
  });
});

describe("the .env file", () => {
  it("fills in what the environment does not have", () => {
    const path = settingsFile(
      "present.env",
      ["# a comment", "PORT=4100", 'PGLITE_DATA_DIR="quoted value"', "", "QUEUE=inline"].join("\n"),
    );
    const target = env({});
    expect(loadEnvFile(path, target)).toBe("loaded");
    expect(target).toEqual({ PORT: "4100", PGLITE_DATA_DIR: "quoted value", QUEUE: "inline" });
    expect(loadConfig(target).PORT).toBe(4100);
  });

  it("is not an error when there is no file", () => {
    const target = env({ PORT: "4200" });
    expect(loadEnvFile(join(folder, "absent.env"), target)).toBe("missing");
    expect(target).toEqual({ PORT: "4200" });
  });

  it("lets the environment win over the file, even when the environment's value is empty", () => {
    const path = settingsFile("override.env", "PORT=4100\nMODEL_TALK=from-file\nQUEUE=inngest\n");
    const target = env({ PORT: "4300", MODEL_TALK: "" });
    expect(loadEnvFile(path, target)).toBe("loaded");
    expect(target).toEqual({ PORT: "4300", MODEL_TALK: "", QUEUE: "inngest" });
  });

  it("accepts a file URL", () => {
    const path = settingsFile("url.env", "PORT=4400\n");
    const target = env({});
    expect(loadEnvFile(new URL(`file:///${path.replaceAll("\\", "/")}`), target)).toBe("loaded");
    expect(target.PORT).toBe("4400");
  });

  it("never shows a value from the file in an error or a log line", () => {
    const logs = [
      vi.spyOn(console, "log").mockImplementation(() => {}),
      vi.spyOn(console, "warn").mockImplementation(() => {}),
      vi.spyOn(console, "error").mockImplementation(() => {}),
    ];
    const path = settingsFile(
      "secrets.env",
      [
        `LINQ_API_KEY=${LOOKS_SECRET}`,
        `PORT=${LOOKS_SECRET}`,
        `OPENAI_API_KEY=${LOOKS_SECRET}`,
      ].join("\n"),
    );
    const target = env({});
    expect(loadEnvFile(path, target)).toBe("loaded");
    const said = whatItSays(() => loadConfig(target));
    expect(said).toContain("PORT");
    expect(said).not.toContain(LOOKS_SECRET);

    delete target.PORT;
    const partial = whatItSays(() => loadConfig(target));
    expect(partial).toContain("LINQ_WEBHOOK_SECRET");
    expect(partial).not.toContain(LOOKS_SECRET);

    for (const log of logs) {
      expect(log).not.toHaveBeenCalled();
    }
  });

  it("names the path and nothing else when the file cannot be read", () => {
    const directory = join(folder, "a-folder.env");
    mkdirSync(directory);
    const said = whatItSays(() => loadEnvFile(directory, env({})));
    expect(said).toContain("could not read the settings file");
    expect(said).toContain("a-folder.env");
  });

  it("is read only by the server and the migration script", () => {
    // Tests and the demo build their settings by hand. If one of them, or loadConfig
    // itself, read a developer's .env, a real key could end up in a test run.
    const root = new URL("../", import.meta.url);
    const text = (path: string) => readFileSync(new URL(path, root), "utf8");
    for (const path of ["src/server.ts", "src/db/migrate.ts"]) {
      expect(text(path)).toContain("loadEnvFile();");
    }
    for (const path of ["scripts/demo.ts", "test/helpers.ts", "src/app.ts", "src/http/app.ts"]) {
      expect(text(path)).not.toContain("loadEnvFile");
    }
    // In the settings module the name appears once, where it is defined.
    expect(text("src/config.ts").split("loadEnvFile").length - 1).toBe(1);
  });
});

describe("the public address and the website's settings", () => {
  const production = {
    TIRWEN_ENV: "production",
    DATABASE_URL: "postgres://unused",
    TIRWEN_VAULT_KEY: Buffer.alloc(32, 7).toString("base64"),
    OPENAI_API_KEY: "unused",
  };

  it("refuses production on a plain http address, in fixed words", () => {
    for (const address of [undefined, "http://tirwen.example", "http://localhost:3000"]) {
      const settings = address ? { ...production, PUBLIC_BASE_URL: address } : production;
      expect(() => loadConfig(env(settings))).toThrow(
        new SettingsError("production needs PUBLIC_BASE_URL to be an https address"),
      );
    }
    expect(
      loadConfig(env({ ...production, PUBLIC_BASE_URL: "https://tirwen.example" })).PUBLIC_BASE_URL,
    ).toBe("https://tirwen.example");
  });

  it("takes only an http or https address, and names the setting without its value", () => {
    for (const address of ["ftp://tirwen.example", "javascript:alert(1)", "tirwen.example"]) {
      let said = "";
      try {
        loadConfig(env({ PUBLIC_BASE_URL: address }));
      } catch (error) {
        expect(error).toBeInstanceOf(SettingsError);
        said = String((error as Error).message);
      }
      expect(said, address).toBe("these settings are not valid: PUBLIC_BASE_URL");
    }
  });

  it("takes a header name for the visitor's address, and refuses anything else", () => {
    expect(loadConfig(env({})).CLIENT_ADDRESS_HEADER).toBeUndefined();
    expect(
      loadConfig(env({ CLIENT_ADDRESS_HEADER: "x-forwarded-for" })).CLIENT_ADDRESS_HEADER,
    ).toBe("x-forwarded-for");
    expect(() => loadConfig(env({ CLIENT_ADDRESS_HEADER: "X Forwarded: for" }))).toThrow(
      new SettingsError("these settings are not valid: CLIENT_ADDRESS_HEADER"),
    );
  });
});
