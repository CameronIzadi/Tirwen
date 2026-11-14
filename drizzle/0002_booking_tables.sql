CREATE TABLE "appointments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"customer_id" uuid NOT NULL,
	"action_id" uuid NOT NULL,
	"offer_id" uuid NOT NULL,
	"connected_business_id" uuid NOT NULL,
	"business_name" text NOT NULL,
	"service_id" text NOT NULL,
	"service_name" text NOT NULL,
	"staff_id" text NOT NULL,
	"staff_name" text NOT NULL,
	"starts_at" timestamp with time zone NOT NULL,
	"ends_at" timestamp with time zone NOT NULL,
	"timezone" text NOT NULL,
	"price_cents" integer,
	"cancellation_fee_cents" integer DEFAULT 0 NOT NULL,
	"status" text DEFAULT 'requested' NOT NULL,
	"provider_ref" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "connected_businesses" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"platform" text NOT NULL,
	"external_ref" text NOT NULL,
	"name" text NOT NULL,
	"also_called" text,
	"kind" text DEFAULT 'salon' NOT NULL,
	"timezone" text DEFAULT 'America/New_York' NOT NULL,
	"sealed_credentials" text,
	"disconnected_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "offers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"customer_id" uuid NOT NULL,
	"connected_business_id" uuid NOT NULL,
	"text_action_id" uuid NOT NULL,
	"option_number" integer NOT NULL,
	"business_name" text NOT NULL,
	"business_also_called" text,
	"service_id" text NOT NULL,
	"service_name" text NOT NULL,
	"staff_id" text NOT NULL,
	"staff_name" text NOT NULL,
	"starts_at" timestamp with time zone NOT NULL,
	"ends_at" timestamp with time zone NOT NULL,
	"timezone" text NOT NULL,
	"price_cents" integer,
	"deposit_cents" integer DEFAULT 0 NOT NULL,
	"cancellation_fee_cents" integer DEFAULT 0 NOT NULL,
	"line" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"shown_at" timestamp with time zone,
	"shown_seq" bigint,
	"retired_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "appointments" ADD CONSTRAINT "appointments_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "appointments" ADD CONSTRAINT "appointments_action_id_actions_id_fk" FOREIGN KEY ("action_id") REFERENCES "public"."actions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "appointments" ADD CONSTRAINT "appointments_offer_id_offers_id_fk" FOREIGN KEY ("offer_id") REFERENCES "public"."offers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "appointments" ADD CONSTRAINT "appointments_connected_business_id_connected_businesses_id_fk" FOREIGN KEY ("connected_business_id") REFERENCES "public"."connected_businesses"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "offers" ADD CONSTRAINT "offers_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "offers" ADD CONSTRAINT "offers_connected_business_id_connected_businesses_id_fk" FOREIGN KEY ("connected_business_id") REFERENCES "public"."connected_businesses"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "offers" ADD CONSTRAINT "offers_text_action_id_actions_id_fk" FOREIGN KEY ("text_action_id") REFERENCES "public"."actions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "appointments_action" ON "appointments" USING btree ("action_id");--> statement-breakpoint
CREATE INDEX "appointments_customer_starts" ON "appointments" USING btree ("customer_id","starts_at");--> statement-breakpoint
CREATE UNIQUE INDEX "connected_businesses_platform_ref" ON "connected_businesses" USING btree ("platform","external_ref");--> statement-breakpoint
CREATE UNIQUE INDEX "offers_text_option" ON "offers" USING btree ("text_action_id","option_number");--> statement-breakpoint
CREATE INDEX "offers_customer_retired" ON "offers" USING btree ("customer_id","retired_at");