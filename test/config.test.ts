import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig, loadEnvFile } from "../src/config.js";

// Made up for these tests. They only look like keys.
const LOOKS_SECRET = "sk-live-9f8e7d6c5b4a-looks-like-a-key";
const SIGNING = `whsec_${Buffer.alloc(32, 9).toString("base64")}`;

const folder = mkdtempSync(join(tmpdir(), "metis-config-test-"));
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
      ["METIS_ENV", LOOKS_SECRET],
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

describe("the .env file", () => {
  it("fills in what the environment does not have", () => {
    const path = settingsFile(
      "present.env",
      ["# a comment", "PORT=4100", 'MODEL_MAIN="quoted value"', "", "QUEUE=inline"].join("\n"),
    );
    const target = env({});
    expect(loadEnvFile(path, target)).toBe("loaded");
    expect(target).toEqual({ PORT: "4100", MODEL_MAIN: "quoted value", QUEUE: "inline" });
    expect(loadConfig(target).PORT).toBe(4100);
  });

  it("is not an error when there is no file", () => {
    const target = env({ PORT: "4200" });
    expect(loadEnvFile(join(folder, "absent.env"), target)).toBe("missing");
    expect(target).toEqual({ PORT: "4200" });
  });

  it("lets the environment win over the file, even when the environment's value is empty", () => {
    const path = settingsFile("override.env", "PORT=4100\nMODEL_MAIN=from-file\nQUEUE=inngest\n");
    const target = env({ PORT: "4300", MODEL_MAIN: "" });
    expect(loadEnvFile(path, target)).toBe("loaded");
    expect(target).toEqual({ PORT: "4300", MODEL_MAIN: "", QUEUE: "inngest" });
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
