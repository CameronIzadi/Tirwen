# Architecture

This note explains how one event travels through Metis, what each part is responsible for, and what is still a stand-in. It describes the code as it stands on 14 November 2026.

## One event, start to finish

1. **Something happens.** A customer texts, a booking call ends, or a timer fires. A provider's webhook (or our own code, for timers and approvals) hands the router one event. A webhook route checks the provider's signature first (see "Texting through Linq").
2. **The router cleans and stores it once** (`src/events/router.ts`). Card numbers and approval links are removed from incoming text first. From a call report it also removes the details that were given to that office, her date of birth and insurance, in the forms code can recognise (`src/secrets/redact.ts`). If those details cannot be read, the report's words are withheld and only its outcome is kept. The event's type, source and provider id form a key with a unique index. A repeat delivery hits the index and is dropped.
3. **The router finds the customer.** A text is matched by its phone number. A first text from a new number creates the customer: that text is her agreement to be texted. A call result is matched by our own call id, which is written before the call is placed. An event that matches nobody is dropped.
4. **The router sets the trust level.** Her own text is `customer`. A call result is `third_party`: someone else's words. Timers and approvals are `system`.
5. **The queue runs it** (`src/workflows/`). Locally this is a loop in the same process, in the order events arrived. With `QUEUE=inngest` it is Inngest, one run at a time per customer and not always in the order they arrived (see "The queue on Inngest").
6. **The runner claims the event** (`src/agent/runner.ts`). One update moves it to `processing` and counts the attempt, so only one worker starts on it.
7. **The runner opens her scope, with its hold on the event** (`src/db/scope.ts`). From here every database call is a short transaction as the role `metis_app` with her id set. Row security limits each query to her rows. Each transaction first renews the run's hold on the event and checks that the run still has it. A run that stays quiet for ten minutes can be replaced, and a run that was replaced finds out at its next write and stops.
8. **The runner stores the inbound message**, then builds the context (`src/agent/context.ts`): her card, her businesses, upkeep, open tasks, what is waiting for approval, texts to her that did not go through, the recent messages, and a separate `from_others` block for notes and tasks that a run started by outside content left behind.
9. **The model proposes.** It is offered only the tools its trust level allows (`toolsFor` in `src/agent/tools.ts`). Each tool call is checked by name and by schema before anything happens.
10. **Code decides** (`src/agent/policy.ts`). Once a text to her could not be confirmed, the run starts no more calls or payments. A call to a business she named goes ahead. Money, health details for a new office, or a repeat of something that could not be confirmed, is parked until she approves. Anything else is refused, and the model is told why.
11. **The outbox records, then sends** (`src/actions/outbox.ts`). The action is written with one key. It is claimed with a single update from `approved` to `sending`, sent through the adapter, and marked `sent`, `failed` or `unknown`. A failure before the provider is reached is always `failed`: nothing went out. A provider's error is stripped of links, card numbers and the secrets used in that send before it is stored.
12. **The run ends.** Nothing stays in memory. The next event starts from the database.

## How code knows she named a business

The model calls `add_business` with a name and perhaps a phone number. Code does not take its word. `groundInHerWords` (`src/agent/policy.ts`) looks in her own last six messages in the thread for that name, as whole words, and separately for that exact number. Her text is not searched for numbers to read out. Code asks whether the one number the model gave is there, as whole groups of digits laid out the way a phone number is (`wroteNumber`), so a year before it or a date after it does not matter. A US number may be written with or without its country code. Any other needs its plus sign. Only then is the business marked as named by her, and only then is the number saved. Her own number is never saved as a business's number. A run that her own message did not start can mark nothing.

This shows that she wrote the name and the number. It cannot show that the number belongs to that business, or that she asked for a call.

A call's number is fixed when the call is recorded, and the call's row keeps the sealed details it gave out, so they can be removed from its report even if she changes them meanwhile. The outbox calls that number and no other, and refuses if the business's number on file has changed since. Changing a business's number also ends any approval to share health details with it.

## What happened before

Before a call or a payment is recorded, `earlierActions` (`src/agent/tools.ts`) looks at what already exists for the same place. Two entries in her list count as one place if they share a number or a name. An earlier call also counts if it went to this business's number, whatever name or number is on file for it today.

| What it finds                                                                                                   | What happens                                                                                                                                                                                                                                                                                      |
| --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The same step of the same event already recorded an action                                                      | That action is reported. Nothing new is recorded                                                                                                                                                                                                                                                  |
| A request from this same event is waiting for her tap                                                           | That request is pointed at. She is not asked twice                                                                                                                                                                                                                                                |
| An action is approved or being sent, however old, or a call placed in the last 30 minutes has not reported back | Refused: one is already under way                                                                                                                                                                                                                                                                 |
| A try in this same event could not be confirmed                                                                 | Refused: it is not tried again                                                                                                                                                                                                                                                                    |
| A try could not be confirmed in the last 24 hours, or a call never reported back                                | Allowed only with her tap. The page says an earlier try may have gone through                                                                                                                                                                                                                     |
| An older request is still waiting for her tap                                                                   | The newer request replaces it, and the old link stops working. The exception: while a text carrying the old link may still arrive (it is being sent, or its send could not be confirmed and the link has time left), she is pointed at that request instead, because a text cannot be called back |

All of this, the policy decision and the write happen in one transaction (`propose`). That transaction first takes a lock for the customer (`lockCustomer` in `src/db/queries.ts`), so two requests that arrive together take turns instead of both finding nothing. A tap on an approval link takes the same lock first.

## When she has to approve

1. The tool records the action as `awaiting_approval`.
2. In one transaction, code stores an approval with a random token and writes down the text that will carry the link. Only the token's hash is kept, with a fingerprint of the action. The page's words are built by code from the stored action (`summaryFor`). They name the number to be called and say what the call will ask for. The link is sealed by the vault and stored beside a placeholder. The stored message and the model's context hold the placeholder.
3. The outbox opens the seal at the moment the text is sent. The link's 30 minutes start then, however late that is, and are counted again once the provider has taken the text, in case the provider was slow. A text whose request is no longer waiting is not sent. If the text clearly failed to send, its own link is ended, and the request is withdrawn unless she holds another live link for it. If the process dies before the text goes out, housekeeping sends it.
4. She opens the page. Code builds it from the stored approval (`src/approvals/page.ts`).
5. She taps. One update marks the approval used, so only one tap can win. The action moves to `approved`, but only if it still matches its fingerprint and the business's number is still the one on the page. If the action is a call that shares health details, the office is marked as approved for them here and nowhere else.
6. The web server hands the router an `approval.granted` event. The runner dispatches the stored action. No model is involved. If the server dies between the tap and that event, a second tap or the next housekeeping pass releases it.

## Trust levels

| Started by                                  | Trust         | Tools offered                                              |
| ------------------------------------------- | ------------- | ---------------------------------------------------------- |
| Her own text                                | `customer`    | All of them                                                |
| A call result, later an email or a web page | `third_party` | `reply_to_customer`, `remember_observation`, `create_task` |
| A timer                                     | `system`      | The same three                                             |

A run that reads someone else's words can tell her about them and take notes. It cannot call, book or pay, whatever those words say. This is enforced twice: the tools are not offered, and `executeTool` refuses a tool the run was not offered.

Notes and tasks record which kind of run wrote them, and the next run sees the ones from outside runs under `from_others`. This label is advice to the model, not a gate. A run started by her message can copy an outside claim into a note of its own. No call or payment follows from a note: those are checked against her own messages and her taps.

## The two database roles

- **`metis_app`** is the run role. It is set for one transaction at a time, together with `app.customer_id`. Its policies compare each row's `customer_id` to that setting. With the role set and no customer id, a query sees nothing. It may update only named columns: it can move an action along but cannot rewrite what the action says, it cannot change what an event says or how far it is trusted, it cannot edit or delete a message, it cannot write a standing permission, and it cannot move a row to another customer.
- **The owner role** is the connection's own. Row security does not apply to it. It is used where the customer is not known yet or the job spans customers: the router, the approval lookup by token, the outbox sweeps, and the runner's claim of an event. `test/architecture.test.ts` lists those files and fails if another one uses it.

Every link between two tables is paired with the customer id, so a row cannot point at another customer's row even with the right customer id on it. A plain foreign key would allow that, because its check does not go through row security.

## Crash windows, and what covers each

Housekeeping (`Metis.housekeeping` in `src/app.ts`) runs every minute and calls the three recoveries below.

| If the process dies                                               | What is left                                                      | What recovers it                                                                                                                                                |
| ----------------------------------------------------------------- | ----------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| After storing an event, before queueing it                        | An event in `received`                                            | `Router.requeueStale` queues it again after 5 minutes                                                                                                           |
| During a run                                                      | An event in `processing`                                          | The same, once the run's hold has not been renewed for 10 minutes. Every action keeps its key, so the second run finds the first record and sends nothing twice |
| When a run fails                                                  | An event in `failed`                                              | The queue's retry, or `requeueStale`. After three attempts the event is dropped and she gets a fixed text, written down in the same transaction that drops it   |
| After claiming an action, before the provider answered            | An action in `sending`                                            | `Outbox.sweepStuck` marks it `unknown` after 10 minutes and tells her. It is not sent again                                                                     |
| After the provider answered, before the result was saved          | An action in `sending` that did go out                            | The same sweep. She is told it could not be confirmed, which is true                                                                                            |
| After marking an outcome                                          | The notice to her, written in the same transaction, in `approved` | `Outbox.sweepApproved` sends it                                                                                                                                 |
| After making an approval link, before its text was sent           | The text, written in the same transaction, in `approved`          | `sweepApproved` sends it                                                                                                                                        |
| After her tap, before the release was queued                      | An action in `approved`                                           | A second tap, or `sweepApproved` after 2 minutes                                                                                                                |
| For hours, with an approved action never sent                     | An action in `approved` for more than 6 hours                     | `Outbox.dispatch` refuses it whoever tries: a late queue, a retry or housekeeping. It is marked `failed` and she is told                                        |
| After an approval text was written, when its send is then refused | The text in `failed`                                              | The same step ends that text's link, wherever the send was tried, and withdraws the request unless she holds another live link for it                           |
| After a call was placed, before its row was updated               | A call row written before the call, in `queued`                   | The result is matched by our call id whenever it arrives                                                                                                        |

## What is a stand-in

| Part                            | Now                                                                                                                                  | Later                                                                                       |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------- |
| Texting                         | `FakeMessaging` records what it was asked to send. With the Linq settings given, `LinqMessaging`, which has not met the live service | Linq, once it has been run with an account                                                  |
| Voice                           | `FakeVoice` records the call brief                                                                                                   | Retell AI or Vapi on a Twilio number                                                        |
| Model                           | `ScriptedModel` in tests, `DemoModel` locally                                                                                        | `OpenAIModel`, once it has been run with a key                                              |
| Queue                           | `InlineQueue`                                                                                                                        | Inngest. Run on its local dev server, not on its cloud                                      |
| Database                        | PGlite, in process                                                                                                                   | Supabase Postgres. A local PostgreSQL 18 server has run the migrations and the tests        |
| Payments, email, product search | Not started                                                                                                                          | Stripe's Link Agent Wallet, AgentMail or Resend, Shopify's catalog tools are the candidates |

## Texting through Linq

`src/channels/linq.ts` holds three things, all written from Linq's published Partner API v3 documentation on 14 November 2026 and never run against the live service.

**Sending** (`LinqMessaging`). One request to `POST /v3/chats` with our line as `from`, her number as the one entry in `to`, the text as a `text` part, each attachment as a `media` part, and the action's key as `message.idempotency_key`. The adapter never retries. It stops waiting after 55 seconds, just inside the 60 seconds the outbox allows. Linq's success answer means the message was accepted. The id at `chat.message.id` is kept as the provider's reference.

| What comes back                                                                                                                                                   | Recorded as | Why                                                                                          |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- | -------------------------------------------------------------------------------------------- |
| A 2xx with a message id that is a UUID, and no error beside it                                                                                                    | `sent`      | Linq accepted it                                                                             |
| A status and Linq code that Linq documents together as a refusal of the request (the table `REFUSALS`), in Linq's whole error body with the same status inside it | `failed`    | Linq itself refused, before anything was queued                                              |
| A 4xx with a pair that is not in the table, or a body that is missing, incomplete or contradicts its status                                                       | `unknown`   | It is not clear who answered, or what happened                                               |
| HTTP 404 or 409                                                                                                                                                   | `unknown`   | A 404 can be a reused key whose message was deleted. A 409 can be a chat still being created |
| Any 5xx, a redirect, no answer in time, a broken connection                                                                                                       | `unknown`   | The request may have gone through                                                            |
| A 2xx whose message id is missing, is not a UUID or is our own key echoed back, or that carries an error as well                                                  | `unknown`   | It probably went out and cannot be matched or trusted                                        |
| A check that fails before the request (no text, too long, a bad number or address)                                                                                | `failed`    | Nothing was offered to Linq                                                                  |

**Checking a delivery** (`verifyLinqSignature`). Linq signs by the Standard Webhooks scheme: HMAC-SHA256 over the `webhook-id` header, a dot, the `webhook-timestamp` header, a dot and the body's bytes as received, with the key that is the base64 part of the signing secret. The check needs all three headers, a timestamp within five minutes of our clock either way, and one `v1,` entry in `webhook-signature` that equals the digest under a constant-time comparison. Linq's older hex header is not accepted.

**Reading a delivery** (`readLinqEvent`). Only `message.received` in the `2026-02-03` layout becomes an event, and only when the payload says it is an inbound message, from a phone number, in a thread that is not a group (`is_group` is `false`), to our own line (`owner_handle` is our number). Linq's schema lets those last two be empty. A message that would otherwise become an event and leaves either out is answered with an error and not taken in. One that could never become an event (an echo, a known group, another line, a sender that is not a phone number, nothing in it) is acknowledged whether or not those two are there. The event's `externalId` is Linq's id for the message, so Linq's retries and replays hit the router's dedupe key. Text and link parts become the body. Code writes the body in three cases: a message that is only an attachment, a card from an app (none of the card's own words are copied), and a text over 10,000 characters, which is replaced whole and never cut. A NUL or half of a surrogate pair is replaced by U+FFFD, because the database would refuse the event on every retry. An attachment whose address holds one, or is not an address, is left out. The checks run in an order: first everything that means a delivery can never be a customer's text (it is acknowledged), and only then the two that grant her trust.

The route (`POST /webhooks/linq` in `src/http/app.ts`) does these in a fixed order: refuse a body over 1 MB (by its declared length, and again by its real length once read), check the signature, parse the JSON, read the event, call the router. A request that fails the signature check gets one fixed 401 and reaches nothing. An event that is fine and not for us gets a 200, so Linq does not send it again. A `message.received` that cannot be read gets a 500, so Linq retries and the failure shows on Linq's side. If the router throws, the request fails and Linq retries. A failure in any handler is logged as the method, the route's pattern and the error's class, and never the error's words or the path as requested: a database error carries the row it was writing, and a path can hold an approval token.

`/dev/text` is registered only while texting is the stand-in.

## The queue on Inngest

`src/workflows/inngest.ts` declares two functions: `process-event`, with a concurrency limit of one per `customerId` and two retries, and `housekeeping`, on a cron each minute. Whether the SDK treats this process as talking to a local dev server or to Inngest's cloud is set from `METIS_ENV`, because outside cloud mode the SDK checks no signatures. The SDK reads other settings from the environment by itself, so three more things are pinned down in that file: production refuses to start if `INNGEST_DEV`, `INNGEST_BASE_URL`, `INNGEST_API_BASE_URL` or `INNGEST_EVENT_API_BASE_URL` is set, since each moves where events and keys are sent (checked once, when the app is built); unsigned registration is switched off, since the SDK otherwise lets an unsigned `PUT` make the process register itself; and a run that throws is reported to Inngest as one fixed sentence, since the SDK copies an error's words into its answer and the log.

It was run on the local dev server on 14 November 2026. What that showed:

- One run per event, and one customer's runs never overlapped while two customers' runs did.
- A run that throws is tried three times in all (about 30 and 45 seconds apart), which is the runner's own limit. On the third the runner gives up and tells her.
- With `QUEUE=inngest` there is no local housekeeping timer. The cron function does that job, and it requeued an event that had been stored and never queued.
- Order is not kept within a customer. Events that arrived within the same fifth of a second ran in another order, and an event waiting for its retry was overtaken by a later one.

## Choices made here that someone should confirm

- **A send is called failed only on a refusal Linq documents.** The table of status and code pairs was built from Linq's error pages. Only three of those pages say in words that nothing was queued (codes 2024, 2027 and 2032). The rest are taken as refusals because the page describes a fault in the request, the token, the permission, the recipient or the attachment. HTTP 429 with code 1007 is one of those. A 422 is never taken as a refusal, because no page gives it for a send.
- **A webhook timestamp from the future is refused by the same five minutes** as one from the past. Linq documents only the past.
- **A message Linq recovered late is acted on only if it was sent in the last 15 minutes.** Linq's documentation says to treat such a message as history. Acting on an old request could place a call she no longer wants.
- **Code writes fixed words into the body in three cases:** a message that is only an attachment, a card from an app (marked at its place among her words, and left unmarked if the mark would push the body past 10,000 characters), and her own words over 10,000 characters (replaced whole). The router needs some text, a card's words are an app's and not hers, and a cut text could lose the end of what she asked.
- **A Linq message that would become an event, and does not say whether its thread is a group or which line it was sent to, is refused with an error.** Linq's schema lets both be empty. If real messages leave them out, every text will fail loudly until this is revisited.
- **Only a model response with status `completed` is acted on, and only if every item in it is well formed.** A failed or cut-off response, an unfinished tool call inside a completed one, or token counts that are not whole numbers, is an error, and the event is tried again.
- **A `message.received` that cannot be read is answered with a 500,** so that Linq retries. Linq's own advice is to answer 200 quickly.
- **One model call may produce at most 8,000 tokens by default,** reasoning included (`MODEL_MAX_OUTPUT_TOKENS`). OpenAI suggests 25,000 to start with. The lower figure bounds what a call can cost and is a judgment, not a measurement. A response the cap cut off is thrown away and the event is tried again, which costs again.
- **Effort is `medium` for a run started by her text and `low` for a routine run.** An effort the model's page does not list is refused at start.

- **TypeScript on Node.** Inngest's main SDK is TypeScript, and typed schemas suit code that agents will write.
- **Dependencies were held to what runs on Node 20.** The machine this was written on has Node 20, which is past its end of life. Vitest 4 was chosen over 5, and the OpenAI client uses plain `fetch` instead of the SDK, because both newer packages need Node 22.
- **A third-party run may still text her.** The design rule says a run that reads outside content cannot send. Here it can send to her and to nobody else, because telling her the result of a call is the point of the run.
- **Card numbers and approval links are removed from incoming text before it is stored.** That, and what the Linq reader does to a text that cannot be stored as it came (see "Texting through Linq"), are the exceptions to keeping every message as it arrived.
- **A booking call to a business she named needs no tap.** Her message asking for it is the approval. Money, health details for a new office, and repeats after an unconfirmed try do need one.
- **A repeat after an unconfirmed call or payment needs her tap for 24 hours,** counted from when the outcome became unknown. After that it is treated as a new request.
- **An approved action that has waited six hours without being sent is not sent.** She is told. After a long outage, what she asked for hours ago is no longer what she expects to happen now.
- **A newer request replaces an older one that is still waiting for her tap.**
- **A ten-digit number with no country code is taken as a US number.** A number from any other country counts only when she wrote its plus sign.
- **Per run:** at most 3 texts to her, approval texts included, 2 approval links, 12 tool calls by the model and 6 model turns. A fixed notice for a call or payment that failed is outside that count, and so is the runner's own send of a plain-text answer, which still counts as one of the three texts. The context holds at most 30 messages, 50 businesses, 30 upkeep items, 30 tasks and 10 notes.
- **An event is tried three times,** then dropped with a fixed text to her if it was her message or the result of a call.
- **A run that writes nothing for ten minutes can be replaced.**
- **A provider gets 60 seconds to answer a request.** After that the outcome is unknown.
- **Approval links last 30 minutes,** counted from when their text is sent.
- **Her first text creates her account**, with the number treated as verified because the provider delivered from it.
- **A message's id is stored with its provider's name,** so two providers that hand out the same id do not collide.
