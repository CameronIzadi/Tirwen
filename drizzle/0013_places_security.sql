-- Grants, row security and value checks for finding a place. Hand-written, in the style of
-- 0003_booking_security.sql: drizzle-kit does not manage these.
--
-- places holds a customer's data and follows the same rule as every other such table.

-- Values the code relies on. A call goes to the number stored here, so the column holds
-- one number in one form or nothing at all.
ALTER TABLE places ADD CONSTRAINT places_option_number_check
  CHECK (option_number > 0);
--> statement-breakpoint
ALTER TABLE places ADD CONSTRAINT places_phone_check
  CHECK (phone IS NULL OR phone ~ '^\+1[2-9][0-9]{9}$');
--> statement-breakpoint
ALTER TABLE places ADD CONSTRAINT places_shown_together_check
  CHECK ((shown_at IS NULL) = (shown_seq IS NULL));
--> statement-breakpoint
-- The directory's phone number is what makes a found place a connected business, so it is
-- held to one form as well.
ALTER TABLE connected_businesses ADD CONSTRAINT connected_businesses_phone_check
  CHECK (phone IS NULL OR phone ~ '^\+[1-9][0-9]{6,14}$');
--> statement-breakpoint
-- The life of a place on a list runs one way, as an offer's does (see offers_lifecycle in
-- 0003_booking_security.sql). It holds for every role, the table owner included, and it
-- runs with the caller's rights, so under the run role the lookup in messages sees only
-- that customer's rows.
CREATE FUNCTION places_lifecycle() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  -- A place starts its life not shown and not retired. Only the updates below say otherwise.
  IF TG_OP = 'INSERT' THEN
    IF NEW.shown_at IS NOT NULL OR NEW.shown_seq IS NOT NULL OR NEW.retired_at IS NOT NULL THEN
      RAISE EXCEPTION 'a place is written down before it is shown, and not retired';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.retired_at IS NOT NULL AND NEW.retired_at IS DISTINCT FROM OLD.retired_at THEN
    RAISE EXCEPTION 'a place that was retired stays retired, at the time it was retired';
  END IF;
  IF OLD.shown_seq IS NOT NULL
     AND (NEW.shown_seq IS DISTINCT FROM OLD.shown_seq OR NEW.shown_at IS DISTINCT FROM OLD.shown_at) THEN
    RAISE EXCEPTION 'a place is recorded as shown once, and that record is not rewritten';
  END IF;
  IF OLD.shown_seq IS NOT NULL AND NEW.expires_at > OLD.expires_at THEN
    RAISE EXCEPTION 'a place that was shown can only run out sooner, never later';
  END IF;
  IF OLD.shown_seq IS NULL AND NEW.shown_seq IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM messages
    WHERE seq = NEW.shown_seq AND customer_id = NEW.customer_id AND direction = 'out'
  ) THEN
    RAISE EXCEPTION 'a place can be marked as shown only against a text of hers that was stored as sent';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER places_lifecycle BEFORE INSERT OR UPDATE ON places
  FOR EACH ROW EXECUTE FUNCTION places_lifecycle();
--> statement-breakpoint
-- Linked rows must belong to the same customer. The plain foreign key in 0012_places.sql
-- would accept another customer's action, because a foreign-key check does not go through
-- row security. The link to connected_businesses is left plain: that table is shared.
CREATE UNIQUE INDEX places_customer_and_id ON places (customer_id, id);
--> statement-breakpoint
ALTER TABLE places ADD CONSTRAINT places_text_action_id_same_customer
  FOREIGN KEY (customer_id, text_action_id) REFERENCES actions (customer_id, id);
--> statement-breakpoint
-- What a place says is fixed once written, because it is what she was shown and the
-- number a call will go to. A run may only record that it was shown, set when it runs
-- out, or retire it, and the trigger above lets each of those go one way only.
--> statement-breakpoint
GRANT SELECT, INSERT ON places TO metis_app;
--> statement-breakpoint
GRANT UPDATE (shown_at, shown_seq, expires_at, retired_at) ON places TO metis_app;
--> statement-breakpoint
ALTER TABLE places ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON places FOR ALL TO metis_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
