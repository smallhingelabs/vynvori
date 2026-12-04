-- Guest object removal markers, phase 1 (M3-F3b, ADR-0022 section "M3-F3b"). Additive only: one new append-only table, three
-- triggers on that table. No existing table, column, constraint, trigger or index is altered; nothing is granted (the grant is an
-- operator step proposed in the ADR), seeded or backfilled. Reuses vynvori_composition.reject_mutation() from 0001.
--
-- WHAT IT IS. A record that the stored private OBJECT of one asset was handled by the guest-object garbage collector, so the
-- collector can find the next batch without rescanning rows it has already finished. The asset row itself is never touched: assets,
-- scan events and scan attempts are append-only and stay exactly as they were (the ON DELETE RESTRICT foreign keys on them are the
-- existing design). Only the object in private storage is removed.
--
-- OUTCOMES. deleted: the object was present and was removed. absent: it was already gone (an earlier run whose marker was lost,
-- or an object that never reached storage). refused: the collector refused to delete it (the stored key is not the key derived
-- from the asset's ids and hash, or the stored object is not the object the row describes); it is left in place for a human, and
-- the marker stops the collector from retrying a case that cannot resolve itself.
--
-- A marker is written only AFTER the object is gone (or refused), so a crash between the two leaves an unmarked asset that the next
-- run simply finds again; removing an absent object is a no-op. The marker is append-only: it is never updated or deleted, and a
-- row exists at most once per asset (the primary key).

CREATE TABLE vynvori_composition.asset_object_removals (
  asset_id uuid PRIMARY KEY,
  composition_id uuid NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('deleted', 'absent', 'refused')),
  recorded_at timestamptz NOT NULL,
  FOREIGN KEY (composition_id, asset_id) REFERENCES vynvori_composition.assets(composition_id, id) ON DELETE RESTRICT
);
CREATE TRIGGER asset_object_removals_immutable BEFORE UPDATE OR DELETE ON vynvori_composition.asset_object_removals
  FOR EACH ROW EXECUTE FUNCTION vynvori_composition.reject_mutation();
CREATE TRIGGER asset_object_removals_no_truncate BEFORE TRUNCATE ON vynvori_composition.asset_object_removals
  FOR EACH STATEMENT EXECUTE FUNCTION vynvori_composition.reject_mutation();
