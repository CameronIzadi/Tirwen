# Working in this repository

Metis is an always-on agent that a customer texts. It books appointments, straight into a business's calendar where the business is connected and by phone otherwise, finds things to buy and remembers what she likes. This repository is the starting framework: the runtime and its safety rules work and are tested, and no outside provider or booking platform is connected yet.

Read `README.md` for the layout and the known limits, `docs/architecture.md` for how the pieces fit, and `docs/booking.md` for the contract that direct booking was built to.

## Commands

```
npm install
npm run check        # typecheck, lint and tests. Run this before you say a change is done.
npm run demo         # the whole loop on one machine, with nothing connected
npm run dev          # the server, restarting on change
npm run lint:fix     # format and apply safe lint fixes
npm run db:generate  # write a new SQL migration after changing src/db/schema.ts
```

Node 20.19 or later. Tests need no services: each test file starts its own in-process Postgres (PGlite).

## Rules that must keep holding

Each rule has tests. If you change the code behind a rule, the tests for it must still pass, and a new way of breaking the rule needs a new test.

1. **The model proposes and code decides.** No tool takes a customer id. Code builds a `Scope` for one customer, and the database enforces it with row security. The run role may update only the columns named in `drizzle/0001_row_security.sql`, and every link between tables is paired with the customer id. Tests: `test/isolation.test.ts`, `test/runner.test.ts`, `test/architecture.test.ts`.
2. **A business is contacted only if she named it.** `groundInHerWords` looks for the name, as whole words, and the exact phone number in her own recent messages. The model's word for it is not enough. A call goes only to the number it was recorded with. Tests: `test/booking.test.ts`, `test/policy.test.ts`.
3. **An approval link releases one stored action.** It works once and expires. Only a hash of its token is stored. Code builds the page's words from the stored action, and the page names the number to be called. The link and the text that carries it are written in one transaction. The link is sealed and put into the text by code at send time, so it never reaches the model or the message history. Tests: `test/approvals.test.ts`, `test/booking.test.ts`.
4. **Every outgoing action is recorded once before it is sent.** It can be recorded as approved only with a `Grant`, which only `src/agent/policy.ts` can make. An action goes out only from `approved`, and only once. An unknown outcome is never retried, the customer is told, and a repeat to the same place or number within a day needs her tap. An approved action that waited six hours unsent is not sent. A provider's error is stripped of secrets before it is stored. Tests: `test/outbox.test.ts`, `test/booking.test.ts`, `test/approvals.test.ts`.
5. **Messages are kept as stored.** The run role can add messages and cannot change or delete them. The one change made on the way in: card numbers and approval links are removed (`src/secrets/redact.ts`). Tests: `test/isolation.test.ts`, `test/router.test.ts`, `test/units.test.ts`.
6. **Outside content is not trusted.** A run started by a business's words, an email or a timer is offered only the tools that tell her and take notes. What such a run writes is marked with its source and shown to later runs under `from_others`. Tests: `test/booking.test.ts`, `test/policy.test.ts`.
7. **Secrets are inserted by code at send time.** Health details, payment details and approval links are sealed by the vault. Health details go only to a medical office she approved on an approval page. Tests: `test/units.test.ts`, `test/booking.test.ts`, `test/outbox.test.ts`.
8. **Every call opens with a fixed line that says it is an AI.** The line is a constant in `src/channels/voice-brief.ts`. Tests: `test/units.test.ts`, `test/booking.test.ts`.
9. **Nothing is lost in silence.** An event is held by one run at a time. Each transaction renews the hold, and a run that was replaced cannot write. An event is retried up to three times, then given up on with a fixed text to her. Housekeeping finishes or reports what a crash left half done. Tests: `test/runner.test.ts`, `test/router.test.ts`, `test/outbox.test.ts`.
10. **A direct booking is made only from an offer that code stored and showed her, and only when her own words pick it.** `book_offer` takes an offer id and nothing else, and everything sent to the platform is copied by code from the stored offer. Code writes the options text from the stored offers, one numbered line each. An offer can be booked only if it is hers, its text is recorded as sent, no newer list has replaced it, it has not run out, and the message that started the run arrived after that text. `readHerPick` in `src/agent/policy.ts` reads that one message with a deliberately small reader, and it must pick the same offer the model named. Otherwise she taps, and the page names the place, service, time, person, price and any fee. A deposit is refused. A cancellation fee always needs her tap. A booking is an action like a call, so everything in rule 4 holds for it. What a platform says is cleaned before it is stored, shown to her or given to the model (`src/booking/clean.ts`), and adapters are reached only through `BookingDesk`. The business is given her name and her phone number and nothing else. The directory of connected businesses is read by runs and never written by them. Tests: `test/direct-booking.test.ts`, `test/direct-policy.test.ts`, `test/direct-db.test.ts`, `test/direct-stand-in.test.ts`.

## Conventions

- **Scopes.** Inside a run, reach the database only through `scope.run(...)`. `systemRun` works across customers and skips row security. `test/architecture.test.ts` lists the files that may use it (the router, the approval lookup, the outbox sweeps and the runner's claim) and fails when another file does. Do not add to that list without a strong reason, and never pass `systemRun` to a tool.
- **Deciding for a customer.** A transaction that reads her earlier actions and then writes a new one takes `lockCustomer` first, so two requests that arrive together take turns. `propose` and the approval tap do this.
- **Two writes that must both happen** go in one transaction: an outcome and its notice, an approval and the text that carries it, a dropped event and its apology. Housekeeping sends whatever was written down and not sent.
- **New tool.** Add it in `src/agent/tools.ts` with a zod schema, the kinds of run that may use it, and a handler. A tool that reaches outside (a call, a payment, an email) must go through `propose` and `carryOut`, so that policy decides and the outbox records. Add a test that a run started by outside content is not offered it.
- **New booking platform.** Implement `BookingAdapter` in `src/booking/types.ts` and wire it in by platform name in `src/app.ts`. Nothing but `BookingDesk` (`src/booking/desk.ts`) may call an adapter: it opens the business's credentials at the moment of the request and cleans everything that comes back. Throw `DefiniteFailure` from `book` only when the platform clearly refused and no appointment exists. A business is added to the directory with `Directory.connect`, as the owner role, never from a tool.
- **New provider.** Implement the interface in `src/channels/types.ts`. Throw `DefiniteFailure` only when the provider clearly refused and nothing went out. Any other error means "unknown". Set `idempotent` to true only if the provider documents that it sends once per key. Its webhook route must check the provider's signature before it calls `router.ingestExternal`.
- **Schema change.** Never edit a migration that has been committed: add a new one. Edit `src/db/schema.ts` and run `npm run db:generate`. Then, in a new hand-written migration, add the table's grants and row-security policy as `drizzle/0001_row_security.sql` does. A new column that a run must update needs its own `GRANT UPDATE (column)`. A new link to another table needs a foreign key on `(customer_id, that id)`. A table with customer data and no policy fails `test/architecture.test.ts`. The one table that is not a customer's, `connected_businesses`, is on that test's short list of shared tables: it has no customer id, the run role may only read it, and the test fails if a write is ever granted on it. Do not add a table to that list to get past the test.
- **Text she receives that code writes** (notices, approval texts, the give-up apology) is fixed wording in the code, not model output. Keep it that way.
- **Reading numbers out of text** (`redactInbound` in `src/secrets/redact.ts`, `wroteNumber` in `src/agent/policy.ts`) went wrong in four reviews running. Change either one only together with its generated tests in `test/units.test.ts`, and have another model probe the result with inputs of its own. The same goes for `readHerPick` in `src/agent/policy.ts` and its generated tests in `test/direct-policy.test.ts`. It never parses a time, a date or a price out of her words, and when in doubt it picks nothing, which costs her one tap.
- **Source files stay plain ASCII.** Write an unusual character as an escape (`\u00a0`), so that it can be seen and no tool can misread it.
- **Imports** use the `.js` ending, because the project compiles to ES modules for Node.
- **Comments** say why, in plain words. Do not describe what the next line does.
- **Say what was not run.** Two files are typed against their SDKs and have never met the real service: `src/agent/models/openai.ts` and `src/workflows/inngest.ts`. Keep that notice until someone runs them, then remove it.

## What is not built

Texting, voice, email and payment providers. Any real booking platform: direct booking runs against a stand-in calendar (`src/booking/fake.ts`). Finding a place that is not connected. Cancelling or moving a direct booking. Paying a deposit. Webhook routes and their signature checks. Product search. Looking up a business's phone number. Watches that poll. The timer behind upkeep reminders. Standing permissions on the approval page. A secure page for her health details. The hosted Postgres path has not been run: only PGlite has.
