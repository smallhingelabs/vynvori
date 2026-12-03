-- ROLLBACK for 0004_guest_object_removals.sql (M3-F3b, ADR-0022). NOT executed by any runner; an operator runs it by hand after a
-- verified pg_dump of schema vynvori_composition. It removes only the table 0004 added; 0001, 0002, 0003 and all their data are
-- untouched and 0004 stays re-appliable. No customer data and no asset row is touched. The objects the collector already removed
-- from private storage stay removed (no rollback can bring them back, and they belonged to expired, unclaimed guest drafts).
--
-- Guards, all checked before anything is dropped:
--   1. 0004 must be present, and no later migration may still be applied (roll the later one back first).
--   2. The table is the only record of which objects were removed or refused. While ANY row exists the script refuses, unless the
--      operator states, in the same session, that the rows were exported:
--          SET vynvori.confirm_object_removal_drop = 'exported';
--      Without the table a re-applied 0004 starts empty and the collector walks the expired assets again (each removal of an
--      absent object is a no-op), so dropping it loses history, not safety.
DO $guard$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM vynvori_composition_migrations.applied WHERE file = '0004_guest_object_removals.sql') THEN
    RAISE EXCEPTION 'refusing rollback: 0004_guest_object_removals.sql is not applied';
  END IF;
  IF EXISTS (SELECT 1 FROM vynvori_composition_migrations.applied WHERE file > '0004_guest_object_removals.sql') THEN
    RAISE EXCEPTION 'refusing rollback: a later migration is still applied; roll it back first';
  END IF;
  IF EXISTS (SELECT 1 FROM vynvori_composition.asset_object_removals)
     AND COALESCE(current_setting('vynvori.confirm_object_removal_drop', true), '') <> 'exported' THEN
    RAISE EXCEPTION 'refusing rollback: removal markers exist; export asset_object_removals, then SET vynvori.confirm_object_removal_drop = ''exported'' in this session';
  END IF;
END
$guard$;

-- The append-only triggers block row deletes, not DROP TABLE. Dropping the table drops its triggers with it.
DROP TABLE vynvori_composition.asset_object_removals;

DELETE FROM vynvori_composition_migrations.applied WHERE file = '0004_guest_object_removals.sql';
