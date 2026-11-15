-- A text that a provider took and later reported as not delivered. The action record is
-- not rewritten: it went out once and stays "sent". This column is the later fact,
-- kept beside it. The run role gets no right to write it: its UPDATE grant on actions
-- names its columns (0001_row_security.sql), and this one is not among them. Only the
-- owner role, acting on a report the provider signed, sets it.
ALTER TABLE "actions" ADD COLUMN "undelivered_at" timestamp with time zone;