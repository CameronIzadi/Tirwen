import { type Handler, Hono } from "hono";
import { z } from "zod";
import { renderApprovalPage, renderResultPage } from "../approvals/page.js";
import type { Approvals } from "../approvals/service.js";
import type { FakeMessaging, FakeVoice } from "../channels/fake.js";
import type { Router } from "../events/router.js";

export interface HttpDeps {
  router: Router;
  approvals: Approvals;
  /** Present only in development: endpoints that stand in for the texting and voice providers. */
  dev?: { messaging: FakeMessaging; voice: FakeVoice } | undefined;
  /** Present only when Inngest is in use: its handler for /api/inngest. */
  inngestHandler?: Handler | undefined;
}

const DevText = z.object({
  from: z.string(),
  body: z.string(),
  channel: z.enum(["imessage", "sms"]).optional(),
  externalId: z.string().optional(),
});

const DevCallEnded = z.object({
  callId: z.string(),
  result: z.enum(["booked", "no_answer", "declined", "needs_card", "other"]),
  summary: z.string(),
});

export function createHttpApp(deps: HttpDeps): Hono {
  const app = new Hono();

  app.get("/health", (c) => c.json({ ok: true }));

  // The approval page. Code builds it from the stored approval.
  app.get("/a/:token", async (c) => {
    const view = await deps.approvals.view(c.req.param("token"));
    if (!view) {
      return c.html(renderResultPage("not_found"), 404);
    }
    return c.html(renderApprovalPage(view));
  });

  // The tap. It releases the one stored action and nothing else.
  app.post("/a/:token", async (c) => {
    const result = await deps.approvals.redeem(c.req.param("token"));
    if (result.ok || result.reason === "used") {
      // Queue the release. On a second tap this is a repeat and is dropped, unless the
      // first tap's queueing was lost to a crash, in which case this is what recovers it.
      await deps.router.ingest({
        type: "approval.granted",
        source: "approval",
        externalId: result.approvalId,
        customerId: result.customerId,
        actionId: result.actionId,
      });
    }
    if (!result.ok) {
      const status = result.reason === "not_found" ? 404 : 409;
      return c.html(renderResultPage(result.reason), status);
    }
    return c.html(renderResultPage("approved"));
  });

  if (deps.inngestHandler) {
    app.on(["GET", "POST", "PUT"], "/api/inngest", deps.inngestHandler);
  }

  // Real provider webhooks (texting, voice, email) will be added here, one route per
  // provider. Each must check the provider's signature before calling router.ingestExternal:
  // the router trusts the sender's number it is given.

  if (deps.dev) {
    const dev = deps.dev;

    // Pretend a customer sent a text. Anyone who can reach this can pose as any customer,
    // so these routes exist only in development, and the server then listens on localhost.
    app.post("/dev/text", async (c) => {
      const input = DevText.safeParse(await c.req.json().catch(() => undefined));
      if (!input.success) {
        return c.json({ error: "send JSON with from and body" }, 400);
      }
      const result = await deps.router.ingestExternal({
        type: "message.received",
        source: "dev",
        externalId:
          input.data.externalId ?? `dev-${Date.now()}-${Math.random().toString(36).slice(2)}`,
        channel: input.data.channel ?? "imessage",
        from: input.data.from,
        body: input.data.body,
      });
      return c.json(result);
    });

    // Pretend a booking call ended.
    app.post("/dev/call-ended", async (c) => {
      const input = DevCallEnded.safeParse(await c.req.json().catch(() => undefined));
      if (!input.success) {
        return c.json({ error: "send JSON with callId, result and summary" }, 400);
      }
      const result = await deps.router.ingestExternal({
        type: "call.ended",
        source: "dev",
        externalId: `ended-${input.data.callId}`,
        callId: input.data.callId,
        outcome: { result: input.data.result, summary: input.data.summary },
      });
      return c.json(result);
    });

    // See what the stand-in providers were asked to send.
    app.get("/dev/outbox", (c) =>
      c.json({
        texts: dev.messaging.sent.map((entry) => entry.message),
        calls: dev.voice.calls.map((entry) => ({ callId: entry.brief.callId, brief: entry.brief })),
      }),
    );
  }

  return app;
}
