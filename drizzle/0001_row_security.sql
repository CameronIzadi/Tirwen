-- Row security, grants and value checks. Hand-written: drizzle-kit does not manage these.
--
-- Every run works as the role metis_app with app.customer_id set for one transaction.
-- Under that role a query can see and change only that customer's rows, even if the code
-- forgets a WHERE clause. With the role set and no customer id, a query sees nothing.
--
-- The role's rights are also narrow. It may update only the columns named below, so a run
-- cannot move a row to another customer, rewrite an action after it is recorded, or raise
-- how far an event is trusted.
--
-- The connection's own role (the table owner) is used only by the event router, the
-- approval-link lookup, the sweeps, the runner's claim of an event, and migrations.
--
-- Limit of this design: the run role is entered with SET ROLE on the owner's connection,
-- and RESET ROLE would leave it. Metis never runs SQL written by the model, so this guards
-- against coding mistakes, not against injected SQL. A hosted deployment should give runs
-- their own login that cannot become the owner.

DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'metis_app') THEN
    CREATE ROLE metis_app NOLOGIN;
  END IF;
END
$$;
--> statement-breakpoint
GRANT metis_app TO CURRENT_USER;
--> statement-breakpoint
GRANT USAGE ON SCHEMA public TO metis_app;
--> statement-breakpoint
CREATE FUNCTION app_customer_id() RETURNS uuid
  LANGUAGE sql STABLE
  AS $$ SELECT nullif(current_setting('app.customer_id', true), '')::uuid $$;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app_customer_id() TO metis_app;
--> statement-breakpoint
ALTER TABLE actions ADD CONSTRAINT actions_kind_check
  CHECK (kind IN ('message.send', 'call.place', 'payment.make'));
--> statement-breakpoint
ALTER TABLE actions ADD CONSTRAINT actions_status_check
  CHECK (status IN ('awaiting_approval', 'approved', 'sending', 'sent', 'unknown', 'failed', 'cancelled'));
--> statement-breakpoint
ALTER TABLE events ADD CONSTRAINT events_status_check
  CHECK (status IN ('received', 'processing', 'done', 'failed', 'dropped'));
--> statement-breakpoint
ALTER TABLE events ADD CONSTRAINT events_trust_check
  CHECK (trust IN ('customer', 'third_party', 'system'));
--> statement-breakpoint
ALTER TABLE tasks ADD CONSTRAINT tasks_source_check
  CHECK (source IN ('customer', 'third_party', 'system'));
--> statement-breakpoint
ALTER TABLE observations ADD CONSTRAINT observations_source_check
  CHECK (source IN ('customer', 'third_party', 'system'));
--> statement-breakpoint
ALTER TABLE calls ADD CONSTRAINT calls_status_check
  CHECK (status IN ('queued', 'in_progress', 'ended', 'failed'));
--> statement-breakpoint
-- Linked rows must belong to the same customer. The plain foreign keys in 0000_tables.sql
-- would accept another customer's row id, because a foreign-key check does not go through
-- row security. These pair every link with the customer id.
CREATE UNIQUE INDEX businesses_customer_and_id ON businesses (customer_id, id);
--> statement-breakpoint
CREATE UNIQUE INDEX runs_customer_and_id ON runs (customer_id, id);
--> statement-breakpoint
CREATE UNIQUE INDEX actions_customer_and_id ON actions (customer_id, id);
--> statement-breakpoint
CREATE UNIQUE INDEX conversations_customer_and_id ON conversations (customer_id, id);
--> statement-breakpoint
CREATE UNIQUE INDEX events_customer_and_id ON events (customer_id, id);
--> statement-breakpoint
ALTER TABLE upkeep_items ADD CONSTRAINT upkeep_items_business_id_same_customer
  FOREIGN KEY (customer_id, business_id) REFERENCES businesses (customer_id, id);
--> statement-breakpoint
ALTER TABLE agreements ADD CONSTRAINT agreements_business_id_same_customer
  FOREIGN KEY (customer_id, business_id) REFERENCES businesses (customer_id, id);
--> statement-breakpoint
ALTER TABLE actions ADD CONSTRAINT actions_business_id_same_customer
  FOREIGN KEY (customer_id, business_id) REFERENCES businesses (customer_id, id);
--> statement-breakpoint
ALTER TABLE actions ADD CONSTRAINT actions_run_id_same_customer
  FOREIGN KEY (customer_id, run_id) REFERENCES runs (customer_id, id);
--> statement-breakpoint
ALTER TABLE calls ADD CONSTRAINT calls_business_id_same_customer
  FOREIGN KEY (customer_id, business_id) REFERENCES businesses (customer_id, id);
--> statement-breakpoint
ALTER TABLE calls ADD CONSTRAINT calls_action_id_same_customer
  FOREIGN KEY (customer_id, action_id) REFERENCES actions (customer_id, id);
--> statement-breakpoint
ALTER TABLE approvals ADD CONSTRAINT approvals_action_id_same_customer
  FOREIGN KEY (customer_id, action_id) REFERENCES actions (customer_id, id);
--> statement-breakpoint
ALTER TABLE messages ADD CONSTRAINT messages_conversation_id_same_customer
  FOREIGN KEY (customer_id, conversation_id) REFERENCES conversations (customer_id, id);
--> statement-breakpoint
ALTER TABLE runs ADD CONSTRAINT runs_event_id_same_customer
  FOREIGN KEY (customer_id, event_id) REFERENCES events (customer_id, id);
--> statement-breakpoint
GRANT SELECT ON customers TO metis_app;
--> statement-breakpoint
ALTER TABLE customers ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON customers FOR ALL TO metis_app
  USING (id = app_customer_id()) WITH CHECK (id = app_customer_id());
--> statement-breakpoint
GRANT SELECT ON customer_identities TO metis_app;
--> statement-breakpoint
ALTER TABLE customer_identities ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON customer_identities FOR ALL TO metis_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
--> statement-breakpoint
GRANT SELECT, INSERT ON customer_cards TO metis_app;
--> statement-breakpoint
GRANT UPDATE (data, updated_at) ON customer_cards TO metis_app;
--> statement-breakpoint
ALTER TABLE customer_cards ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON customer_cards FOR ALL TO metis_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON sensitive_details TO metis_app;
--> statement-breakpoint
GRANT UPDATE (ciphertext) ON sensitive_details TO metis_app;
--> statement-breakpoint
ALTER TABLE sensitive_details ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON sensitive_details FOR ALL TO metis_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
--> statement-breakpoint
GRANT SELECT, INSERT ON businesses TO metis_app;
--> statement-breakpoint
GRANT UPDATE (name, kind, phone, notes, named_by_customer_at, health_sharing_approved_at) ON businesses TO metis_app;
--> statement-breakpoint
ALTER TABLE businesses ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON businesses FOR ALL TO metis_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON upkeep_items TO metis_app;
--> statement-breakpoint
GRANT UPDATE (business_id, label, cadence_days, last_done_at, next_due_at) ON upkeep_items TO metis_app;
--> statement-breakpoint
ALTER TABLE upkeep_items ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON upkeep_items FOR ALL TO metis_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
--> statement-breakpoint
GRANT SELECT, INSERT ON conversations TO metis_app;
--> statement-breakpoint
ALTER TABLE conversations ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON conversations FOR ALL TO metis_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
--> statement-breakpoint
-- Messages are kept as stored, so the run role may add them but never change or delete them.
GRANT SELECT, INSERT ON messages TO metis_app;
--> statement-breakpoint
ALTER TABLE messages ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON messages FOR ALL TO metis_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
--> statement-breakpoint
-- A run may mark its event's progress and renew its hold on it. It can never change whose
-- event it is, what the event says, or how far it is trusted.
--> statement-breakpoint
GRANT SELECT ON events TO metis_app;
--> statement-breakpoint
GRANT UPDATE (status, error, processed_at, claimed_at) ON events TO metis_app;
--> statement-breakpoint
ALTER TABLE events ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON events FOR ALL TO metis_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
--> statement-breakpoint
GRANT SELECT, INSERT ON runs TO metis_app;
--> statement-breakpoint
GRANT UPDATE (steps, outcome, usage, finished_at) ON runs TO metis_app;
--> statement-breakpoint
ALTER TABLE runs ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON runs FOR ALL TO metis_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
--> statement-breakpoint
GRANT SELECT, INSERT ON observations TO metis_app;
--> statement-breakpoint
GRANT UPDATE (confirmed_at) ON observations TO metis_app;
--> statement-breakpoint
ALTER TABLE observations ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON observations FOR ALL TO metis_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
--> statement-breakpoint
-- Standing permission is read by runs and never written by them.
GRANT SELECT ON agreements TO metis_app;
--> statement-breakpoint
ALTER TABLE agreements ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON agreements FOR ALL TO metis_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
--> statement-breakpoint
GRANT SELECT, INSERT ON tasks TO metis_app;
--> statement-breakpoint
GRANT UPDATE (status, due_at) ON tasks TO metis_app;
--> statement-breakpoint
ALTER TABLE tasks ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON tasks FOR ALL TO metis_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
--> statement-breakpoint
-- An action's kind, key, business and payload are fixed once written. Only its progress can change.
--> statement-breakpoint
GRANT SELECT, INSERT ON actions TO metis_app;
--> statement-breakpoint
GRANT UPDATE (status, error, provider_ref, sent_at, updated_at) ON actions TO metis_app;
--> statement-breakpoint
ALTER TABLE actions ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON actions FOR ALL TO metis_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
--> statement-breakpoint
-- A link can be used or ended. What it approves cannot be rewritten.
--> statement-breakpoint
GRANT SELECT, INSERT ON approvals TO metis_app;
--> statement-breakpoint
GRANT UPDATE (used_at, expires_at) ON approvals TO metis_app;
--> statement-breakpoint
ALTER TABLE approvals ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON approvals FOR ALL TO metis_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
--> statement-breakpoint
GRANT SELECT, INSERT ON calls TO metis_app;
--> statement-breakpoint
GRANT UPDATE (provider_call_id, status, outcome, ended_at) ON calls TO metis_app;
--> statement-breakpoint
ALTER TABLE calls ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON calls FOR ALL TO metis_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
