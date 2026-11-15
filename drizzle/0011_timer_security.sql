-- Grants, row security and value checks for timers and watches. Hand-written, in the style
-- of 0001_row_security.sql and 0003_booking_security.sql: drizzle-kit does not manage these.
--
-- A timer is something to tell one customer at or after a time. Only the owner role, in
-- the housekeeping pass, writes one. A run may read its own customer's timers and note how
-- one ended, and nothing else: no run can make itself a reason to text her.
--
-- A watch is made by a run her own message started, and that run may end it. What a poll
-- found (the snapshot, the poll counter, when to poll next) is written by the owner role.

ALTER TABLE timers ADD CONSTRAINT timers_kind_check
  CHECK (kind IN ('appointment_reminder', 'upkeep_due', 'watch_found', 'watch_ended'));
--> statement-breakpoint
ALTER TABLE watches ADD CONSTRAINT watches_end_reason_check
  CHECK (end_reason IS NULL OR end_reason IN ('expired', 'stopped', 'booked', 'disconnected'));
--> statement-breakpoint
-- "Ended" is two columns that are set together or not at all.
ALTER TABLE watches ADD CONSTRAINT watches_ended_together_check
  CHECK ((ended_at IS NULL) = (end_reason IS NULL));
--> statement-breakpoint
ALTER TABLE watches ADD CONSTRAINT watches_window_check
  CHECK (window_to > window_from);
--> statement-breakpoint
-- A watch that has ended stays ended. A run may write ended_at and end_reason, so a grant
-- cannot guard them: a grant says which columns may change, not in which direction. This
-- trigger does, for every role.
CREATE FUNCTION watches_lifecycle() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF OLD.ended_at IS NOT NULL
     AND (NEW.ended_at IS DISTINCT FROM OLD.ended_at OR NEW.end_reason IS DISTINCT FROM OLD.end_reason) THEN
    RAISE EXCEPTION 'a watch that has ended stays ended, at the time and for the reason it ended';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER watches_lifecycle BEFORE UPDATE ON watches
  FOR EACH ROW EXECUTE FUNCTION watches_lifecycle();
--> statement-breakpoint
-- Linked rows must belong to the same customer. The plain foreign keys in
-- 0010_timer_tables.sql would accept another customer's row id, because a foreign-key
-- check does not go through row security. These pair every link with the customer id.
-- The link from a watch to connected_businesses is left plain: that table is shared.
CREATE UNIQUE INDEX appointments_customer_and_id ON appointments (customer_id, id);
--> statement-breakpoint
CREATE UNIQUE INDEX upkeep_items_customer_and_id ON upkeep_items (customer_id, id);
--> statement-breakpoint
CREATE UNIQUE INDEX watches_customer_and_id ON watches (customer_id, id);
--> statement-breakpoint
ALTER TABLE timers ADD CONSTRAINT timers_appointment_id_same_customer
  FOREIGN KEY (customer_id, appointment_id) REFERENCES appointments (customer_id, id);
--> statement-breakpoint
-- A deleted item empties the link and leaves the timer: the count of what she was sent in
-- a day is made from these rows. Only the item's column is emptied, never the customer's.
ALTER TABLE timers ADD CONSTRAINT timers_upkeep_item_id_same_customer
  FOREIGN KEY (customer_id, upkeep_item_id) REFERENCES upkeep_items (customer_id, id)
  ON DELETE SET NULL (upkeep_item_id);
--> statement-breakpoint
ALTER TABLE timers ADD CONSTRAINT timers_watch_id_same_customer
  FOREIGN KEY (customer_id, watch_id) REFERENCES watches (customer_id, id);
--> statement-breakpoint
ALTER TABLE watches ADD CONSTRAINT watches_created_by_event_id_same_customer
  FOREIGN KEY (customer_id, created_by_event_id) REFERENCES events (customer_id, id);
--> statement-breakpoint
-- A run makes a watch and may end it. Everything else about a watch is fixed once written,
-- or is the owner role's to write.
--> statement-breakpoint
GRANT SELECT, INSERT ON watches TO metis_app;
--> statement-breakpoint
GRANT UPDATE (ended_at, end_reason) ON watches TO metis_app;
--> statement-breakpoint
ALTER TABLE watches ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON watches FOR ALL TO metis_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
--> statement-breakpoint
-- A run cannot make a timer, move one or raise one. It may only note how one ended.
--> statement-breakpoint
GRANT SELECT ON timers TO metis_app;
--> statement-breakpoint
GRANT UPDATE (outcome, handled_at) ON timers TO metis_app;
--> statement-breakpoint
ALTER TABLE timers ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON timers FOR ALL TO metis_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
