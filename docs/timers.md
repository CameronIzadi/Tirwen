# Timers, reminders and watches

This note is the contract for the part of Metis that speaks first: a reminder before an appointment, a nudge when something she does regularly is due, and a text when a time she asked about opens. It was written on 15 November 2026, before the code. It says what must hold, and leaves the layout of the code to whoever builds it.

Two rules from the research review govern it. Interruptions are controlled in code, not by the model. And a watch compares snapshots in code, so that nothing runs for her unless something moved.

## The rule

**Metis texts her unasked only from a stored timer, in words code wrote, inside limits code sets.**

- **A timer starts no model run.** The run for a `timer.fired` event is code alone: it checks the stored rows again, writes fixed wording, and sends one text or none. The model is not asked, so it cannot reword a reminder, add a second text, or decide whether to interrupt her. This is narrower than rule 6 in `AGENTS.md`, which lets a run started by a timer tell her and take notes. The tools for such a run stay as they are, in case a later kind of timer needs the model.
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

1. **Plan.** For each booked appointment whose reminder time is still ahead and that has no timer for its present start time, one timer is written. For each upkeep item that has come due, one timer is written and the item's next due time moves on by its cadence, in the same transaction. The key holds the appointment and its start time, or the item and its due time, so planning the same thing twice writes nothing.
2. **Poll watches** (below). A poll that finds something new writes one timer in the same transaction that saves the new snapshot.
3. **Raise.** Each timer that is due and not yet raised is handed to the router as one `timer.fired` event whose id is the timer's own id, and is then marked as raised.

Nothing else needs to know about timers. A booking that is cancelled or moved changes its own row, and that is enough: see "Checked again when it fires".

## One timer, one event, one text

- **Raised twice is raised once.** The event's key is the timer's id. The router stores an event once, so a second hand-over, from a second worker or after a crash, is dropped as a duplicate.
- **A crash between the hand-over and the mark** leaves the timer due. The next pass hands it over again, the router drops the duplicate, and the timer is marked.
- **A crash after the event was stored and before it was queued** is the router's own case: `requeueStale` queues it again.
- **A run that dies** is retried like any event, three times in all. The text it sends has one key, made from the timer's id, so a second try finds the first record and sends nothing twice. A text that was written down and not sent is sent by housekeeping, as every text is.
- **A timer event that is given up on is dropped without a text to her.** The event's row says why. A reminder about a reminder would be worse than the gap.
- **An unknown outcome is not retried,** as for every text. The next run her own message starts is shown it for a day.

## Checked again when it fires

The run reads the timer and what it is about, in her scope, and sends nothing when the facts have moved:

- **A reminder** goes out only if the appointment is still `booked`, still starts at the time the timer was made for, and has not started yet. A booking that failed, was never confirmed, was cancelled or was moved gets no reminder from the old timer. A moved booking gets a new timer at the next planning pass, because its start time is new.
- **An upkeep nudge** goes out only if the item still exists and has not been stopped.
- **A found time** goes out only if the watch is still live and the time is still open: the business is asked again at that moment, and only times that are still there are shown.

How a timer ended (`sent`, or the reason nothing was sent) is written on its row.

A second source of reminders, such as an entry she booked herself, needs one more planning query and one more loader for the words and the check. The rest is shared.

## Limits on texting her

These are settings, checked in code when a timer is raised.

- **Quiet hours.** No timer is raised between 9 p.m. and 8 a.m. on her own clock. A timer that comes due in that time waits and is raised at the first pass after 8 a.m. Her clock is `customers.timezone`. Nothing sets that column yet, so every customer is on its default, `America/New_York`. A timezone that cannot be read is treated as the default.
- **A daily cap.** At most three timers are raised for her in any 24 hours. A fourth waits until one of the three is a day old. Appointment reminders are counted and never held back: a reminder that arrives after the appointment is no reminder.
- **One reminder per appointment,** 24 hours before it. A booking made less than 24 hours ahead gets none: she has just been told.
- **One nudge per upkeep item per cadence.** After it, the item is next due one cadence later, whether or not she answers.
- **A watch reports at most three times in one text,** and after a report it is not polled for two hours.

Watches are not polled for a customer who is in her quiet hours or at her cap: there would be nobody to tell.

## A watch for open times

She asks to be told if a time opens: an earlier one than she has, or a particular one. The model calls `watch_open_times`, in a run her own message started, with a stretch of time and either one offer she was shown ("more like this one") or the name of a connected business and the service.

**What a watch stores.** The connected business, the services it is for (the platform's own ids, resolved when the watch is made), the stretch of time, when it ends, the last snapshot, and when to poll next. It stores none of the model's words.

**The first snapshot is taken when the watch is made.** Times that are open at that moment are not news, so the watch never repeats a list she has just been shown. The tool tells the model how many are open now, so that it can show them with `find_open_times`. If the business cannot be reached at that moment, no watch is made and the model is told.

**A poll** asks the business, through `BookingDesk`, for open times of those services in what is left of the stretch. Times that need a deposit are left out: she could not book them. The result is compared with the snapshot by service, person and start. Only a time that is in the result and was not in the snapshot is new. The new snapshot and, if anything is new, one `watch_found` timer are written in one transaction. A poll that fails changes nothing and is tried again at the next turn. A poll that comes back full, at the 50 times the desk returns at most, cannot be compared and changes nothing.

**No change, nothing happens.** A poll that finds nothing new writes no timer, raises no event, starts no run and sends no text.

**Telling her.** The run for a `watch_found` timer asks the business once more, keeps the times that are still open, stores them as offers and records the options text in one transaction, as `find_open_times` does: numbers carry on from her last list, the new list retires older ones once it is recorded as sent, and no list is written while another is on its way.

**When a watch ends.** At the end of its stretch of time, which is at most 14 days ahead when it is made. When she says so (`stop_watch`). When she books at that business, for one of those services, after the watch was made. And when the business is disconnected, which is the one ending she is told about, because she would otherwise go on waiting.

**Caps.** Three live watches for one customer. One poll of a watch every 15 minutes at most. Twenty polls in one housekeeping pass, oldest first.

## The queue

The in-process queue and Inngest are served by the same code. Housekeeping is already one function in both (`Metis.housekeeping`, the Inngest cron). The timer pass is part of it, and a raised timer reaches the queue through the router like any event.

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

## Not built

Watches for prices or products. Watching several businesses at once. A reminder for something she booked herself or by phone: only a direct booking has a row to remind her of. A way to set her timezone or her own quiet hours. Standing permissions.
