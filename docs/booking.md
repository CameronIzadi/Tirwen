# Direct booking

This note is the contract for booking straight into a business's calendar, with no call. It was written on 14 November 2026, before the code. It says what must hold, and leaves the layout of the code to whoever builds it. `src/booking/types.ts` is the interface it refers to.

Direct booking comes first, and the phone call is the fallback. That is the owner's decision. Nothing here changes the call path: `book_by_phone` and rule 2 in `AGENTS.md` stay as they are.

## The flow

1. She texts: "Can you get me a haircut this Saturday?"
2. The model calls a tool to look for open times. Code asks the adapters of connected businesses what is open, stores what came back as offers, and sends her a text that code wrote from those stored offers.
3. She answers: "Luna at 11 with Dana."
4. The model calls a tool to book, naming one stored offer by its id and nothing else.
5. Code checks the offer and her words (below), records one action, and sends the booking through the adapter.
6. Code tells her the result in fixed wording built from the stored booking: the place, the service, the time, the person and the price.

## The rule

**A booking is made only from an offer that code stored and showed her, and only when her own words pick it.**

This is the second way for her to choose a business. The first is rule 2: she writes its name and number herself. Here Metis proposes the place, so her choice has to be anchored somewhere else. It is anchored in a text that code wrote and that reached her.

What must hold, each with tests:

- **The model cannot describe a booking.** The booking tool takes an offer id. It takes no business, service, person, time or price. Everything sent to the platform is copied by code from the stored offer.
- **Code writes the options text.** The text that shows her the open times is built by code from the stored offers, one numbered line each. The model's words are not in it. So what she saw and what is stored cannot differ.
- **The offer must be live.** It is hers. Its text is recorded as sent, not failed and not unknown. It belongs to the most recent options text she was sent: a newer one retires the older offers. It has not expired (24 hours after it was shown, or the slot's start, whichever is first). The message that started this run arrived after that text was sent.
- **Her words must pick it, and code and the model must agree.** Code reads her messages since the options text with a deliberately small reader, and it must single out the same offer the model named. The reader accepts only:
  - the option's number standing alone, such as "2", "#2" or "option 2";
  - the business's name as whole words, when only one offer in the text is at that business;
  - the business's name and the person's name, both as whole words, when that pair fits one offer;
  - a whole message that is nothing but a plain yes ("yes", "yes please", "ok", "book it" and a short fixed list like it), when the text held exactly one offer.

  Code does not read times out of her words. Reading numbers out of text failed four reviews running in this repository.

  Two narrowings were made while building, and the code is narrower than the lines above:
  - Only the message that started the run can pick an offer. `decideBooking` hands `readHerPick` that one message. A pick is not read from her earlier messages, so an old pick cannot outlive a change of mind. If the booking cannot go ahead in that run, she taps.
  - A pick by name needs the message to hold little else: exactly one business, by its name or its one short name, at most one person, that offer's own time written the way code would write it, and a few joining words. Any other word or number, and she taps. A person's name alone picks nothing. `README.md` lists what the reader takes and what it does not.
- **When code cannot single the offer out, she taps.** The booking waits for an approval link, and the page names the place, the service, the time, the person and the price. A reader that fails therefore costs her a tap. It never makes a booking she did not choose.
- **Money and fees.** An offer that needs a deposit is not booked: payments are not built. An offer with a cancellation fee always needs her tap, and the page states the fee.
- **Only her own message starts any of this.** The tools that look for open times and that book are offered only to a run her own text started. A run started by a business's words, an email or a timer can tell her and take notes, as before.
- **One record, one send.** A booking is an action like a call: recorded once with one key before it is sent, sent only from `approved`, never retried when the outcome is unknown, and she is told. A second booking for the same slot, or while one for the same business is in flight or unconfirmed, follows the same rules a repeated call does.
- **What a platform says is outside content.** Business, service and staff names come from someone else's system. Code caps their length and strips line breaks, control characters and links before they are stored, shown to her or given to the model.
- **Her details.** The business is given her name and her phone number and nothing else. If Metis does not know her name, the tool says so and the model asks her.

## Connected businesses

A connected business is one that has approved Metis on its booking platform. The directory of them is not customer data: it has no customer id and is the same for everyone. A run may read it. A run may not change it. Platform credentials are sealed by the vault and opened by code at the moment of a request, like every other secret.

There is no public page for a business, and Metis shows no opening a business did not give. See the ClassPass settlement in the project notes.

Looking for a place is limited in this first version to connected businesses, and to her own businesses that are connected. Finding a place that is not connected is not built. The call path covers a business she names.

## The stand-in

No platform is connected. `FakeBooking` stands behind the interface the way `FakeMessaging` and `FakeVoice` stand behind theirs: a few made-up businesses with services, people and open times, held in memory, that can be told to refuse a slot or to fail without answering. `npm run demo` should show a booking with no call.

## Choices made here that someone should confirm

- **A reply is enough for a free booking that code can read from her words.** Otherwise she taps.
- **Options are numbered.** It makes her answer easy for code to read. She can still answer in her own words.
- **Offers last 24 hours.**
- **The plain-yes list is fixed and short,** and counts only when one offer was shown.
- **A deposit blocks the booking** until payments exist.
- **Discovery is connected businesses only** in this version.

## Not decided

- Whether other AI agents may book through this interface, or only Metis.
- Whether to adopt an open protocol (Wix's Universal Scheduling Protocol, OSBP) in place of this format. The interface here is internal, so that choice can wait.
- Which platform gets the first real adapter. Acuity has no free plan and gives API access on its top plan only. Square's sandbox is free to build against, but its developer terms on AI assistants would have to be cleared with Square first.
- What Metis offers a business with no booking software.
