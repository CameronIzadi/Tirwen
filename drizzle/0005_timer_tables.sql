CREATE TABLE "timers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"customer_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"due_at" timestamp with time zone NOT NULL,
	"dedupe_key" text NOT NULL,
	"appointment_id" uuid,
	"upkeep_item_id" uuid,
	"watch_id" uuid,
	"subject_at" timestamp with time zone,
	"data" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"raised_at" timestamp with time zone,
	"outcome" text,
	"handled_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "watches" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"customer_id" uuid NOT NULL,
	"connected_business_id" uuid NOT NULL,
	"business_name" text NOT NULL,
	"service_ids" jsonb NOT NULL,
	"window_from" timestamp with time zone NOT NULL,
	"window_to" timestamp with time zone NOT NULL,
	"created_by_event_id" uuid,
	"snapshot" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"poll_count" integer DEFAULT 0 NOT NULL,
	"next_poll_at" timestamp with time zone NOT NULL,
	"last_polled_at" timestamp with time zone,
	"last_found_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	"end_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "timers" ADD CONSTRAINT "timers_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "timers" ADD CONSTRAINT "timers_appointment_id_appointments_id_fk" FOREIGN KEY ("appointment_id") REFERENCES "public"."appointments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "timers" ADD CONSTRAINT "timers_upkeep_item_id_upkeep_items_id_fk" FOREIGN KEY ("upkeep_item_id") REFERENCES "public"."upkeep_items"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "timers" ADD CONSTRAINT "timers_watch_id_watches_id_fk" FOREIGN KEY ("watch_id") REFERENCES "public"."watches"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "watches" ADD CONSTRAINT "watches_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "watches" ADD CONSTRAINT "watches_connected_business_id_connected_businesses_id_fk" FOREIGN KEY ("connected_business_id") REFERENCES "public"."connected_businesses"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "watches" ADD CONSTRAINT "watches_created_by_event_id_events_id_fk" FOREIGN KEY ("created_by_event_id") REFERENCES "public"."events"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "timers_dedupe_key" ON "timers" USING btree ("dedupe_key");--> statement-breakpoint
CREATE INDEX "timers_due" ON "timers" USING btree ("raised_at","due_at");--> statement-breakpoint
CREATE INDEX "timers_customer_raised" ON "timers" USING btree ("customer_id","raised_at");--> statement-breakpoint
CREATE INDEX "timers_appointment" ON "timers" USING btree ("appointment_id");--> statement-breakpoint
CREATE INDEX "watches_customer_ended" ON "watches" USING btree ("customer_id","ended_at");--> statement-breakpoint
CREATE INDEX "watches_next_poll" ON "watches" USING btree ("next_poll_at");