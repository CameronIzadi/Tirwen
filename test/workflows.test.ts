import { Hono } from "hono";
import { serve as inngestServe } from "inngest/hono";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createMetis } from "../src/app.js";
import { FakeMessaging, FakeVoice } from "../src/channels/fake.js";
import { loadConfig } from "../src/config.js";
import type { Database } from "../src/db/client.js";
import { createWorkflows, EVENT_RECEIVED } from "../src/workflows/inngest.js";
import { freshDatabase } from "./helpers.js";

const production = {
  METIS_ENV: "production",
  DATABASE_URL: "postgres://unused",
  METIS_VAULT_KEY: Buffer.alloc(32, 7).toString("base64"),
  OPENAI_API_KEY: "unused",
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
const RUN_URL = "/api/inngest?fnId=metis-process-event&stepId=step";

/** Fails the test if the SDK tries to reach the network. */
function noNetwork() {
  return vi.fn<typeof fetch>(async (input) => {
    throw new Error(`a test reached the network: ${String(input)}`);
  });
}

function served(options: Parameters<typeof createWorkflows>[1]) {
  const deps = {
    processEvent: vi.fn(async () => undefined),
    housekeeping: vi.fn(async () => undefined),
  };
  const workflows = createWorkflows(deps, options);
  const app = new Hono();
  app.on(
    ["GET", "POST", "PUT"],
    "/api/inngest",
    inngestServe({ client: workflows.inngest, functions: workflows.functions }),
  );
  return { app, deps, workflows };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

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
  it("runs nothing for an unsigned request in production, even with INNGEST_DEV=1 set", async () => {
    // Left to itself the SDK reads INNGEST_DEV and stops checking signatures.
    vi.stubEnv("INNGEST_DEV", "1");
    const fetchStub = noNetwork();
    const { app, deps } = served({
      isDev: false,
      eventKey: keys.INNGEST_EVENT_KEY,
      signingKey: keys.INNGEST_SIGNING_KEY,
      fetch: fetchStub,
    });

    expect((await app.request(RUN_URL, unsignedRun)).status).toBe(401);
    expect((await app.request("/api/inngest")).status).toBe(401);
    expect(deps.processEvent).not.toHaveBeenCalled();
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
    expect(deps.processEvent).not.toHaveBeenCalled();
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

  it("checks signatures in production whatever INNGEST_DEV says", async () => {
    vi.stubEnv("INNGEST_DEV", "1");
    const config = loadConfig({ ...production, ...keys, QUEUE: "inngest" } as NodeJS.ProcessEnv);
    const metis = createMetis(config, {
      database,
      adapters: { messaging: new FakeMessaging(), voice: new FakeVoice() },
    });
    expect((await metis.http.request(RUN_URL, unsignedRun)).status).toBe(401);
    expect((await metis.http.request("/api/inngest")).status).toBe(401);
  });

  it("serves a local dev server in development without INNGEST_DEV", async () => {
    const config = loadConfig({ QUEUE: "inngest" } as NodeJS.ProcessEnv);
    const metis = createMetis(config, { database });
    const response = await metis.http.request("/api/inngest");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ mode: "dev", function_count: 2 });
  });
});
