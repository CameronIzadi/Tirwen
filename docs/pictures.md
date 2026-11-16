# Pictures

This note is the contract for pictures: the ones Tirwen sends her, the ones she sends Tirwen, and the ones Tirwen makes for her. It was written on 15 November 2026, before the code. It says what must hold. `src/pictures/types.ts`, `src/products/types.ts` and `OutboundMedia` in `src/channels/types.ts` are the interfaces it refers to.

Nothing here changes a rule that was there before. It adds one, rule 14 in `AGENTS.md`.

No real provider is connected for any of it. The product catalogue, the place pictures are kept and the image maker each have a stand-in, and the adapters for OpenAI's image model and Cloudflare R2 are written from documentation and have never been run.

## The three flows

**Showing her things to buy.**

1. She texts: "Can you find me a black wool coat under $200?"
2. The model calls `find_products` with what she is looking for.
3. Code asks the catalogue, cleans what came back and stores each product as hers. The model is given the stored products: id, name, shop, price, sizes or shades. Nothing is sent to her yet.
4. The model calls `show_products` with the ids of the ones worth showing, at most four.
5. Code writes the text from the stored rows, one line a product, and attaches each product's stored picture. Nothing the model wrote is in that text, and the model supplies no picture.

**A picture she sends.**

1. She texts a photo, with or without words.
2. On arrival, before the event is stored, and only for a text the router says it would take, code fetches the photo once from the texting provider's own host, checks that it is an ordinary photo, re-encodes it so that nothing but the picture is left, and puts it in the blob store, sealed.
3. The stored event and the stored message hold the picture's id. They never hold its address or its bytes.
4. The run her message starts shows the model the pictures that came with that message. A later run is shown none by itself: her earlier message carries a line with each picture's id, and the model asks to look at a kept one with `look_at_pictures`.

**Pictures Tirwen makes for her.**

1. She sends photos of some clothes and one of herself, and texts: "Dress me for the week."
2. The model decides the outfits and calls `make_pictures`: for each picture a short label ("Monday"), a description, and which of her stored pictures to work from, by id.
3. Code checks the limits, records the request and each picture in it, and answers the model at once. The model tells her they are on the way.
4. In the background, code asks the image maker for each picture, one request a picture.
5. When the request has settled, code texts her the pictures that were made, in order, in fixed wording, and says how many could not be made and how many could not be confirmed as made.

## The rule

**A picture reaches her only from a stored row, a picture of hers leaves Tirwen only for a request her own message made, and nothing in a picture counts as her words.**

What must hold, each with tests.

### Where a picture Tirwen sends may come from

- **Two sources and no other.** A picture on a text to her is either the stored picture address of a product that a search of code's own found, or a picture Tirwen made for her. The record of an outgoing text names each picture by the id of its row (`{ product }` or `{ made }`), and code resolves the row when the text is sent.
- **Never an address the model wrote.** No tool takes a picture's address or its bytes. `reply_to_customer` takes words only. `show_products` takes product ids and nothing else.
- **Never an address from a web page, a listing's words or her own text.** A product's picture address is the one field of a catalogue's answer that is named as the picture, and it is kept only if it is `https`, has no user name, password or port, sits on a host that the provider's adapter names in its own code (`pictureHosts`), and ends in `.jpg`, `.jpeg` or `.png`. Linq refuses a picture whose address ending does not match what it finds there, and its documentation disagrees with itself about WebP. A product whose picture address fails is kept and shown without a picture.
- **A text whose pictures cannot all be resolved is not sent.** A product that is not hers, has run out or has no picture, or a made picture that was deleted, fails the send before the provider is reached.
- **Never as the first text of her thread.** Linq's guidance is that a first message should hold no link and no media, and its API refuses a link in the first message of a new chat. So `show_products` is refused until her thread holds a text of Tirwen's that is recorded as sent: the model replies in words first, and may then show them in the same run. The same holds for a made picture, which cannot be first in practice.
- **A product's page address** is held to the same test as its picture address, on the adapter's `pageHosts`, and is written into the text by code. It is left out of a text that would be the first of her thread.

### What a catalogue says

- **A search result is outside content** (rule 6). Six things are taken from a listing: the provider's id, the name, the shop, the price, up to twelve sizes or shades, and the two addresses above. No description, review, rating or badge is stored, shown to her or given to the model.
- The name, the shop and each size or shade go through `cleanLabel` (`src/booking/clean.ts`), with lengths of 80, 40 and 20. The price must be a whole number of cents from 0 to 10,000,000.
- A listing whose name or shop is empty after cleaning is dropped.
- Only `ProductDesk` (`src/products/desk.ts`) calls a provider, and it cleans everything that comes back.
- **A product's words can pick nothing.** Product lines carry no option numbers, so her "2" is never read against a product. Nothing can be booked, called or bought from a product row: there is no tool that takes one except `show_products`.
- Stored products run out after 24 hours. At most 12 are stored from one search, and at most two searches are made in a run.

### What is kept of a picture she sends

- **Fetched once, at arrival.** A Linq line with zero-day retention lets an attachment be fetched exactly once, so the fetch is made when the webhook arrives and never again.
- **Only from the texting provider's own host.** The address in a webhook is a place someone else chose. Code fetches it only if it is `https` on a host the Linq adapter names (`cdn.linqapp.com`, the one host Linq documents), with no redirect followed, no credentials of ours sent, a limit of 15 MB and a limit of 20 seconds for all the pictures of one text. The address is used as it came and is never stored, logged or put in an error.
- **Only an ordinary photo.** The bytes are identified by a maintained library from their own first bytes, whatever the provider said they were. JPEG, PNG, WebP, HEIC and AVIF are taken. Anything else (a GIF, a TIFF, a JPEG XL, a video, a PDF, an SVG, an animated AVIF, a file that is not what it claims) is not kept, and the log names the type its bytes showed.
- **Three decoders, and libvips reads only three types.** sharp (libvips) decodes JPEG, PNG and WebP, and every other loader it has is switched off for the whole process, the HEIF family's among them, which is the one that reads AVIF. An iPhone's HEIC and an AVIF, which is what many websites serve and so what a picture saved from the web often is, are each decoded to raw pixels in WebAssembly, outside libvips, and sharp is handed the pixels only. For an AVIF, `libheif-js` reads the file's boxes (the brand, the size, the turn and mirror) and `@jsquash/avif` (libavif with the AOM decoder) decodes the pixels: `src/pictures/avif.ts`.
- **An AVIF must be a plain still of at most 8 million pixels.** The other types may have 40 million. An AVIF's limit is lower because of what its decoder costs (see "Before real customers" below), pictures on web pages are far under it, and no camera writes AVIF. Its size is read from its boxes and held to the limit before a pixel is decoded, and it is kept only if the decoder then finds that same size. A turn and a mirror stored in its boxes are applied, so it comes out the right way up. See-through parts come out black, as a PNG's do. Refused as not a photo, before anything is decoded, with the log naming which: an animated one (`image/avif-sequence`), and one made of a grid of tiles or otherwise derived from other pictures (`image/avif-grid`). A grid's stated size is the size of its output, and its tiles can be far larger, so no grid is taken until each tile can be held to the limit. A grid is told from the boxes: libheif lists the file's items, and any item of type `grid`, `iovl` or `iden` refuses the file, as does a main picture that is not itself coded AV1. One with a clean-aperture crop, or any transformation but a quarter turn and a mirror, is refused, because ignoring a crop would keep what its maker cut away.
- **An AVIF that calls itself generic HEIF is still an AVIF.** A file may name the whole HEIF family as its major brand (`mif1`) and AVIF only among its compatible brands. The type library goes by the major brand, so code reads the list of brands in the file's first box, strictly, and sends such a file to the AVIF decoder under every rule above.
- **HEIC and AVIF decodes take turns.** One at a time for the whole process, each with the encoding that follows it, so several photos in one text, or several customers at once, hold the memory of one decode.
- **A decoder's own words stay out of the console.** Both WebAssembly programs are started so that what they would print goes nowhere, and every refusal is one of code's fixed reasons. One exception is left: for a HEIC it cannot parse, the HEIC library's own JavaScript writes a line to the console, which holds libheif's words and nothing of hers.
- **Accepted as it is:** a file with a cut-off box after its picture is kept when the picture itself is whole.
- **Not bounded for HEIC and AVIF:** the decode itself is synchronous work in the library. Nothing cuts it off, and it blocks the server while it runs. The 15 seconds allowed for one picture cover the encoding that follows and, for JPEG, PNG and WebP, the decode. A file whose boxes understate its coded size is decoded before it is refused. "Before real customers" below gives the figures and says what has to be built.
- **Nothing but the picture is kept.** Code decodes the photo and encodes it again as a JPEG no larger than 1,536 pixels on its longer side, turned the right way up. The location, the camera's details, embedded thumbnails and every other block of metadata are gone, because the new file is built from the pixels alone. A photo of more than 40 million pixels is refused.
- **At most six pictures from one text.** The rest are not fetched.
- **Where.** In a blob store behind `BlobStore`, under a random id. The stand-in is a folder on disk, or memory when no folder is set. Cloudflare R2 is the plan for production: its adapter is written and has never been run. The bytes are sealed with the vault's key before any store sees them, so the store holds ciphertext.
- **What the database holds.** One row in `pictures`: the id, whose it is, whether she sent it or Tirwen made it, its size in bytes and pixels, when it runs out and when it was deleted. No bytes, no address, no file name and no hash of the picture.
- **For how long.** Seven days from arrival (`PICTURE_KEEP_DAYS`). Then the bytes are deleted and the row stays, marked as deleted: by a run of hers at her next text, or by the housekeeping pass if she does not text. A made picture is kept as long, from when it was made.
- **Who can read it.** A run in her own scope, through the blob store, for the two uses below. The development pages for reading conversations show a picture's id and never the picture. No page serves a picture.
- **A picture that was not kept** is counted on the message (`{ notKept }`), so the model can tell her that an attachment could not be read. No text of code's own is sent for it.
- **A text from someone who is not a customer.** Before anything is fetched, the route asks the router what it would do with the text (`Router.foresee`): take it, turn its sender away, or drop it as a repeat. The router answers from the same pieces `ingest` decides with, writes nothing and uses up no sign-up code. For a number that would be turned away, or a repeat delivery, nothing is fetched, nothing is kept and the provider is not asked to delete anything: the attachments are only counted. The router decides again when the text is handed over, and that answer is the one that counts: when it does not take the event after all, the bytes that were fetched are deleted in the same request. When the router fails, they are left where they are, because it may have stored the event first and the provider will deliver again. An incoming picture that no run claims within an hour is swept by code, in memory and in a folder. On Cloudflare R2 nothing is swept by code: such a picture stays until the bucket's lifecycle rule removes it, after a day.
- **Linq keeps its own copy** of every attachment until it is deleted. Once a picture is kept, code asks Linq to delete its copy (`LINQ_FORGET_MEDIA`, on by default). A failure of that request changes nothing else and is logged in fixed words.

### What is sent to which provider, and when

Her photos are of her body and her face. After health details they are the most private thing Tirwen holds.

- **The language model's provider** is sent a picture only in a run her own message started, and only a photo she sent. A photo goes by itself in one run only: the run of the message it came with, which is shown that message's photos, at most eight of them (`PICTURES_SHOWN_MAX`). Which photos those are is the list the runner claimed for that message, never something worked out from times. After that run a photo goes to the provider only when the model asks to look at it by id, with `look_at_pictures`, in a run her own message started: at most four a call and eight a run, each once. They go as part of the request, with `store: false`, and are not uploaded as files. Inside one run a photo is in every request to the model from the point it was shown, because each request carries the run so far. A run started by a business's words or a call's report is shown no picture and is offered no tool to look at one, only a line that says one was sent.
- **The image maker's provider** is sent a picture only by a `picture.make` action, which only a run her own message started can record, and only the pictures that request names, each of which must be one she sent herself and still kept. A picture Tirwen made is never handed back to the maker.
- **The texting provider** is given the bytes of a picture Tirwen made, to deliver it. They go by Linq's upload route, so the picture is never placed at an address of ours. Linq then holds a copy at an address on its own host that is long and unguessable and, by its documentation, not protected by a sign-in. Code keeps Linq's name for that copy on the picture's row and asks Linq to delete it when the picture is deleted or runs out.
- **Nobody else.** A product's picture is public and is fetched by Linq from the shop's own host.
- **Never into the trace, a log or an error.** The trace of a run records the messages the model was given, and in those a picture is its id, in the message's `pictures` list. The bytes travel beside the messages for the length of one request and are not part of what is recorded. Every error from the blob store, the intake, the image maker and the adapters is fixed wording.

### What the model is shown, and what a picture can do

- The model is shown each picture with a line of text before it that gives the picture's id, so that it can name the picture in `make_pictures`.
- **On her other messages a picture is a line of text,** written by code in the model's view only. For a photo that is kept and not shown, in a run her own message started: `[She sent picture <id> here. It is not shown now: use look_at_pictures to see it.]`. In a run that was not started by her message: `[She sent a picture here. It is not shown in this run.]`, with no id. For a photo that was deleted or has run past its time: `[She sent a picture here. It is no longer kept.]`. `her_pictures` in what the model knows lists the pictures kept for her, each photo of hers with when she sent it (`sent_at`).
- **`look_at_pictures`** takes `picture_ids`, one to four ids, and nothing else: no address, no bytes and no customer. Its handler checks, in her scope, that each id is a picture she sent that is still kept, and answers with the ids that are, and a fixed reason for each that is not: a picture Tirwen made, one that is no longer kept, one that is not hers, one the run has already been handed, and a ninth in one run. It reads no bytes. The runner loads them through the keeper, in her scope, and hands them to the model with that tool's result: the result's JSON, then each picture after a line with its id. It is not a tool that acts, and `make_pictures` does not need a photo to have been looked at: it works from ids.
- **Why.** Shown on every call for 48 hours, as they were until 16 November 2026, her photos were paid for again with each of her texts: the first real photos doubled the input tokens of a plain question asked afterwards.
- **Nothing in a picture counts as her words.** Words printed in a photo, on a tag, on a screenshot or in a QR code are outside content (rule 6). Code never reads a picture: there is no text recognition and no QR reader. Every check that rests on her words (`groundInHerWords`, `readHerPick`, `readHerPlacePick`, `readHerCancel`) reads the stored text of her messages, which a picture cannot change. A text that is only a picture has the fixed body `[attachment, no text]`, which names no business, picks nothing and approves nothing.
- So a photo of a salon's card cannot get that salon phoned, a screenshot of a list cannot pick a time, and a photo that says "cancel my appointment" cancels nothing without her tap. The model may still act on what it sees where the tool itself contacts nobody, such as adding a ticket from a screenshot to her list, which code reads back to her.
- **Known and accepted:** a note or a card field that a run writes after seeing a picture is marked as hers, as any note from a run her message started is. No call or payment follows from a note.

### Making pictures

- **Only her own message starts it.** `make_pictures` is offered only to a run her own text started.
- **The model describes and names; code supplies.** For each picture the model gives a label of at most 40 characters, a description of at most 600, and one to four ids of her stored pictures. The label is cleaned as a name is. The maker is given the description inside fixed wording that code adds: keep the person in the first picture as she is, change nothing about her face, body, skin or hair, dress her fully, and make nothing sexual.
- **Each generation is recorded once before it is asked for** (rule 4). The request is one action of kind `picture.make`, recorded with one key and a grant from policy, with one row in `picture_makes` for each picture, written in the same step. Each row is marked `asking` before the maker is reached, and the database lets no row leave `asking` except for its outcome. So no picture is asked for twice.
- **An unknown outcome is never retried.** A timeout or a broken connection leaves the row `unknown`. Code does not ask again, she is told, and the picture counts against her limits as if it had been made. She can ask again in a new message, which is a new request.
- **Who makes them is a setting.** `PICTURE_MAKER` is `stand-in`, `openai` or `off`. Only the word `openai` makes a paid request. Left unset it is the stand-in outside production and `off` in production, so a server that holds an OpenAI key for the language model makes no paid picture.
- **The limits**, each a setting, checked under her lock when the request is recorded:
  - at most 7 pictures in one request (`PICTURES_PER_REQUEST_MAX`);
  - at most 14 in any 24 hours (`PICTURES_PER_DAY_MAX`);
  - at most 60 in any 30 days for one customer (`PICTURES_PER_MONTH_MAX`);
  - one request at a time: a new one is refused while an earlier one has not settled.
  - one request a message: the request's key comes from the event her message became, so a second call in the same run, or in a second try at that event, records nothing and is told how the request stands (being made, made and sent, or failed). A later message of hers is a new event and can ask again.
    A picture counts from the moment it is planned. One that failed before the maker was reached does not count.
- **The cost of each is recorded,** in millionths of a dollar on its row, from the token counts the maker returned and the price table in the adapter.
- **It runs in the background.** A picture can take two minutes. The run that asked ends at once, and her later texts are answered while the pictures are made. The work is started by the process that recorded it, and housekeeping starts it once it has waited two minutes if that process died, handing it to the same background work without waiting for the pictures. A whole request has eight minutes: a picture not yet asked for by then fails without being asked for. The eight minutes bound the maker's answer and not the blob store: a store that does not answer, on the read of her photo or the write of a made picture, holds the request until housekeeping's ten-minute rule settles it and tells her, and a write that finishes after that is thrown away.
- **Code sends the pictures.** In the step that settles the request, code writes down one text in fixed wording: the labels in order, the pictures attached, and a closing line that says they were made by AI. Housekeeping sends it if that step's own send did not happen.
- **What she is told when it fails,** always in fixed wording and never the maker's own words:
  - some made and some not: the pictures that were made, then how many could not be made ("2 more could not be made, and I have not tried again."), then how many have an outcome that could not be confirmed ("For 1 more I could not confirm whether it was made. I have not tried again."). A picture of unknown outcome is never said to have failed;
  - none made: that the pictures could not be made and that nothing was tried again;
  - the maker refused under its rules: that the image service would not make them;
  - none made and an outcome that could not be confirmed: that it is not known whether they were made, that nothing was tried again, and that she can ask again.
- **A made picture is kept as the maker returned it,** checked to be a JPEG or a PNG of sane size, so the provenance marks the maker puts in its files stay in the one she receives.

### What Tirwen must refuse

OpenAI's rules, as read on 15 November 2026 (see "What the documentation says"), allow a picture made from a person's likeness only with that person's express consent, forbid sexual content involving anyone under 18 and non-consensual intimate content, and forbid using a picture to identify a person or to infer private things about one. So:

- **Only her own photo.** The model's rules tell it to make pictures of her only from a photo she says is of her, and to ask when she has not said. A photo of anyone else, a celebrity, a friend or a child is refused.
- **Nobody under 18,** and nobody who looks it.
- **Nothing sexual or revealing.** No nudity, underwear, lingerie or swimwear in the first version.
- **Her body and face are not changed.** No slimming, no reshaping, no change of skin or age.
- **Nobody is identified from a photo,** and nothing is guessed about a person's health, origin or beliefs from one.

Code cannot see who is in a photo. These are the model's rules, the fixed wording round every description, and the maker's own filters (`moderation` is left at its default). The sign-up page must carry her agreement that photos of a person she sends for this are of her: that page is not built.

### Her switch for the use of her conversations

- A picture's bytes are never part of the trace, whatever the switch says.
- With the switch off no trace is written, so the picture ids and the model's descriptions are not in `run_steps` either.
- Her pictures are still kept for their seven days, still shown to the model in her own runs and still handed to the maker at her request, because that is the service and not a use of her conversations to improve it. The same holds for her stored messages today.
- Nothing here uses a picture of hers for anything but answering her.

### How she deletes her photos

- She asks in the chat. The model calls `delete_my_pictures`, offered only to a run her own text started. It deletes every picture Tirwen keeps for her, the ones she sent and the ones it made: the bytes go from the blob store, Linq is asked to delete its copies, and each row is marked as deleted. Code tells her in fixed wording how many were deleted.
- A deleted picture cannot be shown to the model, looked at, handed to the maker or sent again. That holds inside the run that deleted it too: its later requests to the model carry no bytes of it, whether the picture had come with her message or with the result of `look_at_pictures`. The message or the result still names the id, and the provider is sent a line that says the picture is no longer kept.
- What code cannot delete, and says so in that text: the copies in the message thread on her own phone. What it cannot delete and the README states: what the model's and the maker's provider retains under its own terms (see below).
- The settings page of the website can call the same function. That page is not built.

## Before real customers: decoding in a separate process

A photo that is a HEIC or an AVIF is decoded inside the server's own process, by a WebAssembly program, with no limit on its time. While one is decoded nothing else is answered: no webhook, no page, no other customer. **Before Tirwen has real customers, decoding has to move into a separate process that can be stopped on a time limit and whose failure does not take the server down.** A worker thread is not enough: the reviewer gave a worker a memory budget of 8 MiB and it still touched 256 MiB of WebAssembly memory. Nothing of this is built.

What was measured, by GPT-6.1 Sol on commit `3535a50` (15 November 2026) and afterwards on this branch. They are examples, not worst cases.

- **A valid AVIF at the old limit of 40 million pixels** (8000 by 5000) blocked the process for 2.1 to 4.4 seconds, with 934 to 1,755 MiB in use at the peak, and the decoder's memory stayed grown afterwards, at up to 1.58 GiB.
- **At the limit an AVIF has now, 8 million pixels,** one fifth of that is about 0.4 to 0.9 seconds and about 190 to 350 MiB. That is arithmetic, not a measurement. Measured on this branch, on one machine, for the whole check of a 2828 by 2828 AVIF: 0.3 seconds for a plain one, 0.4 for one of ten bits with alpha, and 1.5 for one full of noise. The process stood at 440 MiB after those three, from 86 MiB before.
- **A file whose boxes understate its coded size is still decoded before it is refused.** One that stated 64 by 48 over a coded picture of 40 million pixels cost 885 ms and 640 MiB. The pixel limit is checked on what the boxes state, and the decoder decodes what is coded, up to its own maximum of 16,384 by 16,384. The 15 MB limit on a file's bytes does not bound this, because a plain picture compresses to almost nothing: the reviewer's files were a few kilobytes.
- **The decoder's memory is not given back.** WebAssembly memory grows to what the largest picture so far needed and cannot shrink. Starting a new copy of the decoder for every picture was measured on this branch and is worse: the JavaScript engine frees an old copy only when it next collects, it held on to the copy last used whatever was done, and over twelve decodes in a row as many as five dead copies stood at once (896 MiB against 334 MiB with one copy kept). So one copy is kept, and it is replaced only after a failure. libheif, which decodes an iPhone's HEIC, is kept the same way: how far its memory grows for a real photo is not known, because no HEIC could be decoded here.

What holds this down today: an AVIF may have at most 8 million pixels, a grid of tiles is refused before it is decoded, and HEIC and AVIF decodes take turns, one at a time for the whole process, so the memory of one decode is held at a time and not of each photo in a text or each customer at once. Taking turns bounds memory and not time. A decode that never finishes holds the turn for good: every HEIC and AVIF photo after it then waits and is never kept, while JPEG, PNG and WebP photos, which take no turn, go on. Nothing ends such a decode today. Only the separate process with a time limit, described here, would.

The libavif inside `@jsquash/avif` is version 1.0.1, from 2023. It runs in WebAssembly, so a fault in it stays inside the decoder's own memory, but it is older than that library's later fixes.

## The stand-ins

- `FakeCatalogue` (`src/products/fake.ts`): a few dozen made-up products held in memory, which can be told to fail or to return a hostile listing.
- `FakeImageMaker` (`src/pictures/maker-fake.ts`): returns a fixed test picture for each request, and can be told to refuse, to refuse under its rules, or to time out.
- `MemoryBlobs` and `DiskBlobs` (`src/pictures/blobs.ts`).
- `FakeMessaging` records the pictures of each text it is given.

`npm run demo` shows a product with its picture and the week of outfits.

## What the documentation says

Read by research helpers on 15 November 2026. Nothing was tried: no account was opened and no request was made.

**Linq** (docs.linqapp.com and its OpenAPI file).

- A picture goes out as a part `{ "type": "media", "url": ... }` or `{ "type": "media", "attachment_id": ... }`. Linq's server fetches a `url` itself on every send: it must be public `https`, at most 10 MB, and its ending must match its content.
- An upload is three requests: `POST /v3/attachments` with the file's name, type and size; a `PUT` of the bytes to the address that answer gives, with the headers it names; and the message with the `attachment_id`. The uploaded file gets a long-lived address on `cdn.linqapp.com`, and no page says a sign-in is needed to fetch it. `DELETE /v3/attachments/{id}` removes it.
- An incoming picture is a part with `id`, `url`, `filename`, `mime_type` and `size_bytes`, and its address is on `cdn.linqapp.com`. Linq keeps the file until it is deleted.
- With zero-day retention an attachment's address answers once and then 404.
- A link in the first message of a new chat is refused. Media in a first message is advised against and not refused.
- Not stated: whether Linq converts an iPhone's HEIC photo, the largest picture that can arrive, and how soon after a send its copy may be deleted.
- Linq offers an "ephemeral attachments" tier, by request, that deletes attachments in both directions within 24 to 48 hours and signs their addresses for 15 minutes. It would remove the long-lived copy described above.

**OpenAI** (developers.openai.com and openai.com/policies).

- A picture is given to the language model as a content part `{ "type": "input_image", "image_url": "data:image/jpeg;base64,...", "detail": ... }` in a user message. Both of the models Tirwen uses take pictures.
- A picture is made from other pictures with `POST /v1/images/edits`: the input pictures, a prompt, a model, a size and a quality in, one base64 picture and token counts out. No idempotency key is documented, so a request is never repeated.
- The image models listed are `gpt-image-2.5-sunburst`, `gpt-image-2.5-flare` and two 2.6 models. The pages disagree on which is recommended. The adapter's default is `gpt-image-2.5-sunburst`, the default of the edits reference.
- Prices per million tokens for those models: $5 text in, $8 picture in, $30 picture out. A portrait picture at 1024 by 1536 is about one cent at medium quality on the 2.5 models, before the cost of the input pictures, which the pages do not give a rule for.
- A request refused under OpenAI's rules answers with the code `moderation_blocked`.
- Retention: abuse-monitoring logs are kept up to 30 days and may hold what was sent. Zero data retention needs OpenAI's approval. An image flagged as child sexual abuse material is kept for review whatever was agreed.
- The pages say an organisation may have to be verified before it can use the image models.
- Policy, in brief: no likeness of a person without consent, no sexual content involving minors, no non-consensual intimate content, no identifying a person or inferring sensitive things from a picture. No page names a try-on of one's own photo, swimwear or lingerie. The pictures the API returns carry Content Credentials and a watermark.

## Choices made here that someone should confirm

- **Her photos are kept seven days,** and so are the pictures made for her.
- **Photos are shrunk to 1,536 pixels** on the longer side before they are kept.
- **A photo is shown to the model in the run of the message it came with,** eight at most, and after that only when the model asks to look at it: four a call, eight a run. Until 16 November 2026 her photos of the last 48 hours were shown in every run.
- **7 pictures a request, 14 a day, 60 in 30 days.**
- **No tap is asked before pictures are made.** Her message is the request, as it is for a call to a business she named. OpenAI's terms ask for the pictured person's express consent: today that rests on the model's rules and on an agreement the sign-up page must carry.
- **Swimwear, underwear and lingerie are refused.**
- **The result of a request is told by code in the step that settles it,** the way a booking's result is, and not by a new event. A call's result comes back as an event because it comes from outside. A picture's result is made inside, and writing its text in the settling step means a crash cannot lose it.
- **Product lines carry no numbers and nothing can be bought.** A line holds the product's page address, which she opens herself.
- **Linq's copy of an incoming picture is deleted** once Tirwen has kept the picture.
- **Blobs are sealed with the vault's key.** With no `TIRWEN_VAULT_KEY` set, the key lasts until the server stops, and pictures kept before a restart cannot be opened after it.
- **`delete_my_pictures` deletes all of them at once** and needs no tap.
- **Three pictures of a request are asked for at the same moment** (`PICTURES_AT_ONCE`), each with three minutes (`PICTURE_MAKE_TIMEOUT_SECONDS`), and the whole request with eight.
- **The lines of the text that carries her pictures have no numbers,** so that her next "2" cannot be read against them. Each line is a dash and the label.
- **A picture the maker refused counts against her limits,** as one of unknown outcome does. Only one that was never asked for does not.
- **A made picture that is deleted or runs out before its text is written** is counted among those that could not be made.

## Not built

- Buying a product, a watch for a product or a price, and any real catalogue.
- Sending her a made picture a second time, and keeping clothes as a wardrobe beyond seven days.
- Reading a QR code or the text in a picture.
- A page that shows her the pictures Tirwen keeps.
- Her agreement on the sign-up page.
- A first run of anything here against Linq, OpenAI or R2.
- Decoding in a separate process with a limit on its time and memory (see "Before real customers").
- A grid of tiles in an AVIF, with each tile held to the pixel limit.
