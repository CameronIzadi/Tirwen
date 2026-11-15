# The website and her account

This is the contract for the pages a customer sees in a browser: where she starts, how she signs in, and her settings. It was written before the code. Where the code and this file disagree, one of them is wrong: fix it and say which.

Decided by the user on 2026-11-15:

- The setting that stops her conversations being used to improve Metis lives on a website she signs in to, not in the chat.
- She signs in with her phone number and a one-time link that Metis texts her. There is no password.
- She signs up on the website and gives her name there, before her first text. She can tell Metis later to call her something else.
- Metis serves only people who have signed up. A text from a number that has not is turned away.
- Her first text is answered with a welcome, and Metis sends its contact card for her to save, as OpenAI's Dots does. The picture for the card comes later.

Everything else here is the lead's design and is listed again at the end as choices the user has not reviewed.

## The pages

The same server that takes the webhooks serves them. There is no separate site and no script on any page.

| Path                    | What it is                                                                                                                                                                                                                                   |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /`                 | The start page: one line on what Metis is, a button to sign up, and a link to sign in.                                                                                                                                                       |
| `GET /signup`           | A form with one field, the name she wants Metis to call her.                                                                                                                                                                                 |
| `POST /signup`          | Takes the name and answers with the page that starts the conversation: a button that opens her messages app with a text to Metis ready to send, and the number and the text written out beside it for a phone that will not open the button. |
| `GET /signin`           | A form with one field, her phone number.                                                                                                                                                                                                     |
| `POST /signin`          | Takes the number. Always answers with the same page.                                                                                                                                                                                         |
| `GET /s/:token`         | The page a texted link opens. It shows one button, "Sign in". Opening it changes nothing.                                                                                                                                                    |
| `POST /s/:token`        | The tap. It uses the link up and starts a session.                                                                                                                                                                                           |
| `GET /account`          | Her settings. Needs a session.                                                                                                                                                                                                               |
| `POST /account/improve` | Turns the use of her conversations to improve Metis off or on. Needs a session.                                                                                                                                                              |
| `POST /signout`         | Ends the session.                                                                                                                                                                                                                            |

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

## Signing up, and her first text

13. **Signing up asks for her name and nothing else.** No phone number is typed into a form: her number is the one her first text comes from. So the form cannot be used to put a name on someone else's number, or to make Metis text anyone.
14. **A sign-up is a name and a short code, kept for a day.** The code is random, written in letters and digits that cannot be mistaken for one another, in one fixed shape (two groups of four). Only its hash is stored. The text the button prepares is fixed wording that ends with the code.
15. **Her first text that holds a live code gives her the name.** Code looks in an incoming text for that one fixed shape and nothing looser, looks the code up by its hash, and if it is live and unused, puts the name on her card and marks the code used. A name already on her card is not replaced this way. A text from a number that is not a customer's, with no code, a wrong one or a stale one, is turned away under rule 20. The name is cleaned and cut to a set length when it is taken, and it is data wherever it is shown: to the model, to a business, on a page.
16. **A code never signs a browser in.** The browser that filled in the form gets nothing when the text arrives. If it did, someone could fill in the form, talk another person into sending the code, and be handed that person's account. Signing in is always the texted link.
17. **She can change what Metis calls her by telling it,** through the tool that already writes her card. The website does not need to be visited again for that.
18. **Sign-ups are limited** for one address on the network and in all, counted in the database, and old ones are swept away. Over the limit the form answers with one fixed page.
19. **The welcome.** On a customer's first text, the model is told that it is her first and, if a sign-up gave one, her name. It answers what she said and says in a line who it is. Then code shares the line's contact card into the chat and sends one fixed line after it. The card goes out once for a customer, only over iMessage, only when a card has been set up for the line, and only after the reply has been sent, because the provider lets a card be shared only into a chat the line has already written in. It is an outgoing action like any other: recorded once before it is sent, and never retried when the outcome is unknown (rule 4 of `AGENTS.md`). If the card cannot be shared, the fixed line is not sent.

20. **A number that has not signed up is turned away.** A text from a number that is not a customer's and holds no live code makes no customer, starts no model run and is not kept: its words are not stored. Code answers it with one fixed text that says Metis talks only with people who have signed up on its website. That text holds no web address, because the texting provider refuses a link in the first message of a chat. The same number is answered at most once in a day, however often it writes, and the answer is recorded with its key before it is sent, as any send is. What is kept about such a number is the number, when it was last answered and a count, for thirty days. Someone who is already a customer is never turned away, whether or not she signed up on the website: customers from before this rule keep their accounts.
21. **The rule can be switched off for development and for tests** with one setting, off only when it is set so. In production it cannot be switched off.

The fixed text to a number that has not signed up:

> Hi, this is Metis. I can only chat with people who have signed up. Sign up on the Metis website, then text me from the button there.

The fixed line after the card:

> I sent you my contact card too. Save it and you can text me here anytime.

The text the sign-up button prepares, with the code put in by code:

> Hi Metis! My sign-up code is {{code}}

## The text

One fixed wording, with the link put in by code:

> Your Metis sign-in link: {{link}} It works once and expires in 10 minutes. If you did not ask for it, ignore this text.

## The look

The pages use the colours of the product brief: off-white `#faf9f5`, ink `#141413`, clay `#c15f3c`. Light only. Styles are inline in a `<style>` element, with no outside font or file.

## What is not in this version

- An account before her first text. Signing up only prepares her name: she becomes a customer when she sends the first text, and until then nothing of hers can be signed in to.
- The picture on the contact card. The card is set up for the line once, outside this code, when the picture exists.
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
- Signing up asks for a name and no phone number, and her name reaches her account through a code in her first text.
- The browser that signed up is not signed in when her text arrives.
- A sign-up lasts a day.
- The fixed text to a number that has not signed up names no web address, and such a number is answered once a day.
- The words of a text from a number that has not signed up are not kept, and the number is kept for thirty days.
- Customers who existed before sign-up was required keep their accounts.
- The model writes the welcome, and code writes only the line after the contact card.
- The wording of the prepared text and of the line after the card.
