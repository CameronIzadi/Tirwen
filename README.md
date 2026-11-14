# Metis

An always-on agent that a customer texts. It books appointments, straight into a business's calendar where the business is connected and by phoning it otherwise, finds things to buy and shows them in the thread, and remembers what she likes.

This repository is the starting framework. The runtime and its safety rules work and are tested. No outside provider and no booking platform is connected yet, so nothing here can text, call, book or charge anyone. Direct booking runs against a stand-in calendar.

## Try it

```
npm install
npm run demo
```

The demo runs the whole loop on one machine, in two parts. First a direct booking: she asks for a haircut on Saturday, code texts her the numbered open times at two made-up salons, she picks one in her own words, and it is booked in a stand-in calendar with no call. Then the fallback: a booking call handed to a stand-in voice provider, the call's result, and the text back to her. It uses an in-memory database and a scripted stand-in for the language model.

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
  texting / voice    behind interfaces; stand-ins for now

  housekeeping       every minute: finishes or reports whatever a crash left half done
```

Some things stop and send her a link: anything that costs money, her health details going to an office for the first time, repeating a call, payment or booking whose first try could not be confirmed, a direct booking with a cancellation fee, and a direct booking that code cannot read out of her own answer. Her tap on the page releases that one stored action.

## Booking

Direct booking comes first and the phone call is the fallback. `docs/booking.md` is the contract it was built to.

1. She asks for an appointment. The model calls `find_open_times` with the service and a stretch of time.
2. Code asks the connected businesses what is open, stores up to six offers, and texts her a numbered list that code wrote from those stored offers.
3. She answers. The model calls `book_offer` with one offer id and nothing else.
4. Code checks that the offer is hers and still stands, and reads the message she just sent with a deliberately small reader. If the reader picks the same offer the model named, the booking goes ahead. If not, she is sent a link to a page that names the place, the service, the time, the person and the price.
5. The booking goes through the outbox like a call does, and code texts her the result in fixed words built from the stored booking.

A business she names that is not connected is still booked by phone (`book_by_phone`), as before.

## Layout

| Path              | What is in it                                                                                                                                                                                                                        |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `src/db/`         | Tables (`schema.ts`), the database handle, and `scope.ts`, which limits a run to one customer                                                                                                                                        |
| `drizzle/`        | SQL migrations. `0001_row_security.sql` and `0003_booking_security.sql` are hand-written: the role, grants, policies and checks                                                                                                      |
| `src/events/`     | Event shapes and the router                                                                                                                                                                                                          |
| `src/agent/`      | The run loop, the context builder, tools, policy, and the model interface with its implementations                                                                                                                                   |
| `src/actions/`    | The action record (outbox)                                                                                                                                                                                                           |
| `src/approvals/`  | Approval links and the page she taps                                                                                                                                                                                                 |
| `src/channels/`   | Interfaces for texting and voice, stand-ins, and the call brief with its fixed opening line                                                                                                                                          |
| `src/booking/`    | Direct booking: the adapter interface, the stand-in calendar, the desk that is the only caller of adapters, the cleaner for what a platform says, the directory of connected businesses, and the fixed wording of every booking text |
| `src/secrets/`    | The vault that seals secrets, and the filter that removes card numbers and links from incoming text                                                                                                                                  |
| `src/workflows/`  | The queue: in-process for local work, Inngest for production                                                                                                                                                                         |
| `src/http/`       | The web server: health, approval pages, development endpoints                                                                                                                                                                        |
| `src/app.ts`      | Puts the pieces together                                                                                                                                                                                                             |
| `test/`           | One file per rule or part. No services needed                                                                                                                                                                                        |
| `scripts/demo.ts` | The local walk-through                                                                                                                                                                                                               |

## The rules, and where they are enforced

| Rule                                                                                                                                                                                                                                    | Enforced by                                                                                                                 | Tests                                               |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| The model proposes and code decides. No tool takes a customer id                                                                                                                                                                        | `src/db/scope.ts`; row security, column grants and same-customer links in `drizzle/0001_row_security.sql`                   | `isolation`, `runner`, `architecture`               |
| A business is contacted only if she wrote its name, and its number, in her own messages                                                                                                                                                 | `groundInHerWords` in `src/agent/policy.ts`, checked again at send time in `src/actions/outbox.ts`                          | `booking`, `policy`, `units`                        |
| An approval link releases one stored action, once, before it expires                                                                                                                                                                    | `src/approvals/service.ts`                                                                                                  | `approvals`, `booking`                              |
| The approval page describes the stored action: the number to be called and what the call will ask for. A tap does not cover a number that changed afterwards                                                                            | `summaryFor` in `src/agent/tools.ts`; the action fingerprint and number check in `src/approvals/service.ts`                 | `approvals`, `booking`                              |
| The link's token never reaches the model, the message history or a stored error                                                                                                                                                         | `src/secrets/vault.ts`, `src/secrets/redact.ts`, `src/agent/tools.ts`, `src/actions/outbox.ts`                              | `booking`, `approvals`, `router`, `outbox`          |
| Every outgoing action is recorded once before it is sent. It can be recorded as approved only with a grant from policy                                                                                                                  | `src/actions/outbox.ts`, `src/agent/policy.ts`                                                                              | `outbox`                                            |
| A call goes only to the number it was recorded with                                                                                                                                                                                     | `src/actions/outbox.ts`                                                                                                     | `outbox`                                            |
| An unknown outcome is not retried, she is told, and a repeat to the same place or number within a day needs her tap                                                                                                                     | `src/actions/outbox.ts`, `earlierActions` in `src/agent/tools.ts`                                                           | `outbox`, `booking`, `approvals`, `policy`          |
| Messages are kept as stored and never edited or deleted                                                                                                                                                                                 | grants in `drizzle/0001_row_security.sql`                                                                                   | `isolation`, `architecture`                         |
| A run started by outside content cannot call, book or pay                                                                                                                                                                               | `src/agent/tools.ts`, `src/agent/policy.ts`                                                                                 | `booking`, `policy`, `units`                        |
| Health details go only to a medical office she approved, at the number she approved, and never to the model. What a call gave out is removed from its report                                                                            | `src/actions/outbox.ts`, `src/approvals/service.ts`, `src/events/router.ts`                                                 | `booking`, `outbox`, `policy`                       |
| Every call opens with a fixed line that says it is an AI                                                                                                                                                                                | `src/channels/voice-brief.ts`                                                                                               | `units`, `booking`                                  |
| One run holds an event at a time. A run that was replaced cannot write                                                                                                                                                                  | `src/db/scope.ts`, `src/agent/runner.ts`                                                                                    | `runner`                                            |
| An event that cannot be handled is retried three times, then given up on, and she is told                                                                                                                                               | `src/agent/runner.ts`, `src/events/router.ts`                                                                               | `runner`, `router`, `booking`                       |
| A run cannot flood her: at most 3 texts (approval texts included), 2 approval links, 12 tool calls by the model and 6 model turns. After a text that could not be confirmed, the run sends no more and starts no more calls or payments | `src/agent/tools.ts`, `src/agent/runner.ts`                                                                                 | `runner`, `approvals`                               |
| A direct booking is made only from a stored offer that code showed her. The booking tool takes an offer id and nothing else, and what is sent to the platform is copied from the stored offer                                           | `book_offer`, `bookingSubject` and `find_open_times` in `src/agent/tools.ts`; `BookingPayload` in `src/actions/payloads.ts` | `direct-booking`                                    |
| An offer can be booked only while it stands: hers, its text recorded as sent, not replaced by a newer list, not run out, and answered after it was shown                                                                                | `decideBooking` in `src/agent/policy.ts`; the outbox marks offers as shown in `src/actions/outbox.ts`                       | `direct-booking`, `direct-policy`                   |
| Her own words must pick the offer the model named, or she taps. A deposit is refused and a cancellation fee always needs her tap                                                                                                        | `readHerPick` and `decideBooking` in `src/agent/policy.ts`; the page's words in `src/booking/wording.ts`                    | `direct-policy`, `direct-booking`                   |
| What a booking platform says is cleaned before it is stored, shown to her or given to the model. Only the desk calls an adapter, and it opens credentials at that moment                                                                | `src/booking/clean.ts`, `src/booking/desk.ts`                                                                               | `direct-stand-in`, `direct-booking`, `architecture` |
| The business is given her name and her phone number and nothing else                                                                                                                                                                    | `makeBooking` in `src/actions/outbox.ts`                                                                                    | `direct-booking`                                    |
| The directory of connected businesses is read by runs and never written by them                                                                                                                                                         | grants and the read-only policy in `drizzle/0003_booking_security.sql`; `src/booking/directory.ts`                          | `direct-db`, `architecture`                         |

## Known limits

These are true of the design as it stands. Each is a decision to revisit, not a bug waiting to be found.

- **Only the one message that started the run can pick an offer.** If she answers "2" and the booking cannot go ahead in that run, for example because Metis does not know her name yet, her next message is not a pick, so she is sent a link to tap. The contract allowed reading every message since the options text. Reading one is narrower on purpose: an old pick cannot outlive a change of mind.
- **The reader of her answer is small, and anything it cannot read costs her a tap.** It accepts the option's number as the whole message; a plain yes when exactly one time was shown; or a message made of nothing but the business's name, the person's name, that offer's own time written the way code would write it, and a few joining words (at, with, on, the, please, pls, thanks, "book" as the first word, "I'll take", "I want"). "I'd like Luna with Dana", "Yes Luna", "Please book Luna with Dana", "the one at Luna", "Luna at 11 a.m.", "the first one" and anything with an emoji, a slash or a letter outside plain English get a link, not a booking. So does any message that holds a refusing word such as no, not, maybe, later or instead, or any "n't", even when the word is part of a place's name: a salon called "No Way" can be picked only by its number. A person is matched by the name the platform gave, so "Dana" does not match "Dana K." A name is never matched if it has a digit in it, holds a day, a month or a time word (a stylist called April or May), or is made only of ordinary words. If a person's name shares a word with a business or a service on the list, or two people on the list share a word of their names (a Dana and a Dana Lee), nothing on that list is picked by names.
- **Plain, everyday answers the reader does not take, each of which costs her a tap.** A polite lead-in other than "I'll take", "I want" or "book": "I'd like Luna with Dana", "Please book Luna with Dana". A time written with dots: "Luna at 11 a.m." A message on two lines, or with a space that is not an ordinary space. A friendly emoji after the answer. A place whose name on file has a full stop in it, written out: "St. Luna". And any answer by name when two people on the list share a word of their names, even at different places: with a Dana at Luna Salon and a Dana Lee at Halo Nails, "Luna with Dana" gets a link. Widening the reader to take these is how wrong picks got in during review, so they are left as they are.
- **The reader never works out a time from her words.** Code writes out the ways that offer's own start time can be said ("Sat", "Saturday", "Nov 14", "the 14th", "11am", "11:00 AM", and "11" or "11:00" only straight after "at") and compares her words with those, word for word. So "Luna at 3" or "Luna on Sunday" does not book Luna's Saturday 11:00. It cannot tell two times at one place apart: "Luna at 11" when Luna has two times and she names no person gets a link. A bare hour says nothing about morning or evening, so "Luna at 11" would also pick an 11:00 PM time. "Noon", "tomorrow" and "in the morning" are not understood.
- **A business has one name and at most one short name on file,** set when it is connected. The short name is one word ("NJN") or a shortening made of the name's own words ("Luna" for "Luna Salon"). She has to use one of the two for code to read her answer by name.
- **The reader is the second of two keys, not proof of what she meant.** A booking with no tap needs the model to name an offer and her message to pick the same one. A few messages that are not plainly a choice still read as one: "thanks Luna", an unfinished "Luna, I", or "I sat at Luna" when Luna has one time, on a Saturday. Quotation marks round a word change nothing: a message that is only 'yes' in quotation marks, or 'Luna', picks as the bare word would. A booking platform could also call a person by an ordinary word that is not on the reader's list of words too common to be a name. Each of these still needs the model to name that same offer.
- **Option numbers carry on from one list to the next** for two days ("4, 5, 6" on her second list), so a number is not read against the wrong list. After 99 they start again at 1, and a number can then also be on a list from about thirty looks before. Which list is her newest is told by the time it was written, on the application's clock: two lists written in the same millisecond can be taken in the wrong order, and just after the numbers have started again that makes the next list start at 1 as well. Ordering them by something that cannot tie needs a new column, which was left for a later migration.
- **A newer list of times retires every older one once it is recorded as sent.** If the newer text fails, the list she did get stays good. If the newer text could not be confirmed, both lists stand apart: the older can be booked, the newer cannot, and their option numbers differ. A list that a newer one has replaced is not sent late. A tap on a link for a time from a retired list releases nothing. One list at a time is on its way to her: while one is written down and unsent, a new look is refused, which after a crash can last until housekeeping has settled the old text, up to about ten minutes.
- **Looking is limited to connected businesses,** at most ten per look and two looks per run, a window of two weeks, six times per text and three per business. A service is found by its words: "haircut" finds "Women's Haircut" and not "Cut and Style". Two failed looks use up a run's two. Two services of one name at one time are two offers, and where their lines would read the same the line says how long each is. Two that are the same in every word she would see are shown once.
- **One of her own businesses counts as a connected one when exactly one connected business has the same name.** Nothing checks that it is the same place. It only narrows where code looks: the text still names the place, and nothing is booked without her picking it.
- **An offer that needs a deposit is shown, marked as one Metis cannot book.** Payments are not built.
- **After a booking whose outcome is unknown,** nothing is tried again, she is told to check with the business, and for 24 hours another booking at that business needs her tap. The appointment is kept as not confirmed and is not cleared up when she finds out: there is no way yet to mark it one way or the other.
- **"The same slot twice" is judged by business, person and start time** against her booked appointments. Two overlapping bookings at different places are not stopped.
- **Times are written on the business's clock,** with no timezone and no year named in the text. On the night the clocks go back, an hour comes twice: only the earlier of two times that would read the same is shown.
- **Her answer must have arrived after the list was recorded as sent.** A real reply that arrives in the moment between the texting provider taking the list and Metis recording that, or while a crash has left that record unmade, is refused, and she has to answer again. Both times come from the application's clock.
- **If a run loses its hold on its event between a provider's answer and the record of it,** the send is left for housekeeping, which marks it as not confirmed. For a list of times that means a list she did receive cannot be booked, and for a booking that she is told to check with the business. This is how every send works here, calls and texts included.
- **The confirmation of a booking, and the notice that one failed, each count as one of the run's three texts.** A run with no text left does not book. If such a text clearly fails to send, code sends the same stored words once more in that run. If that fails too, the result stays on record as not told, with no limit of age and however many bookings come after: code sends it first thing in each later run, in the same words, at most two such results a run, and until a text carrying it is recorded as sent the model is shown it as something she does not know. A reply of the model's that holds the stored words exactly counts as telling her. A text that could not be confirmed does not: so while the texting provider keeps taking her texts without confirming them, she gets the same confirmation once per run.
- **A booking reference from a platform is kept up to 500 characters.** A platform that answers a booking without a usable reference, or with one that holds the credentials it was sent, is treated as not having confirmed it. A service or a time whose answer holds those credentials is dropped, however short they are, so a business whose credential happened to be an ordinary word would lose every service with that word in its name.
- **The run role can read the sealed credentials of connected businesses.** They are ciphertext, and the key is not in the database. A hosted deployment could keep that column from the run role once reads of open times move out of the run.
- **The stand-in calendar answers at once.** How a real platform behaves when it is slow, books and then fails to answer, or changes a time on its side has only been imitated.

- **Whoever holds a live approval link can approve.** The page tells her not to forward it. Nothing checks who is tapping.
- **Code checks that she wrote a business's name and its number. It cannot check that the number belongs to that business, or that she asked for that call.** A run started by her own message may phone any business she has named. A run started by anything else may phone nobody.
- **A phone number is checked by looking for the wanted number in her message, as whole groups of digits.** A US number must be grouped the way US numbers are written, with or without the country code. A number from another country must have its plus sign, and if more digits follow it with only a space between, a longer reading of the number is accepted as well. Digits next to "/", ":" or a currency sign are taken for a date, a time or a price and never for part of a phone number.
- **A date of birth or insurance number typed into the chat is stored like any other text.** Approval links are removed before storing. So is a card number, when it starts and measures like a card of a known brand, passes the standard check digit, and is written in one run or in the usual groups (fours, two eights, or the layouts printed on American Express, Diners and old Visa cards) with a space or two, a tab, a dash, a dot or a line break between them. A card written another way gets through, and so does one from a brand the list does not know. Three digits straight after a card are removed with it as its security code (four after a fifteen-digit card), unless a phone number follows. Two eight-digit dates side by side are not taken for a card. Any other number that meets all three tests is removed as well: of eight-digit order numbers written two side by side, roughly one pair in 25. Other details cannot be told apart from ordinary words. The model is told never to ask for them in the chat.
- **The details a call gave out are removed from its report only in the forms code can recognise:** the value's letters and digits in order, with up to three other characters between each two, and a date in its common written forms. A value with fewer than four letters or digits is not looked for. A report that words them another way gets through. The voice agent is also told not to repeat them. If her details cannot be read at all, for example after the vault key changed, the report's words are withheld and only its outcome is kept.
- **A text to her that could not be confirmed is not sent again while that event is handled.** A run within a day of it is shown it, among at most the five newest texts that failed or could not be confirmed, and may say it again. After a day, or behind five newer ones, it is no longer shown. A text cannot carry the news of its own failure, so there is no separate notice for texts. The result of a direct booking is the exception: see below.
- **Notes and tasks record which kind of run wrote them, not where their content came from.** A run started by her message can copy an outside claim into a note of its own, and the copy is then marked as hers. No call or payment follows from a note: those are checked against her own messages and her taps.
- **A request waiting for her tap is not replaced while a text with its link may still arrive:** while that text is being sent, and for as long as its link lasts after a send that could not be confirmed. Until then she cannot be sent a fresh link for it.
- **A provider that does not answer a request within 60 seconds is treated as an unknown outcome.** The request may still go through, so it is not tried again.
- **A repeat after an unconfirmed call or payment needs her tap for 24 hours,** counted from when the outcome became unknown. After that it is treated as a new request.
- **An approved action that has waited six hours without being sent is not sent,** whatever tries to send it. She is told and can ask again. A text to her that waited that long is dropped, and a run within a day of that is shown it.
- **Besides the three texts a run may send, code sends one fixed notice for each call or payment that failed or could not be confirmed.** If a notice cannot be confirmed either, the run sends no more texts and starts no more calls or payments, since it could not tell her how they went.
- **The run role is entered with `SET ROLE` on the owner's connection.** It guards against coding mistakes. It is not a defence against injected SQL, and Metis never runs SQL the model wrote. A hosted deployment should give runs their own database login.
- **Nothing checks that an incoming event is genuine yet.** The router trusts the sender's number it is handed. Each provider's webhook route must check the provider's signature first, and none exists yet.
- **The opening line of a call is handed to the voice provider as a fixed field.** Whether the provider speaks it word for word can only be tested with a real provider.
- **A business's phone number must come from her own message.** A lookup of a business's number is not built.
- **A re-run of an event asks the model again.** Actions are keyed by their position in the run (the first reply, the first call). If the second run takes a different path, the stored action wins and nothing is sent twice, but the model's second answer may not match what was already sent. Notes and tasks have no keys, so a re-run can write one twice.
- **An appointment is recorded only for a direct booking.** The result of a call is still the call's stored outcome and a text to her, and something she booked herself is not recorded at all.
- **Taking turns for one customer relies on a database lock that only a real Postgres server exercises.** The tests run on an in-process Postgres with one connection, so two truly simultaneous requests have never been run against each other.

## Migrations

The two files in `drizzle/` were edited in place while the framework was being written, because no database had been created from them. From the first commit on, a migration is never edited: add a new one. A local database made before then (a `PGLITE_DATA_DIR` folder) must be deleted and made again.

## Settings

See `.env.example`. With no settings, everything runs locally with stand-ins. Production needs `DATABASE_URL`, `METIS_VAULT_KEY` and `OPENAI_API_KEY`, and refuses to start without them. It also refuses to start on the stand-in providers, so production cannot start at all until a texting and a voice provider are connected.

## What is not built or not yet run

- **No providers.** Texting (Linq or Sendblue), voice (Retell AI or Vapi), email and payments each need an adapter behind the interfaces in `src/channels/types.ts`, plus a webhook route that checks the provider's signature.
- **No booking platform.** Direct booking has run only against `FakeBooking`, a calendar held in memory. A real platform needs an adapter behind `BookingAdapter` in `src/booking/types.ts`, and a way for a business to approve Metis on it. Not built: finding a place that is not connected, cancelling or moving a booking, paying a deposit, reminders, and anything a business itself would see or use.
- **The OpenAI client has not met the live API.** `src/agent/models/openai.ts` follows the published Responses API. No key was available when it was written.
- **The Inngest wiring has not been run.** `src/workflows/inngest.ts` type-checks against the SDK. The same runner is tested through the in-process queue.
- **Hosted Postgres has not been run.** Every test uses PGlite, an in-process Postgres. The connection and migration path for a real server is written and untried.
- **Not started:** product search, looking up a business's phone number, watches that poll for openings and prices, the timer that raises upkeep reminders, standing permissions on the approval page, and a secure page for her health details.

## Reviews

Claude wrote this code, and a model does not grade its own work, so OpenAI models reviewed it through the project's OpenAI rig: seven passes by GPT-6.1 Sol and two by GPT-6 Astra. Every pass by Sol ended in "fail". Each one confirmed the fixes for the pass before and found new problems, narrower each time. All of them were fixed or written down under "Known limits". The last fixes have tests and have not been read by a second model.

Passing tests found none of those problems. See `docs/reviews.md` for what each pass found and what was changed.

Direct booking was added a day later and reviewed the same way, in separate jobs for the database, the flow and the reader of her answer: five by Sol and three probes of the reader by Astra. Again every one ended in "fail", each confirmed the fixes before it and found narrower problems, and the newest fixes have tests and have not been read by a second model. `docs/reviews.md` says which.

## Stack

TypeScript on Node 20 or later, Hono for HTTP, Drizzle with Postgres (PGlite locally), Zod for every input, Inngest for the production queue, Vitest and Biome.
