-- Supplier print profile v2 storage (M5 S2; ADR-0031 D2 and the S2 addendum; ADR-0018). Composition journal number 0006, reserved for
-- M5 S2 by Root on 2026-12-10. Additive in effect: two nullable columns and new CHECKs; two of the three old column CHECKs are replaced by
-- wider ones (every existing row still satisfies the new ones). No table, index, trigger or function is dropped; nothing is granted,
-- seeded, backfilled or defaulted; no role is created. The M3 immutability trigger (print_profiles_immutable) is NOT touched: a stored
-- profile version can never be edited, so "approval" is a NEW version that carries its approval references, plus an append-only
-- approval row in the production journal (production 0002). This journal cannot read the production journal (no journal cycle).
--
-- WHAT CHANGES
--   status               may now also be 'supplier_approved' (the text a supplier signed off). It is still never a way to print.
--   supplier_approved    may now be true, but ONLY together with an approval reference (approval_ref and approval_sha256) and only for a
--                        print-profile.v2 definition. status and supplier_approved always agree.
--   approval_ref, approval_sha256   new, nullable; set exactly when supplier_approved (reference and SHA-256 of the supplier sign-off).
--   print_release_eligible  UNCHANGED: still CHECK (= false). Eligibility for print release is a LIVE fact (an approval row and no later
--                        revoke row, production 0002 print_profile_release_eligible), and this row is immutable, so a stored 'true' could
--                        outlive a revoke. The column therefore stays false for ever, and no reader may treat it as the answer.
--   v2 definitions       for a definition whose schemaVersion is 'print-profile.v2' the JSON must agree with the columns (id, version, status,
--                        approval references), so the row and its definition can never describe different approvals. V1 rows and '{}'
--                        test definitions are unaffected.
--
-- Nothing seeds an approved profile: no INSERT appears in this file, and the M3 store (ensurePrintProfile) still writes supplier_approved
-- false. Real supplier values stay unset until the founder supplies a signed profile through the S2 store function.
ALTER TABLE vynvori_composition.print_profiles
  DROP CONSTRAINT print_profiles_status_check,
  DROP CONSTRAINT print_profiles_supplier_approved_check;

ALTER TABLE vynvori_composition.print_profiles
  ADD COLUMN approval_ref text NULL,
  ADD COLUMN approval_sha256 text NULL;

ALTER TABLE vynvori_composition.print_profiles
  ADD CONSTRAINT print_profiles_status_v2 CHECK (status IN ('synthetic_unapproved', 'draft_unapproved', 'supplier_approved')),
  ADD CONSTRAINT print_profiles_approval_agrees CHECK ((status = 'supplier_approved') = supplier_approved),
  -- Every comparison below is NULL-safe (COALESCE or IS [NOT] DISTINCT FROM): a CHECK that evaluates to NULL PASSES in PostgreSQL, so a
  -- NULL reference or a missing JSON key must evaluate to false, never to NULL.
  ADD CONSTRAINT print_profiles_approval_evidence CHECK (
    (supplier_approved AND COALESCE(approval_ref ~ '^[A-Za-z0-9._:-]{1,128}$', false) AND COALESCE(approval_sha256 ~ '^[a-f0-9]{64}$', false))
    OR (NOT supplier_approved AND approval_ref IS NULL AND approval_sha256 IS NULL)),
  ADD CONSTRAINT print_profiles_approved_is_v2 CHECK (NOT supplier_approved OR definition ->> 'schemaVersion' IS NOT DISTINCT FROM 'print-profile.v2'),
  ADD CONSTRAINT print_profiles_v2_definition_agrees CHECK (
    definition ->> 'schemaVersion' IS DISTINCT FROM 'print-profile.v2'
    OR (definition ->> 'profileId' IS NOT DISTINCT FROM profile_id AND definition ->> 'version' IS NOT DISTINCT FROM version
        AND definition ->> 'status' IS NOT DISTINCT FROM status
        AND definition ->> 'approvalRef' IS NOT DISTINCT FROM approval_ref
        AND definition ->> 'approvalSha256' IS NOT DISTINCT FROM approval_sha256));
