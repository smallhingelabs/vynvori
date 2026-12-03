-- Storefront tag, phase 1 (ADR-0025). Additive only: two new nullable columns, two new functions and two new triggers on
-- existing tables. No existing column, constraint, trigger or index is altered, nothing is granted, seeded or backfilled.
--
-- WHAT THE TAG IS. A storefront id (the BRAND id of the deploy that created the row, for example `vynvori` or `memeskins`) on
-- compositions and on assets, so the shared print-QA queue and operators can see which brand a piece of creative work came
-- from. It is INFORMATION ONLY. It is not an access boundary: every ownership and guest-capability predicate is unchanged and
-- never reads this column.
--
-- NULL means "untagged": the row predates the tag, or its writer did not supply one. Nothing here invents a value for existing
-- rows (the assets table is immutable by trigger, and a guessed tag would be a wrong QA fact), and there is no column default,
-- so a writer that forgets the tag produces an honest NULL rather than a silently wrong brand.
--
-- The value shape is the same shape the brand registry enforces for a brand id (apps/web/src/brands/schema.ts). Whether the id
-- names a REGISTERED brand is the caller's job: the registry lives in the web app and this package never imports it.

ALTER TABLE vynvori_composition.compositions
  ADD COLUMN storefront_id text NULL CONSTRAINT compositions_storefront_id_format CHECK (storefront_id ~ '^[a-z][a-z0-9-]{1,30}$');

ALTER TABLE vynvori_composition.assets
  ADD COLUMN storefront_id text NULL CONSTRAINT assets_storefront_id_format CHECK (storefront_id ~ '^[a-z][a-z0-9-]{1,30}$');

-- A composition keeps the tag it was created with. Changing or clearing it later would rewrite which brand a piece of work
-- belongs to after QA may already have seen it. (adoptClaimedGuest, saveDraft and freeze never write the column; this only
-- stops a statement that does.) The trigger fires only when the column is named in the UPDATE.
CREATE FUNCTION vynvori_composition.check_composition_storefront_unchanged() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  IF NEW.storefront_id IS DISTINCT FROM OLD.storefront_id THEN
    RAISE EXCEPTION 'compositions.storefront_id is set at creation and never changes' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END
$fn$;
CREATE TRIGGER compositions_storefront_unchanged BEFORE UPDATE OF storefront_id ON vynvori_composition.compositions
  FOR EACH ROW EXECUTE FUNCTION vynvori_composition.check_composition_storefront_unchanged();

-- An asset carries exactly the tag of its composition. Assets are immutable by trigger, so this insert-time check is the only
-- moment the two could disagree, and the composition's tag cannot change (trigger above). The check reads the composition row
-- without locking it, so it adds no lock and cannot change the C3b lock order (composition lock, then asset lock).
CREATE FUNCTION vynvori_composition.check_asset_storefront_matches() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  IF NEW.storefront_id IS DISTINCT FROM (SELECT c.storefront_id FROM vynvori_composition.compositions c WHERE c.id = NEW.composition_id) THEN
    RAISE EXCEPTION 'assets.storefront_id must equal the storefront_id of its composition' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$fn$;
CREATE TRIGGER assets_storefront_matches BEFORE INSERT ON vynvori_composition.assets
  FOR EACH ROW EXECUTE FUNCTION vynvori_composition.check_asset_storefront_matches();
