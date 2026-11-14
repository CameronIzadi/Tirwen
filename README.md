# Metis

An always-on agent that a customer texts. It books appointments by phoning the business, finds things to buy and shows them in the thread, and remembers what she likes.

This repository is the starting framework. The runtime and its safety rules work and are tested. No outside provider is connected yet, so nothing here can text, call or charge anyone.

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

Three things stop and send her a link: anything that costs money, her health details going to an office for the first time, and repeating a call or payment whose first try could not be confirmed. Her tap on the page releases that one stored action.

## Layout

| Path              | What is in it                                                                                       |
| ----------------- | --------------------------------------------------------------------------------------------------- |
| `src/db/`         | Tables (`schema.ts`), the database handle, and `scope.ts`, which limits a run to one customer       |
| `drizzle/`        | SQL migrations. `0001_row_security.sql` is hand-written: the role, grants, policies and checks      |
| `src/events/`     | Event shapes and the router                                                                         |
| `src/agent/`      | The run loop, the context builder, tools, policy, and the model interface with its implementations  |
| `src/actions/`    | The action record (outbox)                                                                          |
| `src/approvals/`  | Approval links and the page she taps                                                                |
| `src/channels/`   | Interfaces for texting and voice, stand-ins, and the call brief with its fixed opening line         |
| `src/secrets/`    | The vault that seals secrets, and the filter that removes card numbers and links from incoming text |
| `src/workflows/`  | The queue: in-process for local work, Inngest for production                                        |
| `src/http/`       | The web server: health, approval pages, development endpoints                                       |
| `src/app.ts`      | Puts the pieces together                                                                            |
| `test/`           | One file per rule or part. No services needed                                                       |
| `scripts/demo.ts` | The local walk-through                                                                              |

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
| A run cannot flood her: at most 3 texts (approval texts included), 2 approval links, 12 tool calls by the model and 6 model turns. After a text that could not be confirmed, the run sends no more and starts no more calls or payments | `src/agent/tools.ts`, `src/agent/runner.ts`                                                                 | `runner`, `approvals`                      |

## Known limits

These are true of the design as it stands. Each is a decision to revisit, not a bug waiting to be found.

- **Whoever holds a live approval link can approve.** The page tells her not to forward it. Nothing checks who is tapping.
- **Code checks that she wrote a business's name and its number. It cannot check that the number belongs to that business, or that she asked for that call.** A run started by her own message may phone any business she has named. A run started by anything else may phone nobody.
- **A phone number is checked by looking for the wanted number in her message, as whole groups of digits.** Only the ASCII digits 0 to 9 are seen: a number typed in full-width digits is not recognised. Between two groups of one number it accepts a space or two (a tab and a non-breaking space count as spaces), a dash with or without a space on each side (the ASCII hyphen or any of U+2010 to U+2015), a dot, the brackets round an area code, or a line break. Straight after a closing bracket only a plain ASCII hyphen with no space is accepted as a dash ("(415)-555-2671"): "(415) - 555-2671", and "(415)" followed by any of the dashes U+2010 to U+2015, are not read. A tab straight after a closing bracket is not accepted either. A bracketed zero, "(0)", is left out wherever it stands, together with any white space round it, because after a country code it is a digit that is not dialled ("+44 (0)20 7946 0958"). So "415(0)5552671" is read as 415 555 2671. A carriage return on its own and a narrow no-break space (U+202F) are not accepted, so a number written with either between its groups is not read, except straight after a dropped "(0)", where white space of any kind is accepted. A US number must be grouped the way US numbers are written (ten digits in one run, or as 3-3-4, 3-7 or 6-4), with or without the country code, which may stand alone, against the area code (1415-555-2671, 1415 5552671) or against all ten digits. The country code against six digits and then four ("+1415555-2671") is not read. A US reading is refused when its digits are joined, by any of those separators, to an earlier number that began with a plus sign, unless that earlier number is a complete US number: its digits start with 1 and its groups reach exactly eleven digits at or before the place where the reading starts. What stands between the end of that number and the reading, such as another number in a contact list or a year, does not matter. For this check alone a slash also joins an area code to what follows, with or without a space on each side of it and with or without an area code's bracket against it ("+49 30 / 415-555-2671", "+49 (30)/415-555-2671" and "+49 30 / (415) 555-2671" are not read as a US number). The slash does not join when seven or more digits stand between the plus sign and the slash: those are taken for a number of their own, and the US number after the slash is read when the slash has a space on each side ("+49 30 12345678 / 415 555 2671"). With the slash directly against the digits it is not read ("+49 30 12345678/415-555-2671"), for the reason given further on. So a US number written without its own plus sign after another country's number is refused when nothing but those separators, or such a slash after fewer than seven digits, stands between the two, even across a line break. It is read when anything else stands between them, such as a word, a comma or a semicolon, or digits that are part of a time, a date or a price. A second number that has its own plus sign is read. A plus sign with a space after it is not seen as a country code, so the end of such a number can be read as a US number ("+ 49 555 010 0199" matches +1 555 010 0199). The same happens across a gap the check does not accept, as in "+49 (30) - 555 010 0199". A number from another country must have its plus sign, and if more digits follow it joined by any of those separators, a longer reading of the number is accepted as well: "Phone +33 1 42 68 53 00" with "2026" on the next line also matches a number that ends in 2026, and so does a dash or a dot before the 2026. The first part of a longer number is accepted as a whole number too: "+49 30 1234 5678" matches +49 30 1234. A colon with a digit on both sides marks a time, and the digits on both sides are never part of a phone number. With a digit on one side only a colon is punctuation ("Phone:415-555-2671" is read). A slash directly against digits, before or after them, always marks them as part of a date, a path or a link, whatever stands on its far side, and they are never read. So two phone numbers joined by a slash with no spaces ("415-555-2671/415-555-2672") are not read, and nor is a number written straight after a slash ("orders/5550100199"). A plus sign after the slash keeps the slash off the digits, so the number after it is read ("orders/+15550100199", and the second number of "415-555-2671/+12125550000"). A link is blanked before anything else is read, so no digit in it is read. A link is a run of characters with no space in it that holds "://" or starts with "www." ("https://shop.test/?order=5550100199", "www.shop.test/?order=5550100199"). A phone number written in the same run as a link, with no space between, is blanked with it ("https://halo.test,phone=5550100199"). Digits that touch a currency sign of any currency are taken for a price. A plus sign between the sign and the digits hides the sign, so "Price $+14155552671" and "Price $+1 555 010 0199" are read as numbers. Also taken for a price are digits one space away from a sign that has no digit on its far side, touching it or one space off ("415 555 2671 $ 45" is read as a number and a price). When a single dot joins a price to more digits on the side away from the sign, those are part of the price too ("4155552671.00$"). A sign with digits one space away on both sides is given to neither side, so neither is taken for a price. An amount of ten digits written that way ("Invoice 45 $ 4155552671.00") can therefore be read as a phone number.
- **A date of birth or insurance number typed into the chat is stored like any other text.** Approval links are removed before storing. So is a card number, when it starts and measures like a card of a known brand, passes the standard check digit, and is written in one run or in the usual groups (fours, two eights, or the layouts printed on American Express, Diners and old Visa cards) with one of these between them: one or two spaces, tabs or non-breaking spaces; a dash alone; a dash with exactly one space or non-breaking space on each side; a dot; or a line break. The dash may be the ASCII hyphen or any of U+2010 to U+2015. Only the ASCII digits 0 to 9 are seen: a card typed in full-width digits is not recognised. A card written another way gets through, and so does one from a brand the list does not know. A card of 17 to 19 digits written in fours is found even when its first sixteen digits pass the check on their own: when the group of digits straight after a card makes, with the card, a longer valid card of the same brand, that group is removed too, with one exception: when a phone number written 3-3-4 starts at it, it stays, as it always has. So three digits that begin an amount, a range or a phone number written 3-7 are removed when they happen to complete such a card, which the check digit allows one time in ten after a Visa or Discover number written in fours. And the last three digits of a real nineteen-digit card stay in the text when two groups of three and four digits follow them ("4111 1111 1111 1111 128 555 2671" keeps the 128). A number joined to the front of a card by one of those separators can pair with the card's first groups and read as a card itself. Whenever a card is found, each later group inside it is therefore asked for a card too, and one that ends further on moves the end of the removal to its own end. One thing stops it: a card whose last group begins a phone number written 3-3-4 does not move the end, so that a phone number after a card is left whole. The number in front goes with the card ("Ref 4008 4111 1111 1111 1111" becomes "Ref [card number removed]"). In 60,000 generated texts (a reference in front of a card of 13 to 19 digits, and two cards side by side) no run of four digits of a card was left. That is a trial and not a proof, and the exception for a phone number can leave the end of a real card whose last group of three digits is followed by groups of three and four. The same rule joins two cards side by side into one marker when the end of the first and the start of the second read as a card: about one time in nine in a trial of 20,000 pairs of cards written in fours. In the same trial no phone number written 3-3-4 after a card lost a digit, and no digit of a card was left. A year written after a card was removed with it in 590 of 20,000 texts, about one time in 34, where the card's last three groups and the year read as a card. Three digits joined to the end of a card by one of those separators are removed with it as its security code (four after a fifteen-digit card), also when an expiry follows them ("123 12/29", "123-12/29"). Unless they complete a longer card, as above, they are left alone in three cases: when a card starts at them; when they begin a phone number written as 3-3-4 or 3-7; and when a dot or a dash with no space joins them to more digits, as in a date (2026-11-14), a decimal amount (123.45), a range of house numbers (123-125 Main St) or a measurement (123.456 MHz). The one exception is an expiry after a dash: one or two digits, a slash, and two or four digits ("123-12/29"), where the digits before the dash are removed as the code. A security code that a dot or a dash with no space joins to more digits in any other way ("1234-12-29", "123.12/29") is left in the text. Three digits after a card are removed as its code even when more digits follow after a space ("4111 1111 1111 1111 123 45" keeps only the 45), and when a dash joins them to the card and words follow. Two eight-digit dates side by side are not taken for a card, when both read as a real calendar date (the right number of days for the month, 29 February only in a leap year) with a year from 1900 to 2099. With an earlier or later year, or a date that does not exist, the pair is removed when it meets the card tests ("24011802 22011802", "24022000 31021906"). Any other number that meets all three tests is removed as well: of eight-digit order numbers written two side by side, roughly one pair in 25, and now and then four clock times written as two ranges without colons ("Hours 2240-2350 0900-1700"). Other details cannot be told apart from ordinary words. The model is told never to ask for them in the chat.
- **The details a call gave out are removed from its report only in the forms code can recognise:** the value's letters and digits in order, with up to three other characters between each two, and a date in its common written forms. A value with fewer than four letters or digits is not looked for. A report that words them another way gets through. The voice agent is also told not to repeat them. If her details cannot be read at all, for example after the vault key changed, the report's words are withheld and only its outcome is kept.
- **A text to her that could not be confirmed is not sent again while that event is handled.** The next run is shown it and may say it again. A text cannot carry the news of its own failure, so there is no separate notice for texts.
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
- **There is no record of an appointment as such.** The result of a call is the call's stored outcome and a text to her.
- **Taking turns for one customer relies on a database lock that only a real Postgres server exercises.** The tests run on an in-process Postgres with one connection, so two truly simultaneous requests have never been run against each other.

## Migrations

The two files in `drizzle/` were edited in place while the framework was being written, because no database had been created from them. From the first commit on, a migration is never edited: add a new one. A local database made before then (a `PGLITE_DATA_DIR` folder) must be deleted and made again.

## Settings

See `.env.example`. With no settings, everything runs locally with stand-ins. Production needs `DATABASE_URL`, `METIS_VAULT_KEY` and `OPENAI_API_KEY`, and refuses to start without them. It also refuses to start on the stand-in providers, so production cannot start at all until a texting and a voice provider are connected.

## What is not built or not yet run

- **No providers.** Texting (Linq or Sendblue), voice (Retell AI or Vapi), email and payments each need an adapter behind the interfaces in `src/channels/types.ts`, plus a webhook route that checks the provider's signature.
- **The OpenAI client has not met the live API.** `src/agent/models/openai.ts` follows the published Responses API. No key was available when it was written.
- **The Inngest wiring has not been run.** `src/workflows/inngest.ts` type-checks against the SDK. The same runner is tested through the in-process queue.
- **Hosted Postgres has not been run.** Every test uses PGlite, an in-process Postgres. The connection and migration path for a real server is written and untried.
- **Not started:** product search, looking up a business's phone number, watches that poll for openings and prices, the timer that raises upkeep reminders, standing permissions on the approval page, and a secure page for her health details.

## Reviews

Claude wrote this code, and a model does not grade its own work, so OpenAI models reviewed it through the project's OpenAI rig: seven passes by GPT-6.1 Sol and two by GPT-6 Astra. Every pass by Sol ended in "fail". Each one confirmed the fixes for the pass before and found new problems, narrower each time. All of them were fixed or written down under "Known limits". The last fixes have tests and have not been read by a second model.

Passing tests found none of those problems. See `docs/reviews.md` for what each pass found and what was changed.

## Stack

TypeScript on Node 20 or later, Hono for HTTP, Drizzle with Postgres (PGlite locally), Zod for every input, Inngest for the production queue, Vitest and Biome.
