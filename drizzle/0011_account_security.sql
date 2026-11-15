-- Rights for the tables behind the website and her account. Hand-written, in the style of
-- 0001_row_security.sql: drizzle-kit does not manage these.
--
-- None of the three tables is for a run. Sign-ups, sign-in links and sessions are not
-- something a model needs, and a run that could read or write one could sign a browser in.
-- So the run role is granted nothing on any of them, and only the owner role, from the
-- website's own code, touches them. test/account-db.test.ts asks the database itself.

-- The text that carries a sign-in link is an action of its own kind.
ALTER TABLE actions DROP CONSTRAINT actions_kind_check;
--> statement-breakpoint
ALTER TABLE actions ADD CONSTRAINT actions_kind_check
  CHECK (kind IN ('message.send', 'call.place', 'payment.make', 'booking.make', 'booking.cancel', 'signin.link'));
--> statement-breakpoint
-- signin_links and web_sessions hold a customer id, so they follow the rule of every such
-- table: row security, and a policy that would hold the run role to its own customer's
-- rows. With no grant the policy is never reached. It is there so that a grant added by
-- mistake later would still not show one customer another's rows.
ALTER TABLE signin_links ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON signin_links FOR ALL TO metis_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
--> statement-breakpoint
REVOKE ALL ON signin_links FROM metis_app;
--> statement-breakpoint
ALTER TABLE web_sessions ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON web_sessions FOR ALL TO metis_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
--> statement-breakpoint
REVOKE ALL ON web_sessions FROM metis_app;
--> statement-breakpoint
-- signups is nobody's yet: a row is a name waiting for a first text. It has no customer
-- id, so there is nothing for a policy to compare. Row security with no policy at all
-- means that even a mistaken grant would show the run role no row.
ALTER TABLE signups ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON signups FROM metis_app;
