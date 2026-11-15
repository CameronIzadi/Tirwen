import { type Handler, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import { routePath } from "hono/route";
import { z } from "zod";
import { renderApprovalPage, renderResultPage } from "../approvals/page.js";
import type { Approvals } from "../approvals/service.js";
import type { FakeMessaging, FakeVoice } from "../channels/fake.js";
import { readLinqEvent, verifyLinqSignature } from "../channels/linq.js";
import type { Db } from "../db/client.js";
import type { Router } from "../events/router.js";
import type { PictureIntake } from "../pictures/intake.js";
import { type AccountHttpDeps, registerAccount } from "./account.js";
import { registerDevViewer } from "./dev-viewer.js";

export interface HttpDeps {
  router: Router;
  approvals: Approvals;
  /**
   * Present only in development: endpoints that stand in for the providers. `messaging` is
   * left out when a real texting provider is connected, and then nobody can pose as a
   * customer here.
   */
  dev?: { messaging?: FakeMessaging | undefined; voice: FakeVoice } | undefined;
  /**
   * Present only when TIRWEN_ENV is "development": the pages for reading conversations and
   * how each reply was reached. Unlike `dev`, it is there with Linq connected too, because
   * it only reads.
   */
  devViewer?: { db: Db } | undefined;
  /** Present only when Linq is connected: what its webhook route checks deliveries against. */
  linq?: { webhookSecret: string; ourNumber: string } | undefined;
  /**
   * Told when the texting provider reports, in a delivery that passed its signature check,
   * that a text it had taken did not reach her. Given the provider's id for that text.
   */
  onDeliveryFailed?: ((providerRef: string) => Promise<unknown>) | undefined;
  /**
   * Present only where her pictures can be kept: fetches the photos of a text once, on
   * arrival. Left out, a text's attachments are counted as not kept.
   */
  pictures?: PictureIntake | undefined;
  /** The website: the start page, signing up, signing in and her settings. */
  account?: AccountHttpDeps | undefined;
  /** The app's clock. Defaults to the system's. */
  now?: (() => Date) | undefined;
  /** Present only when Inngest is in use: its handler for /api/inngest. */
  inngestHandler?: Handler | undefined;
}

const LINQ_MAX_BODY_BYTES = 1024 * 1024;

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

  // One place for every failure in a handler. An error from the database carries the row
  // it was writing, which can be her text and number, and a path can hold an approval
  // token. So the log gets the method, the route as it was registered and the error's
  // class, and never the error's words, its cause, its stack or the path as requested.
  app.onError((error, c) => {
    if (error instanceof HTTPException) {
      // Hono's own refusals, such as a body over the limit, carry their fixed answer.
      return error.getResponse();
    }
    const kind = error instanceof Error ? error.constructor.name : typeof error;
    console.error(
      `http: ${c.req.method} ${routePath(c, -1)} failed (${/^\w{1,60}$/.test(kind) ? kind : "Error"})`,
    );
    return c.json({ error: "internal error" }, 500);
  });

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

  // Provider webhooks, one route per provider. Each checks the provider's signature before
  // it calls router.ingestExternal: the router trusts the sender's number it is given.
  // Texting through Linq is here. Voice and email routes are still to come.
  if (deps.linq) {
    const linq = deps.linq;
    const now = deps.now ?? (() => new Date());

    app.post(
      "/webhooks/linq",
      // Turned away before any work is spent hashing it. Linq's payloads are a few kilobytes.
      bodyLimit({ maxSize: LINQ_MAX_BODY_BYTES }),
      async (c) => {
        const body = new Uint8Array(await c.req.arrayBuffer());
        if (body.byteLength > LINQ_MAX_BODY_BYTES) {
          // The check above trusts a Content-Length header when there is one.
          return c.json({ error: "the body is too large" }, 413);
        }
        const verified = verifyLinqSignature({
          secret: linq.webhookSecret,
          id: c.req.header("webhook-id"),
          timestamp: c.req.header("webhook-timestamp"),
          signature: c.req.header("webhook-signature"),
          body,
          now: now(),
        });
        if (!verified.ok) {
          // One fixed answer, so a caller cannot learn which check it failed. Nothing from
          // an unverified body is parsed, logged or stored. The reason is our own fixed
          // words, kept in our log so that a wrong secret can be told from a quiet line.
          console.warn(`linq: webhook refused: ${verified.reason}`);
          return c.json({ error: "unauthorized" }, 401);
        }

        let payload: unknown;
        try {
          payload = JSON.parse(Buffer.from(body).toString("utf8"));
        } catch {
          return c.json({ error: "the body is not JSON" }, 400);
        }
        const read = readLinqEvent(payload, { ourNumber: linq.ourNumber, now: now() });

        if (read.kind === "ignored") {
          if (read.failed) {
            // Linq accepted a text and then could not deliver it. The action stays recorded
            // as sent, because it did go out. That it did not arrive is recorded beside
            // it, so that nothing goes on resting on a text she never got. If this throws,
            // onError answers 500 and Linq sends the report again.
            console.warn(
              `linq: message.failed for message ${read.failed.messageId}, code ${read.failed.code}`,
            );
            await deps.onDeliveryFailed?.(read.failed.messageId);
          }
          // Acknowledged, so that Linq does not send it again. The reason is fixed words.
          console.info(`linq: event ignored: ${read.reason}`);
          return c.json({ status: "ignored" });
        }
        if (read.kind === "unreadable") {
          // An error answer makes Linq retry for its 30 minutes and shows the failure on
          // Linq's side. A 200 here would make her message vanish in silence.
          console.error(`linq: could not read event ${read.eventId}: ${read.reason}`);
          return c.json({ error: "the event could not be read" }, 500);
        }
        // If this throws, onError answers 500 and Linq retries. The router's dedupe key
        // drops the repeat if the first try was stored after all.
        // Her photos are fetched now, before the event is stored: the event holds their
        // ids and never their addresses. The count is held to what an event may carry.
        // The router is asked first what it would do with this text. For a number it would
        // turn away, or a delivery it already has, nothing is fetched: a stranger's
        // photo costs nothing and leaves nothing, here or at the provider. Its
        // attachments are then only counted. The question is its own short transaction,
        // so none is held open while pictures are fetched.
        const fetchThem =
          read.attachments > 0 && deps.pictures !== undefined
            ? (await deps.router.foresee(read.event)) === "take"
            : false;
        const taken =
          fetchThem && deps.pictures
            ? await deps.pictures.take(read.media, read.attachments)
            : undefined;
        const notKept = Math.min(taken ? taken.notKept : read.attachments, 1000);
        const event = {
          ...read.event,
          ...(taken && taken.pictures.length > 0 ? { pictures: taken.pictures } : {}),
          ...(notKept > 0 ? { attachmentsNotKept: notKept } : {}),
        };
        // If the router throws, the pictures stay where they are. It may have stored the
        // event before it threw, and Linq will deliver again: a stored event must not name
        // pictures that are gone. If no run claims them, the hourly sweep of the incoming
        // area clears them.
        const result = await deps.router.ingestExternal(event);
        if (taken) {
          // The router's answer when the text was handed over is the one that counts. A
          // text it did not take after all (a repeat, a sender it turned away, because
          // something changed since it was asked) has its pictures deleted here.
          await deps.pictures?.settle(taken, result.status === "accepted");
        }
        console.info(
          `linq: text received, ${result.status}${result.status === "dropped" ? `: ${result.reason}` : ""}`,
        );
        // Linq is told the outcome and not our ids.
        return c.json(
          result.status === "dropped"
            ? { status: result.status, reason: result.reason }
            : { status: result.status },
        );
      },
    );
  }

  if (deps.dev?.messaging) {
    // Pretend a customer sent a text. Anyone who can reach this can pose as any customer,
    // so it exists only in development with the texting stand-in, and the server then
    // listens on localhost.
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
  }

  if (deps.dev) {
    const dev = deps.dev;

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
        // Texts sent through a real provider are not held here.
        texts: (dev.messaging?.sent ?? []).map((entry) => entry.message),
        calls: dev.voice.calls.map((entry) => ({ callId: entry.brief.callId, brief: entry.brief })),
      }),
    );
  }

  if (deps.devViewer) {
    registerDevViewer(app, deps.devViewer.db);
  }

  if (deps.account) {
    registerAccount(app, deps.account);
  }

  return app;
}
