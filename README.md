# Metis

An always-on agent that a customer texts. It books appointments by phoning the business, finds things to buy and shows them in the thread, and remembers what she likes.

This repository is the starting framework. The runtime and its safety rules work and are tested. One outside provider has an adapter: texting through Linq, written from Linq's published documentation and not yet run against the live service. Voice, email and payments are still stand-ins. With no settings at all, every provider is a stand-in and nothing here can text, call or charge anyone.

## Try it

```
npm install
npm run demo
```

The demo runs the whole loop on one machine: a customer's first text, a booking call handed to a stand-in voice provider, the call's result, and the text back to her. It uses an in-memory database and a scripted stand-in for the language model.

```
npm run dev
```

starts the server on port 3000 with the same stand-ins. In development it listens on this machine only and has three extra endpoints:

```
curl -X POST localhost:3000/dev/text -H "content-type: application/json" \
  -d '{"from":"+15550100111","body":"Can you get me a gel mani at Halo Nails? Their number is +15550100199"}'
curl localhost:3000/dev/outbox
curl -X POST localhost:3000/dev/call-ended -H "content-type: application/json" \
  -d '{"callId":"<callId from the outbox>","result":"booked","summary":"Booked. Thursday at 5:30."}'
```

`/dev/text` exists only while texting is the stand-in. Once Linq is connected, nobody can pose as a customer through this server (see "Texting through Linq").

`npm run check` runs the typecheck, the linter and the tests.

## How it works

Nothing runs between events. A text, the end of a call or a timer becomes one event. Each event gets one short run of the model with a small, fresh context, and all state lives in Postgres.

```
text / call result / timer
        |
   event router      stores the event once, finds the customer, sets how far to trust it
        |
      queue          one run at a time per customer
        |
      runner         claims the event, loads this customer's context, asks the model
      /    \
  policy   tools     code decides: allow, ask her first, or refuse
      \    /
     outbox          records the action with one key, then sends it once
        |
  texting / voice    behind interfaces; Linq for texting once its settings are given, stand-ins otherwise

  housekeeping       every minute: finishes or reports whatever a crash left half done
```

Three things stop and send her a link: anything that costs money, her health details going to an office for the first time, and repeating a call or payment whose first try could not be confirmed. Her tap on the page releases that one stored action.

## Layout

| Path              | What is in it                                                                                                 |
| ----------------- | ------------------------------------------------------------------------------------------------------------- |
| `src/db/`         | Tables (`schema.ts`), the database handle, and `scope.ts`, which limits a run to one customer                 |
| `drizzle/`        | SQL migrations. `0001_row_security.sql` is hand-written: the role, grants, policies and checks                |
| `src/events/`     | Event shapes and the router                                                                                   |
| `src/agent/`      | The run loop, the context builder, tools, policy, and the model interface with its implementations            |
| `src/actions/`    | The action record (outbox)                                                                                    |
| `src/approvals/`  | Approval links and the page she taps                                                                          |
| `src/channels/`   | Interfaces for texting and voice, stand-ins, the Linq adapter, and the call brief with its fixed opening line |
| `src/secrets/`    | The vault that seals secrets, and the filter that removes card numbers and links from incoming text           |
| `src/workflows/`  | The queue: in-process for local work, Inngest for production                                                  |
| `src/http/`       | The web server: health, approval pages, Linq's signed webhook, development endpoints                          |
| `src/app.ts`      | Puts the pieces together                                                                                      |
| `test/`           | One file per rule or part. No services needed. `postgres.test.ts` runs only against a real server             |
| `scripts/demo.ts` | The local walk-through                                                                                        |

## The rules, and where they are enforced

| Rule                                                                                                                                                                                                                                    | Enforced by                                                                                                 | Tests                                      |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| The model proposes and code decides. No tool takes a customer id                                                                                                                                                                        | `src/db/scope.ts`; row security, column grants and same-customer links in `drizzle/0001_row_security.sql`   | `isolation`, `runner`, `architecture`      |
| A business is contacted only if she wrote its name, and its number, in her own messages                                                                                                                                                 | `groundInHerWords` in `src/agent/policy.ts`, checked again at send time in `src/actions/outbox.ts`          | `booking`, `policy`, `units`               |
| An approval link releases one stored action, once, before it expires                                                                                                                                                                    | `src/approvals/service.ts`                                                                                  | `approvals`, `booking`                     |
| The approval page describes the stored action: the number to be called and what the call will ask for. A tap does not cover a number that changed afterwards                                                                            | `summaryFor` in `src/agent/tools.ts`; the action fingerprint and number check in `src/approvals/service.ts` | `approvals`, `booking`                     |
| The link's token never reaches the model, the message history or a stored error                                                                                                                                                         | `src/secrets/vault.ts`, `src/secrets/redact.ts`, `src/agent/tools.ts`, `src/actions/outbox.ts`              | `booking`, `approvals`, `router`, `outbox` |
| Every outgoing action is recorded once before it is sent. It can be recorded as approved only with a grant from policy                                                                                                                  | `src/actions/outbox.ts`, `src/agent/policy.ts`                                                              | `outbox`                                   |
| A call goes only to the number it was recorded with                                                                                                                                                                                     | `src/actions/outbox.ts`                                                                                     | `outbox`                                   |
| An unknown outcome is not retried, she is told, and a repeat to the same place or number within a day needs her tap                                                                                                                     | `src/actions/outbox.ts`, `earlierActions` in `src/agent/tools.ts`                                           | `outbox`, `booking`, `approvals`, `policy` |
| Messages are kept as stored and never edited or deleted                                                                                                                                                                                 | grants in `drizzle/0001_row_security.sql`                                                                   | `isolation`, `architecture`                |
| A run started by outside content cannot call, book or pay                                                                                                                                                                               | `src/agent/tools.ts`, `src/agent/policy.ts`                                                                 | `booking`, `policy`, `units`               |
| Health details go only to a medical office she approved, at the number she approved, and never to the model. What a call gave out is removed from its report                                                                            | `src/actions/outbox.ts`, `src/approvals/service.ts`, `src/events/router.ts`                                 | `booking`, `outbox`, `policy`              |
| Every call opens with a fixed line that says it is an AI                                                                                                                                                                                | `src/channels/voice-brief.ts`                                                                               | `units`, `booking`                         |
| One run holds an event at a time. A run that was replaced cannot write                                                                                                                                                                  | `src/db/scope.ts`, `src/agent/runner.ts`                                                                    | `runner`                                   |
| An event that cannot be handled is retried three times, then given up on, and she is told                                                                                                                                               | `src/agent/runner.ts`, `src/events/router.ts`                                                               | `runner`, `router`, `booking`              |
| A text from outside is taken in only if it carries Linq's signature over the exact bytes received, made within five minutes. A repeat of the same message is stored once                                                                | `verifyLinqSignature` and `readLinqEvent` in `src/channels/linq.ts`, the route in `src/http/app.ts`         | `linq`                                     |
| A send through Linq is recorded as failed only when Linq itself refused it. A timeout, a broken connection or an answer that is not clearly Linq's is recorded as unknown and not sent again                                            | `LinqMessaging` in `src/channels/linq.ts`, `src/actions/outbox.ts`                                          | `linq`                                     |
| A run cannot flood her: at most 3 texts (approval texts included), 2 approval links, 12 tool calls by the model and 6 model turns. After a text that could not be confirmed, the run sends no more and starts no more calls or payments | `src/agent/tools.ts`, `src/agent/runner.ts`                                                                 | `runner`, `approvals`                      |

## Known limits

These are true of the design as it stands. Each is a decision to revisit, not a bug waiting to be found.

- **Whoever holds a live approval link can approve.** The page tells her not to forward it. Nothing checks who is tapping.
- **Code checks that she wrote a business's name and its number. It cannot check that the number belongs to that business, or that she asked for that call.** A run started by her own message may phone any business she has named. A run started by anything else may phone nobody.
- **A phone number is checked by looking for the wanted number in her message, as whole groups of digits.** A US number must be grouped the way US numbers are written, with or without the country code. A number from another country must have its plus sign, and if more digits follow it with only a space between, a longer reading of the number is accepted as well. Digits next to "/", ":" or a currency sign are taken for a date, a time or a price and never for part of a phone number.
- **A date of birth or insurance number typed into the chat is stored like any other text.** Approval links are removed before storing. So is a card number, when it starts and measures like a card of a known brand, passes the standard check digit, and is written in one run or in the usual groups (fours, two eights, or the layouts printed on American Express, Diners and old Visa cards) with a space or two, a tab, a dash, a dot or a line break between them. A card written another way gets through, and so does one from a brand the list does not know. Three digits straight after a card are removed with it as its security code (four after a fifteen-digit card), unless a phone number follows. Two eight-digit dates side by side are not taken for a card. Any other number that meets all three tests is removed as well: of eight-digit order numbers written two side by side, roughly one pair in 25. Other details cannot be told apart from ordinary words. The model is told never to ask for them in the chat.
- **The details a call gave out are removed from its report only in the forms code can recognise:** the value's letters and digits in order, with up to three other characters between each two, and a date in its common written forms. A value with fewer than four letters or digits is not looked for. A report that words them another way gets through. The voice agent is also told not to repeat them. If her details cannot be read at all, for example after the vault key changed, the report's words are withheld and only its outcome is kept.
- **A text to her that could not be confirmed is not sent again while that event is handled.** The next run is shown it and may say it again. A text cannot carry the news of its own failure, so there is no separate notice for texts.
- **Notes and tasks record which kind of run wrote them, not where their content came from.** A run started by her message can copy an outside claim into a note of its own, and the copy is then marked as hers. No call or payment follows from a note: those are checked against her own messages and her taps.
- **A request waiting for her tap is not replaced while a text with its link may still arrive:** while that text is being sent, and for as long as its link lasts after a send that could not be confirmed. Until then she cannot be sent a fresh link for it.
- **A provider that does not answer a request within 60 seconds is treated as an unknown outcome.** The request may still go through, so it is not tried again.
- **A repeat after an unconfirmed call or payment needs her tap for 24 hours,** counted from when the outcome became unknown. After that it is treated as a new request.
- **An approved action that has waited six hours without being sent is not sent,** whatever tries to send it. She is told and can ask again. A text to her that waited that long is dropped, and a run within a day of that is shown it.
- **Besides the three texts a run may send, code sends one fixed notice for each call or payment that failed or could not be confirmed.** If a notice cannot be confirmed either, the run sends no more texts and starts no more calls or payments, since it could not tell her how they went.
- **The run role is entered with `SET ROLE` on the owner's connection.** It guards against coding mistakes. It is not a defence against injected SQL, and Metis never runs SQL the model wrote. A hosted deployment should give runs their own database login.
- **The router trusts the sender's number it is handed.** It is each webhook route that checks an event is genuine. Linq's route checks Linq's signature before it calls the router. No voice or email route exists yet, and the development endpoints check nothing, which is why they exist only outside production, where the server listens on this machine only.
- **A text that Linq accepted and later failed to deliver stays recorded as sent.** Linq answers a send with "accepted", and reports a later failure through a `message.failed` webhook. That webhook is acknowledged and logged with the message's id and Linq's code. Nothing acts on it yet, so she is not told and the text is not sent again.
- **With the in-process queue, Linq's webhook is answered only after the run has finished.** That can take longer than the 10 seconds Linq waits. Linq then delivers the event again and is told it is a duplicate. With Inngest the webhook answers as soon as the event is stored and queued.
- **Some incoming messages are acknowledged and not acted on:** a message in a group thread, one from an email address instead of a phone number, one to another line on the same Linq account, one with no parts or only empty text, and one that Linq recovered late and that was sent more than 15 minutes ago. She gets no answer to these, and the only trace is that nothing was stored.
- **A text from Linq that cannot be read is answered with an error,** so that Linq tries again for its 30 minutes and the failure shows on Linq's side. That covers a layout other than `2026-02-03`, a message that does not say whether its thread is a group or which line it was sent to (Linq's schema lets both be empty), and an id that is not in Linq's usual form. If it still cannot be read after that, the message is lost and the only trace is a log line. Whether a real Linq message always carries those two fields has not been seen.
- **Code writes the body of a Linq message in three cases, and changes it in two more.** A message that is only an attachment is stored as "[attachment, no text]". A card from an app is marked "[a card or app message, which cannot be read here]" at its place among her words, with none of the card's own words. The mark is left out if it would push the body past 10,000 characters. If her own words are over 10,000 characters, the whole body is "[a message too long to be read here. Its words were not kept]", because a cut text could lose the end of what she asked. A character the database cannot hold (a NUL, or half of a surrogate pair) is replaced by U+FFFD. An attachment whose address holds such a character, or is not an address, is left out with no mark, and the rest of the message is stored. Other attachment addresses are stored as Linq hands them over, and Linq's may stop working after a time. RCS messages are recorded as `sms`, because the list of channels has no RCS. Linq picks the protocol for each reply itself.
- **Metis keeps no list of who has asked not to be texted.** After STOP, Linq refuses every send to that number, and the refusal is recorded as a failed send.
- **Linq's idempotency key is documented without a lifetime.** Linq says a repeated key returns the first answer instead of sending again. How long it remembers a key is not documented, and nothing here relies on it: an unknown outcome is never sent again.
- **Linq refuses a link in the first message of a new chat.** She always texts first, so the chat should exist before any approval link is sent. This has not been tried against the live service.
- **If the development server is put behind a tunnel so that Linq can reach it, `/dev/call-ended` and `/dev/outbox` are reachable through the tunnel as well.** `/dev/outbox` shows call briefs. Tunnel only `/webhooks/linq`, or use a deployment in production mode.
- **Inngest runs one event at a time for each customer, but not always in the order they arrived.** On the local dev server, three texts sent within a fifth of a second ran second, third, first, and a text that arrived while an earlier one was waiting for its retry ran before it. Texts a second apart ran in order. A message is stored when its run starts, so a later text can be handled without the earlier one in view.
- **The opening line of a call is handed to the voice provider as a fixed field.** Whether the provider speaks it word for word can only be tested with a real provider.
- **A business's phone number must come from her own message.** A lookup of a business's number is not built.
- **A re-run of an event asks the model again.** Actions are keyed by their position in the run (the first reply, the first call). If the second run takes a different path, the stored action wins and nothing is sent twice, but the model's second answer may not match what was already sent. Notes and tasks have no keys, so a re-run can write one twice.
- **There is no record of an appointment as such.** The result of a call is the call's stored outcome and a text to her.
- **Taking turns for one customer relies on a database lock that only a real Postgres server exercises.** The everyday tests run on an in-process Postgres with one connection. On a real server (see "Running the tests on a real Postgres server") the lock itself was shown to work: two simultaneous transactions for one customer take turns, and six simultaneous workers give one run of an event. Two simultaneous requests for a call, two simultaneous taps and two simultaneous claims of an action have still never been run against each other.
- **`npm run db:migrate` must be run from one place at a time.** The role `metis_app` belongs to the whole database server. Two migrations that start together on a brand-new server can collide while creating it. The one that loses fails as a whole and can be run again. On a server where the role was already granted, the migration prints one notice saying so.
- **The user that runs the migrations must be allowed to grant the role `metis_app`.** `drizzle/0001_row_security.sql` creates the role if it is missing and then runs `GRANT metis_app TO CURRENT_USER`. A user that created the role, or a superuser, can. An ordinary user cannot when another user created the role first: the grant is refused and the migration fails as a whole. A superuser can then grant the role to the migrating user with the admin option.
- **The owner connection sees every customer's rows because it owns the tables and row security is not forced.** It does not need to be a superuser. For an ordinary owner, forcing row security, or tables owned by another role, would blind the router, the sweeps and the runner's claim. A superuser passes row security either way.

## Migrations

The two files in `drizzle/` were edited in place while the framework was being written, because no database had been created from them. From the first commit on, a migration is never edited: add a new one. A local database made before then (a `PGLITE_DATA_DIR` folder) must be deleted and made again.

## Settings

See `.env.example`. With no settings, everything runs locally with stand-ins.

- **`.env` is read.** The server (`npm run dev`, `npm start`) and `npm run db:migrate` read `.env` from the repository's root when they start. A missing file is fine. A setting that is already in the environment wins over the file. The tests and `npm run demo` do not read it. The file is ignored by git.
- **A problem with the settings is reported in fixed words that name the setting.** No setting's value is printed, with two exceptions that hold nothing secret: an effort the chosen model does not accept is reported with the model's name and the efforts it does accept, both from the table in the code, and a settings file that cannot be read is reported with its path and the system's error code. The four keys (`OPENAI_API_KEY`, `LINQ_API_KEY`, `INNGEST_EVENT_KEY`, `INNGEST_SIGNING_KEY`) must be visible ASCII with no spaces, so that a stray newline cannot make a request fail with an error that quotes the key.
- **Any other error is printed as its class, with a code when it has one, and never its own words.** Everything the server and `npm run db:migrate` do at start runs inside one boundary (`runEntryPoint` in `src/config.ts`). A settings problem is shown in its own words. Anything else, including a failed migration, a failed housekeeping pass and a listener that cannot start, is shown as the error's class and, when there is one, the database's five-character code or the system's error code (such as `EADDRINUSE`): a driver's error can quote the whole connection address, and a query's error carries the values it was writing. So a failed migration is terse: look the code up, or run the statement by hand to see more. The OpenAI client, the Linq adapter and the Inngest functions replace a failed request's own error with fixed wording.
- **Production** needs `DATABASE_URL`, `METIS_VAULT_KEY` and `OPENAI_API_KEY`, and refuses to start without them. With `QUEUE=inngest` it also needs `INNGEST_EVENT_KEY` and `INNGEST_SIGNING_KEY`. It refuses to start on a stand-in provider, and voice has no real provider yet, so production cannot start at all until one is connected.
- **The model's effort and output cap are settings.** `MODEL_MAIN_EFFORT` (default `medium`) applies to a run started by her text and `MODEL_ROUTINE_EFFORT` (default `low`) to a run started by a call's result or a timer. An effort that the chosen model's page does not list is refused at start, naming the setting: `gpt-6.1-sol` takes `low` to `max`, and `gpt-6.1-terra` also takes `none`. A model that is not in that table cannot be checked. `MODEL_MAX_OUTPUT_TOKENS` (default 8,000) caps one model call, reasoning included. A response cut off by the cap is not used: the run fails and the event is tried again.
- **Linq** is used for texting when `LINQ_API_KEY`, `LINQ_WEBHOOK_SECRET` and `LINQ_FROM_NUMBER` are all set. One or two of the three is refused at start, and so is a signing secret that is not in Linq's form.

## Texting through Linq

`src/channels/linq.ts` was written on 14 November 2026 from Linq's published Partner API v3 documentation and OpenAPI file. No Linq account or key existed, so it has never met the live service. Its tests use a stand-in for the network.

- **Sending.** One request to `POST /v3/chats`, from our line to her number, with the action's key as `message.idempotency_key`. Nothing is retried. Linq's answer means "accepted", not "delivered".
- **What a failed send is recorded as.** `failed` when the adapter's own checks stop a message before it is offered to Linq (no text, over 10,000 characters, a number or an attachment address in the wrong form), and otherwise only when Linq itself refused, with one of the pairs of HTTP status and Linq code that its documentation gives for a fault in the request, the token, the permission, the recipient or the attachment (the table `REFUSALS` in `src/channels/linq.ts`: for example 400 with 1005, 403 with 2024, 429 with 1007), in Linq's whole error body with the same status inside it. Everything else is `unknown` and is not sent again: no answer within 55 seconds, a broken connection, any 5xx, a 404, 409 or 422, a pair that is not in the table, a body that is missing, incomplete or contradicts its status, a success answer whose message id is missing, is not a UUID or is our own key echoed back, and a success answer that also carries an error. No error keeps any of Linq's words: only fixed wording, the HTTP status and Linq's numeric code.
- **Receiving.** Register `<PUBLIC_BASE_URL>/webhooks/linq?version=2026-02-03` with Linq, subscribed to `message.received`. Linq returns a signing secret once: that is `LINQ_WEBHOOK_SECRET`. The route refuses a body over 1 MB, then checks the signature over the exact bytes received (HMAC-SHA256 by the Standard Webhooks scheme, compared in constant time, timestamp within five minutes either way), and only then reads the body and calls the router. An unsigned or wrongly signed request gets one fixed answer and reaches nothing. A text counts as a customer's only when the payload says it is inbound, from a phone number, in a thread that is not a group, and to our own line.
- **Repeats.** The event is stored under Linq's id for the message, so a retried or replayed delivery is dropped by the router's existing key.
- **Posing as a customer.** `/dev/text` is not there when Linq is connected. A posed first text would otherwise make Metis send a real text to a stranger's number.

## Running the tests on a real Postgres server

`npm run check` needs no services. To run the same tests on a real server, point them at one with an admin connection string:

```
TEST_DATABASE_URL=postgres://user:password@127.0.0.1:5432/postgres npx vitest run
```

Each test file then makes a database of its own on that server, migrates it and drops it afterwards, and `test/postgres.test.ts` runs as well: it holds what only several real connections can show. The user needs the rights to create databases and roles. It does not need to be a superuser. The address must be a `postgres://` or `postgresql://` one, and after its `?` it may carry only a short list of settings known to be safe (`sslmode` and the like, and `application_name`). Any other parameter is refused: the driver forwards to the server whatever it does not use itself, and a forwarded `database`, `user`, `role` or `search_path` would aim the migrations somewhere else, such as a database that already exists. An error that the driver itself raises while the tests connect is shown as the driver wrote it and can include the address.

On 14 November 2026 this was run on PostgreSQL 18.6 on Windows (the server binaries from the npm package `embedded-postgres`, kept outside this repository): `npm run db:migrate` twice, and the whole suite, both as a superuser and as an ordinary user with `CREATEDB` and `CREATEROLE`. Everything passed with no change to a migration. No hosted Postgres, connection pooler or TLS connection has been tried.

## Running Inngest locally

```
npx inngest-cli@latest dev -u http://127.0.0.1:3000/api/inngest
QUEUE=inngest npm run dev
```

No account is needed. Outside production the app talks to that local dev server, which checks no signatures. In production it talks to Inngest's cloud: a request to `/api/inngest` that is not signed runs nothing and registers nothing. The Inngest SDK also reads some settings from the environment by itself. Production refuses to start if `INNGEST_DEV`, `INNGEST_BASE_URL`, `INNGEST_API_BASE_URL` or `INNGEST_EVENT_API_BASE_URL` is set, because each would send events and keys somewhere else. That check is made once, when the app is built. Nothing here changes the environment after start, and a process that did would not be caught. What Inngest is told about a failed run is a fixed sentence. The reason stays on the event's own row.

On 14 November 2026 this was run with inngest-cli 1.53.0: both functions registered, each event got one run, one customer's runs never overlapped while two customers' runs did, a run that kept failing was tried three times and then given up on with the fixed text to her, and housekeeping fired each minute. It was run again the same day after the fixes from the review: registration, one text, a failing run and the cron. Inngest's cloud, with real keys and signed requests, has not been tried.

## What is not built or not yet run

- **The Linq adapter has not met the live service.** `src/channels/linq.ts` and its webhook follow Linq's published documentation. No account or key was available when it was written.
- **No other provider.** Voice (Retell AI or Vapi), email and payments each need an adapter behind the interfaces in `src/channels/types.ts`, plus a webhook route that checks the provider's signature.
- **The OpenAI client has met the live API once, in part.** On 14 November 2026 the project lead made five calls with `src/agent/models/openai.ts` as it stood at commit b76da22: `gpt-6.1-terra` at effort `low` and `gpt-6.1-sol` at effort `medium`, with the app's real tool list. The API accepted the tool schemas, the effort and the output cap, and a tool call and a closing turn were read correctly. Not run against the live API: a cut-off response, a failed status, a timeout, the checks added after that commit (only a completed response is acted on, and errors get fixed wording), and the app's own server.
- **The Inngest wiring has run on the local dev server only.** Inngest's cloud, with real keys and signed requests, has not been tried.
- **A real Postgres server has run the migrations and the tests, on one machine.** A hosted Postgres, a connection pooler and a TLS connection have not been tried.
- **Not started:** product search, looking up a business's phone number, watches that poll for openings and prices, the timer that raises upkeep reminders, standing permissions on the approval page, and a secure page for her health details.

## Reviews

Claude wrote this code, and a model does not grade its own work, so OpenAI models reviewed it through the project's OpenAI rig: seven passes by GPT-6.1 Sol and two by GPT-6 Astra. Every pass by Sol ended in "fail". Each one confirmed the fixes for the pass before and found new problems, narrower each time. All of them were fixed or written down under "Known limits". The last fixes have tests and have not been read by a second model.

The provider work of 14 November 2026 (the Linq adapter, the Inngest and Postgres runs, the settings) was reviewed the same way: four rounds by GPT-6.1 Sol, every verdict "fail", with fourteen findings, then eleven, thirteen and four. Each round confirmed the fixes for the one before. The last two small fixes have not been read by a second model.

Passing tests found none of those problems. See `docs/reviews.md` for what each pass found and what was changed.

## Stack

TypeScript on Node 20 or later, Hono for HTTP, Drizzle with Postgres (PGlite locally), Zod for every input, Inngest for the production queue, Vitest and Biome.
