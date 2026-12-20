# ADR 0031 — M5 production QA, print lineage, renderer service and shipment projections

2026-12-10. Status: **proposed** (nothing here is approved; the founder decides by merging). Step: M5 S1, "foundation". One ADR for the whole milestone, with one section per step (the ADR-0022 rule): later steps append an addendum here and take no new ADR number. Root allocations and grants for this step, recorded by the coordinator on 2026-12-10 07:36Z after the founder's go ("Approve M5"; the founder wrote "we will work on all 4. but first let's do 1" at 07:35Z): **ADR-0031** (this document; the registry row is owed in the next Root registry PR); additive new files `packages/contracts/src/production-internal.ts`, `production-public.ts` and `print-profile-v2.ts` with their export lines in `packages/contracts/src/index.ts` and `internal.ts`; the three subpath lines in the `exports` field of `packages/contracts/package.json` (the coordinator extended the grant at 07:37Z); the `exports` field of `packages/db/package.json`. No journal number, advisory-lock key, dependency or `.env.example` key is requested by S1. The renderer dependency (D1 in the plan's step table) stays parked until the founder chooses the library.

## Context

M5 turns a paid personalised order into a human-approved, hash-bound, reconcilable print release and a customer-visible read model of it ([M5-Plan.md](M5-Plan.md), revision 2). M5 builds and proves the mechanics with synthetic fixtures. ACC-16 (print preflight) stays blocked on a supplier specification, ACC-18 on physical samples, ACC-19 on carrier quotations, and ACC-20 is live-blocked on rates and thresholds. **Real printing stays disabled** (`production.print_release` false, never set true by any thread). S1 adds shapes, an ADR and a test fixture. It adds **no migration, no route, no behaviour and no value**.

## Decision (D1 to D16 in final wording)

**D1 Ownership and projection.** Neon owns production state, QA decisions, print manifests, lineage and holds. Medusa owns payment, fulfilment and tracking. The customer-visible order status is a read-only projection of Medusa payment and fulfilment evidence plus `production_jobs.state`; it is never a third writable state. The two are reconciled, never merged. Nothing here writes the Medusa database from Drizzle.

**D2 Journals and tables.** Journal `packages/db/production-migrations/` (schema `vynvori_production`, advisory lock `(742110, 6)`) was created by M4 S8 as `0001_production_jobs_intake` and is owned by M5 from `0002`. Its runner is M4 S8's. One additional composition-journal migration (S2) relaxes the three preview-only CHECKs, numbered by the registry after `0005`. Tables to come: `production_events`, `qa_decisions`, `production_holds`, `print_profile_approvals`, `render_artifact_manifests`, `partner_releases`, `partner_evidence`, `fulfilment_sync_events`, `shipment_evidence`, `shipping_rate_tables`, `shipping_batches`, `shipping_batch_lines`. Every table carries `storefront_id` (D13). No foreign key to Medusa: cross-system references are text ids.

**D3 Guarded state, in the database.** Every Plane E transition is a `SECURITY DEFINER` function that locks the job `FOR UPDATE`, checks the edge with the contract graph, verifies the evidence the edge needs, and writes the new state and an event row in one transaction. Direct writes are rejected by guard triggers that compare `current_user` with the function owner, failing closed. The runtime role gets `EXECUTE` on a narrow command set and no direct `INSERT`, `UPDATE` or `DELETE`. This is designed in from S6, as M4 S8 already did for `0001`. Rollout needs the dedicated owner roles (founder-executed, S15 proposal).

**D4 The human QA decision.** `qa_decisions` is append-only and carries the actor (`issuer + subject` profile id), role snapshot, step-up marker, `proof_sha256`, `master_sha256`, profile and composition bindings, the explicit rights item, the decision (`approved`, `rejected`, `request_customer_reapproval`, `hold`), a required reason for anything but `approved`, evidence references and a database-assigned time. An approval is bound to the exact hashes: release compares them with the job's current binding, so a new proof, profile or composition version makes the approval unusable by construction. The actor may not be the order's own customer. A policy snapshot can require two distinct approvers; the mechanism is built and the threshold is a founder value (unset means one human decision). S1 fixes the shape as `QaDecisionV1`: an approval cannot be represented with an uncleared rights item or a rights item for another storefront.

**D5 Preflight is mechanics, not numbers.** A pure deterministic function maps the frozen scene, resolved asset facts and a profile v2 to a `PreflightReportV2` with a content hash. Which checks are hard and which advisory, and every threshold, come from the profile. An incomplete profile is `PROFILE_INCOMPLETE` and the job goes to `preflight_blocked`. S1 fixes the twelve check classes (`PREFLIGHT_CHECK_CODES`), the report shape (issues sorted, `blocked` exactly when a hard issue exists) and `PrintProfileV2`, in which every dimension, floor, format list and severity is a required field with no default. M3's `runPreviewPreflight` is untouched.

**D6 Renderer determinism and isolation.** `POST /v1/render/print`, service identity only. The worker accepts no URL and no bytes: it resolves assets by id and expected hash through `AssetResolverPort`. Decode, pixel and dimension caps are typed configuration and unset closes. Only bundled, hash-checked fonts are rasterised. The idempotency key is the SHA-256 of `RenderIdempotencyInputV1` (scene hash, profile id and version, Medusa variant, output variant, engine version); a replay under the same key returns the stored manifest and must reproduce the byte-identical file hash, checked twice in CI (in process and in the built container). v1 produces PNG only; any other format is a typed `UNSUPPORTED_OUTPUT_FORMAT`. DPI metadata alone is never evidence of resolution. The library is a dependency decision for the founder (P1 paper, [M5-Renderer-Options-Paper.md](M5-Renderer-Options-Paper.md): `sharp` provisional, `@napi-rs/canvas` the fallback), then a root dependency PR with its own ADR. S4 waits for it.

**D7 Lineage and artifacts.** Originals are never mutated; a new profile reprocesses an original into a new manifest and leaves old approvals untouched. Public mockup, preview, proof and print master are distinct artifacts with distinct rights checks. Production artifacts are private objects with opaque, content-hash keys, written once; a customer sees a proof only through an owner-checked, short-lived, single-use grant (the M3 C6 pattern: code in a header, never in a URL). Staff and partner access are separate and logged. Public derivatives drop EXIF and location.

**D8 Material change and reapproval.** "Material" is mechanical: any change of the proof SHA-256. A re-render that reproduces the same hash is not a change. No tolerance is invented (Q5). A material change invalidates every earlier approval, sends the job to `needs_customer_reapproval` (or back to `awaiting_human_qa` from `approved_for_print` once root's guarded edge exists), requires the customer's explicit hash-bound approval (`CustomerProofApprovalRequestV1`), then a fresh human QA decision. The customer's approval is not QA, and QA is not the customer's approval.

**D9 Payment and refund checks at release.** Inside the job lock, in this order: a fresh authoritative payment fetch through `PaymentVerificationPort`, a refund and dispute check (`disputeStatus` `open` or `unknown` denies outside a sandbox), current hash comparison, profile approval check, rights check (D10), hold check, approval check, and the feature flag. `PaymentVerificationPort` is `Pick<MedusaCommercePort, "fetchPaymentState">`, a view of M4's port and not a second interface. Each result is stored as evidence on the release row. The honest limit: the database binds and stores evidence, and the authority for payment truth is the server-side Medusa fetch. A refund or chargeback after release moves the job to `production_exception`; a cancellation before release moves it to `cancelled_before_release`; history is never erased.

**D10 Rights gate.** `RightsDecisionPort` returns a versioned decision per source asset and per font for the print use. An absent implementation denies, so release is impossible until the founder supplies the rights process. The QA checklist carries the rights item explicitly, with the storefront shown, for every order and every brand.

**D11 Staff authorization.** One foundation, built by M8a SA2 and merged. M5 builds no second staff table, role map, step-up rule or audit store. `StaffDirectoryPort`, `StaffAssertionV1` and the permissions `qa:review`, `qa:approve`, `production:release`, `production:hold`, `asset:view_private` and `shipping:edit_rate_table` already exist in `support-internal.ts`; S1 re-exports the port type from `production-internal.ts` and defines nothing new. The step-up maximum age is one founder value owned by the staff foundation (`M8A_STAFF_STEP_UP_MAX_AGE_SECONDS`, unset denies), not an `M5_*` key. Medusa Admin authentication reaches the QA API only through a signed service call carrying the staff assertion and never opens Neon assets.

**D12 Events.** Versioned schemas with a fixture for every version. Consumed, in M4's spellings (C-04): `commerce.order_paid_verified.v1`, `commerce.payment_refunded.v1`, `commerce.order_canceled.v1` (M4 owns their schemas and fixtures in `commerce-events.ts`). Produced (doc 25): `composition.preflight_completed.v1`, `production.qa_decision.v1`, `production.partner_release.v1`, producer `vynvori-production`, aggregate `production_job`. Doc 10 requires reviewed schemas before implementation, so S1 proposes them as strict schemas with serialisation fixtures and implements no producer. No customer address, payment detail, artwork bytes or prompt on the bus. Outbox rows commit with the state change. Duplicate, out-of-order and replayed delivery converge on one effect.

**D13 Satellite brands and holds.** `storefront_id` is a required column on jobs, manifests, batch lines and QA items, copied from M4's order projection; a missing or unknown value is a `production_exception`, never a default. `production_holds` lets staff stop a job, a line item or a whole storefront with an evidence reference. An active hold blocks release. The per-brand cap or preorder window is a founder value (Q8) and none is enforced; the queue exposes counts per storefront.

**D14 Customer status projection.** A pure mapping to the twelve doc 11 labels (`PRODUCTION_STATUS_LABELS`). Never `Printing` before human QA; shipping events cannot bypass payment or partner evidence; `shipped` needs carrier evidence plus Medusa reconciliation; stale carrier updates never regress status; anything unmapped shows `Support review`; no ETA except from an approved rate-table version (S1's `ProductionLineStatusV1` has no ETA field).

**D15 Partner workflow.** Approved job, packaged manifest, scoped short-lived partner access to that job's artifact only, acknowledgement, printed-proof photo, packing evidence, courier handoff. Acknowledgement and evidence are events, never job states. M5 defines `PartnerReleaseTransport` and ships a mock; the real transport depends on a supplier that is not chosen. An `unknown` transport outcome goes to reconciliation and a human, never to a blind resend.

**D16 Shipping mechanics.** Versioned, admin-verified, manual rate tables (`source`, `verified_by`, `verified_at`, `effective_from`, `approval_status`); no dynamic carrier APIs. US direct and AU consolidation are pure evaluators over typed, unset inputs behind `shipping.australia_batch` false.

## M4 boundary as merged (re-read 2026-12-10, `main` @ `c9a7475`)

| Plan assumption | What `main` has | Consequence |
|---|---|---|
| A1 inbox, outbox, signed envelope | `commerce-events.ts` (envelope, four event types, strict schemas); M4 S9 receiver and reconciler merged | S7 builds the claim and ack runner over M4's store functions |
| A2 `production_jobs` and intake | `0001_production_jobs_intake` creates `production_jobs` (state CHECK allows only `pending_asset_verification`, `cancelled_before_release`, `production_exception`), `production_job_transitions` and the definers `intake_production_job` and `cancel_production_jobs_before_release`; `UNIQUE (quote_id)`, `UNIQUE (order, line)` | S6 relaxes the state CHECK by its own migration; a job id is an opaque string in contracts |
| A3 `MedusaCommercePort` | `fetchOrder` and `fetchPaymentState` (with `disputeStatus`) in `commerce-internal.ts` | `PaymentVerificationPort` is a `Pick` of it |
| A4 reversal events | `order_canceled` and `payment_refunded` merged (M4 S10); no chargeback owner | `disputeStatus` `unknown` denies release |
| Plane E gaps G1 and G2 (root contract PR) | **not merged**: `PLANE_E_GRAPH` still has no edge from a pre-release state to `production_exception` and no guarded `approved_for_print -> awaiting_human_qa` | S6 stays blocked until Root merges the superset (plan Q2) |
| Staff foundation | M8a SA2 merged (`support-internal.ts`) | D11 above |

## S1 addendum (foundation, 2026-12-10)

**Built.** `print-profile-v2.ts` (public: `PrintProfileV2`, `PrintProfileApprovalV1`, the twelve check codes, `png` as the only output format), `production-public.ts` (public: the twelve labels, the typed error codes, the order status view, the customer proof approval), `production-internal.ts` (server-only: `PreflightReportV2`, `RenderRequestV1`, `RenderResultV1`, `RenderIdempotencyInputV1`, `PrintManifestV1`, `QaDecisionV1`, `PartnerReleaseV1`, `RightsDecisionV1`, the three produced event schemas and their fixtures under `packages/contracts/tests/fixtures/production/`, and the ports `PaymentVerificationPort`, `RightsDecisionPort`, `AssetResolverPort`, `PartnerReleaseTransport` plus the re-exported `StaffDirectoryPort`, all types only, no implementation and no throwing stub). `packages/db/tests/production-fixture.ts` builds a disposable database on M4 S8's runner.

**Decisions taken in S1** (listed for the founder's review):
- **(a) Public and internal split.** Profile v2, labels, error codes and the customer shapes are public and exported from the barrel. Everything holding a master hash, a staff id, an evidence reference or a partner reference is `server-only` and reachable only by subpath and by `./internal`. A contracts test pins the split and runs `findLeakedInternalFields` over every public shape.
- **(b) No value anywhere.** `PrintProfileV2` has no default, no optional threshold and no supplier name (`supplierRef` is an opaque id). A source scan test fails on `.default(` and on any dimension literal. Numeric fixtures exist only in tests and are named `SYNTHETIC_*`.
- **(c) Approval is a separate record.** A stored profile version is immutable; `status: supplier_approved` requires `approvalRef` and `approvalSha256` on the definition, and eligibility needs an approval row with no later revoke (S2). A revoke carries a reason.
- **(d) Test database names.** M4 S8's runner accepts only `vynvori_m4_<name>_test` (`PRODUCTION_TEST_DATABASE`). The plan's `vynvori_m5_<name>_test` would be rejected without editing that file, which S1 may not do. M5 databases are therefore `vynvori_m4_m5_<name>_test`, and the fixture has its own allow-list. Root decided on 2026-12-10 (07:50Z) to keep `vynvori_m4_m5_<name>_test` and not to change the runner.
- **(e) No `packages/db/package.json` export.** The fixture lives in `tests/` and nothing imports it through a package path, so the granted `exports` entry was not needed and was not added.
- **(f) `StaffDirectoryPort` is re-exported, not redefined.** It already exists in `support-internal.ts` (M8a SA2).
- **(g) Open at the time of writing.** The three subpath lines in `packages/contracts/package.json` were refused by the auto-mode classifier in this session, so nothing outside the contracts package can import the new modules by subpath yet. S1's own tests import by relative path. The lines are listed in the pull request for the founder to approve or apply.

## S2 addendum (supplier profile v2, approval record, CHECK relaxation; 2026-12-15)

Founder go: omor, 2026-12-15 ("m5 s2 approved. start s2"). Numbers reserved by Root on 2026-12-10: composition journal `0006` (file `0006_print_profile_approval_refs.sql`, lock `(742110, 3)`) and production journal `0002` (file `0002_print_profile_approvals.sql`, lock `(742110, 6)`). No new lock key. The runner only accepts file names of letters and underscores, hence no `v2` in the composition name.

- **(a) A stored version is immutable, so approval is a new version plus an append-only row.** The M3 trigger `print_profiles_immutable` is untouched. A profile a supplier signed off is stored as its own version with `status = supplier_approved` and its approval references (`approval_ref`, `approval_sha256`); a changed profile is another version. Editing is impossible, and an approval is bound to the SHA-256 of the exact stored definition.
- **(b) Composition `0006` relaxes two of the three column CHECKs, not three (deviation from the plan text, security-motivated).** `status` may now also be `supplier_approved`; `supplier_approved` may be true only with both approval references and only for a `print-profile.v2` definition; status and the flag always agree; a v2 definition's JSON must agree with the columns. `print_release_eligible` keeps `CHECK (= false)` for ever: eligibility is live (a revoke can follow an approval) and the row is immutable, so a stored `true` could outlive a revoke. The plan said the CHECK would relax; the safer design never lets the column say true. Founder: say so if you want the plan's literal reading instead.
- **(c) Every comparison in the CHECKs is NULL-safe.** A CHECK that evaluates to NULL passes in PostgreSQL, so a missing reference or JSON key must evaluate to false. Tests cover each case (no `approval_ref`, no `schemaVersion`, no `profileId`).
- **(d) Production `0002` `print_profile_approvals`.** Append-only (`reject_mutation` on update, delete and truncate, all `ENABLE ALWAYS` so they hold under `session_replication_role = replica`). At most one `approve` (seq 1) and one later `revoke` (seq 2) per version, each with the definition hash, supplier reference, approval reference and hash, actor (a verified profile id, never an email) and a database-assigned time. A revoked version stays revoked; re-approving needs a new version and a new supplier sign-off. Concurrency needs no lock: two writers for the same seq collide on the UNIQUE constraint and the loser fails.
- **(e) One writer.** `record_print_profile_approval` is a `SECURITY DEFINER` function (pinned `search_path`, `REVOKE ALL FROM PUBLIC`). The insert guard admits a row only while `current_user` owns that function (compared by name, failing closed when it is missing) and re-reads the stored profile: the hash, status, approval references and supplier must match, the definition must be complete (every required key and all twelve check classes, mirrored from the contract by a drift test), and a revoke needs its approve. Idempotent on identical replay; different content for the same version and kind is `unique_violation`. The rollout re-owns it to a dedicated NOLOGIN role and grants EXECUTE to one caller role (founder-executed, never in a migration). No migration or fixture seeds an approval.
- **(f) Eligibility.** `print_profile_release_eligible(profile_id, version)` is true only for a supplier-approved, complete version with an approve row bound to its exact hash and references and no revoke row; every other case, including an unknown version, is false. S6's release function and M4's quote gate must call it; neither may read `print_release_eligible`. Nothing reads that column today (the only code touching `print_profiles` is M3's `ensurePrintProfile`, which still writes false/false and is not edited).
- **(g) TypeScript.** `packages/db/src/print-profiles.ts`: `storePrintProfileV2` (strict contract parse, canonical-JSON SHA-256, idempotent, `PROFILE_CONFLICT` on different content), `recordPrintProfileApproval` (the founder-run command; the caller's `recordedAt` is not stored), `isPrintReleaseEligible` (fails closed). No M3 commerce file (`composition.ts`, `composition-index.ts`) needed an edit: no code resolves a profile from this table yet, S3 consumes `storePrintProfileV2`'s rows through the new module.
- **(h) Existing tests.** Count and rollback-order edits only, under omor's grants of 2026-12-15: `composition.test.ts`, `composition-0002-ddl.test.ts`, `support-quarantine.test.ts` (M3 and M8a) and `production-migrations.test.ts` (M4: file list, plan golden digest, count 1 to 2, `0002` rolled back before `0001`). Nothing was removed or weakened.
- **(i) S1 addendum (g) is closed:** the three contracts subpath exports merged as #206.

## S3 addendum (deterministic preflight engine; 2026-12-20)

Founder go: omor, 2026-12-20 ("go", on the plan to run S3 and the sharp dependency PR in parallel). No migration, route, lock key, flag, dependency or `.env` key. One new pure module, `packages/commerce/src/print-preflight.ts` (`runPrintPreflight`), and its tests.

- **(a) Pure and closed over its inputs.** Input: the frozen scene, an untrusted profile, resolved asset facts by id, licensed fonts and the intake's supported source formats. Output: a `PreflightReportV2` sealed with `reportSha256` over the canonical JSON of every other field and re-parsed with the S1 schema. No clock, no randomness, no I/O. The definition hash equals the database's `printProfileV2Sha256` (one golden asserted in both packages).
- **(b) Mechanics, not numbers.** Severity of each of the twelve classes, the PPI floor, the safe margin, the small-stroke floor and the underbase policy all come from the profile. A static test fails if `src/print-preflight.ts` holds any numeric literal other than 0 and 1.
- **(c) Incomplete profile.** Anything failing `PrintProfileV2Schema`, or leaving a check class without a severity, gives `profile_incomplete`, no issues and a null definition hash. A complete profile that is not the one the scene froze against (id, version or product family) is a typed input error (`PROFILE_MISMATCH`), not a report: it is a caller bug, and no check code describes it.
- **(d) Reading of the check classes** (the doc 08 list leaves the mapping open, so these are choices for review): `LAYER_OUT_OF_BOUNDS` is the rotated box leaving the zone (an unknown zone counts, detail `zone_unknown`); `OVERSIZE` is a box larger than the zone itself (reported instead of, not beside, out-of-bounds); `LAYER_FORBIDDEN_OVERLAP` is a box inside the zone but inside the safe-margin band (detail `safe_margin`); `ASSET_HASH_MISSING` covers an unresolved asset, a hash that differs from the scene's pin and a scan state other than `clean` (detail names which); `FORMAT_UNSUPPORTED` covers a container the intake does not accept and any animated input; `MISSING_PIXELS` is an incomplete decode or a non-positive dimension; `ALPHA_MISSING` applies only when the profile requires transparency, and a baked checkerboard counts as none; `UNDERBASE_NOTE` is one zone-level note per printed zone unless the profile says `not_applicable`. **Bleed is not used for bounds**: layers must sit inside the trim zone, which is the conservative reading; `bleedMm` is carried to the renderer (S4). Open question for omor: should art be allowed to extend into the bleed band?
- **(e) Pixel facts come from the decoder, not from here.** Gradient risk and the thinnest stroke arrive as `analysis`. When `analysis` is null the two checks fail closed at the profile's severity with detail `not_measured`. SMALL_STROKE and GRADIENT_RISK are evaluated for image layers only; text stroke width is not knowable from the scene.
- **(f) Eligibility is not decided here.** A draft profile still yields a report. Whether a version may be released stays the live authority `print_profile_release_eligible` (S2), asked by S6 and the quote gate. A report never states eligibility.
- **(g) Hostile-input findings for S4.** The renderer spike found sharp's defaults accept truncated PNG, bad-CRC PNG, SVG, GIF and animated WebP; S4 must set a pixel cap, `failOn: "error"` and a loader allow-list and pre-check JPEG trailing bytes and frame count. S3 receives only the resulting facts (`pixelsComplete`, `animated`).

## S4 addendum (print renderer service; 2026-12-20)

Founder go for the M5 next steps on 2026-12-20 07:03Z ("go"). Dependencies merged on `main`: S1 #205, S2 #207, S3 #208, sharp 0.35.5 with the root-context worker image #210, and the semver override #211. Root granted two things for this step on 2026-12-20 at 07:43Z: an append-only step in `scripts/test-worker-container.mjs`, and seven commented `M5_RENDER_*` key names in `.env.example`. No journal number, lock key, dependency or contract change.

- **(a) Shape.** `POST /v1/render/print` lives in `services/image-processing`, beside the dry run, behind the existing service bearer (constant-time compare, unchanged). The body is exactly `RenderRequestV1`: exact keys, the contract's regexes, sorted unique hashes and an 8 KiB cap, so no field can carry a URL or bytes. The worker is plain JavaScript with one dependency, so `src/render/canonical.mjs` repeats `canonicalJson`, `canonicalSceneJson` and the idempotency encoding. Vectors computed with the TypeScript originals pin them.
- **(b) Closed by default.** The seven caps are founder values: `M5_RENDER_MAX_INPUT_BYTES`, `_MAX_INPUT_PIXELS`, `_MAX_INPUT_DIMENSION_PX`, `_MAX_OUTPUT_PIXELS`, `_OUTPUT_PPI`, `_TIMEOUT_MS` and `_CHILD_HEAP_MB`. If any one is unset or malformed, the renderer stays closed. The job and asset ports and the durable store do not exist yet (S5, S7), so the entrypoint never constructs a renderer. In every build this repository can make, the route answers `503 RENDERER_CLOSED` after authentication and schema validation. **Output PPI** was not in the plan's list. Print resolution is not a field of `PrintProfileV2` (its `minEffectivePpi` is the floor for source art), so it is a typed cap here. Open question: should it be a profile field instead?
- **(c) Who decides what.** The caller sends ids and the key; the worker re-derives everything.
  - It resolves the job (frozen scene, stored profile, Medusa variant) through a job port.
  - It recomputes the scene hash and the idempotency key and refuses a mismatch (`SCENE_HASH_MISMATCH`, `IDEMPOTENCY_KEY_MISMATCH`, `SOURCE_SET_MISMATCH`, all 409).
  - `engineVersion` is `vynvori-render.1+sharp.<x>+vips.<y>+ppi.<n>`. A new library build, a new renderer revision (which covers the pinned fontconfig file) or a new output PPI is therefore a new key.
  - A replay returns the stored result with the header `x-vynvori-render-replay: 1` and never renders twice. A write-once store refuses different bytes under one key (`REPLAY_HASH_MISMATCH`).
  - Only an identical request joins a running render. One render runs per worker process; another is refused (`RENDER_BUSY`, 503), never queued.
- **(d) Sources.** Sources arrive only through `AssetResolverPort`, by id and expected hash. Scan status must be `clean`, and both processes re-hash the bytes. Every port call races one deadline, so a port that ignores its signal cannot hold the worker.
- **(e) Decode policy (spike findings applied).**
  - Our own byte-level pre-check runs first, and all of it happens before a pixel is allocated. It accepts PNG, JPEG and WebP by magic bytes only. It refuses truncation, a bad PNG chunk CRC, bytes after IEND, the final JPEG EOI or the RIFF size, animation (APNG `acTL`/`fcTL`/`fdAT`, WebP `ANIM`/`ANMF` or the VP8X flag), more than one JPEG frame, and header-declared dimensions or pixel counts above the caps.
  - Then sharp runs with every `VipsForeignLoad` blocked except the PNG, JPEG and WebP buffer loaders, plus `limitInputPixels` and `failOn: "error"`. SVG, GIF and every file loader cannot run.
  - A decoded source yields the S3 facts: `format`, `pixelsComplete`, `animated`, and `alpha` (including `checkerboard_baked`).
  - `analysis` stays `null` in v1. Gradient risk and thinnest stroke are not measured, so S3 fails those two checks closed (`not_measured`). Measuring them is follow-up work.
- **(f) Isolation.** Each render runs in a forked process with:
  - a scrubbed environment (no token, no credentials);
  - `FONTCONFIG_FILE` set to the repository-pinned `src/render/fontconfig/fonts.conf`;
  - a private cache directory;
  - `--max-old-space-size` from the caps;
  - a SIGKILL at the deadline, plus its own watchdog;
  - an exit when the parent disappears.

  Its reply is validated before it is stored. **Limits that remain (security review, 2026-12-20):**
  - The heap flag does not bound native (libvips) memory, so the container memory limit is the real ceiling. There is no aggregate cap across up to 64 layers.
  - The child runs as the same uid, so it could read the parent's `/proc/<pid>/environ`, which holds the service token.

  Closing these needs a separate uid or sandbox for the child, and aggregate cap keys. Both are founder decisions, recorded here and not taken.
- **(g) Fonts.**
  - Only fonts listed in `src/render/fonts/registry.json` are rasterised. Each entry has an id, family, SHA-256 and a file name with no path. The child re-hashes the file before use.
  - **The committed registry is empty.** Which fonts may be printed is a licensing decision (D10), so every text layer is refused (`FONT_UNLICENSED`, `font_not_bundled`) until the founder adds one.
  - The pinned fontconfig file lists only that directory and assigns every render property: grayscale AA, no hinting, no autohint, no subpixel, no LCD filter.
  - A test shows that a hostile host configuration does not reach the child, and that the same job under that configuration gives different bytes. The pin therefore carries real weight.
  - Customer text is markup-escaped. Control characters other than newline are refused (a NUL used to truncate silently).
  - Text is bounded before rasterising (`TEXT_LIMIT_EXCEEDED`), because sharp's text input has no height limit.
- **(h) Composition.**
  - The renderer draws from the quantised scene that the hash covers.
  - The canvas is the trim zone plus `bleedMm` on each side, at the output PPI.
  - Layers are drawn in (zIndex, layerId) order, resized with lanczos3, rotated about the box centre and clipped to the canvas. The output is PNG with fixed options, no metadata and sRGB.
  - An ICC profile is refused (`UNSUPPORTED_COLOUR_PROFILE`), because its bytes are named by hash and are not here. A profile without `png` gets `UNSUPPORTED_OUTPUT_FORMAT`.
  - A job prints one zone in v1 (`MULTI_ZONE_NOT_SUPPORTED`). Open question: the request contract has no zone field yet.
  - `qa_proof` is the master plus a separate overlay (bleed tint, trim line, safe-margin line). The master never contains the overlay.
- **(i) Result.** A renderable job returns `RenderResultV1`. The measured half of `PrintManifestV1` is kept in the store for S5: px and mm size, coverage in parts per million, and effective PPI per raster layer (source pixels over printed inches, never DPI metadata).
  - `LOW_EFFECTIVE_PPI` and `ALPHA_MISSING` take the profile's severity.
  - A hard issue gives `state: "blocked"`, with the artifact still measured.
  - An input that cannot be decoded safely produces no artifact. It is a typed refusal instead: `422 RENDER_REFUSED` with sorted issues, whose codes are the check classes plus `INPUT_LIMIT_EXCEEDED`.
- **(j) Determinism evidence.** There are golden SHA-256 values for a synthetic self-test scene and for an image-plus-text scene. A repeat inside one process, fresh processes, and separate services and stores all give the same bytes. The container job runs `src/render/selftest.mjs` twice inside the built image and compares the result with the in-process golden. A second CPU family is still not run.

## S5 addendum (render manifests, lineage, artifact storage and proof grants; 2026-12-20)

Root allocated production journal `0003` to S5 (registry row owed). No new lock key (the production lock `(742110, 6)` is reused), no dependency, no `.env.example` key, no flag.

- **(a) Tables (production `0003_render_artifact_manifests`).**
  - `render_artifact_manifests`: one immutable row per (production job, render idempotency key). It records the measured facts of one render (artifact hash, bytes, pixels, millimetres, alpha, colour profile, coverage, raster layers, asset facts, warnings, hard errors) plus the bindings (storefront, composition version, scene hash, profile id and version, profile definition hash, preflight report hash, engine version). `render_state` is `rendered` or `blocked`, and `blocked` holds exactly when hard errors exist.
  - `render_artifact_lineage`: original and derivative hashes per manifest.
  - `render_manifest_pairs`: at most one master for a proof.
  - `render_proof_grants`: single-use download grants (below).
  - The key is per job on purpose: two jobs with identical content get two manifests, and a replay only ever meets its own job's row.
- **(b) The database decides the bindings, not the caller.** `record_render_manifest` (definer) checks that the job exists and is not cancelled before release, and that storefront, composition version, scene hash and profile id and version equal the job's own. It also checks that the profile definition hash equals the stored `print_profiles.definition_sha256`, and that `originals` equals the frozen version's sorted distinct `source_asset_sha256`. A mismatch is `BINDING_MISMATCH`.
- **(c) Replay.** The same (job, key) with a different artifact hash is `REPLAY_HASH_MISMATCH`. Any other difference in content is `REPLAY_CONTENT_MISMATCH`. The identical replay returns the stored row.
- **(d) House guards.** Rows can only be written by the five definers: each insert guard compares `current_user` with the definer's owner by exact signature (`IS DISTINCT FROM`, so a missing definer refuses everything). Update, delete and truncate are refused (append-only), and every guard is `ENABLE ALWAYS` so `session_replication_role = replica` does not bypass it. All five definers are `REVOKE`d from `PUBLIC` and pin `search_path`. The module `packages/db/src/render-manifests.ts` has no direct `INSERT`, `UPDATE` or `DELETE`.
- **(e) Object keys.** `packages/commerce/src/production-storage.ts` derives `private/production/v1/{master|proof}/<sha256>` as a pure function: no job, order, owner or customer id, and master and proof in separate prefixes. Objects are written with `If-None-Match: *`, so writing is once only. A 412 is accepted only when the stored bytes are the same, and a read re-verifies size, hash, kind and PNG structure. The object is written before the manifest, so a crash leaves a harmless orphan and never a manifest without bytes.
- **(f) No EXIF in a derivative.** Before a write and after a read, the PNG is parsed against an allow-list of chunks (IHDR, PLTE, IDAT, IEND, tRNS, sRGB, gAMA, cHRM, pHYs, iCCP) with ordering, CRC and no trailing bytes. A chunk that could carry metadata (`eXIf`, `tEXt`, `iTXt`, `zTXt`) is refused. This is a structural check on what S4 produced, not a scanner.
- **(g) Proof grants (C6 pattern).** The token travels in a header and only its SHA-256 is stored. Grants are minted only for a rendered `qa_proof` of a job the caller owns, so a master is never grantable. Validation is read-only, then the bytes are fetched and verified, then one atomic `UPDATE` consumes the grant and repeats every condition (owner, token, expiry, not redeemed, job not cancelled). Every refusal is the same `NOT_FOUND`-shaped null, and five concurrent redeems have one winner. Expiry is computed with the database clock.
- **(h) Closed until founder values exist.** The grant lifetime is a caller-supplied founder value. Unset, `mint` returns `CLOSED` and issues nothing. No bucket or prefix value is invented: storage reuses the M2 R2 target resolution. When a customer may see a proof (job state gating) is S6 and S10, not S5. S7 wires `createRenderManifestStore` into the S4 renderer's store port and replaces the worker's `render:<key>` manifest id with the stored uuid.
- **(i) Rollback.** One guarded `DO` block (READ COMMITTED, the production lock, refuses if 0003 is not applied, a later migration is applied, or any manifest exists), explicit drops with no `CASCADE`, then removes its journal row.
- **(j) Test names.** `PRODUCTION_TEST_NAMES` gains `manifests` (database `vynvori_m4_m5_manifests_test`, append-only list).

## S6 addendum (job store, Plane E guards, QA decisions, holds and the release guard; 2026-12-20)

Root allocated production journal `0004` to S6 (registry row added in this PR) and allowed reuse of the production lock `(742110, 6)`. No new lock key, no dependency, no `.env.example` key, no flag change.

- **(a) States and history.** Production `0004_production_job_guards` widens the 0001 state `CHECK` on jobs and on history to all fifteen Plane E states. A reason is required exactly in `preflight_blocked`, `cancelled_before_release` and `production_exception`. History gains nullable `command`, `actor_user_id` and `evidence_ref` columns, so every transition records which command made it, who and on what evidence.
- **(b) One transition core.** `apply_production_transition` is the only writer of a state change (plus the order cancel, which now loops through the core). The 0001 job guard is replaced under the same name. It keeps its owner check, now naming both writers by exact signature, and adds evidence checks that hold even for the migration owner and under `session_replication_role = replica`:
  - the edge must be in `plane_e_edge`, a SQL copy of `PLANE_E_GRAPH` (a test compares them);
  - `awaiting_human_qa` needs a binding;
  - leaving `needs_customer_reapproval` needs the owner's approval of the current proof;
  - `approved_for_print` needs enough valid QA approvals;
  - `released_to_partner` needs the release row;
  - G2 (`approved_for_print -> awaiting_human_qa`, not in the graph) needs a newer binding whose proof hash differs and a recorded invalidation of every earlier approval, as `mayReturnApprovedJobToQa` requires.
  G1 is the graph's set: no exception edge from `preflight_blocked`.
- **(c) Append-only evidence.** Eight new tables, each written only by its definers (insert guard by exact signature, fails closed when the definer is missing), with update, delete and truncate refused. All guards are `ENABLE ALWAYS`, and the 0001 guards are set to `ENABLE ALWAYS` too. The tables are:
  - `production_job_bindings`: proof and master per seq, checked against S5 manifests of the same job, scene and stored profile definition, paired, same preflight report;
  - `production_qa_policies`;
  - `qa_decisions`;
  - `qa_approval_invalidations`;
  - `customer_proof_approvals`;
  - `production_holds` and `production_hold_lifts`;
  - `partner_releases`.
- **(d) QA decisions (D4).** A decision is bound to the current binding seq and must repeat its proof and master hashes, the job's profile id and version, composition version, scene hash and storefront ("hash shown"). A mismatch is `HASH_MISMATCH`.
  - The role snapshot must be `qa_reviewer` or `administrator`, and the job's owner can never decide.
  - An approval needs a step-up within the caller-supplied founder maximum age (unset is `STEP_UP_UNCONFIGURED`), cleared rights and no reason. A refusal needs a reason.
  - One approval per reviewer per binding counts.
  - The two-person threshold is a per-job snapshot (1 or 2), set once before any decision. Unset means 1: the founder's threshold is stored by M8a, and S8 sets the snapshot.
  - Outcomes: `rejected` goes to `production_exception` (`QA_REJECTED`), `request_customer_reapproval` goes to `needs_customer_reapproval`, and `hold` places a job hold with the decision id.
  - A replay must be identical, otherwise `REPLAY_CONTENT_MISMATCH`.
- **(e) Re-render (D8).** If both hashes are the same, the re-render is `unchanged`. Otherwise it writes a new binding and records every earlier approval as invalidated. Then `awaiting_human_qa` goes to `needs_customer_reapproval`, `approved_for_print` goes to `awaiting_human_qa` (G2), and `needs_customer_reapproval` stays put, but its earlier customer approval no longer counts. Only the owner's approval of the exact current proof hash moves the job on. A foreign owner, an unknown job and a wrong state all return the same `NOT_FOUND`.
- **(f) Holds (D13).** Scopes are job, line item and storefront. Holds are placed and lifted by `qa_reviewer`, `fulfilment_operator` or `administrator` with a coarse reason and an evidence reference. A lift happens once, and an active hold of any scope blocks release.
- **(g) Release (D9).** `releaseToPartner` takes one connection and one transaction. It locks the job, fetches payment truth inside the lock and asks the rights port about every asset and font of the frozen version. Then the definer checks, in this order:
  1. state;
  2. actor (`fulfilment_operator` or `administrator`, never the owner) and step-up age;
  3. payment parsed as `MedusaPaymentStateV1`, for this order, fetched within the founder's maximum age (unset is `PAYMENT_MAX_AGE_UNCONFIGURED`);
  4. not cancelled, fully captured, nothing refunded (any refund blocks; a partial refund is a support case), dispute exactly `none` (`open` and `unknown` both deny, no sandbox exception);
  5. hashes current against the S5 manifests and the stored profile definition;
  6. `print_profile_release_eligible`;
  7. every rights decision approved for this storefront;
  8. no active hold;
  9. enough non-invalidated approvals on the current binding;
  10. the `production.print_release` flag, evaluated by the caller (a throw is closed).
  The payment and rights evidence is stored on the release row. A replay with the same release id, key, partner and actor returns `created: false`. Anything else is `ALREADY_RELEASED`.
- **(h) Cancel.** The 0001 `cancel_production_jobs_before_release(text,text)` is replaced under its signature. It now cancels every cancellable state (every pre-release state and `approved_for_print`) through the core, one job at a time under its lock. Released jobs are left for S12. A single-job cancel is added.
- **(i) Trust boundary, deliberately.** The database trusts the caller for the actor's role snapshot, the step-up time, and the payment and rights evidence it passes in. S8 must derive them from the verified staff session, and the server must fetch payment and rights inside the lock, as `releaseToPartner` does. The migration owner passes the writer checks (as in 0001 to 0003), but the evidence checks above still bind it. Staff tables are not read in SQL, because the production runner requires only identity and composition. Events and the outbox are S7 and S11.
- **(j) Rollback.** One guarded `DO` block (READ COMMITTED, the production lock). It refuses if 0004 is not applied, if a later migration is applied, if any row exists in the new tables, or if any job or history row uses a 0004 state or column. It then drops the definers, restores the three 0001 functions byte for byte (a test compares them), drops the new tables and columns, restores the 0001 `CHECK`s and plain `ENABLE` triggers, and removes its journal row. No `CASCADE`.
- **(k) Pinned-test drift (known, not edited here).** With 0004 in the plan, `production-migrations.test.ts` (file count, the three-state assertion, two `CHECK`s naming `production_exception`, the 0001 rollback order) and `render-manifests.test.ts` (0003 rollback with 0004 applied) fail in CI until the mechanical pinned-test grant lands, as `print-profiles.test.ts` already does on `main`.
- **(l) Test names.** `PRODUCTION_TEST_NAMES` gains `jobs` and `jobs_race` (Root grant: append only).

## Founder values and actions (unchanged from the plan, section 5.1)

Supplier and print profile (dimensions, bleed, margins, effective-PPI floor and basis, colour, formats, underbase and check severities, supplier sign-off); physical DTF samples; QA reviewer and fulfilment operator list and the two-person threshold (asked once, stored by M8a); rights process; operational limits (render caps, attempt cap, stuck-job and retention thresholds, partner access TTL, queue cap); shipping tables and AU terms; the partner interface; the renderer library choice; Cloud Run, owner roles and runtime grants (founder-executed); the Medusa Cloud and fulfilment provider decision. None is supplied, so none exists in this repository.

## Resources

- **ADR:** 0031 (this file). Registry row owed in the next Root PR.
- **Migrations and lock keys:** none in S1. **S2 used composition `0006` and production `0002` (registry rows owed by Root; no new lock key).** Production journal `0001` and lock key `(742110, 6)` are M4 S8's; Root reserved for S2 on 2026-12-10: production journal `0002` and composition journal `0006` (registry rows owed by Root; S2 does not start without the founder's go). **S5 uses production `0003` (allocated by Root 2026-12-20; registry row owed; no new lock key).** **S6 uses production `0004` (allocated by Root 2026-12-20 11:04Z; registry row in the S6 PR; lock key `(742110, 6)` reused).** Later steps take production numbers from `0005` in start order, allocated by Root.
- **Contracts lane:** three new files and their export lines (granted). **Plane E superset** (root contract PR) still owed before S6.
- **`.env.example`:** nothing in S1. S4 adds seven commented `M5_RENDER_*` names (Root grant 2026-12-20).
- **Connection budget declared for M5 DB tests:** one concurrency file up to 30 connections, every other M5 DB file 5 (enforced by `productionPoolBudget`).

## Rollout and rollback

Code only: revert the PR. Nothing is deployed, no migration runs, no flag changes (`production.print_release`, `commerce.checkout_live`, `shipping.australia_batch`, `exports.paid` and `payments.live` stay false).

## Security review notes

No route, no database write, no secret, no URL fetch. The new surface is types and strict schemas: unknown keys are rejected, an approval cannot be expressed with uncleared rights, a render request has no field that could carry a URL or bytes, events carry ids and hashes only, and internal shapes are `server-only`. A reviewer should attack first: the public/internal split, whether `shownProofSha256` should be on the public deny-list, and whether `PrintProfileV2` should carry any further required field before a supplier is asked for values.

**S6.** Security-critical (the release gate). An independent `security-reviewer` pass on 2026-12-20 found nothing critical. Tests cover:
- definer-only writes, including an outsider with table grants and a TEMP-table forgery;
- evidence checks that bind even the migration owner and survive replica mode;
- a missing transition core failing closed;
- every release denial in order;
- holds of each scope;
- QA hash binding, role, owner and step-up rules, and exact replays;
- the two-person snapshot;
- re-render invalidation and G2;
- customer approval of the exact proof only;
- order cancel through the core;
- a draft profile never releasing;
- rollback refusing with evidence;
- races: release against re-render, duplicate release, parallel two-person approval, and a hold against a release in flight.

Fixed in this PR:
- (High) A hold could commit between the release's hold check and its COMMIT. `place_production_hold` now share-locks every job it covers, so it serialises with a release that holds the job lock. The race test fails without the lock.
- (Medium) A customer who is also staff could lift a line-item or storefront hold covering their own job. A lift is now refused for anyone who owns any covered job.

Accepted and recorded for the founder or later steps:
- (i) All definers share one owner, so the writer checks are only as strong as that credential until the founder-run rollout gives each its own NOLOGIN owner. The evidence checks still bind the owner.
- (ii) Roles, step-up, payment, rights and the flag are caller-asserted (S8 derives them from the verified staff session; the server fetches payment and rights inside the lock).
- (iii) The same person may approve and release (separation of duties is a founder policy question).
- (iv) A refund or dispute landing between the fetch and COMMIT is not seen. The age check bounds it, and S12 reconciliation must catch it.
- (v) An unset two-person policy means one approver (plan default; S8 writes the founder's snapshot).
- (vi) Rejection needs no step-up and is a permanent exception.
- (vii) The job lock is held across the payment and rights calls. S8 must pass a bounded `signal`. No timeout value is invented here.

**S5.** Security-critical (grants, private storage, immutable evidence). Covered by tests: immutability under replica mode, definer-only writes, a missing definer failing closed, cross-owner and stolen-token grants returning the same null, a master never grantable, single-use under 5-way concurrency, expiry and cancelled-job refusal, replay hash mismatch, and write-once objects. An independent `security-reviewer` pass on 2026-12-20 found nothing critical and no path that grants or serves a print master. Fixed in this PR: allowed PNG chunks now have fixed sizes, appear once and sit before the pixel data (so an allowed name cannot carry a free-form payload), a proof cannot share an artifact hash with a master (checked per job when recording and globally when issuing a grant), derivative hashes must be sorted and unique in SQL, and the store's `stored` or `exists` answer comes from the database. Still open and recorded for founder values or later steps: a maximum artifact size and a maximum grant lifetime (founder values, so none is invented; unset lifetime keeps minting closed), a job-state allow-list for who may be granted a proof (S6 and S10), a cap on outstanding grants per manifest, a key allow-list and size cap for `asset_facts`, and a replay after cancellation raising instead of returning the stored row. Not proven here: behaviour against the real R2 bucket (founder-owned) and the 2xx/412 semantics of the real service (the tests use a fake sender).

**S4.** Security-critical. An independent `security-reviewer` pass on 2026-12-20 found nothing critical and no path from a request to a URL, file or fetch.
- Fixed in this PR: unbounded text rasters, joins on the key alone, a hung port wedging the worker, the output PPI missing from the key, rendering the unquantised scene, the child exit race, the unchecked child reply, orphaned children, NUL truncation, and 413 handling.
- Still open and recorded in (f): native-memory and aggregate caps, and a separate uid for the child.

**S3.** A pure function with no I/O: the risks are a wrong verdict and a non-reproducible hash. Both are covered by tests (one per check class, order-independence, golden hash parity with the database, a static no-threshold and no-I/O check). Unmeasured pixel facts and unverified assets fail closed. The report holds ids and hashes only.

**S2.** The new surface is the approval gate, so it was written to fail closed: the writer is one definer whose owner the insert guard checks by name (a role with INSERT, `pg_write_all_data` or superuser is refused once the function is re-owned), every guard fires under `session_replication_role = replica`, every CHECK treats NULL as a violation, completeness is checked in the database as well as in the schema, and an approval is bound to the stored hash so a different definition can never inherit it. Rollbacks refuse while any approved version or approval row exists (evidence is restored from backup, never dropped) and are tested up, down, up. Not covered here: who may run the founder command and with what role grants (founder-executed rollout), and the supplier sign-off document itself (a reference and hash only; the document is not stored).
