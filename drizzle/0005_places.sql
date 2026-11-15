CREATE TABLE "places" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"customer_id" uuid NOT NULL,
	"text_action_id" uuid NOT NULL,
	"option_number" integer NOT NULL,
	"provider" text NOT NULL,
	"provider_ref" text NOT NULL,
	"connected_business_id" uuid,
	"name" text NOT NULL,
	"address" text NOT NULL,
	"phone" text,
	"line" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"shown_at" timestamp with time zone,
	"shown_seq" bigint,
	"retired_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "connected_businesses" ADD COLUMN "phone" text;--> statement-breakpoint
ALTER TABLE "places" ADD CONSTRAINT "places_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "places" ADD CONSTRAINT "places_text_action_id_actions_id_fk" FOREIGN KEY ("text_action_id") REFERENCES "public"."actions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "places" ADD CONSTRAINT "places_connected_business_id_connected_businesses_id_fk" FOREIGN KEY ("connected_business_id") REFERENCES "public"."connected_businesses"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "places_text_option" ON "places" USING btree ("text_action_id","option_number");--> statement-breakpoint
CREATE INDEX "places_customer_retired" ON "places" USING btree ("customer_id","retired_at");