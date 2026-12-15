# Tirwen

Tirwen is a personal assistant you text. Ask for a haircut on Saturday, pick an opening in your own words, and get a reminder the day before. The same conversation can hold your upcoming appointments, preferences, and photos.

## Booking a haircut

This exchange comes from the [local demo](scripts/demo.ts), which uses a simulated salon calendar.

> **Maya** — Can you get me a haircut this Saturday?
>
> **Tirwen** — Here is what I found open:<br>
> 1\. Luna Salon: Sat, Dec 19 at 11:00 AM with Dana. Haircut, $65.<br>
> 2\. Studio Nine: Sat, Dec 19 at 1:00 PM with Jo. Haircut, $70.<br>
> 3\. Luna Salon: Sat, Dec 19 at 2:30 PM with Priya. Haircut, $65.<br>
> Reply with a number to book one.
>
> **Maya** — Luna at 11 with Dana
>
> **Tirwen** — Booked. Sat, Dec 19 at 11:00 AM with Dana at Luna Salon. Haircut, $65.

Tirwen checks Maya’s reply against the openings it actually offered. If her choice is ambiguous, it asks her to confirm. When a business has no connected calendar, Tirwen can prepare a booking call and report the result in the same thread.

## Try it locally

Use Node.js 20.19 or later and npm 11. Run these commands from the repository root.

```sh
npm ci
npm run demo
```

The demo runs six scenarios on an in-memory Postgres database with a scripted model. It books through a calendar, simulates a call, sends a reminder, finds a nearby salon, searches for a coat, and creates a week of outfit previews from sample photos. No API keys, paid requests, or real messages are involved.

| Command                     | What it does                                                            |
| --------------------------- | ----------------------------------------------------------------------- |
| `npm run dev`               | Starts the website and API at [localhost:3000](http://127.0.0.1:3000/). |
| `npm run check`             | Runs TypeScript, Biome, and the Vitest suite.                           |
| `npm run eval -- --dry-run` | Exercises the evaluation conversations with the scripted model.         |

To try your own messages with the simulated providers, set `SIGNUP_REQUIRED=off` in a local `.env` before starting the development server. Follow the [example requests](docs/reference.md#try-it) and inspect [the conversation history](http://127.0.0.1:3000/dev/conversations). Leave signup enabled for the normal account flow.

## How it works

Each incoming text, call result, or timer becomes an event. Tirwen processes one event at a time per customer and keeps the conversation and appointment records in Postgres.

- **The model proposes an action.** The [policy](src/agent/policy.ts) checks whether Tirwen can proceed, needs the customer’s approval, or must decline.
- **The app records the action before sending it.** The [outbox](src/actions/outbox.ts) tracks the outcome. If a provider may already have acted, Tirwen tells the customer and stops automatic retries.
- **Timers handle follow-up.** A scheduled check sends reminders and watches for newly available appointments. These messages use fixed wording and require no model call.

## What’s connected

The default setup runs entirely locally. Linq texting and OpenAI language models have had limited live testing. Booking calendars, calls, email, payments, and the product catalog use simulated providers. The Google Places, OpenAI image generation, and Cloudflare R2 adapters still need live verification.

Before accepting real customer photos, [isolate photo decoding](docs/reference.md#before-real-customers-photo-decoding-has-to-leave-the-servers-process). The [integration notes](docs/reference.md#what-is-not-built-or-not-yet-run) cover the remaining gaps.

## Documentation

| Topic               | Guide                                                                                                                                                                                                     |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Runtime and data    | [Architecture](docs/architecture.md) · [Conversation history](docs/reference.md#what-is-kept-of-a-conversation) · [Accounts](docs/account.md)                                                             |
| Scheduling          | [Booking and rescheduling](docs/booking.md) · [Place search](docs/discovery.md) · [Reminders and watches](docs/timers.md)                                                                                 |
| Shopping and photos | [Product cards, uploads, and outfit previews](docs/pictures.md)                                                                                                                                           |
| Development         | [Technical reference](docs/reference.md) · [Settings](.env.example) · [Migrations](docs/reference.md#migrations) · [Test against Postgres](docs/reference.md#running-the-tests-on-a-real-postgres-server) |
| Review              | [Known limits](docs/reference.md#known-limits) · [Review history](docs/reviews.md)                                                                                                                        |
