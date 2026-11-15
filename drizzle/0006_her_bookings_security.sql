-- Grants, row security and value checks for her bookings. Hand-written, in the style of
-- 0001_row_security.sql and 0003_booking_security.sql: drizzle-kit does not manage these.
--
-- own_entries holds a customer's data and follows the same rule as every other such table.

-- A cancellation is recorded as an action of its own kind, so the list of kinds grows by one.
ALTER TABLE actions DROP CONSTRAINT actions_kind_check;
--> statement-breakpoint
ALTER TABLE actions ADD CONSTRAINT actions_kind_check
  CHECK (kind IN ('message.send', 'call.place', 'payment.make', 'booking.make', 'booking.cancel'));
--> statement-breakpoint
-- An appointment can end as cancelled, or with a cancellation nobody could confirm.
ALTER TABLE appointments DROP CONSTRAINT appointments_status_check;
--> statement-breakpoint
ALTER TABLE appointments ADD CONSTRAINT appointments_status_check
  CHECK (status IN ('requested', 'booked', 'failed', 'unknown', 'cancelled', 'cancel_unknown'));
--> statement-breakpoint
ALTER TABLE own_entries ADD CONSTRAINT own_entries_status_check
  CHECK (status IN ('pending', 'confirmed', 'replaced', 'removed'));
--> statement-breakpoint
-- "Read back" is two columns that are set together or not at all.
ALTER TABLE own_entries ADD CONSTRAINT own_entries_read_back_together_check
  CHECK ((confirmed_at IS NULL) = (read_back_seq IS NULL));
--> statement-breakpoint
-- Linked rows must belong to the same customer. The plain foreign keys in
-- 0005_her_bookings_tables.sql would accept another customer's call or entry, because a
-- foreign-key check does not go through row security. These pair each link with the
-- customer id.
CREATE UNIQUE INDEX own_entries_customer_and_id ON own_entries (customer_id, id);
--> statement-breakpoint
CREATE UNIQUE INDEX calls_customer_and_id ON calls (customer_id, id);
--> statement-breakpoint
ALTER TABLE own_entries ADD CONSTRAINT own_entries_call_id_same_customer
  FOREIGN KEY (customer_id, call_id) REFERENCES calls (customer_id, id);
--> statement-breakpoint
ALTER TABLE own_entries ADD CONSTRAINT own_entries_replaces_id_same_customer
  FOREIGN KEY (customer_id, replaces_id) REFERENCES own_entries (customer_id, id);
--> statement-breakpoint
-- What an entry says is fixed once written, because it is what was read back to her. A run
-- may only record that it was read back, and that it was later replaced or removed.
--> statement-breakpoint
GRANT SELECT, INSERT ON own_entries TO metis_app;
--> statement-breakpoint
GRANT UPDATE (status, read_back_seq, confirmed_at, ended_at) ON own_entries TO metis_app;
--> statement-breakpoint
ALTER TABLE own_entries ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON own_entries FOR ALL TO metis_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
