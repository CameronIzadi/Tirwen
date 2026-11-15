# The website and her account

This is the contract for the pages a customer sees in a browser: where she starts, how she signs in, and her settings. It was written before the code. Where the code and this file disagree, one of them is wrong: fix it and say which.

Decided by the user on 2026-11-15:

- The setting that stops her conversations being used to improve Metis lives on a website she signs in to, not in the chat.
- She signs in with her phone number and a one-time link that Metis texts her. There is no password.

Everything else here is the lead's design and is listed again at the end as choices the user has not reviewed.

## The pages

The same server that takes the webhooks serves them. There is no separate site and no script on any page.

| Path | What it is |
| --- | --- |
| `GET /` | The start page: one line on what Metis is, a button that opens her messages app with a text to Metis ready to send, the number written out beside it, and a link to sign in. |
| `GET /signin` | A form with one field, her phone number. |
| `POST /signin` | Takes the number. Always answers with the same page. |
| `GET /s/:token` | The page a texted link opens. It shows one button, "Sign in". Opening it changes nothing. |
| `POST /s/:token` | The tap. It uses the link up and starts a session. |
| `GET /account` | Her settings. Needs a session. |
| `POST /account/improve` | Turns the use of her conversations to improve Metis off or on. Needs a session. |
| `POST /signout` | Ends the session. |

## Rules

1. **A sign-in link goes only to a number that is already a customer's.** Her first text to Metis is what made her a customer and is her agreement to be texted. Metis never texts a number that has not texted it, so the form cannot be used to make Metis text a stranger.
2. **The form never says whether a number is a customer's.** Whatever is typed, the answer is one fixed page: if that number has texted Metis, a link is on its way. The answer takes the same path through the code either way, and nothing about the number is logged.
3. **The link is made and sent the way an approval link is.** A random token of at least 32 bytes. Only its hash is stored. The text that carries it is fixed wording written by code, recorded once as an outgoing action before it is sent (rule 4 of `AGENTS.md`), and the link is sealed and put into the text by code at send time, so it never reaches the model, the message history, the run trace or a stored error (rule 3). No model run is started by asking for a link, and no tool can make one.
4. **The link works once and for ten minutes.** Opening it (`GET`) uses nothing up: messaging apps and scanners fetch a link to draw its preview. Only the button's `POST` signs her in. A used, expired or unknown link gets one fixed page that does not say which it was.
5. **Limits.** At most three links for one customer in an hour and ten in a day, counted in the database. Asking again inside the limit sends nothing and shows the same page. A link is not sent while her line is paused by an opt-out, or when the texting provider reported her last text as not delivered: those sends would fail, and the page still says the same thing.
6. **A session is a random id in a cookie.** Only its hash is stored. The cookie is `HttpOnly`, `SameSite=Lax`, `Path=/`, and `Secure` whenever the public address is `https`. A session ends after thirty days, or fourteen days without use, or when she signs out. Signing in does not end her other sessions. Signing out ends this one.
7. **Every form that changes something carries a token tied to the session,** checked on the server, as well as the cookie. A `POST` without it changes nothing.
8. **The settings page shows only her own things:** her number with all but the last four digits hidden, the switch with a plain sentence on what it does, and a sign-out button. The sentence says that her messages are still kept either way, because they are her conversation and Metis's memory, and that turning the switch off stops the record of how Metis worked on them from being written and keeps her conversations out of anything read to improve Metis.
9. **The switch is changed by one function, as the owner.** The run role has no right to change that column, so nothing a model does can change it. The page calls the function with the customer id taken from the session and from nowhere else.
10. **None of the tables behind this can be read or written by a run.** Sign-in tokens and sessions are not customer data a model needs. The run role gets no grant on them, and a test fails if it is ever given one.
11. **Every page sends:** `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer` and, on any page behind a link or a session, `Cache-Control: no-store`. Every value written into a page is escaped.
12. **Errors here follow the house rule:** fixed words, no token, no phone number, no provider's words.

## The text

One fixed wording, with the link put in by code:

> Your Metis sign-in link: {{link}} It works once and expires in 10 minutes. If you did not ask for it, ignore this text.

## The look

The pages use the colours of the product brief: off-white `#faf9f5`, ink `#141413`, clay `#c15f3c`. Light only. Styles are inline in a `<style>` element, with no outside font or file.

## What is not in this version

- A way to start from the website without texting first. She still becomes a customer by sending the first text.
- Her bookings, her preferences, or deleting her data from the page.
- A sign-in for the owner of Metis to read conversations in production.
- A privacy policy and terms. The start page links to neither until they are written.
- Asking for the link in the chat.

## What cannot be tried on a developer's machine

The link is built from `PUBLIC_BASE_URL`. While that is `http://localhost:3000`, a texted link opens only on the machine the server runs on, not on her phone. A phone test needs the server at a public `https` address.

## Choices the user has not reviewed

- The pages are served by the application's own server, not a separate site.
- The link is texted only to a number that has already texted Metis, and the form does not say whether it has.
- Ten minutes for a link, thirty days for a session and fourteen days without use.
- Three links an hour and ten a day for one customer.
- A confirm button on the page the link opens, so that a link preview cannot sign anyone in.
- Signing in does not end her other sessions.
- The wording of the text and of the sentence beside the switch.
- She cannot ask for the link in the chat.
