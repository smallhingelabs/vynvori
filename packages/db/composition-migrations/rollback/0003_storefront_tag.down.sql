-- ROLLBACK for 0003_storefront_tag.sql (ADR-0025). NOT executed by any runner; an operator runs it by hand after a verified
-- pg_dump of schema vynvori_composition. It removes only the objects 0003 added; 0001, 0002 and all their data are untouched and
-- 0003 stays re-appliable.
--
-- Guards, all checked before anything is dropped:
--   1. 0003 must be present, and no later migration may still be applied (roll the later one back first).
--   2. The tag is information that cannot be rebuilt once dropped (it records which brand created a row). While ANY row carries a
--      non-NULL storefront_id the script refuses, unless the operator states, in the same session, that the tags were exported:
--          SET vynvori.confirm_storefront_tag_drop = 'exported';
--      Clearing the tags first is not an option: assets are immutable by trigger and a composition's tag never changes.
-- Dropping a column does not fire row triggers, so the immutability triggers on assets do not block this script.
DO $guard$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM vynvori_composition_migrations.applied WHERE file = '0003_storefront_tag.sql') THEN
    RAISE EXCEPTION 'refusing rollback: 0003_storefront_tag.sql is not applied';
  END IF;
  IF EXISTS (SELECT 1 FROM vynvori_composition_migrations.applied WHERE file > '0003_storefront_tag.sql') THEN
    RAISE EXCEPTION 'refusing rollback: a later migration is still applied; roll it back first';
  END IF;
  IF (EXISTS (SELECT 1 FROM vynvori_composition.compositions WHERE storefront_id IS NOT NULL)
      OR EXISTS (SELECT 1 FROM vynvori_composition.assets WHERE storefront_id IS NOT NULL))
     AND COALESCE(current_setting('vynvori.confirm_storefront_tag_drop', true), '') <> 'exported' THEN
    RAISE EXCEPTION 'refusing rollback: tagged rows exist; export (id, storefront_id) for compositions and assets, then SET vynvori.confirm_storefront_tag_drop = ''exported'' in this session';
  END IF;
END
$guard$;

DROP TRIGGER assets_storefront_matches ON vynvori_composition.assets;
DROP TRIGGER compositions_storefront_unchanged ON vynvori_composition.compositions;
DROP FUNCTION vynvori_composition.check_asset_storefront_matches();
DROP FUNCTION vynvori_composition.check_composition_storefront_unchanged();
ALTER TABLE vynvori_composition.assets DROP COLUMN storefront_id;
ALTER TABLE vynvori_composition.compositions DROP COLUMN storefront_id;

DELETE FROM vynvori_composition_migrations.applied WHERE file = '0003_storefront_tag.sql';
