import type { Handler, Hono } from "hono";
import { Account } from "./account/service.js";
import { Outbox } from "./actions/outbox.js";
import type { ModelClient } from "./agent/model.js";
import { DemoModel } from "./agent/models/demo.js";
import { OpenAIModel } from "./agent/models/openai.js";
import { Runner } from "./agent/runner.js";
import { Approvals } from "./approvals/service.js";
import { BookingDesk } from "./booking/desk.js";
import { Directory } from "./booking/directory.js";
import { FakeBooking } from "./booking/fake.js";
import type { BookingAdapters } from "./booking/types.js";
import { FakeMessaging, FakeVoice } from "./channels/fake.js";
import { LINQ_MEDIA_HOSTS, LinqMessaging } from "./channels/linq.js";
import type { Adapters } from "./channels/types.js";
import { type Config, SettingsError } from "./config.js";
import { type Clock, systemClock } from "./core/clock.js";
import { createDatabase, type Database, type Db } from "./db/client.js";
import { customerScope } from "./db/scope.js";
import { Router } from "./events/router.js";
import { createHttpApp } from "./http/app.js";
import { BackgroundWork } from "./pictures/background.js";
import { DiskBlobs, MemoryBlobs, SealedBlobs } from "./pictures/blobs.js";
import { R2Blobs } from "./pictures/blobs-r2.js";
import { PictureIntake } from "./pictures/intake.js";
import { PictureKeeper } from "./pictures/keeper.js";
import { FakeImageMaker } from "./pictures/maker-fake.js";
import { OpenAIImageMaker } from "./pictures/maker-openai.js";
import { sweepExpiredPictures } from "./pictures/sweep.js";
import type { BlobStore, ImageMaker } from "./pictures/types.js";
import { PlaceDesk } from "./places/desk.js";
import { FakePlaces } from "./places/fake.js";
import { GooglePlaces } from "./places/google.js";
import type { PlaceProvider } from "./places/types.js";
import { ProductDesk } from "./products/desk.js";
import { FakeCatalogue } from "./products/fake.js";
import type { ProductProvider } from "./products/types.js";
import { Vault } from "./secrets/vault.js";
import { TimerHandlers } from "./timers/handlers.js";
import { timerSettingsFrom } from "./timers/settings.js";
import { TimerSweep } from "./timers/sweep.js";
import { watchHandlers } from "./timers/watch-handlers.js";
import { createWorkflows } from "./workflows/inngest.js";
import { type EventQueue, InlineQueue } from "./workflows/queue.js";

/** Parts a test or a script may swap in. Anything left out gets its default. */
export interface Overrides {
  database?: Database;
  model?: ModelClient;
  adapters?: Adapters;
  /** The booking platforms that are wired in, by name. */
  bookingAdapters?: BookingAdapters;
  /** How long a booking platform may take to say what is open. For tests. */
  bookingReadTimeoutMs?: number;
  /** The place-search providers that are wired in, in place of the one stand-in. */
  placeProviders?: readonly PlaceProvider[];
  /** How long a place search may take. For tests. */
  placeReadTimeoutMs?: number;
  /** The product catalogues that are wired in, in place of the one stand-in. */
  productProviders?: readonly ProductProvider[];
  clock?: Clock;
  vault?: Vault;
  /** "manual" holds events until the test calls queue.drain(). */
  inlineQueueMode?: "immediate" | "manual";
  /**
   * False leaves out the fixed line a run sends when her text got no answer. Only for
   * tests whose scripted model says nothing on purpose. Nothing else may pass it.
   */
  nothingSaidLine?: boolean;
  /** What the Linq adapter and the OpenAI client send their requests with. Tests pass their own, so nothing reaches the network. */
  fetch?: typeof fetch;
  /** Where pictures are kept, in place of the store the settings name. It is still sealed with the vault. */
  blobs?: BlobStore;
  /** Builds the picture intake although Linq is not connected. For tests. */
  pictureIntake?: boolean;
  /** Who makes pictures, in place of the one the settings name. */
  imageMaker?: ImageMaker;
  /** "manual" holds the making of pictures until the test calls pictureWork.drain(). */
  pictureWorkMode?: "immediate" | "manual";
}

export interface Tirwen {
  config: Config;
  db: Db;
  http: Hono;
  router: Router;
  runner: Runner;
  outbox: Outbox;
  approvals: Approvals;
  /** Sign-ups, sign-in links and sessions for the website. Never reachable from a run. */
  account: Account;
  vault: Vault;
  /** Connects a business to the directory. Never reachable from a run. */
  directory: Directory;
  /** The stand-in booking platform, when no real one is wired in. Never in production. */
  fakeBooking: FakeBooking | undefined;
  /** The stand-in place search, when no real one is wired in. Never in production. */
  fakePlaces: FakePlaces | undefined;
  /** The stand-in product catalogue, when no real one is wired in. Never in production. */
  fakeCatalogue: FakeCatalogue | undefined;
  /** The in-process queue, when one is in use. */
  inlineQueue: InlineQueue | undefined;
  /** The stand-in providers, when no real ones are connected. */
  fakes: { messaging: FakeMessaging; voice: FakeVoice } | undefined;
  /** Keeps her pictures. Undefined where there is nowhere to keep them. */
  pictures: PictureKeeper | undefined;
  /** The sealed store her pictures are kept in. Undefined where there is none. */
  blobs: BlobStore | undefined;
  /** Takes the photos of an incoming text. Undefined unless Linq is connected or a test asked. */
  pictureIntake: PictureIntake | undefined;
  /** The stand-in image maker, when PICTURE_MAKER names it. Never in production. */
  fakeImageMaker: FakeImageMaker | undefined;
  /** The pictures being made after the runs that asked for them have ended. */
  pictureWork: BackgroundWork;
  /**
   * Recovers what a crash left half done: actions stuck mid-send, actions approved but
   * never sent, and events that never finished. Safe to run at any time, and often.
   * It runs the timer pass first: the timers that are owed are written and the due ones
   * are handed to the router.
   */
  housekeeping(): Promise<{
    timers: { planned: number; polled: number; raised: number };
    /**
     * Customers whose pictures past their time were deleted, and blobs removed by age:
     * incoming ones no run claimed, and kept ones a day past their time.
     */
    pictures: { expired: number; incoming: number; kept: number };
    stuck: number;
    released: number;
    requeued: number;
  }>;
  /** The timer pass of housekeeping, by itself. For tests. */
  timerSweep: TimerSweep;
  migrate(): Promise<void>;
  close(): Promise<void>;
}

/** Puts the pieces together. This is the only place that knows about all of them. */
export function createTirwen(config: Config, overrides: Overrides = {}): Tirwen {
  const clock = overrides.clock ?? systemClock;
  const database =
    overrides.database ??
    createDatabase({ url: config.DATABASE_URL, pgliteDataDir: config.PGLITE_DATA_DIR });
  const db = database.db;

  const vault =
    overrides.vault ??
    (config.TIRWEN_VAULT_KEY ? Vault.fromBase64(config.TIRWEN_VAULT_KEY) : Vault.ephemeral());

  // loadConfig lets the three Linq settings through only together.
  const linq =
    !overrides.adapters &&
    config.LINQ_API_KEY &&
    config.LINQ_WEBHOOK_SECRET &&
    config.LINQ_FROM_NUMBER
      ? {
          apiKey: config.LINQ_API_KEY,
          webhookSecret: config.LINQ_WEBHOOK_SECRET,
          fromNumber: config.LINQ_FROM_NUMBER,
        }
      : undefined;

  // No voice provider is connected yet. The stand-ins report success and do nothing, so
  // production must never fall back to one.
  if (!overrides.adapters && config.TIRWEN_ENV === "production") {
    throw new SettingsError(
      linq
        ? "production needs a real voice provider, and none is connected yet (texting goes through Linq)"
        : "production needs real texting and voice providers, and none is connected yet",
    );
  }
  // With Linq connected the texting stand-in is still made, so that `fakes` keeps one
  // shape. Nothing sends through it then.
  const fakes = overrides.adapters
    ? undefined
    : { messaging: new FakeMessaging(), voice: new FakeVoice() };
  const adapters: Adapters =
    overrides.adapters ??
    (linq
      ? {
          messaging: new LinqMessaging({
            apiKey: linq.apiKey,
            fromNumber: linq.fromNumber,
            baseUrl: config.LINQ_BASE_URL,
            ...(overrides.fetch ? { fetch: overrides.fetch } : {}),
          }),
          voice: (fakes as { voice: FakeVoice }).voice,
        }
      : (fakes as Adapters));

  const model: ModelClient =
    overrides.model ??
    (config.OPENAI_API_KEY
      ? new OpenAIModel({
          apiKey: config.OPENAI_API_KEY,
          baseUrl: config.OPENAI_BASE_URL,
          maxOutputTokens: config.MODEL_MAX_OUTPUT_TOKENS,
          pictureDetail: config.MODEL_PICTURE_DETAIL,
          ...(overrides.fetch ? { fetch: overrides.fetch } : {}),
        })
      : new DemoModel());

  // No booking platform is connected yet. Outside production a stand-in calendar answers,
  // so the flow can be seen working. Production gets no stand-in: with nothing wired in,
  // looking simply finds no connected business.
  const fakeBooking =
    overrides.bookingAdapters || config.TIRWEN_ENV === "production" ? undefined : new FakeBooking();
  const bookingAdapters: BookingAdapters =
    overrides.bookingAdapters ?? (fakeBooking ? { [fakeBooking.platform]: fakeBooking } : {});
  const booking = new BookingDesk({
    adapters: bookingAdapters,
    vault,
    ...(overrides.bookingReadTimeoutMs === undefined
      ? {}
      : { readTimeoutMs: overrides.bookingReadTimeoutMs }),
  });
  const directory = new Directory({ db, vault, clock });

  // With GOOGLE_PLACES_API_KEY set, place search asks Google (an adapter that has not met
  // the live service: see the top of src/places/google.ts). Without a key, a stand-in
  // answers outside production with whatever places it was given, so the flow can be seen
  // working. Production gets no stand-in: with nothing wired in, a search says that place
  // search is not connected.
  const googlePlaces =
    !overrides.placeProviders && config.GOOGLE_PLACES_API_KEY
      ? new GooglePlaces({
          apiKey: config.GOOGLE_PLACES_API_KEY,
          ...(overrides.fetch ? { fetch: overrides.fetch } : {}),
        })
      : undefined;
  const fakePlaces =
    overrides.placeProviders || googlePlaces || config.TIRWEN_ENV === "production"
      ? undefined
      : new FakePlaces();
  const places = new PlaceDesk({
    providers:
      overrides.placeProviders ?? (googlePlaces ? [googlePlaces] : fakePlaces ? [fakePlaces] : []),
    ...(overrides.placeReadTimeoutMs === undefined
      ? {}
      : { readTimeoutMs: overrides.placeReadTimeoutMs }),
  });

  // No product catalogue is connected. Outside production a stand-in answers with made-up
  // products, so the flow can be seen working. Production gets no stand-in: with nothing
  // wired in, a search says that product search is not connected.
  const fakeCatalogue =
    overrides.productProviders || config.TIRWEN_ENV === "production"
      ? undefined
      : new FakeCatalogue();
  const products = new ProductDesk({
    providers: overrides.productProviders ?? (fakeCatalogue ? [fakeCatalogue] : []),
  });
  // Where her pictures are kept (docs/pictures.md). R2 when its settings are given, else a
  // folder when one is named, else memory outside production. Production with neither
  // keeps no pictures: a text's attachments are then counted as not kept. Whatever the
  // store, it only ever sees bytes sealed with the vault's key.
  // loadConfig lets the four R2 settings through only together.
  const rawBlobs: BlobStore | undefined =
    overrides.blobs ??
    (config.R2_ACCOUNT_ID &&
    config.R2_ACCESS_KEY_ID &&
    config.R2_SECRET_ACCESS_KEY &&
    config.R2_BUCKET
      ? new R2Blobs({
          accountId: config.R2_ACCOUNT_ID,
          accessKeyId: config.R2_ACCESS_KEY_ID,
          secretAccessKey: config.R2_SECRET_ACCESS_KEY,
          bucket: config.R2_BUCKET,
          ...(config.R2_ENDPOINT ? { endpoint: config.R2_ENDPOINT } : {}),
          ...(overrides.fetch ? { fetch: overrides.fetch } : {}),
        })
      : config.PICTURES_DIR
        ? new DiskBlobs({ dir: config.PICTURES_DIR })
        : config.TIRWEN_ENV === "production"
          ? undefined
          : new MemoryBlobs(() => clock.now()));
  const blobs = rawBlobs ? new SealedBlobs(rawBlobs, vault) : undefined;
  // Asks the texting provider to delete its own copy of a picture, where it keeps one.
  const messaging = adapters.messaging;
  const forgetMedia =
    config.LINQ_FORGET_MEDIA && messaging.forgetMedia
      ? (ref: string) => messaging.forgetMedia?.(ref) ?? Promise.resolve()
      : undefined;
  const pictures = blobs
    ? new PictureKeeper({
        blobs,
        clock,
        keepDays: config.PICTURE_KEEP_DAYS,
        forget: forgetMedia,
      })
    : undefined;
  // The intake fetches from Linq's own host, so it exists only where Linq delivers.
  const pictureIntake =
    blobs && (linq || overrides.pictureIntake)
      ? new PictureIntake({
          blobs,
          hosts: LINQ_MEDIA_HOSTS,
          maxBytes: config.PICTURE_MAX_BYTES,
          maxPerText: config.PICTURES_PER_TEXT_MAX,
          forget: forgetMedia,
          ...(overrides.fetch ? { fetch: overrides.fetch } : {}),
        })
      : undefined;

  // Who makes pictures for her (docs/pictures.md). The setting decides, and nothing else:
  // a server that holds an OpenAI key for the language model still makes no paid picture
  // unless PICTURE_MAKER says "openai". loadConfig refuses "openai" without the key and
  // the stand-in in production.
  const fakeImageMaker =
    !overrides.imageMaker && config.PICTURE_MAKER === "stand-in" ? new FakeImageMaker() : undefined;
  const imageMaker: ImageMaker | undefined =
    overrides.imageMaker ??
    fakeImageMaker ??
    (config.PICTURE_MAKER === "openai" && config.OPENAI_API_KEY
      ? new OpenAIImageMaker({
          apiKey: config.OPENAI_API_KEY,
          baseUrl: config.OPENAI_BASE_URL,
          model: config.PICTURE_MODEL,
          timeoutMs: config.PICTURE_MAKE_TIMEOUT_SECONDS * 1000,
          ...(overrides.fetch ? { fetch: overrides.fetch } : {}),
        })
      : undefined);
  if (imageMaker && !imageMaker.sizes.includes(config.PICTURE_SIZE)) {
    throw new SettingsError("PICTURE_SIZE is not a size the image maker takes");
  }
  const pictureWork = new BackgroundWork(overrides.pictureWorkMode ?? "immediate");

  const outbox = new Outbox({
    db,
    adapters,
    booking,
    vault,
    clock,
    ...(blobs ? { blobs } : {}),
    imageMaker,
    pictureKeepDays: config.PICTURE_KEEP_DAYS,
    pictureMakeTimeoutMs: config.PICTURE_MAKE_TIMEOUT_SECONDS * 1000,
    picturesAtOnce: config.PICTURES_AT_ONCE,
    background: (work) => pictureWork.start(work),
    contactCard: config.CONTACT_CARD === "on",
  });
  const approvals = new Approvals({
    db,
    clock,
    vault,
    baseUrl: config.PUBLIC_BASE_URL,
    ttlMinutes: config.APPROVAL_TTL_MINUTES,
  });
  const account = new Account({ db, clock, vault, outbox, baseUrl: config.PUBLIC_BASE_URL });
  const timerSettings = timerSettingsFrom(config);
  const runner = new Runner({
    db,
    model,
    models: { talk: config.MODEL_TALK, act: config.MODEL_ACT, outside: config.MODEL_OUTSIDE },
    efforts: {
      talk: config.MODEL_TALK_EFFORT,
      act: config.MODEL_ACT_EFFORT,
      outside: config.MODEL_OUTSIDE_EFFORT,
    },
    outbox,
    approvals,
    booking,
    places,
    products,
    timers: new TimerHandlers({ outbox, clock, more: watchHandlers({ outbox, clock, booking }) }),
    timerSettings,
    pictures,
    picturesShown: { max: config.PICTURES_SHOWN_MAX, hours: config.PICTURES_SHOWN_HOURS },
    // Only where there is a maker and somewhere to keep what it makes.
    pictureMaking:
      imageMaker && blobs
        ? {
            perRequestMax: config.PICTURES_PER_REQUEST_MAX,
            perDayMax: config.PICTURES_PER_DAY_MAX,
            perMonthMax: config.PICTURES_PER_MONTH_MAX,
            size: config.PICTURE_SIZE,
            quality: config.PICTURE_QUALITY,
            // A scope with no event behind it, as housekeeping's is: the run that asked
            // has ended by the time most of this work is done.
            start: (customerId, actionId) =>
              pictureWork.start(() => outbox.dispatch(customerScope(db, customerId), actionId)),
          }
        : undefined,
    clock,
    ...(overrides.nothingSaidLine === false ? { nothingSaidLine: false } : {}),
  });

  // The router is built after the queue, and housekeeping needs the router, hence the late binding.
  let router: Router | undefined;
  const timerSweep = new TimerSweep({
    db,
    clock,
    settings: timerSettings,
    booking,
    ingest: (event) => {
      if (!router) {
        throw new Error("the router is not built yet");
      }
      return router.ingest(event);
    },
  });
  // First the pictures whose rows say their time is up, for a customer who has not texted
  // since: the bytes, the texting provider's copies and the mark on the row. Then blobs by
  // age alone, as the fallback for a blob with no row: an incoming picture that no run
  // claimed within the hour, and a kept one a day past its time. A store that cannot be
  // swept now is tried again at the next pass.
  const sweepPictures = async () => {
    const ago = (ms: number) => new Date(clock.now().getTime() - ms);
    const swept = { expired: 0, incoming: 0, kept: 0 };
    if (!blobs) {
      return swept;
    }
    if (pictures) {
      swept.expired = await sweepExpiredPictures({ db, clock, keeper: pictures });
    }
    try {
      swept.incoming = await blobs.sweep("incoming", ago(3_600_000));
      swept.kept = await blobs.sweep("kept", ago((config.PICTURE_KEEP_DAYS + 1) * 86_400_000));
    } catch {
      console.warn("pictures: the blob store could not be swept in this pass");
    }
    return swept;
  };
  const housekeeping = async () => {
    const done = {
      // First, so that a text a timer wrote down in this pass is seen by the sweeps below.
      timers: await timerSweep.run(),
      pictures: await sweepPictures(),
      stuck: await outbox.sweepStuck(),
      released: await outbox.sweepApproved(),
      requeued: router ? await router.requeueStale() : 0,
    };
    // Old sign-ups, links and ended sessions are removed. Nothing waits on this.
    await account.sweep();
    // So is what was kept about numbers that were turned away a month ago.
    await router?.sweepTurnedAway();
    return done;
  };

  let queue: EventQueue;
  let inlineQueue: InlineQueue | undefined;
  let inngestHandler: Handler | undefined;

  if (config.QUEUE === "inngest") {
    const workflows = createWorkflows(
      {
        processWaiting: (customerId) => runner.processWaiting(customerId),
        housekeeping,
      },
      {
        // Only production talks to Inngest's cloud, and there every request is signed.
        isDev: config.TIRWEN_ENV !== "production",
        eventKey: config.INNGEST_EVENT_KEY,
        signingKey: config.INNGEST_SIGNING_KEY,
      },
    );
    queue = workflows.queue;
    inngestHandler = workflows.handler;
  } else {
    inlineQueue = new InlineQueue(overrides.inlineQueueMode ?? "immediate");
    inlineQueue.setHandler((job) => runner.processWaiting(job.customerId));
    queue = inlineQueue;
  }

  router = new Router({
    db,
    queue,
    clock,
    vault,
    messaging: adapters.messaging,
    signUpRequired: config.SIGNUP_REQUIRED === "on",
  });

  const http = createHttpApp({
    router,
    approvals,
    // With a real texting provider there is no way to pose as a customer: a posed first
    // text would make Tirwen send a real text to a stranger's number.
    dev:
      config.TIRWEN_ENV !== "production" && fakes
        ? { messaging: linq ? undefined : fakes.messaging, voice: fakes.voice }
        : undefined,
    // Reading every customer's conversations is for the developer's own machine. The
    // server listens on localhost in development and nowhere else is this registered.
    devViewer: config.TIRWEN_ENV === "development" ? { db } : undefined,
    linq: linq ? { webhookSecret: linq.webhookSecret, ourNumber: linq.fromNumber } : undefined,
    account: {
      account,
      baseUrl: config.PUBLIC_BASE_URL,
      // The number she texts is shown only when a real line is connected.
      lineNumber: linq?.fromNumber,
      clientAddressHeader: config.CLIENT_ADDRESS_HEADER,
    },
    onDeliveryFailed: (providerRef) => outbox.markUndelivered("linq", providerRef),
    pictures: pictureIntake,
    now: () => clock.now(),
    inngestHandler,
  });

  return {
    config,
    db,
    http,
    router,
    runner,
    outbox,
    approvals,
    account,
    vault,
    directory,
    fakeBooking,
    fakePlaces,
    fakeCatalogue,
    inlineQueue,
    fakes,
    pictures,
    blobs,
    pictureIntake,
    fakeImageMaker,
    pictureWork,
    housekeeping,
    timerSweep,
    migrate: () => database.migrate(),
    close: () => database.close(),
  };
}
