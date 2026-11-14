-- Grants, row security and value checks for direct booking. Hand-written, in the style of
-- 0001_row_security.sql: drizzle-kit does not manage these.
--
-- offers and appointments hold a customer's data and follow the same rule as every other
-- such table. connected_businesses is different: it is the directory of businesses that
-- approved Metis, the same for every customer, so it has no customer_id. A run may read it
-- and may never write it.

-- A direct booking is recorded as an action like a call is, so the list of kinds grows by one.
ALTER TABLE actions DROP CONSTRAINT actions_kind_check;
--> statement-breakpoint
ALTER TABLE actions ADD CONSTRAINT actions_kind_check
  CHECK (kind IN ('message.send', 'call.place', 'payment.make', 'booking.make'));
--> statement-breakpoint
-- Values the code relies on. A negative fee or deposit would read as "nothing to approve".
ALTER TABLE appointments ADD CONSTRAINT appointments_status_check
  CHECK (status IN ('requested', 'booked', 'failed', 'unknown'));
--> statement-breakpoint
ALTER TABLE appointments ADD CONSTRAINT appointments_cancellation_fee_cents_check
  CHECK (cancellation_fee_cents >= 0);
--> statement-breakpoint
ALTER TABLE offers ADD CONSTRAINT offers_option_number_check
  CHECK (option_number > 0);
--> statement-breakpoint
ALTER TABLE offers ADD CONSTRAINT offers_deposit_cents_check
  CHECK (deposit_cents >= 0);
--> statement-breakpoint
ALTER TABLE offers ADD CONSTRAINT offers_cancellation_fee_cents_check
  CHECK (cancellation_fee_cents >= 0);
--> statement-breakpoint
ALTER TABLE offers ADD CONSTRAINT offers_price_cents_check
  CHECK (price_cents IS NULL OR price_cents >= 0);
--> statement-breakpoint
ALTER TABLE appointments ADD CONSTRAINT appointments_price_cents_check
  CHECK (price_cents IS NULL OR price_cents >= 0);
--> statement-breakpoint
ALTER TABLE offers ADD CONSTRAINT offers_ends_after_start_check
  CHECK (ends_at > starts_at);
--> statement-breakpoint
ALTER TABLE appointments ADD CONSTRAINT appointments_ends_after_start_check
  CHECK (ends_at > starts_at);
--> statement-breakpoint
-- An offer cannot outlive the time it offers, and "shown" is two columns that are set
-- together or not at all.
ALTER TABLE offers ADD CONSTRAINT offers_expires_by_start_check
  CHECK (expires_at <= starts_at);
--> statement-breakpoint
ALTER TABLE offers ADD CONSTRAINT offers_shown_together_check
  CHECK ((shown_at IS NULL) = (shown_seq IS NULL));
--> statement-breakpoint
-- She cannot hold two confirmed bookings for the same person at the same time at one business.
CREATE UNIQUE INDEX appointments_one_booking_per_slot
  ON appointments (customer_id, connected_business_id, staff_id, starts_at)
  WHERE status = 'booked';
--> statement-breakpoint
-- The life of an offer runs one way. A run must be able to write shown_at, shown_seq,
-- expires_at and retired_at, so a grant cannot guard them: a grant says which columns may
-- change, not in which direction. This trigger does. It holds for every role, the table
-- owner included, and it runs with the caller's rights, so under the run role the lookup
-- in messages sees only that customer's rows.
CREATE FUNCTION offers_lifecycle() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF OLD.retired_at IS NOT NULL AND NEW.retired_at IS DISTINCT FROM OLD.retired_at THEN
    RAISE EXCEPTION 'an offer that was retired stays retired, at the time it was retired';
  END IF;
  IF OLD.shown_seq IS NOT NULL
     AND (NEW.shown_seq IS DISTINCT FROM OLD.shown_seq OR NEW.shown_at IS DISTINCT FROM OLD.shown_at) THEN
    RAISE EXCEPTION 'an offer is recorded as shown once, and that record is not rewritten';
  END IF;
  IF OLD.shown_seq IS NOT NULL AND NEW.expires_at > OLD.expires_at THEN
    RAISE EXCEPTION 'an offer that was shown can only run out sooner, never later';
  END IF;
  IF OLD.shown_seq IS NULL AND NEW.shown_seq IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM messages
    WHERE seq = NEW.shown_seq AND customer_id = NEW.customer_id AND direction = 'out'
  ) THEN
    RAISE EXCEPTION 'an offer can be marked as shown only against a text of hers that was stored as sent';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER offers_lifecycle BEFORE UPDATE ON offers
  FOR EACH ROW EXECUTE FUNCTION offers_lifecycle();
--> statement-breakpoint
-- Linked rows must belong to the same customer. The plain foreign keys in
-- 0002_booking_tables.sql would accept another customer's action or offer, because a
-- foreign-key check does not go through row security. These pair each link with the
-- customer id. The link to connected_businesses is left plain: that table is shared.
CREATE UNIQUE INDEX offers_customer_and_id ON offers (customer_id, id);
--> statement-breakpoint
ALTER TABLE offers ADD CONSTRAINT offers_text_action_id_same_customer
  FOREIGN KEY (customer_id, text_action_id) REFERENCES actions (customer_id, id);
--> statement-breakpoint
ALTER TABLE appointments ADD CONSTRAINT appointments_action_id_same_customer
  FOREIGN KEY (customer_id, action_id) REFERENCES actions (customer_id, id);
--> statement-breakpoint
ALTER TABLE appointments ADD CONSTRAINT appointments_offer_id_same_customer
  FOREIGN KEY (customer_id, offer_id) REFERENCES offers (customer_id, id);
--> statement-breakpoint
-- What an offer says is fixed once written, because it is what she was shown. A run may
-- only record that it was shown, set when it runs out, or retire it, and the trigger
-- offers_lifecycle above lets each of those go one way only.
--> statement-breakpoint
GRANT SELECT, INSERT ON offers TO metis_app;
--> statement-breakpoint
GRANT UPDATE (shown_at, shown_seq, expires_at, retired_at) ON offers TO metis_app;
--> statement-breakpoint
ALTER TABLE offers ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON offers FOR ALL TO metis_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
--> statement-breakpoint
-- An appointment is a copy of the offer it was booked from. Only its progress can change.
--> statement-breakpoint
GRANT SELECT, INSERT ON appointments TO metis_app;
--> statement-breakpoint
GRANT UPDATE (status, provider_ref) ON appointments TO metis_app;
--> statement-breakpoint
ALTER TABLE appointments ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON appointments FOR ALL TO metis_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
--> statement-breakpoint
-- The directory is read by every run and written only by the table owner. With row
-- security on and a policy for reading alone, a write by the run role is refused twice
-- over: it has no right to write, and no policy would let a row through.
--> statement-breakpoint
GRANT SELECT ON connected_businesses TO metis_app;
--> statement-breakpoint
ALTER TABLE connected_businesses ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY shared_read ON connected_businesses FOR SELECT TO metis_app
  USING (true);
