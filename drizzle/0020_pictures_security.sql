-- Grants, row security and value checks for pictures: the products a search found, the
-- pictures Metis keeps for her, and the pictures it is asked to make. Hand-written, in the
-- style of 0003_booking_security.sql: drizzle-kit does not manage these.
--
-- All three tables hold a customer's data and follow the same rule as every other such
-- table. None of them holds a picture's bytes. docs/pictures.md is the contract.

-- Making pictures is recorded as an action of its own kind, so the list of kinds grows by
-- one. The list before it is the one 0017_texting_security.sql left.
ALTER TABLE actions DROP CONSTRAINT actions_kind_check;
--> statement-breakpoint
ALTER TABLE actions ADD CONSTRAINT actions_kind_check
  CHECK (kind IN ('message.send', 'call.place', 'payment.make', 'booking.make', 'booking.cancel', 'signin.link', 'contact.share', 'picture.make'));
--> statement-breakpoint
-- A picture goes out by the address stored here, so the column holds an https address or
-- nothing. Which hosts are allowed is the desk's job: it differs by provider.
ALTER TABLE products ADD CONSTRAINT products_price_check
  CHECK (price_cents >= 0);
--> statement-breakpoint
ALTER TABLE products ADD CONSTRAINT products_page_url_check
  CHECK (page_url IS NULL OR page_url ~ '^https://[^[:space:]]+$');
--> statement-breakpoint
ALTER TABLE products ADD CONSTRAINT products_picture_url_check
  CHECK (picture_url IS NULL OR picture_url ~ '^https://[^[:space:]]+$');
--> statement-breakpoint
-- What a product says is fixed once written, because it is what she is shown. A run may
-- only record, once, that it was shown.
CREATE FUNCTION products_lifecycle() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.shown_at IS NOT NULL THEN
      RAISE EXCEPTION 'a product is written down before it is shown';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.shown_at IS NOT NULL AND NEW.shown_at IS DISTINCT FROM OLD.shown_at THEN
    RAISE EXCEPTION 'a product is recorded as shown once, and that record is not rewritten';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER products_lifecycle BEFORE INSERT OR UPDATE ON products
  FOR EACH ROW EXECUTE FUNCTION products_lifecycle();
--> statement-breakpoint
ALTER TABLE picture_makes ADD CONSTRAINT picture_makes_status_check
  CHECK (status IN ('planned', 'asking', 'made', 'failed', 'unknown'));
--> statement-breakpoint
ALTER TABLE picture_makes ADD CONSTRAINT picture_makes_position_check
  CHECK (position > 0);
--> statement-breakpoint
ALTER TABLE picture_makes ADD CONSTRAINT picture_makes_cost_check
  CHECK (cost_micros IS NULL OR cost_micros >= 0);
--> statement-breakpoint
-- A picture the maker was asked for carries the time it was asked.
ALTER TABLE picture_makes ADD CONSTRAINT picture_makes_asked_check
  CHECK (status NOT IN ('asking', 'made', 'unknown') OR asked_at IS NOT NULL);
--> statement-breakpoint
-- The life of one asked-for picture runs one way: planned, then asking, then its outcome.
-- "Asking" is written before the maker is reached, and nothing leads back from it, so no
-- row is ever asked for twice. It holds for every role, the table owner included.
CREATE FUNCTION picture_makes_lifecycle() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'planned' OR NEW.asked_at IS NOT NULL OR NEW.settled_at IS NOT NULL
       OR NEW.cost_micros IS NOT NULL OR NEW.error IS NOT NULL THEN
      RAISE EXCEPTION 'a picture is written down as planned, before the maker is asked';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.status IN ('made', 'failed', 'unknown') THEN
    IF NEW.status IS DISTINCT FROM OLD.status OR NEW.settled_at IS DISTINCT FROM OLD.settled_at
       OR NEW.cost_micros IS DISTINCT FROM OLD.cost_micros OR NEW.error IS DISTINCT FROM OLD.error
       OR NEW.asked_at IS DISTINCT FROM OLD.asked_at THEN
      RAISE EXCEPTION 'the outcome of a picture is written once and not rewritten';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status AND NOT (
       (OLD.status = 'planned' AND NEW.status IN ('asking', 'failed'))
    OR (OLD.status = 'asking' AND NEW.status IN ('made', 'failed', 'unknown'))
  ) THEN
    RAISE EXCEPTION 'a picture goes from planned to asking to its outcome, and never back';
  END IF;
  IF OLD.asked_at IS NOT NULL AND NEW.asked_at IS DISTINCT FROM OLD.asked_at THEN
    RAISE EXCEPTION 'the time the maker was asked is written once';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER picture_makes_lifecycle BEFORE INSERT OR UPDATE ON picture_makes
  FOR EACH ROW EXECUTE FUNCTION picture_makes_lifecycle();
--> statement-breakpoint
ALTER TABLE pictures ADD CONSTRAINT pictures_source_check
  CHECK (source IN ('hers', 'made'));
--> statement-breakpoint
-- A made picture names what made it, and a picture she sent names nothing.
ALTER TABLE pictures ADD CONSTRAINT pictures_make_check
  CHECK ((source = 'made') = (make_id IS NOT NULL));
--> statement-breakpoint
-- Every picture is re-encoded by code before it is kept, to one of these two forms.
ALTER TABLE pictures ADD CONSTRAINT pictures_media_type_check
  CHECK (media_type IN ('image/jpeg', 'image/png'));
--> statement-breakpoint
ALTER TABLE pictures ADD CONSTRAINT pictures_size_check
  CHECK (bytes > 0 AND width > 0 AND height > 0);
--> statement-breakpoint
-- A deleted picture stays deleted, at the time it was deleted.
CREATE FUNCTION pictures_lifecycle() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.deleted_at IS NOT NULL THEN
      RAISE EXCEPTION 'a picture is written down before it is deleted';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.deleted_at IS NOT NULL AND NEW.deleted_at IS DISTINCT FROM OLD.deleted_at THEN
    RAISE EXCEPTION 'a picture that was deleted stays deleted, at the time it was deleted';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER pictures_lifecycle BEFORE INSERT OR UPDATE ON pictures
  FOR EACH ROW EXECUTE FUNCTION pictures_lifecycle();
--> statement-breakpoint
-- Linked rows must belong to the same customer. The plain foreign keys in
-- 0019_pictures_tables.sql would accept another customer's row id, because a foreign-key
-- check does not go through row security.
CREATE UNIQUE INDEX picture_makes_customer_and_id ON picture_makes (customer_id, id);
--> statement-breakpoint
CREATE UNIQUE INDEX pictures_customer_and_id ON pictures (customer_id, id);
--> statement-breakpoint
CREATE UNIQUE INDEX products_customer_and_id ON products (customer_id, id);
--> statement-breakpoint
ALTER TABLE picture_makes ADD CONSTRAINT picture_makes_action_id_same_customer
  FOREIGN KEY (customer_id, action_id) REFERENCES actions (customer_id, id);
--> statement-breakpoint
ALTER TABLE pictures ADD CONSTRAINT pictures_make_id_same_customer
  FOREIGN KEY (customer_id, make_id) REFERENCES picture_makes (customer_id, id);
--> statement-breakpoint
-- What a product says, what was asked of the maker, and what a picture is are each fixed
-- once written: a run may add rows and may change only the columns named here, and the
-- triggers above let each of those go one way only.
GRANT SELECT, INSERT ON products TO metis_app;
--> statement-breakpoint
GRANT UPDATE (shown_at) ON products TO metis_app;
--> statement-breakpoint
GRANT SELECT, INSERT ON picture_makes TO metis_app;
--> statement-breakpoint
GRANT UPDATE (status, error, cost_micros, asked_at, settled_at) ON picture_makes TO metis_app;
--> statement-breakpoint
GRANT SELECT, INSERT ON pictures TO metis_app;
--> statement-breakpoint
GRANT UPDATE (deleted_at, provider_refs) ON pictures TO metis_app;
--> statement-breakpoint
ALTER TABLE products ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON products FOR ALL TO metis_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
--> statement-breakpoint
ALTER TABLE picture_makes ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON picture_makes FOR ALL TO metis_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
--> statement-breakpoint
ALTER TABLE pictures ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON pictures FOR ALL TO metis_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
