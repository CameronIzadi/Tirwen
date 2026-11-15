CREATE TABLE "turned_away" (
	"phone" text PRIMARY KEY NOT NULL,
	"last_answered_at" timestamp with time zone NOT NULL,
	"answer_key" text NOT NULL,
	"answer_status" text NOT NULL,
	"texts" integer DEFAULT 1 NOT NULL,
	"last_text_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "conversations" ADD COLUMN "provider_chat_id" text;--> statement-breakpoint
CREATE INDEX "turned_away_last_answered" ON "turned_away" USING btree ("last_answered_at");