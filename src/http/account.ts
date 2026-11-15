// The routes of the website: the start page, signing up, signing in and her settings.
// docs/account.md is the contract. The pages are strings from src/account/pages.ts, and
// everything that touches the database is in src/account/service.ts.

import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import {
  accountPage,
  deadLinkPage,
  linkPage,
  refusedPage,
  signInAskedPage,
  signInForm,
  signUpDonePage,
  signUpForm,
  signUpLimitPage,
  startPage,
} from "../account/pages.js";
import { normaliseUsPhone } from "../account/phone.js";
import { signUpQrContent } from "../account/qr.js";
import {
  type Account,
  SESSION_LIFE_MS,
  type Session,
  SIGNIN_LINK_PATH,
} from "../account/service.js";
import { cleanSignUpName, signUpText } from "../account/signups.js";

export interface AccountHttpDeps {
  account: Account;
  /** Where the pages are served. The cookie is Secure exactly when this is https. */
  baseUrl: string;
  /** The number of the line she texts. Absent when texting is a stand-in. */
  lineNumber?: string | undefined;
  /** The header a proxy in front of the server writes the visitor's address into, if any. */
  clientAddressHeader?: string | undefined;
}

export const PAGE_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

/** Every path the website answers on. The headers below are set for all of them. */
const PATHS = [
  "/",
  "/signup",
  "/signin",
  `${SIGNIN_LINK_PATH}/*`,
  "/account",
  "/account/*",
  "/signout",
];

/** A form here is a few short fields. Anything larger is turned away before it is read. */
const MAX_FORM_BYTES = 8 * 1024;

/** The whole answer to a form that is larger than that. Fixed words. */
const FORM_TOO_LARGE = "That form is too large.";

/**
 * The visitor's network address, for the sign-up limit only. From the header a proxy
 * writes when one is named in the settings: its last entry, which the nearest proxy added
 * and a visitor cannot forge. Otherwise from the connection itself. Undefined when
 * neither can be read, and then only the limit on all sign-ups applies.
 */
function clientAddress(c: Context, header: string | undefined): string | undefined {
  if (header) {
    const last = c.req.header(header)?.split(",").at(-1)?.trim();
    return last ? last.slice(0, 100) : undefined;
  }
  const env = c.env as { incoming?: { socket?: { remoteAddress?: unknown } } } | undefined;
  const address = env?.incoming?.socket?.remoteAddress;
  return typeof address === "string" && address ? address : undefined;
}

/**
 * Whether a POST came from one of these pages and not from another site. The browser's
 * own word for it is Sec-Fetch-Site, which a page cannot set or change. Origin is read
 * only when that header is missing, as on an older browser, and a missing or "null"
 * Origin is let through: these pages send Referrer-Policy: no-referrer, and under it a
 * browser writes "null" as the Origin of a form it posts to its own site.
 */
function fromThisSite(c: Context, baseUrl: string): boolean {
  const site = c.req.header("sec-fetch-site");
  if (site !== undefined) {
    return site === "same-origin" || site === "none";
  }
  const origin = c.req.header("origin");
  if (origin === undefined || origin === "null") {
    return true;
  }
  try {
    return origin === new URL(baseUrl).origin || new URL(origin).host === c.req.header("host");
  } catch {
    return false;
  }
}

/** One named field of a posted form, when it is a plain string. */
async function formField(c: Context, name: string): Promise<string | undefined> {
  const body = await c.req.parseBody().catch(() => ({}) as Record<string, unknown>);
  const value = body[name];
  return typeof value === "string" ? value : undefined;
}

/** Adds the website's routes to the app. */
export function registerAccount(app: Hono, deps: AccountHttpDeps): void {
  const secure = /^https:\/\//i.test(deps.baseUrl);
  // The __Host- prefix makes the browser refuse the cookie unless it is Secure, has
  // Path=/ and names no domain, so no other site under the same name can set it.
  const cookieName = secure ? "__Host-tirwen_session" : "tirwen_session";

  const sessionOf = (c: Context): Promise<Session | undefined> =>
    deps.account.session(getCookie(c, cookieName));

  for (const path of PATHS) {
    // Set before a handler runs, so that an answer the app's error handler makes for one
    // of these pages carries the same headers as the page would have.
    app.use(path, async (c, next) => {
      c.header("Content-Security-Policy", PAGE_CSP);
      c.header("X-Content-Type-Options", "nosniff");
      c.header("Referrer-Policy", "no-referrer");
      if (c.req.path !== "/") {
        // Everything but the start page is a form, an answer to one, or behind a link or
        // a session. None of it should be kept by a browser or anything in between.
        c.header("Cache-Control", "no-store");
      }
      if (c.req.method === "POST" && !fromThisSite(c, deps.baseUrl)) {
        return c.html(refusedPage(), 403);
      }
      await next();
    });
    app.post(
      path,
      bodyLimit({
        maxSize: MAX_FORM_BYTES,
        // An answer made here goes out through this request's own context, so it carries
        // the headers set above. The limit's own answer is a bare response without them.
        onError: (c) => c.text(FORM_TOO_LARGE, 413),
      }),
    );
  }

  app.get("/", (c) => c.html(startPage()));

  app.get("/signup", (c) => c.html(signUpForm()));

  app.post("/signup", async (c) => {
    const typed = await formField(c, "name");
    const result = await deps.account.signUp(typed, clientAddress(c, deps.clientAddressHeader));
    if (!result.ok) {
      return result.reason === "name"
        ? c.html(signUpForm("name"), 400)
        : c.html(signUpLimitPage(), 429);
    }
    const text = signUpText(result.code);
    // The two ways a prepared text is written into an sms: address. Android takes ?body=
    // and iPhone and Mac take &body=, so the one that fits the visitor's device is used.
    // The number and the text are written out beside the button for a device where
    // neither works.
    const agent = c.req.header("user-agent") ?? "";
    const android = /android/i.test(agent);
    // A phone cannot scan its own screen, so it is shown the button before the QR code.
    // A guess from the user agent is enough: a wrong one only changes the order, and an
    // iPad that calls itself a Mac gets the laptop's order with the button still there.
    const onPhone = android || /iphone|ipod|mobile/i.test(agent);
    const line = deps.lineNumber
      ? {
          number: deps.lineNumber,
          href: `sms:${deps.lineNumber}${android ? "?" : "&"}body=${encodeURIComponent(text)}`,
          scan: signUpQrContent(deps.lineNumber, text),
        }
      : undefined;
    return c.html(signUpDonePage({ name: cleanSignUpName(typed), text, line, onPhone }));
  });

  app.get("/signin", (c) => c.html(signInForm()));

  app.post("/signin", async (c) => {
    const phone = normaliseUsPhone(await formField(c, "phone"));
    if (phone !== undefined) {
      // Not waited for. The answer below is the same page, sent as fast, whether or not
      // the number is a customer's and whether or not anything was sent.
      deps.account.requestLink(phone);
    }
    return c.html(signInAskedPage());
  });

  app.get(`${SIGNIN_LINK_PATH}/:token`, async (c) =>
    (await deps.account.linkIsLive(c.req.param("token")))
      ? c.html(linkPage())
      : c.html(deadLinkPage(), 404),
  );

  app.post(`${SIGNIN_LINK_PATH}/:token`, async (c) => {
    const secret = await deps.account.redeemLink(c.req.param("token"));
    if (secret === undefined) {
      return c.html(deadLinkPage(), 404);
    }
    setCookie(c, cookieName, secret, {
      httpOnly: true,
      sameSite: "Lax",
      path: "/",
      secure,
      maxAge: Math.floor(SESSION_LIFE_MS / 1000),
    });
    return c.redirect("/account", 303);
  });

  app.get("/account", async (c) => {
    const session = await sessionOf(c);
    const view = session ? await deps.account.settings(session.customerId) : undefined;
    if (!session || !view) {
      return c.redirect("/signin", 303);
    }
    return c.html(accountPage({ ...view, formToken: session.formToken }));
  });

  app.post("/account/improve", async (c) => {
    const session = await sessionOf(c);
    if (!session) {
      return c.redirect("/signin", 303);
    }
    const use = await formField(c, "use");
    if (
      !deps.account.formTokenMatches(session, await formField(c, "form")) ||
      (use !== "on" && use !== "off")
    ) {
      return c.html(refusedPage(), 403);
    }
    // The customer is the one the session names. Nothing in the form says whose switch.
    await deps.account.setImprovement(session.customerId, use === "on");
    return c.redirect("/account", 303);
  });

  app.post("/signout", async (c) => {
    const session = await sessionOf(c);
    if (!session) {
      return c.redirect("/", 303);
    }
    if (!deps.account.formTokenMatches(session, await formField(c, "form"))) {
      return c.html(refusedPage(), 403);
    }
    await deps.account.signOut(getCookie(c, cookieName));
    deleteCookie(c, cookieName, { path: "/", secure });
    return c.redirect("/", 303);
  });
}
