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

This is the second way for her to choose a business. The first is rule 2: she writes its name and number herself. Here Tirwen proposes the place, so her choice has to be anchored somewhere else. It is anchored in a text that code wrote and that reached her.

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
- **Her details.** The business is given her name and her phone number and nothing else. If Tirwen does not know her name, the tool says so and the model asks her.

## Connected businesses

A connected business is one that has approved Tirwen on its booking platform. The directory of them is not customer data: it has no customer id and is the same for everyone. A run may read it. A run may not change it. Platform credentials are sealed by the vault and opened by code at the moment of a request, like every other secret.

There is no public page for a business, and Tirwen shows no opening a business did not give. See the ClassPass settlement in the project notes.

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

- Whether other AI agents may book through this interface, or only Tirwen.
- Whether to adopt an open protocol (Wix's Universal Scheduling Protocol, OSBP) in place of this format. The interface here is internal, so that choice can wait.
- Which platform gets the first real adapter. Acuity has no free plan and gives API access on its top plan only. Square's sandbox is free to build against, but its developer terms on AI assistants would have to be cleared with Square first.
- What Tirwen offers a business with no booking software.

# Her bookings

This part is the contract for her list of bookings, for the things she booked herself, and for cancelling and moving a direct booking. It was written on 15 November 2026, before the code. Medical booking is out of the first version, and nothing here books anything medical. Nothing here changes the call path or the medical code that exists.

The code for it lives in `src/her-bookings/`.

## Her list

Three kinds of thing can be on her list. Each is marked with where it came from, in the text she gets and in what the model is shown.

- **A direct booking.** A row in `appointments`. It is shown while its time is still ahead and its status is `booked`, `unknown` (the booking could not be confirmed) or `cancel_unknown` (a cancellation could not be confirmed). The last two are said out loud as not confirmed. A booking that failed or was cancelled is not on the list.
- **Her own entry.** Something she booked herself and told Tirwen about (below). It is on the list once it has been read back to her, while its time is still ahead.
- **A booking made by a phone call.** A call that ended with the result "booked". The time of such a booking exists only in the call's report, and the report is outside content: the voice provider's words about what a business said. So a phone booking is never shown as a confirmed fact:
  - It has no time of its own on the list. Its line gives the business from her own list, what she asked for (the service and the time she asked for, as stored on the call's action), and then the report's words, marked as the business's report and as not checked. The report's words are cleaned word by word like any name from outside (no links, no line breaks, capped at 160 characters), except that a clock time such as "5:30" keeps its colon, and put in quotation marks.
  - It stays on the list for 30 days after the call ended, because code cannot know when it is over.
  - She can put it on her list with a time, as an entry of her own that is linked to the call. The linked entry replaces the call's line. It is still marked as booked by phone, with the time as reported and not checked by Tirwen.
  - To the model, the report's words are listed under `from_others`, as every other outside claim is.

**The text.** `her_bookings` is the tool. With `send_to_her` false it hands the run the list and sends nothing. With `send_to_her` true, code writes the text from the stored rows, one line each, sends it, and tells the model not to repeat it. No word of the model's is in that text. It counts as one of the run's three texts. Any kind of run may use the tool: reading her list and telling her are both allowed to a run started from outside.

The lines are not numbered. Nothing reads a number against this list, so none is offered.

## Things she booked herself

She tells Tirwen ("I have a concert Friday at 8") or pastes a confirmation. The model reads her words and calls a tool with a title, a time as an ISO 8601 instant with an offset, and optionally a place. Code never parses a date or a time out of her text.

What must hold, each with tests:

- **Nothing is sent to anyone.** These tools record her own entries and text her. No business is contacted, so an entry of any kind she names is allowed, a doctor's appointment included.
- **Only her own message starts it.** The three tools (`add_own_entry`, `change_own_entry`, `remove_own_entry`) are offered only to a run her own text started.
- **An entry counts only once it has been read back to her.** Code stores the entry as `pending` and writes a text in fixed wording from the stored row: the title, the place, and the time on her own clock with the weekday and the date, and with the year when it is more than 180 days away. The entry becomes `confirmed`, and goes on her list, in the same step that records that text as sent. If the text fails or cannot be confirmed, the entry stays `pending`: it is not on her list, and the model is told so.
- **What was read back is what is stored.** An entry's title, place and time never change after it is written. A correction is a new entry that names the one it replaces. When the new entry's read-back is recorded as sent, the old entry becomes `replaced` in the same step. Until then the old one stands.
- **A removal is read back too.** `remove_own_entry` writes a text in fixed wording that names the entry. The entry becomes `removed` in the same step that records that text as sent. If the text does not go out, the entry stays.
- **Stored words are cleaned.** The title and place are the model's words for what she wrote. They are cleaned like a name from outside (no links, no line breaks, a cap on length) before they are stored or shown.
- **A time must make sense.** A time in the past, or more than two years ahead, is refused.
- **A linked entry.** `add_own_entry` may name one of her phone calls that ended as booked. The read-back and the list then say that it was booked by phone and that the time is the business's report.

## Cancelling a direct booking

A cancellation is an outgoing action of its own kind, `booking.cancel`, and everything in rule 4 holds for it: it goes through `propose` and `carryOut`, policy decides, it is recorded once with one key before it is sent, it is sent only from `approved`, and an unknown outcome is not tried again.

- **The model names one booking and nothing else.** `cancel_booking` takes an appointment id. Everything sent to the platform, and every word she is shown, is copied by code from the stored appointment.
- **Only her own message starts it.** The tool is offered only to a run her own text started.
- **Only a booking that stands.** It is hers, its status is `booked`, its time is still ahead, it has the platform's reference, and no cancellation of it is waiting to go out, going out, or of unknown outcome.
- **Her words, or her tap.** The cancellation goes ahead without a tap only when code can tell which booking she means without guessing. `readHerCancel` in `src/her-bookings/her-words.ts` reads the one message that started the run. It never parses anything out of it. For each direct booking on her list, code writes out the short, whole messages that would name it, and her message, in lower case and with its spaces closed up, must be exactly one of them, for exactly one booking:
  - a message that names no booking, such as "cancel it" or "cancel my appointment", counts only when that booking is the only thing on her whole list, phone bookings and her own entries included;
  - a message that names the business, by its name or its one short name, or the service, counts only when that name fits one booking, and when nothing else on her list (another booking, a phone booking's business, an entry's title or place) holds that name.

  A message with any character outside plain printable ASCII picks nothing. Anything else, and she taps.
- **When she taps,** the page names the place, the service, the person and the time.
- **A cancellation fee always needs her tap.** The page states the fee, and says that Tirwen cannot tell whether it applies. Code does not know a business's cut-off for cancelling late.
- **A pick does not outlive a later message of hers,** as for a booking: a cancellation approved by her words is refused once she has written again, at the decision and again in the step that sends it. One she tapped for is not undone by a later message.
- **Code tells her the result** in fixed wording built from the stored appointment, written in the same step that records the outcome: cancelled; not cancelled, still booked; or could not be confirmed, check with the business. The result text is kept and re-sent like a booking's result.
- **The appointment follows the outcome.** Cancelled: its status becomes `cancelled`. Clearly failed: it stays `booked`. Unknown: it becomes `cancel_unknown`, it is shown on her list as not confirmed, and it is not cancelled again.

## Moving a direct booking

A move is a new offer picked under rule 10, plus a release of the old time.

- **The order is: book the new time first, then release the old one.** She is never left with neither. If the new booking fails, the old one stands and she is told so. If the new booking cannot be confirmed, the old one is not released and she is told that it still stands and to check the new one. If the new time is booked and the old one cannot be released, or its release cannot be confirmed, she has both or may have both, and code tells her exactly that, naming both times.
- **The move is anchored in a text that code wrote.** The model calls `find_open_times` with `moving_appointment_id`. Code checks the booking can be moved (the same test as "a booking that stands" above), stores the offers, and writes the options text with a first line that names the booking being moved and its present time, and a last line that says replying with a number moves it and that the present time is kept until the new one is booked. The id of the booking being moved is stored on that text's action, with its offers. So her pick of a number from that list is her own word for both halves, and no reader looks for the old booking in her text.
- **`book_offer` is unchanged for the model:** one offer id and nothing else. When the offer's list is a list for a move, the booking is a move. The stored booking action carries the old booking's id and words, copied by code from the stored appointment.
- **Everything rule 10 asks of a booking is asked of the new time.** On top of it: the old booking must still stand when the move is decided, and again when it is released.
- **A tap where a fee is at stake.** If the old booking has a cancellation fee the move needs her tap, and the page names both times and the fee. Any reason a plain booking would need a tap applies too.
- **The release is an action of its own.** In the same step that records the new booking as booked, code records a `booking.cancel` action for the old appointment, approved by a grant that only `src/agent/policy.ts` can make and that says it is the release half of a move she approved. It is sent straight after, or by housekeeping after a crash. The model never asks for it.
- **One text tells her how the whole move went,** written when the release settles: moved, with the new time and the old time cancelled; or booked and the old time not cancelled; or booked and the old time's cancellation not confirmed. A move whose new booking failed or could not be confirmed gets the booking's own notice, with a sentence that the old time still stands.

## The stand-in for cancelling

`BookingAdapter.cancel` was already in the interface. `FakeBooking` can now be told to refuse a cancellation or to fail without answering, and it keeps a record of the cancellations it was sent.

## Choices made in this part that someone should confirm

- **An own entry counts once its read-back is recorded as sent.** She is not asked to answer yes first.
- **A phone booking shows the report's words,** cleaned and marked, and stays for 30 days.
- **A few fixed whole messages can cancel without a tap.** Everything else costs her a tap.
- **A cancellation whose outcome is unknown is not tried again,** even with a tap.
- **A move is two requests to the platform,** a booking and a cancellation. A platform's own reschedule call is not used.
- **The list's lines are not numbered.**

## Not built in this part

Reminders and timers. Cancelling a booking that was made by phone. Deposits and payments. A platform's own reschedule call. An entry without a time of day. Anything a business would see.
