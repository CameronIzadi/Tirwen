-- Grants, row security and value checks for the trace of a run, and for her switch.
-- Hand-written, in the style of 0001_row_security.sql: drizzle-kit does not manage these.
--
-- run_steps holds what the model was given, what it answered and what code handed back,
-- one row per step. It is a customer's data and follows the rule of every such table. A
-- run may add steps and read them. It gets no right to change or delete one: a trace that
-- could be rewritten afterwards would show nothing.
ALTER TABLE run_steps ADD CONSTRAINT run_steps_kind_check
  CHECK (kind IN ('context', 'model', 'tool_result'));
--> statement-breakpoint
ALTER TABLE run_steps ADD CONSTRAINT run_steps_step_check
  CHECK (step > 0);
--> statement-breakpoint
-- A step must belong to a run of the same customer. The plain foreign key in
-- 0008_run_trace.sql would accept another customer's run id, because a foreign-key check
-- does not go through row security.
ALTER TABLE run_steps ADD CONSTRAINT run_steps_run_id_same_customer
  FOREIGN KEY (customer_id, run_id) REFERENCES runs (customer_id, id);
--> statement-breakpoint
GRANT SELECT, INSERT ON run_steps TO metis_app;
--> statement-breakpoint
ALTER TABLE run_steps ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON run_steps FOR ALL TO metis_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
--> statement-breakpoint
-- Her switch for the use of her conversations to improve Metis is customers.improvement_off_at
-- (0008_run_trace.sql). A run may read it and gets no right to write it: the run role's
-- only grant on customers is SELECT (0001_row_security.sql). Only the owner role changes
-- it, from a settings page she signs in to, so nothing said in a conversation can.
-- This statement changes nothing that is in force. It is here so that the rule is stated
-- where the column's rights are decided.
REVOKE UPDATE (improvement_off_at) ON customers FROM metis_app;
