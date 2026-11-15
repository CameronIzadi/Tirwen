CREATE TABLE "own_entries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"customer_id" uuid NOT NULL,
	"title" text NOT NULL,
	"place" text,
	"starts_at" timestamp with time zone NOT NULL,
	"timezone" text NOT NULL,
	"call_id" uuid,
	"replaces_id" uuid,
	"status" text DEFAULT 'pending' NOT NULL,
	"read_back_seq" bigint,
	"confirmed_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "own_entries" ADD CONSTRAINT "own_entries_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "own_entries" ADD CONSTRAINT "own_entries_call_id_calls_id_fk" FOREIGN KEY ("call_id") REFERENCES "public"."calls"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "own_entries" ADD CONSTRAINT "own_entries_replaces_id_own_entries_id_fk" FOREIGN KEY ("replaces_id") REFERENCES "public"."own_entries"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "own_entries_customer_starts" ON "own_entries" USING btree ("customer_id","starts_at");