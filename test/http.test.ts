import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTirwen } from "../src/app.js";
import { FakeMessaging, FakeVoice } from "../src/channels/fake.js";
import { loadConfig } from "../src/config.js";
import type { Database } from "../src/db/client.js";
import { freshDatabase, newPhone } from "./helpers.js";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

const devConfig = () =>
  loadConfig({ TIRWEN_ENV: "development", SIGNUP_REQUIRED: "off" } as NodeJS.ProcessEnv);
const productionConfig = () =>
  loadConfig({
    TIRWEN_ENV: "production",
    DATABASE_URL: "postgres://unused",
    TIRWEN_VAULT_KEY: Buffer.alloc(32, 7).toString("base64"),
    OPENAI_API_KEY: "unused",
    PUBLIC_BASE_URL: "https://tirwen.test",
  } as NodeJS.ProcessEnv);

describe("web server", () => {
  it("answers the health check", async () => {
    const tirwen = createTirwen(devConfig(), { database });
    const response = await tirwen.http.request("/health");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
  });

  it("runs a text end to end through the development endpoints, with the demo model", async () => {
    const tirwen = createTirwen(devConfig(), { database });
    const phone = newPhone();
    const sent = await tirwen.http.request("/dev/text", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        from: phone,
        body: "Can you get me a gel mani at Halo Nails this week? After 5 works. Their number is +15550100199",
      }),
    });
    expect(sent.status).toBe(200);
    expect(((await sent.json()) as { status: string }).status).toBe("accepted");

    const outbox = (await (await tirwen.http.request("/dev/outbox")).json()) as {
      texts: { to: string; body: string }[];
      calls: { callId: string; brief: { businessName: string; openingLine: string } }[];
    };
    expect(outbox.calls).toHaveLength(1);
    expect(outbox.calls[0]?.brief.businessName).toBe("Halo Nails");
    expect(outbox.texts).toEqual([{ to: phone, channel: "imessage", body: "On it. Calling now." }]);

    const ended = await tirwen.http.request("/dev/call-ended", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        callId: outbox.calls[0]?.callId,
        result: "booked",
        summary: "Booked. Thursday at 5:30 with Kim, gel manicure, $45.",
      }),
    });
    expect(ended.status).toBe(200);
    const after = (await (await tirwen.http.request("/dev/outbox")).json()) as {
      texts: { body: string }[];
    };
    expect(after.texts.at(-1)?.body).toBe("Booked. Thursday at 5:30 with Kim, gel manicure, $45.");
  });

  it("rejects a malformed development request", async () => {
    const tirwen = createTirwen(devConfig(), { database });
    const response = await tirwen.http.request("/dev/text", { method: "POST", body: "not json" });
    expect(response.status).toBe(400);
  });

  it("refuses to start in production on stand-in providers", () => {
    expect(() => createTirwen(productionConfig(), { database })).toThrow(
      /needs real texting and voice providers/,
    );
  });

  it("has no development endpoints in production", async () => {
    const tirwen = createTirwen(productionConfig(), {
      database,
      adapters: { messaging: new FakeMessaging(), voice: new FakeVoice() },
    });
    expect((await tirwen.http.request("/dev/outbox")).status).toBe(404);
    expect((await tirwen.http.request("/dev/text", { method: "POST" })).status).toBe(404);
    expect((await tirwen.http.request("/health")).status).toBe(200);
  });
});
