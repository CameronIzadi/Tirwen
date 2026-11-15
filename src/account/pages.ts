// The pages of the website, as strings. Every word on them is fixed here, and every value
// that is not (her name, the code, her number) goes through escapeHtml. There is no
// script and no outside file: the headers forbid both, and the pages need neither.

import { qrSvg } from "./qr.js";

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

// The colours of the product brief: off-white, ink and clay. Light only.
const STYLE = `body{margin:0;background:#faf9f5;color:#141413;font:17px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:26rem;margin:0 auto;padding:2.5rem 1.25rem}
h1{font-size:1.5rem;line-height:1.2;margin:0 0 1rem}
p{color:#4c4b45;margin:0 0 1rem}
a{color:#c15f3c}
label{display:block;font-weight:600;margin:0 0 .4rem}
input[type=text],input[type=tel]{box-sizing:border-box;width:100%;padding:.8rem;border:1px solid #cfccc0;border-radius:10px;background:#fff;color:#141413;font:inherit;margin:0 0 1rem}
button,.button{display:block;box-sizing:border-box;width:100%;padding:.9rem 1rem;border:0;border-radius:10px;background:#c15f3c;color:#fff;font:inherit;font-weight:600;text-align:center;text-decoration:none;cursor:pointer}
button.plain{background:transparent;color:#c15f3c;border:1px solid #c15f3c}
.box{background:#fff;border:1px solid #e3e0d6;border-radius:10px;padding:1rem;margin:0 0 1rem}
.box p:last-child{margin:0}
.value{color:#141413;font-weight:600;overflow-wrap:anywhere}
.small{font-size:.85rem;color:#6b6a64}
.brand{font-weight:700;letter-spacing:.02em;color:#141413;margin:0 0 2rem}
.error{color:#9a3412}
.scan{text-align:center}
.qr{display:block;margin:0 auto 1rem;max-width:100%;height:auto;border:1px solid #e3e0d6;border-radius:10px}
form{margin:0 0 1rem}`;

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
<body><main>
<p class="brand">Tirwen</p>
${body}
</main></body>
</html>`;
}

export function startPage(): string {
  return page(
    "Tirwen",
    `<h1>An assistant you text.</h1>
<p>Tirwen books your appointments, keeps track of what you have coming up, finds things you want to buy and remembers what you like.</p>
<p><a class="button" href="/signup">Sign up</a></p>
<p>Already texting Tirwen? <a href="/signin">Sign in</a></p>`,
  );
}

export function signUpForm(problem?: "name"): string {
  const error =
    problem === "name"
      ? '<p class="error">Please type a name using letters, so Tirwen knows what to call you.</p>'
      : "";
  return page(
    "Sign up",
    `<h1>Sign up</h1>
<p>What should Tirwen call you?</p>
${error}<form method="post" action="/signup">
<label for="name">Your name</label>
<input type="text" id="name" name="name" maxlength="40" autocomplete="given-name" required>
<button type="submit">Continue</button>
</form>
<p class="small">That is all we ask here. You do not type your phone number: Tirwen learns it from your first text.</p>`,
  );
}

export interface SignUpDone {
  name: string;
  /** The text to send, with the code in it. */
  text: string;
  /**
   * The line to text, the address that opens her messages app, and what the QR code holds.
   * Absent when texting is a stand-in.
   */
  line?: { number: string; href: string; scan: string } | undefined;
  /** Whether she is reading this on a phone, which cannot scan its own screen. */
  onPhone?: boolean | undefined;
}

/**
 * The three ways to send the first text. All three are on the page for every visitor,
 * because the guess at her device can be wrong. Only the order changes: a laptop gets the
 * QR code first, and a phone gets the button first.
 */
function withLine(line: NonNullable<SignUpDone["line"]>, text: string, onPhone: boolean): string {
  const code = qrSvg(line.scan);
  const button = `<a class="button" href="${escapeHtml(line.href)}">Text Tirwen</a>`;
  const written = `<p>If that does not open your messages, send this yourself:</p>
<div class="box">
<p>To: <span class="value">${escapeHtml(line.number)}</span></p>
<p>Message: <span class="value">${escapeHtml(text)}</span></p>
</div>`;
  return onPhone
    ? `<p>${button}</p>
${written}
<div class="scan">
<p>On a computer? Scan this with your phone's camera instead.</p>
${code}
</div>`
    : `<div class="scan">
${code}
<p>Scan this with your phone's camera. It opens your messages with the text to Tirwen ready to send.</p>
</div>
<p>Already on your phone?</p>
<p>${button}</p>
${written}`;
}

export function signUpDonePage(done: SignUpDone): string {
  const start = done.line
    ? withLine(done.line, done.text, done.onPhone === true)
    : `<div class="box">
<p>Texting is not connected on this server, so there is no number to text. This is the message a first text would carry:</p>
<p><span class="value">${escapeHtml(done.text)}</span></p>
</div>`;
  return page(
    "Text Tirwen to start",
    `<h1>Nice to meet you, ${escapeHtml(done.name)}.</h1>
<p>One step left: send Tirwen your first text. The code in it tells Tirwen that the name you gave here is yours.</p>
${start}
<p class="small">The code works once and for one day. Sending it does not sign this browser in.</p>`,
  );
}

export function signUpLimitPage(): string {
  return page(
    "Try again later",
    `<h1>Try again later</h1>
<p>Too many people have signed up from here for now. Please try again tomorrow.</p>`,
  );
}

export function signInForm(): string {
  return page(
    "Sign in",
    `<h1>Sign in</h1>
<p>Type the phone number you text Tirwen from. Tirwen will text you a link that signs you in.</p>
<form method="post" action="/signin">
<label for="phone">Your phone number</label>
<input type="tel" id="phone" name="phone" maxlength="40" autocomplete="tel" required>
<button type="submit">Text me a link</button>
</form>
<p class="small">There is no password. New here? <a href="/signup">Sign up</a></p>`,
  );
}

/** The one answer to every request for a link, whatever was typed. */
export function signInAskedPage(): string {
  return page(
    "Check your texts",
    `<h1>Check your texts</h1>
<p>If that number has texted Tirwen, a sign-in link is on its way to it. The link works once and for 10 minutes.</p>
<p class="small">Nothing arrived? Check the number, and remember that only a few links can be sent in an hour. <a href="/signin">Try again</a></p>`,
  );
}

/** The page a texted link opens. Opening it does nothing: only the button signs her in. */
export function linkPage(): string {
  return page(
    "Sign in to Tirwen",
    `<h1>Sign in to Tirwen</h1>
<p>Tap the button to sign in on this device.</p>
<form method="post"><button type="submit">Sign in</button></form>
<p class="small">The link works once. Anyone who has it can sign in as you, so do not forward it.</p>`,
  );
}

/** One page for a link that was used, has expired or never existed. It does not say which. */
export function deadLinkPage(): string {
  return page(
    "This link does not work",
    `<h1>This link does not work</h1>
<p>A sign-in link works once and for 10 minutes. <a href="/signin">Ask for a new one</a></p>`,
  );
}

/** For a form that came without its token, or from another site. Nothing was changed. */
export function refusedPage(): string {
  return page(
    "Nothing was changed",
    `<h1>Nothing was changed</h1>
<p>That request could not be checked, so nothing was changed. <a href="/account">Go back and try again</a></p>`,
  );
}

export interface AccountView {
  maskedPhone: string | undefined;
  improvementOn: boolean;
  formToken: string;
}

export function accountPage(view: AccountView): string {
  const token = escapeHtml(view.formToken);
  const state = view.improvementOn
    ? "On: your conversations may be used to improve Tirwen."
    : "Off: your conversations are not used to improve Tirwen.";
  return page(
    "Your settings",
    `<h1>Your settings</h1>
<div class="box">
<p>Signed in as <span class="value">${escapeHtml(view.maskedPhone ?? "(no number on file)")}</span></p>
</div>
<div class="box">
<p><span class="value">Using your conversations to improve Tirwen</span></p>
<p>${state}</p>
<p>Your messages are kept either way, because they are your conversation and what Tirwen remembers. Turning this off stops the record of how Tirwen worked on them from being written, and keeps your conversations out of anything read to improve Tirwen.</p>
<form method="post" action="/account/improve">
<input type="hidden" name="form" value="${token}">
<input type="hidden" name="use" value="${view.improvementOn ? "off" : "on"}">
<button type="submit">${view.improvementOn ? "Turn off" : "Turn on"}</button>
</form>
</div>
<form method="post" action="/signout">
<input type="hidden" name="form" value="${token}">
<button type="submit" class="plain">Sign out</button>
</form>`,
  );
}
