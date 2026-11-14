# Working in this repository

Metis is an always-on agent that a customer texts. It books appointments by phoning businesses, finds things to buy and remembers what she likes. This repository is the starting framework: the runtime and its safety rules work and are tested. Texting has a Linq adapter that has not met the live service yet. Voice, email and payments are stand-ins.

Read `README.md` for the layout and the known limits, and `docs/architecture.md` for how the pieces fit.

## Commands

```
npm install
npm run check        # typecheck, lint and tests. Run this before you say a change is done.
npm run demo         # the whole loop on one machine, with nothing connected
npm run dev          # the server, restarting on change
npm run lint:fix     # format and apply safe lint fixes
npm run db:generate  # write a new SQL migration after changing src/db/schema.ts
```

Node 20.19 or later. Tests need no services: each test file starts its own in-process Postgres (PGlite). Set `TEST_DATABASE_URL` to an admin connection string to run the same tests on a real Postgres server instead. `test/postgres.test.ts` runs only then (see the README).

## Rules that must keep holding

Each rule has tests. If you change the code behind a rule, the tests for it must still pass, and a new way of breaking the rule needs a new test.

1. **The model proposes and code decides.** No tool takes a customer id. Code builds a `Scope` for one customer, and the database enforces it with row security. The run role may update only the columns named in `drizzle/0001_row_security.sql`, and every link between tables is paired with the customer id. Tests: `test/isolation.test.ts`, `test/runner.test.ts`, `test/architecture.test.ts`.
2. **A business is contacted only if she named it.** `groundInHerWords` looks for the name, as whole words, and the exact phone number in her own recent messages. The model's word for it is not enough. A call goes only to the number it was recorded with. Tests: `test/booking.test.ts`, `test/policy.test.ts`.
3. **An approval link releases one stored action.** It works once and expires. Only a hash of its token is stored. Code builds the page's words from the stored action, and the page names the number to be called. The link and the text that carries it are written in one transaction. The link is sealed and put into the text by code at send time, so it never reaches the model or the message history. Tests: `test/approvals.test.ts`, `test/booking.test.ts`.
4. **Every outgoing action is recorded once before it is sent.** It can be recorded as approved only with a `Grant`, which only `src/agent/policy.ts` can make. An action goes out only from `approved`, and only once. An unknown outcome is never retried, the customer is told, and a repeat to the same place or number within a day needs her tap. An approved action that waited six hours unsent is not sent. A provider's error is stripped of secrets before it is stored. Tests: `test/outbox.test.ts`, `test/booking.test.ts`, `test/approvals.test.ts`.
5. **Messages are kept as stored.** The run role can add messages and cannot change or delete them. The changes made on the way in: card numbers and approval links are removed (`src/secrets/redact.ts`), and a text that arrives through Linq is made fit to store before the router sees it (`readLinqEvent` in `src/channels/linq.ts`): a character the database cannot hold becomes U+FFFD, a text over 10,000 characters is replaced whole by a fixed marker and never cut, and an attachment or a card with no words gets a fixed marker. Tests: `test/isolation.test.ts`, `test/router.test.ts`, `test/units.test.ts`, `test/linq.test.ts`.
6. **Outside content is not trusted.** A run started by a business's words, an email or a timer is offered only the tools that tell her and take notes. What such a run writes is marked with its source and shown to later runs under `from_others`. Tests: `test/booking.test.ts`, `test/policy.test.ts`.
7. **Secrets are inserted by code at send time.** Health details, payment details and approval links are sealed by the vault. Health details go only to a medical office she approved on an approval page. Tests: `test/units.test.ts`, `test/booking.test.ts`, `test/outbox.test.ts`.
8. **Every call opens with a fixed line that says it is an AI.** The line is a constant in `src/channels/voice-brief.ts`. Tests: `test/units.test.ts`, `test/booking.test.ts`.
9. **Nothing is lost in silence.** An event is held by one run at a time. Each transaction renews the hold, and a run that was replaced cannot write. An event is retried up to three times, then given up on with a fixed text to her. Housekeeping finishes or reports what a crash left half done. Tests: `test/runner.test.ts`, `test/router.test.ts`, `test/outbox.test.ts`.

## Conventions

- **Scopes.** Inside a run, reach the database only through `scope.run(...)`. `systemRun` works across customers and skips row security. `test/architecture.test.ts` lists the files that may use it (the router, the approval lookup, the outbox sweeps and the runner's claim) and fails when another file does. Do not add to that list without a strong reason, and never pass `systemRun` to a tool.
- **Deciding for a customer.** A transaction that reads her earlier actions and then writes a new one takes `lockCustomer` first, so two requests that arrive together take turns. `propose` and the approval tap do this.
- **Two writes that must both happen** go in one transaction: an outcome and its notice, an approval and the text that carries it, a dropped event and its apology. Housekeeping sends whatever was written down and not sent.
- **New tool.** Add it in `src/agent/tools.ts` with a zod schema, the kinds of run that may use it, and a handler. A tool that reaches outside (a call, a payment, an email) must go through `propose` and `carryOut`, so that policy decides and the outbox records. Add a test that a run started by outside content is not offered it.
- **New provider.** Implement the interface in `src/channels/types.ts`. Throw `DefiniteFailure` only when the provider clearly refused and nothing went out. Any other error means "unknown". Set `idempotent` to true only if the provider documents that it sends once per key. Its webhook route must check the provider's signature before it calls `router.ingestExternal`: over the raw bytes, in constant time, with the provider's limit on the timestamp's age, and with nothing from the body read, logged or stored first. Use the provider's id for the message as the event's `externalId`, so that a repeat delivery is dropped. `src/channels/linq.ts` and its route in `src/http/app.ts` are the pattern to follow.
- **Settings.** Every setting goes through `src/config.ts` and `.env.example`. An error about a setting is a `SettingsError` in fixed words that names the setting and never prints a key or any other secret value. An entry point (`src/server.ts`, `src/db/migrate.ts`) does all its work inside `runEntryPoint`, which prints a `SettingsError` in its own words and any other error as its class and, when it has one, a database or system error code. Never print an error object or its message from an entry point. An error from a provider's adapter carries fixed wording, a status and a numeric code, and never the provider's or the runtime's own words: those can quote a key, a link or her text, and errors are stored and logged. A provider's settings are all given or none: half a connection is refused at start. Only `src/server.ts` and `src/db/migrate.ts` read `.env`. Tests build their settings by hand.
- **No test reaches the network or a paid API.** A provider's tests pass their own `fetch`. Never call the OpenAI API from a test, a script or the demo.
- **Schema change.** Never edit a migration that has been committed: add a new one. Edit `src/db/schema.ts` and run `npm run db:generate`. Then, in a new hand-written migration, add the table's grants and row-security policy as `drizzle/0001_row_security.sql` does. A new column that a run must update needs its own `GRANT UPDATE (column)`. A new link to another table needs a foreign key on `(customer_id, that id)`. A table with customer data and no policy fails `test/architecture.test.ts`.
- **Text she receives that code writes** (notices, approval texts, the give-up apology) is fixed wording in the code, not model output. Keep it that way.
- **Reading numbers out of text** (`redactInbound` in `src/secrets/redact.ts`, `wroteNumber` in `src/agent/policy.ts`) went wrong in four reviews running. Change either one only together with its generated tests in `test/units.test.ts`, and have another model probe the result with inputs of its own.
- **Source files stay plain ASCII.** Write an unusual character as an escape (`\u00a0`), so that it can be seen and no tool can misread it.
- **Imports** use the `.js` ending, because the project compiles to ES modules for Node.
- **Comments** say why, in plain words. Do not describe what the next line does.
- **Say what was not run.** `src/channels/linq.ts` is written from published documentation and has never met the real service. It says so at its top. Keep that notice until someone runs the file against the live service, then remove it. `src/agent/models/openai.ts` met the live API on 2026-11-14 for five calls, and its top says what those covered and what they did not. `src/workflows/inngest.ts` has run on Inngest's local dev server and not on Inngest's cloud, and says so. A real Postgres server has run the migrations and the tests on one machine, and no hosted one has.

## What is not built

Voice, email and payment providers, and their webhook routes with signature checks. Anything that acts on Linq's `message.failed` webhook. Product search. Looking up a business's phone number. Watches that poll. The timer behind upkeep reminders. Standing permissions on the approval page. A secure page for her health details. A hosted Postgres has not been run: PGlite and one local PostgreSQL server have.
