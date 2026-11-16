// Pages for reading conversations and how each reply was reached, on the developer's own
// machine. They read across customers, so they use the cross-customer scope: this file is
// on the short list in test/architecture.test.ts for that reason alone. It is registered
// only when TIRWEN_ENV is "development" (src/app.ts) and never in production.
//
// Everything shown is untrusted: her words, a business's words and the model's words. So
// every value is escaped, the pages carry no script, and the headers forbid any.

import { and, asc, count, desc, eq, isNull, max } from "drizzle-orm";
import type { Context, Hono } from "hono";
import type { Db } from "../db/client.js";
import { customerIdentities, customers, events, messages, runSteps, runs } from "../db/schema.js";
import { systemRun } from "../db/scope.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The most of each kind one page shows, so a long history cannot make a page without end. */
const MAX_CUSTOMERS = 200;
const MAX_MESSAGES = 500;
const MAX_RUNS = 500;
const MAX_STEPS = 5000;

export type RunLabel = "booking" | "shopping" | "tracking" | "remembering" | "talk only";

const LABEL_TOOLS: [RunLabel, readonly string[]][] = [
  // Moving a booking is find_open_times and then book_offer, so it is booking too. So is
  // finding a place to book at, and phoning the one she picked.
  [
    "booking",
    [
      "find_open_times",
      "book_offer",
      "book_by_phone",
      "cancel_booking",
      "find_places",
      "call_place",
    ],
  ],
  ["shopping", ["propose_payment", "find_products", "show_products", "make_pictures"]],
  [
    "tracking",
    [
      "create_task",
      "set_upkeep",
      "her_bookings",
      "add_own_entry",
      "change_own_entry",
      "remove_own_entry",
      // Setting up or stopping something code will text her about later.
      "stop_upkeep",
      "watch_open_times",
      "stop_watch",
    ],
  ],
  // Deleting her kept pictures is about what Tirwen holds for her, so it is counted here.
  // Looking at a photo she sent is about what Tirwen holds for her too.
  [
    "remembering",
    [
      "update_card",
      "add_business",
      "remember_observation",
      "delete_my_pictures",
      "look_at_pictures",
    ],
  ],
];

/**
 * What a run was for, read from the tools it used. The first kind in the order above
 * wins, so a run that booked and also saved a fact counts as booking.
 */
export function runLabel(toolsUsed: readonly string[]): RunLabel {
  for (const [label, names] of LABEL_TOOLS) {
    if (toolsUsed.some((name) => names.includes(name))) {
      return label;
    }
  }
  return "talk only";
}

/** A phone number with every digit but the last three hidden. */
export function maskPhone(phone: string): string {
  const digits = phone.replace(/\D/g, "").length;
  let seen = 0;
  return phone.replace(/\d/g, (digit) => {
    seen += 1;
    return seen > digits - 3 ? digit : "*";
  });
}

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

const STYLE = `body{font-family:system-ui,sans-serif;background:#faf9f5;color:#141413;max-width:60rem;margin:2rem auto;padding:0 1rem;line-height:1.45}
a{color:#c15f3c}table{border-collapse:collapse;width:100%}th,td{text-align:left;padding:.4rem .6rem;border-bottom:1px solid #e3e0d6}
pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#f0eee6;padding:.6rem;border-radius:6px;margin:.3rem 0;font-size:.85rem}
.msg{margin:1rem 0;padding:.6rem .8rem;border-radius:10px}.in{background:#fff;border:1px solid #e3e0d6}.out{background:#f3e4dc;margin-left:3rem}
.meta{font-size:.8rem;color:#6b6a63}.run{margin:.4rem 0 1rem 1.5rem;padding:.5rem .8rem;border-left:3px solid #c15f3c}
.label{display:inline-block;background:#c15f3c;color:#fff;border-radius:999px;padding:0 .6rem;font-size:.8rem}.step{margin:.5rem 0}`;

function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)}</title>
<style>${STYLE}</style>
</head>
<body>
${body}
</body>
</html>`;
}

function guard(c: Context): void {
  // No script, no outside resource and no copy kept by the browser. The inline style is
  // this file's own constant.
  c.header("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'");
  c.header("X-Content-Type-Options", "nosniff");
  c.header("Cache-Control", "no-store");
}

function send(c: Context, html: string, status: 200 | 404 = 200): Response {
  guard(c);
  return c.html(html, status);
}

function notFound(c: Context): Response {
  return send(c, page("Not found", "<h1>Not found</h1>"), 404);
}

function pre(value: unknown): string {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  return `<pre>${escapeHtml(text ?? "")}</pre>`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

type StepRow = typeof runSteps.$inferSelect;
type RunRow = typeof runs.$inferSelect;

function toolCallsOf(step: StepRow): { name: string; arguments: unknown }[] {
  const list = step.content.toolCalls;
  if (!Array.isArray(list)) {
    return [];
  }
  return list.flatMap((entry) =>
    isRecord(entry) && typeof entry.name === "string"
      ? [{ name: entry.name, arguments: entry.arguments }]
      : [],
  );
}

/**
 * The tools a run used: from its recorded steps when it has any, and otherwise from the
 * list code wrote on the run itself, which is all an older run has.
 */
export function toolsOfRun(outcome: string | null, steps: readonly StepRow[]): string[] {
  const traced = steps.filter((step) => step.kind === "model").flatMap(toolCallsOf);
  if (traced.length > 0) {
    return traced.map((entry) => entry.name);
  }
  return (
    (outcome ?? "")
      .split(" | ")[0]
      ?.split(", ")
      .filter((name) => /^[a-z_]+$/.test(name)) ?? []
  );
}

/** What stands over the note code wrote for a run, where a run's context is shown. */
export const STATE_LABEL =
  "written by code for this run, not a message from her: the time and what the model was told it knows";

function renderStep(step: StepRow): string {
  // Which model answered, where the step says. Steps from before 2026-11-15 do not.
  const by = typeof step.content.model === "string" ? ` by ${escapeHtml(step.content.model)}` : "";
  const setAside = step.kind === "model_set_aside";
  const head = `<div class="meta">step ${step.step}: ${
    setAside ? "answer set aside" : escapeHtml(step.kind)
  }${by}${step.toolName ? ` (${escapeHtml(step.toolName)})` : ""}</div>${
    setAside
      ? '<div class="meta"><strong>Not carried out and not sent.</strong> This answer asked for a tool that acts, so the step was asked again of the acting model. Its answer is the next step.</div>'
      : ""
  }`;
  if (typeof step.content.omitted === "string") {
    return `<div class="step">${head}${pre(
      `${step.content.omitted} (${String(step.content.length)} characters)`,
    )}</div>`;
  }
  if (step.kind === "context") {
    // The note code wrote for the run is set apart, so a reader cannot take it for one of
    // her messages. A run from before 2026-11-16 has none: its state was in the rules.
    const given = Array.isArray(step.content.messages) ? step.content.messages : [];
    const isState = (entry: unknown) => isRecord(entry) && entry.role === "state";
    const said = given.filter((entry) => !isState(entry));
    const notes = given
      .filter(isState)
      .map(
        (entry) =>
          `<div class="meta">${STATE_LABEL}</div>${pre(isRecord(entry) ? entry.content : "")}`,
      );
    return `<div class="step"><details><summary>Context given to the model</summary><div class="meta">the rules, the same for every customer</div>${pre(
      step.content.system,
    )}<div class="meta">the conversation as the model was given it</div>${pre(
      Array.isArray(step.content.messages) ? said : step.content.messages,
    )}${notes.join("")}</details></div>`;
  }
  if (step.kind === "model" || setAside) {
    const text =
      typeof step.content.text === "string" && step.content.text
        ? `<div class="meta">the model's text</div>${pre(step.content.text)}`
        : "";
    const used = toolCallsOf(step)
      .map(
        (entry) =>
          `<div class="meta">${setAside ? "tool call asked for, not made" : "tool call"}: ${escapeHtml(entry.name)}</div>${pre(entry.arguments)}`,
      )
      .join("");
    return `<div class="step">${head}${text}${used}</div>`;
  }
  return `<div class="step">${head}${pre(step.content.output)}</div>`;
}

function renderRun(run: RunRow, steps: readonly StepRow[]): string {
  const usage = run.usage ?? {};
  const facts = [
    `model ${run.model}`,
    `started by ${run.trust}`,
    `${run.steps} model turns`,
    `${usage.inputTokens ?? 0} tokens in`,
    `${usage.outputTokens ?? 0} tokens out`,
    // Parts of the tokens in. Left out for a run whose model did not say.
    ...(usage.cachedInputTokens === undefined
      ? []
      : [`${usage.cachedInputTokens} of them read from the prompt cache`]),
    ...(usage.cacheWriteTokens === undefined
      ? []
      : [`${usage.cacheWriteTokens} of them written to it`]),
    // Per model, so the cost of each can be told apart. Older runs have totals only.
    ...Object.entries(usage.byModel ?? {}).map(
      ([model, counts]) => `${model}: ${counts.inputTokens} in, ${counts.outputTokens} out`,
    ),
    run.finishedAt ? `finished ${run.finishedAt.toISOString()}` : "not finished",
  ];
  return `<div class="run"><span class="label">${escapeHtml(
    runLabel(toolsOfRun(run.outcome, steps)),
  )}</span> <span class="meta">${escapeHtml(facts.join(" | "))}</span>
<div class="meta">outcome: ${escapeHtml(run.outcome ?? "none recorded")}</div>
${steps.length > 0 ? steps.map(renderStep).join("\n") : '<div class="meta">no steps were recorded for this run</div>'}
</div>`;
}

/** Adds the two pages to the app. Call it only in development. */
export function registerDevViewer(app: Hono, db: Db): void {
  // Set before a handler runs, so that an answer the app's error handler makes for one
  // of these pages carries the same headers as the page would have.
  for (const path of ["/dev/conversations", "/dev/conversations/*"]) {
    app.use(path, async (c, next) => {
      guard(c);
      await next();
    });
  }
  app.get("/dev/conversations", async (c) => {
    const rows = await systemRun(db, async (tx) => {
      // A customer who switched the use of her conversations off is not listed. Past the
      // limit, the newest customers are the ones shown.
      const listed = await tx
        .select({ id: customers.id })
        .from(customers)
        .where(isNull(customers.improvementOffAt))
        .orderBy(desc(customers.createdAt))
        .limit(MAX_CUSTOMERS);
      const out: { id: string; phone: string; last: Date | null; total: number }[] = [];
      for (const customer of listed) {
        const [identity] = await tx
          .select({ value: customerIdentities.value })
          .from(customerIdentities)
          .where(
            and(
              eq(customerIdentities.customerId, customer.id),
              eq(customerIdentities.kind, "phone"),
            ),
          )
          .limit(1);
        const [stats] = await tx
          .select({ last: max(messages.createdAt), total: count() })
          .from(messages)
          .where(eq(messages.customerId, customer.id));
        out.push({
          id: customer.id,
          phone: identity ? maskPhone(identity.value) : "(no number)",
          last: stats?.last ?? null,
          total: stats?.total ?? 0,
        });
      }
      return out;
    });
    const lines = rows
      .sort((a, b) => (b.last?.getTime() ?? 0) - (a.last?.getTime() ?? 0))
      .map(
        (row) =>
          `<tr><td><a href="/dev/conversations/${escapeHtml(row.id)}">${escapeHtml(
            row.phone,
          )}</a></td><td>${escapeHtml(row.last?.toISOString() ?? "never")}</td><td>${row.total}</td></tr>`,
      )
      .join("\n");
    return send(
      c,
      page(
        "Conversations",
        `<h1>Conversations</h1>
<p class="meta">Development only. Customers who switched off the use of their conversations are not listed.</p>
<table><tr><th>Customer</th><th>Last message</th><th>Messages</th></tr>
${lines}
</table>`,
      ),
    );
  });

  app.get("/dev/conversations/:customerId", async (c) => {
    const customerId = c.req.param("customerId");
    if (!UUID.test(customerId)) {
      return notFound(c);
    }
    const found = await systemRun(db, async (tx) => {
      const [customer] = await tx
        .select({ id: customers.id })
        .from(customers)
        .where(and(eq(customers.id, customerId), isNull(customers.improvementOffAt)))
        .limit(1);
      if (!customer) {
        // Unknown, or she switched the use off. The two are answered alike.
        return undefined;
      }
      const thread = await tx
        .select()
        .from(messages)
        .where(eq(messages.customerId, customerId))
        .orderBy(asc(messages.seq))
        .limit(MAX_MESSAGES);
      const started = await tx
        .select({ run: runs, payload: events.payload, type: events.type })
        .from(runs)
        .innerJoin(events, eq(runs.eventId, events.id))
        .where(eq(runs.customerId, customerId))
        .orderBy(asc(runs.startedAt))
        .limit(MAX_RUNS);
      const steps = await tx
        .select()
        .from(runSteps)
        .where(eq(runSteps.customerId, customerId))
        .orderBy(asc(runSteps.createdAt), asc(runSteps.step))
        .limit(MAX_STEPS);
      return { thread, started, steps };
    });
    if (!found) {
      return notFound(c);
    }

    const stepsByRun = new Map<string, StepRow[]>();
    for (const step of found.steps) {
      const list = stepsByRun.get(step.runId) ?? [];
      list.push(step);
      stepsByRun.set(step.runId, list);
    }
    for (const list of stepsByRun.values()) {
      list.sort((a, b) => a.step - b.step);
    }
    // A stored message of hers carries the provider's name and id for it, and so does the
    // event that started its run. That pair is how a run is put under her message.
    const runsByMessage = new Map<string, RunRow[]>();
    for (const { run, payload, type } of found.started) {
      const key =
        type === "message.received" &&
        typeof payload.source === "string" &&
        typeof payload.externalId === "string"
          ? `${payload.source}:${payload.externalId}`
          : undefined;
      if (key === undefined) {
        continue;
      }
      const list = runsByMessage.get(key) ?? [];
      list.push(run);
      runsByMessage.set(key, list);
    }

    const shown = new Set<string>();
    const body = found.thread
      .map((message) => {
        const hers = message.direction === "in";
        const under =
          hers && message.externalId ? (runsByMessage.get(message.externalId) ?? []) : [];
        for (const run of under) {
          shown.add(run.id);
        }
        return `<div class="msg ${hers ? "in" : "out"}"><div class="meta">${
          hers ? "her" : "Tirwen"
        } | ${escapeHtml(message.createdAt.toISOString())}</div>${pre(message.body)}</div>
${under.map((run) => renderRun(run, stepsByRun.get(run.id) ?? [])).join("\n")}`;
      })
      .join("\n");
    const rest = found.started.map((entry) => entry.run).filter((run) => !shown.has(run.id));
    const restHtml =
      rest.length > 0
        ? `<h2>Runs not started by a text shown above</h2>
${rest.map((run) => renderRun(run, stepsByRun.get(run.id) ?? [])).join("\n")}`
        : "";
    return send(
      c,
      page(
        "Conversation",
        `<p><a href="/dev/conversations">All conversations</a></p>
<h1>Conversation</h1>
${body}
${restHtml}`,
      ),
    );
  });
}
