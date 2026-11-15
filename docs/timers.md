# Timers, reminders and watches

This note is the contract for the part of Tirwen that speaks first: a reminder before an appointment, a nudge when something she does regularly is due, and a text when a time she asked about opens. It was written on 15 November 2026, before the code, and was brought in line with the code the same day where the code moved. It says what must hold, and leaves the layout of the code to whoever builds it.

Two rules from the research review govern it. Interruptions are controlled in code, not by the model. And a watch compares snapshots in code, so that nothing runs for her unless something moved.

## The rule

**Tirwen texts her unasked only from a stored timer, in words code wrote, inside limits code sets.**

- **A timer starts no model run.** The run for a `timer.fired` event is code alone: it checks the stored rows again, writes fixed wording, and sends one text or none. The model is not asked, so it cannot reword a reminder, add a second text, or decide whether to interrupt her. This is narrower than rule 6 in `AGENTS.md` was when this was written: it let a run started by a timer tell her and take notes. Rule 6 now says a timer starts no model run, and rule 12 there is this rule. The tools for such a run stay as they are, in case a later kind of timer needs the model.
- **Code writes every word.** The texts are constants with stored values put in: names a booking platform gave (cleaned when they were stored), a time read on the business's clock, and for upkeep the label stored when she set it up, cleaned again before it is used.
- **A time she can pick is a stored offer.** When a watch finds a time, code stores it as an offer and texts her a numbered line, through the same record and send as `find_open_times`. Rule 10 is unchanged: `book_offer` books it only when her own answer picks it.

## What a timer is

A timer is one row: something to tell one customer at or after a time. It holds the customer, the kind, when it is due, what it is about (an appointment, an upkeep item or a watch, each linked with the customer id), and a key that is unique for the thing it is about.

Four kinds exist:

| Kind                   | What it is about                          | When it is due                    |
| ---------------------- | ----------------------------------------- | --------------------------------- |
| `appointment_reminder` | One booking, at the start time it had     | A set time before the appointment |
| `upkeep_due`           | One upkeep item, at the due time it had   | When the item comes due           |
| `watch_found`          | One watch, and the times a poll found new | At once                           |
| `watch_ended`          | One watch that can no longer be checked   | At once                           |

**Who may create one.** Only code, as the owner role, in the housekeeping pass. No tool creates a timer, and the run role cannot write the table apart from noting how a timer ended. What she can do, in a run her own message started, is set up the things timers come from: an upkeep item (`set_upkeep`) and a watch (`watch_open_times`). A booking creates its reminder with no tool at all.

## How a timer is made

Housekeeping runs every minute. Its timer pass does three things, in this order.

1. **Plan.** For each booked appointment whose reminder time is still ahead and that has no timer for its present start time, one timer is written. For each upkeep item that has come due, one timer is written and the item's next due time moves on to the first time after now that is a whole number of cadences later, in the same transaction. One pass plans at most 200 reminders and 200 upkeep items, earliest first, and the rest wait for the next. The key holds the appointment and its start time, or the item and its due time, so planning the same thing twice writes nothing.
2. **Poll watches** (below). A poll that finds something new writes one timer in the same transaction that saves the new snapshot.
3. **Raise.** Each timer that is due and not yet raised is handed to the router as one `timer.fired` event whose id is the timer's own id, and is then marked as raised. Who may be texted now is decided for each customer first, and only then are timers read, so the timers of a customer who is asleep or at her cap do not keep anyone else's waiting. A pass looks at up to 5,000 customers with a timer waiting, longest waiting first, and raises at most 50 timers, earliest due first. The rest wait for the next pass. A hand-over that throws leaves that timer unmarked for the next pass, and the others still go.

Nothing else needs to know about timers. A booking that is cancelled or moved changes its own row, and that is enough: see "Checked again when it fires".

## One timer, one event, one text

- **Raised twice is raised once.** The event's key is the timer's id. The router stores an event once, so a second hand-over, from a second worker or after a crash, is dropped as a duplicate.
- **A crash between the hand-over and the mark** leaves the timer due. The next pass hands it over again, the router drops the duplicate, and the timer is marked.
- **A crash after the event was stored and before it was queued** is the router's own case: `requeueStale` queues it again.
- **A run that dies** is retried like any event, three times in all. The text it sends has one key, made from the timer's id, so a second try finds the first record and sends nothing twice. A text that was written down and not sent is sent by housekeeping, as every text is.
- **A text that an earlier try wrote down is sent by the next try before any check is made again.** The next try looks for the text by its key first. If it is there, that text is sent, or what became of it is reported, whatever the stored rows say by then: housekeeping would send it in any case, and the timer's outcome must say what really happened to it. So a reminder written down a moment before the booking changed can still go out as written.
- **A timer event that is given up on is dropped without a text to her.** The event's row says why. A reminder about a reminder would be worse than the gap.
- **An unknown outcome is not retried,** as for every text. The next run her own message starts is shown it for a day.

## Checked again when it fires

The run reads the timer and what it is about, in her scope, and sends nothing when the facts have moved:

- **A reminder** goes out only if the appointment is still `booked`, still starts at the time the timer was made for, and has not started yet. A booking that failed, was never confirmed, was cancelled or was moved gets no reminder from the old timer. A moved booking gets a new timer at the next planning pass, because its start time is new.
- **An upkeep nudge** goes out only if the item still exists and has not been stopped. A deleted item leaves its timer rows behind, with the link to the item emptied: the day's count still holds them, and a timer whose item is gone says nothing.
- **A found time** goes out only if the watch is still live and the time is still open: the business is asked again at that moment, and only times that are still there, have not started and need no deposit are shown. The watch is read once more, under her lock, in the transaction that writes the list.

How a timer ended (`sent`, or the reason nothing was sent) is written on its row.

A second source of reminders, such as an entry she booked herself, needs one more planning query and one more loader for the words and the check. The rest is shared.

## Limits on texting her

These are settings, checked in code when a timer is raised.

- **Quiet hours.** No timer is raised between 9 p.m. and 8 a.m. on her own clock. A timer that comes due in that time waits and is raised at the first pass after 8 a.m. Her clock is `customers.timezone`. Nothing sets that column yet, so every customer is on its default, `America/New_York`. A timezone that cannot be read is treated as the default. Quiet hours hold everything of hers, an appointment reminder included.
- **The ten minutes before quiet hours.** Nothing is raised in the last ten minutes before her quiet hours start either (`mustWait`, `TIMER_LIMITS.quietMarginMinutes`). A raised timer is sent by a run that the queue starts a moment later, and that moment must not carry the text into them. The limits are checked when a timer is raised and not again when its run sends.
- **A daily cap.** At most three timers are raised for her in any 24 hours. A fourth waits until one of the three is a day old. The count is of timers that were raised and sent her a text, or may have, or are still waiting for their run. One whose run found nothing to say, such as the timer of a moved appointment or a deleted item, is not counted, though within the pass that raises it it still holds a place. Appointment reminders are counted and never held back: a reminder that arrives after the appointment is no reminder.
- **One reminder per appointment,** 24 hours before it. A booking made less than 24 hours ahead gets none: she has just been told.
- **One nudge per upkeep item per cadence.** After it, the item is next due one cadence later, whether or not she answers.
- **A watch reports at most three times in one text,** and after a report it is not polled for two hours.

Watches are not polled for a customer who is in her quiet hours, in the ten minutes before them, or at her cap: there would be nobody to tell. Such a watch is put back by one poll interval and comes round again at its next turn.

## A watch for open times

She asks to be told if a time opens: an earlier one than she has, or a particular one. The model calls `watch_open_times`, in a run her own message started, with a stretch of time and either one offer she was shown ("more like this one") or the name of a connected business and the service.

**What the tool refuses.** Both an offer and a place, or neither. A place with no service. A stretch that has passed or ends before it starts (a start in the past is moved up to now), and one that ends more than 14 days ahead. An offer that is not hers or was never shown to her. A place name under three characters, one that no connected business has as its name or its short name, and one that two have. A service name that matches none of the business's services, in which case the model is told up to twelve that are on offer. A business that cannot take bookings from Tirwen just now, or whose calendar cannot be reached. A stretch in which a service has 50 or more open times. And a fourth live watch. A place and a service give a watch of at most two matching services. A live watch of hers at the same business that covers the whole stretch asked for and every service asked for is returned, and no second one is made. So is the watch an earlier try at the same event made. A watch for another stretch of time, or for a service the first does not cover, is a new watch and counts toward her three. One run may set up two watches at most, and a request that makes no new watch does not ask the business for its open times.

**What a watch stores.** The connected business, the services it is for (the platform's own ids, resolved when the watch is made), the stretch of time, when it ends, the last snapshot, and when to poll next. It stores none of the model's words.

**The first snapshot is taken when the watch is made.** Times that are open at that moment are not news, so the watch never repeats a list she has just been shown. The tool tells the model how many are open now, so that it can show them with `find_open_times`. When it returns a watch she already has, the business is not asked and no count is given. If the business cannot be reached at that moment, no watch is made and the model is told.

**A poll** asks the business, through `BookingDesk`, for open times of those services in what is left of the stretch. The poll is claimed first, by moving the watch's poll counter on from the value that was read, before the business is asked: a second worker finds no row to move and leaves the watch alone. Times that need a deposit are left out: she could not book them. The result is compared with the snapshot by service, person and start. Only a time that is in the result and was not in the snapshot is new. The new snapshot and, if anything is new, one `watch_found` timer are written in one transaction, and only if the counter still holds the claim. A poll that fails changes nothing but the counter and the time of the next poll, and is tried again at the next turn. A poll that comes back full, at the 50 times the desk returns at most, cannot be compared and changes nothing.

**More than three at once.** The timer names the three earliest new times. The rest are left out of the saved snapshot, so they are still new at the watch's next poll, after its rest, and are reported then if they are still open.

**No change, nothing happens.** A poll that finds nothing new writes no timer, raises no event, starts no run and sends no text.

**Telling her.** The run for a `watch_found` timer asks the business once more and keeps the times that are still open and have not started, reading the clock after the business has answered. Two that would read the same to her in every word are shown once. Then, under her lock, it stops if she has booked there since the watch was made (the watch ends), and it leaves out any time that is already on a list she is holding, so two watches that overlap tell her once. What is left it stores as offers and records the options text in one transaction, as `find_open_times` does: numbers carry on from her last list, the new list retires older ones once it is recorded as sent, and no list is written while another is on its way.

**When a watch ends.** At the end of its stretch of time, which is at most 14 days ahead when it is made. When she says so (`stop_watch`). When she books at that business, for one of those services, after the watch was made. And when the business is disconnected, which is the one ending she is told about, because she would otherwise go on waiting.

**Caps.** Three live watches for one customer. One poll of a watch every 15 minutes at most. Twenty watches looked at in one housekeeping pass, the longest due first: each is ended, put back, or polled.

## The queue

The in-process queue and Inngest are served by the same code. Housekeeping is already one function in both (`Tirwen.housekeeping`, the Inngest cron). The timer pass is part of it, and a raised timer reaches the queue through the router like any event.

## Choices made here that someone should confirm

- **A timer starts no model run.** Every unasked text is fixed wording.
- **One reminder, 24 hours before.** No second one on the day. A booking made inside 24 hours gets none.
- **Quiet hours are 9 p.m. to 8 a.m.** on her clock, and her clock is New York's until something sets it.
- **Three unasked texts in 24 hours,** with appointment reminders counted and never held.
- **An upkeep nudge comes on the due day,** not some days before it, and repeats every cadence until she stops it (`stop_upkeep`).
- **A watch tells her only about times that opened after it was made.**
- **A watch is for one connected business.** Watching every connected business for a service is not built.
- **A watch has no filter by person.**
- **Three live watches, a poll every 15 minutes, 14 days at most, two hours of rest after a report.**
- **A watch ends without a text** when its time runs out or she books, and with one when the business is disconnected.
- **A new list from a watch retires the list she was holding,** as any newer list does. If she was about to answer the older one, she has to ask again.
- **A timer event that fails three times is dropped in silence.**
- **Nothing is raised in the ten minutes before quiet hours,** and nothing checks the hour again when the run sends. A run that starts more than ten minutes late can send in quiet hours.
- **The daily cap counts timers that sent a text or may have,** and not the ones whose run found nothing to say. A text that failed or could not be confirmed is counted.
- **A text an earlier try wrote down is sent as written,** even if the appointment, the item or the watch has changed since.
- **When more than three times open at once, the three earliest are shown and the rest wait for the watch's next poll,** two hours later.
- **The two hours of rest are counted from the poll that found the times,** not from the moment the text went out.
- **A time that closes and opens again is news again.** Only the last snapshot is compared, so a watch can tell her of the same time twice if it went and came back.
- **A watch on a stretch with 50 or more open times is refused,** and a place and a service give a watch of at most two services.
- **A pass looks at up to 5,000 customers and raises at most 50 timers,** plans at most 200 reminders and 200 upkeep items, and looks at 20 watches.
- **A watch that is held back by quiet hours or the cap is not polled,** so a time that opens and goes in that stretch is missed.

## Not built

Watches for prices or products. Watching several businesses at once. A reminder for something she booked herself or by phone: only a direct booking has a row to remind her of. A way to set her timezone or her own quiet hours. Standing permissions.
