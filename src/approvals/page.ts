import type { ApprovalView } from "./service.js";

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function dollars(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

function shell(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)}</title>
<style>
  body { margin: 0; background: #faf9f5; color: #141413; font: 17px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; }
  main { max-width: 26rem; margin: 0 auto; padding: 2.5rem 1.25rem; }
  h1 { font-size: 1.4rem; line-height: 1.2; margin: 0 0 1rem; }
  p, li { color: #4c4b45; }
  ul { padding-left: 1.1rem; }
  .amount { font-size: 1.6rem; font-weight: 600; color: #141413; margin: 0 0 1rem; }
  button { width: 100%; padding: 0.9rem 1rem; border: 0; border-radius: 10px; background: #c15f3c; color: #fff; font: inherit; font-weight: 600; }
  .small { font-size: 0.85rem; color: #6b6a64; }
</style>
</head>
<body><main>${body}</main></body>
</html>`;
}

/** The approval page. Every word on it comes from the stored approval, placed here by code. */
export function renderApprovalPage(view: ApprovalView): string {
  const lines = view.summary.lines.map((line) => `<li>${escapeHtml(line)}</li>`).join("");
  const amount =
    view.summary.amountCents === undefined
      ? ""
      : `<p class="amount">${dollars(view.summary.amountCents)}</p>`;
  const details = `<h1>${escapeHtml(view.summary.title)}</h1>${amount}<ul>${lines}</ul>`;
  if (view.state === "used") {
    return shell(
      "Already approved",
      `${details}<p>This was already approved. Nothing more to do.</p>`,
    );
  }
  if (view.state === "expired") {
    return shell(
      "Link expired",
      `${details}<p>This link has expired. Text Tirwen and it will send a new one.</p>`,
    );
  }
  return shell(
    "Approve",
    `${details}<form method="post"><button type="submit">Approve</button></form>
<p class="small">The link works once. Anyone who has it can approve, so do not forward it.</p>`,
  );
}

export function renderResultPage(
  outcome: "approved" | "not_found" | "used" | "expired" | "no_longer_waiting" | "changed",
): string {
  const text: Record<typeof outcome, [string, string]> = {
    approved: ["Approved", "Done. Tirwen will take it from here and text you what happens."],
    not_found: ["Link not found", "This link is not valid. Text Tirwen for a new one."],
    used: ["Already approved", "This was already approved. Nothing more to do."],
    expired: ["Link expired", "This link has expired. Text Tirwen and it will send a new one."],
    no_longer_waiting: ["No longer needed", "This request is no longer waiting for approval."],
    changed: [
      "Something changed",
      "The details changed since this link was sent, so nothing was approved. Text Tirwen to ask again.",
    ],
  };
  const [title, message] = text[outcome];
  return shell(title, `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>`);
}
