import { Hono } from "hono";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createTirwen } from "../src/app.js";
import { FakeMessaging, FakeVoice } from "../src/channels/fake.js";
import { loadConfig, SettingsError } from "../src/config.js";
import type { Database } from "../src/db/client.js";
import { createWorkflows, EVENT_RECEIVED, RUN_FAILED } from "../src/workflows/inngest.js";
import { freshDatabase } from "./helpers.js";

const production = {
  TIRWEN_ENV: "production",
  DATABASE_URL: "postgres://unused",
  TIRWEN_VAULT_KEY: Buffer.alloc(32, 7).toString("base64"),
  OPENAI_API_KEY: "unused",
  PUBLIC_BASE_URL: "https://tirwen.test",
};
const keys = { INNGEST_EVENT_KEY: "event-key-for-tests", INNGEST_SIGNING_KEY: "signkey-test-00ff" };

/** What Inngest posts to start a run, without the signature only Inngest can make. */
const unsignedRun = {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    event: { name: EVENT_RECEIVED, data: { eventId: "e1", customerId: "c1" } },
    events: [],
    steps: {},
    ctx: { run_id: "r1", attempt: 0 },
  }),
};
const RUN_URL = "/api/inngest?fnId=tirwen-process-event&stepId=step";

/** Fails the test if the SDK tries to reach the network. */
function noNetwork() {
  return vi.fn<typeof fetch>(async (input) => {
    throw new Error(`a test reached the network: ${String(input)}`);
  });
}

function served(options: Parameters<typeof createWorkflows>[1]) {
  const deps = {
    processWaiting: vi.fn(async () => undefined),
    housekeeping: vi.fn(async () => undefined),
  };
  const workflows = createWorkflows(deps, options);
  const app = new Hono();
  app.on(["GET", "POST", "PUT"], "/api/inngest", workflows.handler);
  return { app, deps, workflows };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const cloud = (fetchStub: typeof fetch) => ({
  isDev: false,
  eventKey: keys.INNGEST_EVENT_KEY,
  signingKey: keys.INNGEST_SIGNING_KEY,
  fetch: fetchStub,
});

/** Settings the SDK would read by itself, each with a value that must never be printed. */
const REDIRECTS: [string, string][] = [
  ["INNGEST_DEV", "http://dev-host.invalid:8288/PRIVATE-A"],
  ["INNGEST_DEV", "1"],
  ["INNGEST_BASE_URL", "http://base-host.invalid/PRIVATE-B"],
  ["INNGEST_API_BASE_URL", "http://api-host.invalid/PRIVATE-C"],
  ["INNGEST_EVENT_API_BASE_URL", "http://event-host.invalid/PRIVATE-D"],
];

describe("settings for Inngest", () => {
  it("refuses to start in production with QUEUE=inngest and no keys", () => {
    expect(() => loadConfig({ ...production, QUEUE: "inngest" } as NodeJS.ProcessEnv)).toThrow(
      /QUEUE=inngest needs these settings: INNGEST_EVENT_KEY, INNGEST_SIGNING_KEY/,
    );
    expect(() =>
      loadConfig({
        ...production,
        QUEUE: "inngest",
        INNGEST_EVENT_KEY: keys.INNGEST_EVENT_KEY,
      } as NodeJS.ProcessEnv),
    ).toThrow(/needs these settings: INNGEST_SIGNING_KEY/);
  });

  it("starts in production with both keys, and without them when the queue is inline", () => {
    const config = loadConfig({ ...production, ...keys, QUEUE: "inngest" } as NodeJS.ProcessEnv);
    expect(config.INNGEST_SIGNING_KEY).toBe(keys.INNGEST_SIGNING_KEY);
    expect(loadConfig(production as NodeJS.ProcessEnv).QUEUE).toBe("inline");
  });

  it("needs no keys outside production", () => {
    expect(loadConfig({ QUEUE: "inngest" } as NodeJS.ProcessEnv).QUEUE).toBe("inngest");
  });
});

describe("the Inngest endpoint", () => {
  it("runs nothing for an unsigned request in production", async () => {
    const fetchStub = noNetwork();
    const { app, deps } = served({
      isDev: false,
      eventKey: keys.INNGEST_EVENT_KEY,
      signingKey: keys.INNGEST_SIGNING_KEY,
      fetch: fetchStub,
    });

    expect((await app.request(RUN_URL, unsignedRun)).status).toBe(401);
    expect((await app.request("/api/inngest")).status).toBe(401);
    expect(deps.processWaiting).not.toHaveBeenCalled();
    expect(deps.housekeeping).not.toHaveBeenCalled();
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it("refuses a request signed with another key", async () => {
    const { app, deps } = served({
      isDev: false,
      eventKey: keys.INNGEST_EVENT_KEY,
      signingKey: keys.INNGEST_SIGNING_KEY,
      fetch: noNetwork(),
    });
    const response = await app.request(RUN_URL, {
      ...unsignedRun,
      headers: {
        ...unsignedRun.headers,
        "x-inngest-signature": `t=${Math.floor(Date.now() / 1000)}&s=${"ab".repeat(32)}`,
      },
    });
    expect(response.status).toBe(401);
    expect(deps.processWaiting).not.toHaveBeenCalled();
  });

  it("refuses an unsigned sync in production and calls nobody, whatever the environment says", async () => {
    // The SDK's default lets an unsigned PUT make the app register itself with its key.
    for (const ambient of [undefined, "true", "1"]) {
      if (ambient) {
        vi.stubEnv("INNGEST_ENABLE_UNAUTHED_SYNC", ambient);
      }
      const fetchStub = noNetwork();
      const { app } = served(cloud(fetchStub));
      const response = await app.request("https://caller-chosen.invalid/api/inngest", {
        method: "PUT",
        body: "{}",
      });
      expect(response.status).toBe(401);
      expect(fetchStub).not.toHaveBeenCalled();
    }
  });

  it("still lets a local dev server sync with an unsigned request", async () => {
    const fetchStub = vi.fn<typeof fetch>(
      async () => new Response(JSON.stringify({ ok: true, modified: true }), { status: 200 }),
    );
    const { app } = served({ isDev: true, fetch: fetchStub });
    const response = await app.request("/api/inngest", { method: "PUT", body: "{}" });
    expect(response.status).toBe(200);
    expect(fetchStub).toHaveBeenCalledTimes(1);
    expect(String(fetchStub.mock.calls[0]?.[0])).toBe("http://localhost:8288/fn/register");
  });

  it("tells Inngest and the log only fixed words when a run throws", async () => {
    const printed: string[] = [];
    for (const method of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, method).mockImplementation((...parts: unknown[]) => {
        printed.push(
          parts
            .map((part) =>
              part instanceof Error ? `${part.stack} ${String(part.cause)}` : JSON.stringify(part),
            )
            .join(" "),
        );
      });
    }
    const { app, deps } = served({ isDev: true, fetch: noNetwork() });
    deps.processWaiting.mockRejectedValue(
      new Error("Headers.append: Bearer SECRET-123 is an invalid header value"),
    );

    const response = await app.request(RUN_URL, unsignedRun);
    const body = await response.text();

    // The job is run for the customer, not for the event it names.
    expect(deps.processWaiting).toHaveBeenCalledWith("c1");
    // The step is reported as failed, which is what makes Inngest try it again.
    expect(body).toContain("StepError");
    expect(body).toContain(RUN_FAILED);
    expect(response.headers.get("x-inngest-no-retry")).not.toBe("true");
    expect(body).not.toContain("SECRET-123");
    expect(printed.join("\n")).not.toContain("SECRET-123");
    expect(JSON.stringify([...response.headers])).not.toContain("SECRET-123");
  });

  it("gives housekeeping's failure fixed words too", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { app, deps } = served({ isDev: true, fetch: noNetwork() });
    deps.housekeeping.mockRejectedValue(new Error("connect failed for postgres://u:SECRET-123@h"));
    const response = await app.request("/api/inngest?fnId=tirwen-housekeeping&stepId=step", {
      ...unsignedRun,
      body: JSON.stringify({ event: {}, events: [], steps: {}, ctx: { run_id: "r2", attempt: 0 } }),
    });
    const body = await response.text();
    expect(deps.housekeeping).toHaveBeenCalledTimes(1);
    expect(body).toContain("housekeeping failed");
    expect(body).not.toContain("SECRET-123");
  });

  it("offers both functions to a local dev server", async () => {
    vi.stubEnv("INNGEST_DEV", "0");
    const fetchStub = noNetwork();
    const { app } = served({ isDev: true, fetch: fetchStub });
    const response = await app.request("/api/inngest");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ mode: "dev", function_count: 2 });
    expect(fetchStub).not.toHaveBeenCalled();
  });
});

describe("the functions as Inngest is told about them", () => {
  it("one run at a time per customer, three attempts, and housekeeping each minute", () => {
    const { workflows } = served({ isDev: true, fetch: noNetwork() });
    const [processEvent, housekeeping] = workflows.functions;
    expect(processEvent?.opts).toMatchObject({
      id: "process-event",
      triggers: [{ event: EVENT_RECEIVED }],
      concurrency: { key: "event.data.customerId", limit: 1 },
      retries: 2,
    });
    expect(housekeeping?.opts).toMatchObject({
      id: "housekeeping",
      triggers: [{ cron: "* * * * *" }],
    });
  });
});

describe("the Inngest queue", () => {
  it("sends one event per job, with the event key from our settings", async () => {
    const fetchStub = vi.fn<typeof fetch>(
      async () => new Response(JSON.stringify({ ids: ["01TEST"], status: 200 }), { status: 200 }),
    );
    const { workflows } = served({
      isDev: false,
      eventKey: keys.INNGEST_EVENT_KEY,
      signingKey: keys.INNGEST_SIGNING_KEY,
      fetch: fetchStub,
    });

    await workflows.queue.enqueue({ eventId: "e1", customerId: "c1" });

    expect(fetchStub).toHaveBeenCalledTimes(1);
    const [url, init] = fetchStub.mock.calls[0] ?? [];
    expect(String(url)).toBe(`https://inn.gs/e/${keys.INNGEST_EVENT_KEY}`);
    const sent = JSON.parse(String(init?.body)) as { name: string; data: unknown }[];
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      name: EVENT_RECEIVED,
      data: { eventId: "e1", customerId: "c1" },
    });
  });
});

describe("the app with QUEUE=inngest", () => {
  let database: Database;
  beforeAll(async () => {
    database = await freshDatabase();
  });
  afterAll(async () => {
    await database.close();
  });

  it.each(REDIRECTS)(
    "refuses to start in production with %s in the environment, naming it and not its value",
    (name, value) => {
      vi.stubEnv(name, value);
      const config = loadConfig({ ...production, ...keys, QUEUE: "inngest" } as NodeJS.ProcessEnv);
      let said = "nothing was thrown";
      try {
        createTirwen(config, {
          database,
          adapters: { messaging: new FakeMessaging(), voice: new FakeVoice() },
        });
      } catch (error) {
        const thrown = error as Error;
        said = `${thrown.message} | ${thrown.stack} | ${String(thrown.cause)}`;
      }
      expect(said).toContain("production must not have these settings");
      expect(said).toMatch(new RegExp(`elsewhere: ${name}( |$)`, "m"));
      expect(said).not.toContain("PRIVATE");
      expect(said).not.toContain(".invalid");
    },
  );

  it("refuses as a settings problem, so the entry point prints the words", () => {
    const config = loadConfig({ ...production, ...keys, QUEUE: "inngest" } as NodeJS.ProcessEnv);
    // No real providers given.
    expect(() => createTirwen(config, { database })).toThrow(SettingsError);
    vi.stubEnv("INNGEST_BASE_URL", "http://base-host.invalid/PRIVATE-B");
    expect(() =>
      createTirwen(config, {
        database,
        adapters: { messaging: new FakeMessaging(), voice: new FakeVoice() },
      }),
    ).toThrow(SettingsError);
  });

  it("starts in development with those settings, which a local dev server may need", async () => {
    vi.stubEnv("INNGEST_DEV", "http://127.0.0.1:8288");
    vi.stubEnv("INNGEST_BASE_URL", "http://127.0.0.1:8288");
    const tirwen = createTirwen(loadConfig({ QUEUE: "inngest" } as NodeJS.ProcessEnv), {
      database,
    });
    expect((await tirwen.http.request("/api/inngest")).status).toBe(200);
  });

  it("refuses an unsigned sync in production and calls nobody", async () => {
    const fetchStub = noNetwork();
    vi.stubGlobal("fetch", fetchStub);
    vi.stubEnv("INNGEST_ENABLE_UNAUTHED_SYNC", "true");
    const config = loadConfig({ ...production, ...keys, QUEUE: "inngest" } as NodeJS.ProcessEnv);
    const tirwen = createTirwen(config, {
      database,
      adapters: { messaging: new FakeMessaging(), voice: new FakeVoice() },
    });
    const response = await tirwen.http.request("/api/inngest", { method: "PUT", body: "{}" });
    expect(response.status).toBe(401);
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it("checks signatures in production", async () => {
    const config = loadConfig({ ...production, ...keys, QUEUE: "inngest" } as NodeJS.ProcessEnv);
    const tirwen = createTirwen(config, {
      database,
      adapters: { messaging: new FakeMessaging(), voice: new FakeVoice() },
    });
    expect((await tirwen.http.request(RUN_URL, unsignedRun)).status).toBe(401);
    expect((await tirwen.http.request("/api/inngest")).status).toBe(401);
  });

  it("serves a local dev server in development without INNGEST_DEV", async () => {
    const config = loadConfig({ QUEUE: "inngest" } as NodeJS.ProcessEnv);
    const tirwen = createTirwen(config, { database });
    const response = await tirwen.http.request("/api/inngest");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ mode: "dev", function_count: 2 });
  });
});
