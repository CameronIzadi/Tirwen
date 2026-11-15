-- Rights for the texting side of the website. Hand-written, in the style of
-- 0001_row_security.sql: drizzle-kit does not manage these.

-- Sharing the line's contact card into her chat is an action of its own kind.
ALTER TABLE actions DROP CONSTRAINT actions_kind_check;
--> statement-breakpoint
ALTER TABLE actions ADD CONSTRAINT actions_kind_check
  CHECK (kind IN ('message.send', 'call.place', 'payment.make', 'booking.make', 'booking.cancel', 'signin.link', 'contact.share'));
--> statement-breakpoint
-- The provider's id for her chat is written by the step that stores her text, which works
-- as the run role. No other column of a conversation may be changed by a run.
GRANT UPDATE (provider_chat_id) ON conversations TO metis_app;
--> statement-breakpoint
-- The id goes into the path of a request to the provider, so only a UUID is ever stored.
ALTER TABLE conversations ADD CONSTRAINT conversations_provider_chat_id_check
  CHECK (provider_chat_id IS NULL OR provider_chat_id ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$');
--> statement-breakpoint
-- turned_away is nobody's: a number that texted without signing up, when it was last
-- answered and a count. It has no customer id, so there is nothing for a policy to
-- compare. Row security with no policy at all means that even a mistaken grant would show
-- the run role no row. Only the router, as the owner role, touches it.
ALTER TABLE turned_away ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON turned_away FROM metis_app;
--> statement-breakpoint
ALTER TABLE turned_away ADD CONSTRAINT turned_away_status_check
  CHECK (answer_status IN ('sending', 'sent', 'failed', 'unknown'));
--> statement-breakpoint
ALTER TABLE turned_away ADD CONSTRAINT turned_away_phone_check
  CHECK (phone ~ '^\+[1-9][0-9]{6,14}$');
