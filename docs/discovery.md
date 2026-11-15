# Finding a place

This note is the contract for finding a business she did not name, and for looking up the phone number of one she did. It was written on 15 November 2026, before the code. It says what must hold. `src/places/types.ts` is the interface it refers to.

Nothing here changes direct booking (`docs/booking.md`, rule 10) or the call to a business whose name and number she wrote herself (rule 2). It adds a second way for her to choose a business for a phone call: picking one from a list that code stored and showed her.

## The flows

**Finding a place.**

1. She texts: "Can you find me a nail salon near Hoboken?"
2. The model calls `find_places` with what she is looking for and where.
3. Code asks the place-search provider, cleans and stores what came back, and sends her a numbered list that code wrote from the stored places: name, address and phone number, one line each.
4. She answers: "2".
5. The model calls `call_place`, naming one stored place by its id, with the service and the time she asked for.
6. Code checks the place and her words (below), records one call, and places it to the number stored with that place.

**Looking up a number.** She names a business and gives no number: "Book me a gel mani at Halo Nails in Hoboken on Thursday." The steps are the same. The model calls `find_places` with the name, code shows her the match or matches with address and number, she confirms one, and the call goes to the number she was shown.

**A connected business.** A found place that is a connected business is listed first and its line says it can be booked without a call. For that place the model calls `find_open_times` with the place's id, and rule 10 takes over.

## The rule

**A business that Tirwen found is phoned only from a place that code stored and showed her, only when her own words pick it, and only at the number stored with it.**

What must hold, each with tests:

- **The model cannot describe a place.** `call_place` takes a place id, the service, the time and optional notes. It takes no name, no address and no phone number. The number called, and the name on the approval page and in the call, are copied by code from the stored place. The service, the time and the notes are the model's words for what she asked, exactly as in `book_by_phone`.
- **Code writes the list.** The text that shows her the places is built by code from the stored rows, one numbered line each, in fixed wording. Nothing the model wrote is in it: not what it searched for and not where. So what she saw and what is stored cannot differ.
- **A search result is outside content.** A provider's listing was written by the business or by strangers. Only four fields are taken from it: the provider's id for the place, its name, its address and its phone number. No description, review, website, hours or category text is stored, shown to her or given to the model.
  - The name and the address go through `cleanLabel` (`src/booking/clean.ts`): links, line breaks, control and invisible characters and markup characters are removed, and the length is capped (60 and 120 characters).
  - The phone number is accepted only as a whole field that is one US number: after spaces, dashes, dots and brackets are dropped it must be `+1` and ten digits, or ten digits. Anything else in the field (an extension, words, a second number) and the place has no number. The number must be one in the United States and a line a business answers: Canada, the Caribbean and the US territories share `+1` and are refused, and so is a premium-rate line. Which is which is asked of the library libphonenumber-js, not worked out here. A number that is her own is refused.
  - A place whose name or address is empty after cleaning is dropped.
  - Only `PlaceDesk` (`src/places/desk.ts`) calls a provider, and it cleans everything that comes back.
- **A place's words can pick nothing.** Her pick is read from her own message, never from a listing. A place called "2" or "Option 1" does not make an answer: with such a name on the list, a bare number picks nothing and she taps. A place called "Yes" is not picked by her "yes" unless it was the only place shown. A listing can still be named after something she might say for another reason, such as "Thank You": her "thank you" is then that place's name, and with the model naming the same place it is a pick. The model's choice is the other key.
- **The place must be live.** It is hers. Its text is recorded as sent. It has not been picked already, and no newer list of places has replaced it. It has not run out: a list stands for 24 hours after it was shown. The message that started this run arrived after the list was sent, and no later message of hers has arrived since.
- **Her words must pick it, and code and the model must agree.** Code reads the one message that started the run with `readHerPick`, the same small reader that reads her pick of an open time, and it must single out the same place the model named. For a place the reader accepts:
  - the option's number as the whole message ("2", "#2", "option 2");
  - a plain yes, when the list held exactly one place;
  - the place's name as whole words, with nothing round it but the reader's few joining words, when exactly one place on the list has that name.

  The reader never reads a time, a date, an address or a phone number out of her words.
- **When code cannot single the place out, she taps.** The call waits for an approval link, and the page names the place, its address, the number to be called, the service and the time asked for. Her tap covers that number and no other. She also taps when:
  - a newer list of any kind (places or open times) was written after this one and may have reached her, so her words may be about the other list. A newer list whose text clearly failed never reached her and does not count;
  - the provider reported the list's text as not delivered;
  - an earlier call to the same number could not be confirmed (rule 4).
- **One pick, one call.** A place is picked once. When its call is approved, by her words or by her tap, the place is retired and cannot be picked again. The other places on the list stay live, so "try the second one" still works, as a new message.
- **Only her own message starts any of this.** `find_places` and `call_place` are offered only to a run her own text started. A run started by a business's words, an email or a timer is offered neither.
- **Everything in rule 4 holds for the call.** It is recorded once with one key before it is sent, sent only from `approved`, sent only to the number it was recorded with, never retried when the outcome is unknown, and she is told. A repeat to the same number within a day needs her tap.
- **Every call opens with the fixed line** that says it is an AI (rule 8). Nothing here touches the call brief.
- **No health details.** `call_place` cannot ask for them to be shared. Medical booking is not part of this.

## Which number is called, and where it is kept

The number is the one stored with the place she was shown. It never comes from the model, and `call_place` has no field for one.

A call needs a business in her own list (`businesses`) to hang on. Code makes that row from the stored place, or reuses the row of the same name. Two things keep this from becoming a way round rule 2:

- **The number is written to her list only when the pick is approved.** Until her words or her tap have picked the place, the row carries no number from the search. A model that asks for a call she did not pick therefore leaves nothing behind that `book_by_phone` could use.
- **A pick does not mark the business as named by her.** `named_by_customer_at` is still set only when her own messages hold the name. The pick covers one call. For that call the outbox accepts the pick in place of the name: it checks, at send time, that the stored place is hers, was shown, and holds the number the call was recorded with.

What a pick does leave behind is the number, on the business's row in her list. If she later names that business in her own message, `book_by_phone` may call it at that number without a new search. So rule 2's number can now come from two places: her own message, or a place she picked from a list code showed her.

If her list already holds a business of that name with a different number, the picked number replaces it once the pick is approved, and any approval to share health details with the old number is withdrawn, as when she gives a new number herself. If she gives that business another number after a call was recorded and before she taps, her newer word stands: the tap releases nothing.

## Where she is

`find_places` takes `near`: a neighbourhood, a town or a zip code, in words. The model takes it from her message. When her message names no area, the model leaves it out and code uses the field `home_area` of her card, which `update_card` fills from her own words like any other fact about her. With neither, nothing is searched and the model is told to ask her.

Code does not check `near` against her words. A wrong area costs her a list she will not pick from: every line carries the place's own address, so she can see where each place is before she answers.

## Limits on a search

- At most five places on a list, and at most two searches in a run.
- One list at a time is on its way to her: while a list of places is written down and unsent, another search is refused.
- A search that finds nothing sends her no text. The model tells her.
- Option numbers carry on from her last list, of places or of open times, so a number is not read against the wrong list.
- A list of places, once recorded as sent, retires her older lists of places and her older open times. An answer is read against one list.

## Connected businesses

A found place is a connected business when the directory holds a connected business with the same phone number. The directory gains an optional phone number for this, set when a business is connected. A name alone never makes the match. Such places are listed first.

A connected business that the provider did not return is not added to the list: the directory holds no address, so code cannot tell whether it is near her. `find_open_times` still looks across all connected businesses, and the model is told to try it first.

## The stand-in

No provider is connected. `FakePlaces` stands behind the interface the way `FakeBooking` stands behind its own: a few made-up places held in memory, which can be told to fail or to return a hostile listing. `npm run demo` shows a search, a pick and the call.

## Choices made here that someone should confirm

- **A reply is enough to call a place she picked from the list.** Otherwise she taps.
- **The list shows the phone number** as well as the address, for a search as for a lookup. It makes the lines longer, and it means the number called is always one she was shown.
- **A picked number stays in her list,** and a later call there needs her to name the business, not to pick again.
- **A place is picked once.** Calling it a second time needs her to name it, or a new search.
- **Lists stand for 24 hours.**
- **US numbers only,** with premium-rate lines refused. Puerto Rico and the other territories are refused with the rest of `+1` outside the fifty states.
- **No ratings, hours or reviews are shown.** A provider's terms on showing them, and on how long results may be kept, differ by provider (see the README).
- **Her area is the card field `home_area`,** asked for once and reused.
- **Saving a number without a call is not built.** A number is kept when she picks a place for a call.

## Not decided

- Which provider is connected first. The report that came with this work recommends one.
- Whether a list should show a rating or how far away a place is.
- How long stored results may be kept under the chosen provider's terms, and whether old rows must be cleared.
