-- The product was renamed from Metis to Tirwen on 2026-11-15, before anything was hosted.
-- This renames what the database holds under the old name: the run role, metis_app, which
-- becomes tirwen_app, and the word that marks a message as ours. Hand-written, in the style
-- of 0001_row_security.sql: drizzle-kit does not manage these.
--
-- Migrations 0000 to 0020 are history and keep the old name. Each still creates, grants
-- to and writes policies for metis_app, and this one then moves all of that to tirwen_app.
-- Every later migration names tirwen_app.
--
-- A grant and a policy hold a role's id, not its name, so a renamed role keeps every right
-- and every policy it had. What this does, by what the server holds when it runs:
--
--   only metis_app    The role is renamed. This is a fresh database on a fresh server, or
--                     a database from before the rename.
--   both roles        Another database on this server was migrated first, so the name
--                     tirwen_app is taken, and 0001 has just made a new metis_app for this
--                     database. A role cannot be renamed onto a taken name. So every right
--                     and every policy that metis_app has in this database is given to
--                     tirwen_app, metis_app loses them here, and it is dropped if no other
--                     database still uses it.
--   only tirwen_app   The role was already renamed. Nothing is changed.
--   neither           Migration 0001 has not run. This fails as a whole, in fixed words.
--
-- Renaming needs what creating the role needed: the user that created metis_app, or a
-- superuser, can.
--
-- What has run: PGlite, in every test, and one local PostgreSQL 18.6 server on the
-- developer's machine on 2026-11-15, where the whole test suite made its databases one
-- after another: the first took the plain rename and each later one took "both roles",
-- and the tests of rights passed in each. test/role-rename.test.ts sets up "both roles"
-- and "only tirwen_app" by hand on PGlite. "neither" has never run. No hosted server has
-- run this, and none where the migrating user is not a superuser.

DO $$
DECLARE
  old_there boolean := EXISTS (SELECT FROM pg_roles WHERE rolname = 'metis_app');
  new_there boolean := EXISTS (SELECT FROM pg_roles WHERE rolname = 'tirwen_app');
  item record;
BEGIN
  IF old_there AND NOT new_there THEN
    ALTER ROLE metis_app RENAME TO tirwen_app;
  ELSIF old_there AND new_there THEN
    -- Policies first: once tirwen_app is named in each, metis_app can be let go without
    -- a policy going with it.
    FOR item IN
      SELECT p.polname AS policy, p.polrelid::regclass AS relation,
             (SELECT string_agg(
                       DISTINCT quote_ident(
                         CASE WHEN r.rolname = 'metis_app' THEN 'tirwen_app' ELSE r.rolname END),
                       ', ')
                FROM pg_roles r WHERE r.oid = ANY (p.polroles)) AS roles
        FROM pg_policy p
       WHERE 'metis_app'::regrole = ANY (p.polroles)
    LOOP
      EXECUTE format('ALTER POLICY %I ON %s TO %s', item.policy, item.relation, item.roles);
    END LOOP;
    -- Rights on whole tables, exactly as they stand.
    FOR item IN
      SELECT c.oid::regclass AS relation, a.privilege_type AS privilege
        FROM pg_class c, aclexplode(c.relacl) a
       WHERE a.grantee = 'metis_app'::regrole
    LOOP
      EXECUTE format('GRANT %s ON %s TO tirwen_app', item.privilege, item.relation);
    END LOOP;
    -- Rights on single columns. Only the ones granted by column are stored on the column,
    -- so a right over a whole table is not turned into one per column here.
    FOR item IN
      SELECT c.oid::regclass AS relation, t.attname AS field, a.privilege_type AS privilege
        FROM pg_attribute t
        JOIN pg_class c ON c.oid = t.attrelid, aclexplode(t.attacl) a
       WHERE a.grantee = 'metis_app'::regrole
    LOOP
      EXECUTE format(
        'GRANT %s (%I) ON %s TO tirwen_app', item.privilege, item.field, item.relation);
    END LOOP;
    FOR item IN
      SELECT p.oid::regprocedure AS routine
        FROM pg_proc p, aclexplode(p.proacl) a
       WHERE a.grantee = 'metis_app'::regrole AND a.privilege_type = 'EXECUTE'
    LOOP
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO tirwen_app', item.routine);
    END LOOP;
    FOR item IN
      SELECT n.nspname AS space, a.privilege_type AS privilege
        FROM pg_namespace n, aclexplode(n.nspacl) a
       WHERE a.grantee = 'metis_app'::regrole
    LOOP
      EXECUTE format('GRANT %s ON SCHEMA %I TO tirwen_app', item.privilege, item.space);
    END LOOP;
    -- Takes from metis_app every right it has in this database, and nothing else: it owns
    -- nothing, and no policy names it any more.
    DROP OWNED BY metis_app;
    BEGIN
      DROP ROLE metis_app;
    EXCEPTION WHEN dependent_objects_still_exist THEN
      -- Another database on this server has not been migrated this far and still uses it.
      NULL;
    END;
  ELSIF NOT new_there THEN
    RAISE EXCEPTION 'neither metis_app nor tirwen_app exists: run the earlier migrations first';
  END IF;
  -- The owner enters the run role with SET ROLE, so it must be a member. A renamed role
  -- keeps its members. A role that was already there may not have this user yet.
  IF NOT pg_has_role(CURRENT_USER, 'tirwen_app', 'MEMBER') THEN
    GRANT tirwen_app TO CURRENT_USER;
  END IF;
END
$$;
--> statement-breakpoint
-- The word stored with each message of ours. No row is left under the old word, so
-- nothing reads two spellings. The owner role may change a message, and a run may not.
UPDATE messages SET sender_kind = 'tirwen' WHERE sender_kind = 'metis';
