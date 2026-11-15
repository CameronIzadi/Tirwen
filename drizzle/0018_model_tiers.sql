-- A run started by her text can move from the first model to the acting model part-way
-- (src/agent/runner.ts). Hand-written, in the style of 0009_run_trace_security.sql:
-- drizzle-kit does not manage these.
--
-- The trace gets a kind for the first model's answer that was set aside, so that a reader
-- of 'model' steps never takes its tool calls for ones that were carried out.
ALTER TABLE run_steps DROP CONSTRAINT run_steps_kind_check;
--> statement-breakpoint
ALTER TABLE run_steps ADD CONSTRAINT run_steps_kind_check
  CHECK (kind IN ('context', 'model', 'model_set_aside', 'tool_result'));
--> statement-breakpoint
-- runs.model is written when the run starts and must be able to change once, to the
-- model the run ended on. The run role could not update it before.
GRANT UPDATE (model) ON runs TO metis_app;
