-- The order events were stored in, so that one customer's events can be handled oldest
-- first. The database gives the number, and nobody can write it: the column is GENERATED
-- ALWAYS, and the run role's UPDATE grant on events names its columns
-- (0001_row_security.sql), and this one is not among them. Its SELECT grant covers the
-- whole table, so a run can read it.
--
-- Rows that are already there are numbered in the order the database reads the table,
-- which is not promised to be the order they arrived in. That matters only for events
-- still unfinished at the moment this runs.
ALTER TABLE "events" ADD COLUMN "arrival" bigint NOT NULL GENERATED ALWAYS AS IDENTITY (sequence name "events_arrival_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1);--> statement-breakpoint
CREATE INDEX "events_customer_arrival" ON "events" USING btree ("customer_id","arrival");