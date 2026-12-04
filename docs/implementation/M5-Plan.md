# M5 plan — image processing, preflight, human print QA and shipment projections (W3)

Status: **PROPOSED, revision 2 (reconciled, see the record below). Nothing here is approved or authorized.** A plan is not permission to implement (AGENTS.md); the founder approves this plan directly, and every implementation round needs its own explicit go. Author: M5 plan thread, written at the coordinator's request while the founder was away. Base: `main` @ `b3239f8` (2026-12-03). No founder decision was taken on the founder's behalf; where this document picks a default it says so and lists it in section 12 for the founder to confirm or change.

Authority: docs-only. This document changes no code, schema, flag, workflow, dependency or protected file. Every numbered resource it needs (ADR numbers, migration journal numbers, advisory-lock keys, contracts and `.env.example` edits) is **requested in section 8 and not allocated**; the coordinator allocates in the registry.

> **Reconciliation record (2026-12-03).** Revision 2 applies the M5 row of section 6 of [Plans-Reconciliation-2026-12.md](Plans-Reconciliation-2026-12.md) (merged in #93) now that the M4 plan is merged. It changes: (1) the ADR numbers: ADR-0025 is the storefront id tag, ADR-0026 is M6a and ADR-0027 is M8a, so M5 asks for the next free number for its ADR and a second one for the renderer dependency, and the text says "the M5 ADR" instead of a number; (2) advisory-lock key 6 is reserved for the production journal, which **M4 S8 creates as `0001`** under a one-time grant, so S1 no longer builds a journal skeleton and starts after M4 S8 (C-02, R1); (3) the consumed event names are `commerce.order_canceled.v1` and `commerce.payment_refunded.v1` (C-04); (4) `PaymentVerificationPort` is a narrow view of M4's `MedusaCommercePort`, which also carries `disputeStatus` (A3, G-02); (5) S8 is an adapter over the shared staff foundation that M8a SA2 builds, and the step-up age key is owned by M8a (C-01, C-11); (6) the root contract PR is the Plane E superset (C-09); (7) S12 adds event types to M4 S9's one signed receiver (C-10); (8) S7 builds the in-process outbox claim and ack runner (G-08); (9) the composition migration number is the next after `0003`, M3-F3b and M8a SA9 (C-07). **Gate decision of 2026-12-03 (founder):** W2 was lifted for the M6a mock and W3 for M8a, synthetic and closed. That decision does not cover M5: M4 and M5 stay gated, and M5 stays behind M4 (Q-04 of the reconciliation, M5 Q1 here). Nothing in this file is approved or allocated.

> **CI names (2026-11-27, PR #42).** One `ci.yml` with jobs `changes`, `integrity`, `lint-typecheck`, `unit`, `build`, `security`, `db-integration`, `container`, `browser (chromium/firefox/webkit)`. `db-integration` is the only job that counts as database evidence; `container` builds the worker and Medusa images; Firefox and WebKit count only from CI.

## 0. Gates: when this milestone can start, and what the founder must provide

M5 is a W3 milestone. Doc 15 says M5 needs **M3 and M4**, and the registry wave plan blocks W2 (M4 and M6a) until **M1b PASSED and M3 PASSED**, and W3 until M4 is done. As of `main` @ `b3239f8` none of that holds, so **no M5 implementation step may start**.

| Gate | State on 2026-12-03 | Who closes it |
|---|---|---|
| M1b PASSED (W2 gate) | not passed; remaining acceptance is a founder decision | founder |
| M3 PASSED (W2 gate) | *local closure complete, not PASSED*; needs B4 (screen-reader pass) and B5 (real scanning, which is stage 2, after launch) | founder |
| M4 sandbox commerce merged and green | not started; its plan is merged (#82) but not approved, and the 2026-12-03 gate lift did not cover M4 | founder (W2 go) |
| Explicit founder go for the M5 implementation round | not given | founder |
| Renderer image library chosen (D6) | open; P1 produces the options paper | founder, then a root dependency PR |
| Contracts, `.env.example`, journal numbers, ADR numbers | requested in section 8, not allocated (lock key 6 reserved for the production journal) | coordinator (root) |

Even with every step merged and CI green, **M5 cannot reach PASSED**: ACC-16 (print preflight) is BLOCKED on a supplier print specification, ACC-18 (physical validation) on DTF samples, ACC-19 (US shipping) on carrier quotations, and ACC-20 (AU batch) is live-blocked on rates and thresholds. M5 builds and proves the **mechanics** with synthetic fixtures. Real printing stays disabled (`production.print_release` false) until vendor validation, which is the founder's and the supplier's work, not code.

**What the founder must provide** is one table, section 5.1. Nothing in it is guessed anywhere in this plan.

## 1. Objective, scope and outcome

Implement, on top of M3's frozen compositions and M4's verified paid orders, the path from a paid personalised order to a human-approved, hash-bound, reconcilable print release, and the customer-visible read model of it. Doc 15: *original-versus-derivative/print-manifest lineage, deterministic Cloud Run export, manufacturer profile version, HUMAN pre-print signoff, Medusa order/fulfillment projections, US direct/AU consolidation when validated.*

**In scope**

| # | Workstream | ACC rows touched |
|---|---|---|
| A1 | Supplier print profile v2 and approval record; relax M3's preview-only CHECKs in a reviewed migration (M3 `0001` says "M5 relaxes them") | ACC-16, ACC-18 |
| A2 | Deterministic preflight engine (mechanics only; thresholds come from the approved profile) | ACC-16 |
| A3 | Deterministic print renderer in `services/image-processing`: print master plus separate proof, manifest, content-hash idempotency | ACC-16, ACC-38 |
| A4 | Lineage and immutable artifact manifests (original, derivative, master, proof) | ACC-38 |
| A5 | Production job store and the Plane E state machine, with database-enforced guards; append-only QA decisions; production holds | ACC-17, ACC-10 |
| A6 | Intake: paid order to job, asset and rights verification, preflight, render, proof, `awaiting_human_qa` | ACC-10, ACC-16 |
| A7 | Staff authorization and QA API; Medusa Admin extension (queue, proof review, decisions) | ACC-17, ACC-22 |
| A8 | Customer proof reapproval; customer order-status projection and account view | ACC-17, ACC-37 |
| A9 | Partner manifest, scoped short-lived partner access, evidence intake, release transport **port** with a mock | ACC-17, ACC-22 |
| A10 | Medusa fulfilment sync: release to Medusa, inbound shipment evidence, refund and cancel handling | ACC-10, ACC-23 |
| A11 | US direct rate table, AU consolidation evaluator and batch manifests, all typed and value-less | ACC-19, ACC-20 |
| A12 | Read-only reconciliation and invariant checks; acceptance suite, evidence record, grants proposal | ACC-23 |

**Out of scope.** Real supplier, carrier, merchant or payment values (section 5.1); real printing; any `VYNVORI_*` flag turned on; cloud work (the Cloud Run staging service is deleted, and any deployment is the founder's); notification delivery and templates (M8a; M5 emits versioned events only); refunds and remedies (M4, M8a); the digital export render variant (it belongs to the export entitlement step in M7 top-ups and M4; the renderer's `outputVariant` enum leaves room for it but M5 implements only `print_master` and `qa_proof`); gallery; Studio and the ledger (M5 never touches `vynvori_ledger`: a physical order is not a credit operation, and credit redemption is a later W3 step); a creator marketplace.

**Outcome.** M5 is proposed *local mechanics complete, not PASSED* when the unconditional steps are merged with CI green and the evidence record lists what could not run. ACC changes are proposals to the coordinator (section 9).

## 2. Hard constraints (copy into every worker brief)

1. **System of record.** Medusa owns money, variants, inventory, cart, order, fulfilment and tracking. Neon/Drizzle owns production state, QA decisions, print manifests, lineage and holds. **Never write the Medusa database from Drizzle**; Medusa is changed only through Medusa workflows and APIs running in `apps/medusa`. No FK to Medusa; cross-system references are text IDs with unique indexes.
2. **Identity.** Staff and customers are keyed by verified `issuer + subject`. Never email. Medusa Admin authentication never grants access to private Neon assets.
3. **No invented values.** No print dimensions, bleed, PPI floors, formats, supplier names, prices, carrier rates, ETAs, duties, thresholds, SLAs, TTLs, retention periods or caps. Production code carries mechanics and typed config with **no values**; an unset value fails closed. Numeric fixtures exist only in `tests/`, are named `SYNTHETIC_*`, and are never exported from `src/`. The only figure the canon gives, 300 PPI, is "provisional, not confirmed" (doc 07) and is not used as a default.
4. **A paid order is not permission to print.** Nothing reaches `released_to_partner` without: current captured payment, no blocking refund or dispute, a rights-approved print asset, an approved supplier profile, a proof hash that equals the approved hash, an authorized human QA decision, no active hold, and `production.print_release` true. The flag is **never set true** by any thread; tests inject a flag evaluator argument instead.
5. **No uncontrolled retry.** Re-running a deterministic render under the same content-hash key is safe and expected. A partner or carrier call with an unknown outcome is not retried blind: it goes to reconciliation and a human.
6. **Ownership and authorization everywhere.** Every ID is checked in SQL. Absent, foreign and unauthorized requests return the same `NOT_FOUND`. Object keys are built on the server from validated IDs and a content hash. Granted access is short-lived, single-job and owner-checked.
7. **State changes only through guarded commands.** (M7 lesson, ADR-0021 and the registry hard gate "definer-only command path".) Production state, QA decisions, releases and holds are written only by `SECURITY DEFINER` functions owned by a dedicated `NOLOGIN` role with a pinned `search_path`. The runtime role gets `EXECUTE` on a narrow command set and **no** direct `INSERT`, `UPDATE` or `DELETE` on those tables. This is designed in from S6 rather than carried forward as a hard gate.
8. **Migrations.** Additive, each with a tested, non-destructive rollback (up, down, up; down refuses while rows exist). Nothing is applied to staging or production by this milestone.
9. **Flags and data.** `production.print_release`, `commerce.checkout_live`, `shipping.australia_batch`, `exports.paid` and `payments.live` stay `false`. New configuration uses an `M5_*` prefix, never `VYNVORI_*`. `.env.example` holds commented key names only. No customer art, no real order data, no secrets, no supplier documents in the repository.
10. **Satellite brands.** Every production job, manifest, batch line and QA item carries a `storefront_id`. The state machine, QA disclosures, proof screen and release guards are shared and have no per-brand code path. The pre-print rights check is an explicit QA step for every order, whichever brand sold it.
11. **Lanes.** Not granted to any step unless section 8 says so: dependency fields and `package-lock.json`, `packages/contracts/**` (a root grant per file), `security/**`, `scripts/security/**`, `scripts/security-smoke.mjs`, `.github/workflows/**`, `.env.example`, `docs/implementation/M0-protected-files.json` and every file it lists (including `docs/technical/20-acceptance-matrix.md` and `design/reference/**`), `MILESTONE-PROGRESS.md`, the registry, canonical specs `docs/technical/00`–`25`, and M4's and M6a's plan files.
12. **Security-smoke policy.** `scripts/security-smoke.mjs` limits `fetch(` in `.ts` and `.tsx` to listed files and bans `localStorage`, `eval(` and `dangerouslySetInnerHTML` across `apps/web`. New browser-side network calls go through files the policy already lists or through a RESOURCE REQUEST.
13. **Stop and escalate** (AGENTS.md): a missing value; a lane not granted; a Medusa extension mechanism that differs from the docs (Admin route and widget, fulfilment workflow; stop-and-escalate item b); checkout that cannot safely price a validated composition; a payment, ledger or outbox invariant that cannot be met; an absent rights, print, shipping or payment gate; a change that breaks an approved requirement.

## 3. Cloud-sandbox facts (verbatim block for every brief)

- No Docker daemon or live databases in sessions; no GCP, Neon, R2, Cloudflare or Vercel access. A throwaway loopback PostgreSQL from locally installed binaries (for example `/usr/lib/postgresql/16/bin`, if present in your container; verify) is allowed for fast feedback only, and its results are `NOT_RUN` as evidence. Only the CI `db-integration` job counts.
- Chromium and Playwright are preinstalled; never run `playwright install`. Firefox and WebKit results count only from CI.
- Containers are ephemeral and isolated: only pushed work exists. One designated branch per thread; never push another thread's branch, never merge, never force-push a shared branch.
- Before reporting a PR ready: `npm ci`, `npm run lint`, `npm run typecheck`, `npm test`, `npm run security:audit`; paste the summary lines. A check that did not run is `NOT_RUN`.
- Only skills and commands listed in `.claude/VENDORED.md` exist; there is no `/security-scan`. Use `npm run smoke:security`, `npm run security:audit`, the `security-review` skill and the `security-reviewer` agent.

## 4. Verified repository findings (read on `main` @ `b3239f8`)

| # | Finding | Consequence |
|---|---|---|
| F1 | `PrintProfileV1` allows only `synthetic_unapproved` and `draft_unapproved`, with literal `supplierApproved: false` and `printReleaseEligible: false`. The composition table `vynvori_composition.print_profiles` enforces the same with CHECKs, and its `0001` comment says "M5 relaxes them in its own reviewed migration". `composition_versions` has a FK to that table. | S2 needs a **composition-journal migration** (the next number after `0002`, requested) that relaxes the three CHECKs additively, plus a new profile schema version (`PrintProfileV2`), as the contract's own comment requires ("a new schema version, not a flag flip"). |
| F2 | `composition.assets.kind` is `CHECK (kind = 'customer_original')`. The contract `ImageAssetKindV1` already lists `print_master` and `qa_proof`. | Print masters and proofs live in the **production** journal's manifest tables, not in `composition.assets`. M3's table is not widened. |
| F3 | `services/image-processing` is a synthetic stub: one route `/v1/dry-run`, a 1 KiB body cap, no image library, and `workerConfig` rejects any non-`false` `VYNVORI_*` variable. `image-inspect.ts` parses PNG, JPEG and WebP headers only (SVG is not accepted anywhere). | S4 needs a pixel-compositing and font-rasterising capability. That is a **dependency decision**, so P1 and a root dependency PR precede S4, and any new advisory fails `security:audit` (ADR-0020). |
| F4 | Plane E (`PLANE_E_GRAPH`, `state-machines.ts`) allows `production_exception` only from `released_to_partner` onward, and `approved_for_print` can only go to `released_to_partner` or `cancelled_before_release`. Doc 22 says a failed job is `preflight_blocked` before QA "otherwise `production_exception`", and docs 11 and 14 require that a re-render **invalidates an existing QA approval**. | **Gap G1:** no edge from a pre-release state to `production_exception`. **Gap G2:** no guarded edge `approved_for_print -> awaiting_human_qa` for an invalidated approval. `state-machines.ts` is root-owned. Section 8 requests a root contract PR (Q2). **Reconciliation C-09:** that PR is the **superset**: besides the edges from `awaiting_human_qa`, `needs_customer_reapproval` and `approved_for_print` to `production_exception` and the guarded `approved_for_print -> awaiting_human_qa`, it also adds `pending_asset_verification -> production_exception` (D13 sends a missing or unknown storefront there at intake) and `preflight_pending -> production_exception` (a render failure in S7). M4 D9's `CHECK` already lists `production_exception` with no legal way in. S6 is blocked until it merges, as S7 was blocked on root's Plane C PR in M7. |
| F5 | `canReleaseToPartner(context)` already encodes the release guard: state `approved_for_print`, Medusa payment verified now, hashes current, no blocking refund, human decision `approved`. It lacks rights, hold, flag and profile-approval inputs. | S6 uses it as the contract guard and **adds** the missing inputs as additional database checks rather than editing the contract. |
| F6 | No production tables exist in any journal. `schema.ts` holds only the M2 synthetic probe. There is no inbox or outbox yet, and no handler for `commerce.order_paid_verified.v1`. | M4 delivers the inbox, outbox and paid-order intake (assumptions A1 to A5 below). |
| F7 | `apps/medusa` runs Medusa 2.23.1. `foundationBoundary` in `middlewares.ts` returns 401 or 403 for Store orders, carts and customers and blocks every non-read Store write. The only Admin route is `m2-readiness`. The only custom module is `tcm-auth`. | M5 adds Admin routes, a widget and fulfilment workflows. The extension mechanism must be verified against 2.23.1 (stop condition) and M4 will already have narrowed the boundary. |
| F8 | The scan lifecycle (ADR-0022) has `pending`, `clean`, `quarantined`, `unknown`. Stage 1 is a structural format check, never labelled antivirus; **bring-your-own art for real customers waits for stage 2**, and ACC-07 "scans" stays not passed. | M5 intake requires `clean` for every source asset and records the scan adapter and evidence reference on the job. It adds no scanner policy. Real BYO printing for real customers inherits the B5 gate. |
| F9 | Feature flags `production.print_release`, `shipping.australia_batch`, `commerce.checkout_live`, `exports.paid`, `payments.live` all default `false` in `featureDefaults`. | Constraints 4 and 9. |
| F10 | The M7 security reviews showed that "the runtime role writes the table" cannot be closed afterwards by triggers alone (registry hard gates: definer-only command path; evidence record). The M7 `AuthorizationEligibilityPort` pattern (absent implementation means deny) kept W1 from authorizing anything. | M5 uses the definer pattern from the first migration (constraint 7) and the same absent-port-means-deny pattern for payment, rights and staff checks (D9 to D11). |
| F11 | The satellite decision (registry, 2026-12-03) says projects, quotes, orders and QA items carry a storefront id, needing an ADR and a journal number, and that pre-print human QA with a rights check applies to every order. An IP complaint means the item is removed or **production is stopped**. | D13 and constraint 10: `storefront_id` from the first M5 table, and production holds (S6). The brand-tag step for M4's tables is root's; M5 only consumes it. |
| F12 | Doc 08 names R2 prefixes `private/production/{job}/proof/{hash}` and `.../print/{hash}` as conceptual; the real M3 key scheme is `private/composition/v1/{uuid}/{sha256}`. | The M5 ADR fixes the production key scheme: opaque, content-hash named, write-once, no user ID in the path. |

### Boundary with M4 (assumptions, reconciled 2026-12-03)

M4's plan was not available when this was first written. It has since merged (#82) and the reconciliation compared it with these assumptions (Plans-Reconciliation-2026-12.md section 2.2). Verdicts: A1 confirmed, with the outbox consumer loop owned by M5 S7 (G-08); A2 partly wrong (journal and ship method, below); A3 renamed and extended; A4 names differ and chargeback has no owner; A5 compatible. **Each row must still be re-read against the M4 ADR before S1 starts**, because M4 is not approved. If M4 differs, the coordinator mutates this plan in a docs-only PR (section 14).

| # | Assumption | If wrong |
|---|---|---|
| A1 | M4 owns the idempotent inbox and outbox, the signed-event envelope (doc 10) and the authoritative Medusa re-fetch. M5 registers handlers and producers on them. **M4 builds no dispatcher (M4 D11), so M5 S7 builds an in-process claim and ack runner, invoked by the operator reconciler command, using M4's store functions; no network dispatcher (G-08).** | S1 adds a thin port and the inbox moves into S1. |
| A2 | M4's handler for `commerce.order_paid_verified.v1` creates **exactly one** minimal `production_jobs` row per `(order_id, line_item_id)` in state `pending_asset_verification`, carrying the frozen composition version, quote reference, variant, region, ship method and `storefront_id`, and nothing more. M4 places it in a new journal `production-migrations` as number `0001`. **Reconciled: M4 S8 creates the journal and `0001` under a one-time grant and writes the row only through a narrow definer function `intake_production_job`; M5 owns the journal afterwards. M4's order mirror carries the mock shipping option id and region, so S13 has its input.** | Whichever milestone creates the table, M5 hardens it additively (S6); only the step text changes. |
| A3 | M4 supplies the order and line-item mapping table (`medusa_order_id`, `order_line_item_id`, `payment_capture_id`, `customer_id`, quote id) and one `MedusaCommercePort` that performs the authoritative Medusa fetch. **M5's `PaymentVerificationPort` is a narrow view of that port, not a second interface, and the port exposes the current payment and refund state of an order so that release can re-fetch (D9) and a `disputeStatus` of `none`, `open` or `unknown`.** | M5 defines the view (S1) and a fetch step in S12. |
| A4 | M4 delivers `commerce.order_canceled.v1` and `commerce.payment_refunded.v1` on the same inbox (M4's spellings; they follow Medusa's own `order.canceled`). **Chargeback events have no owner (G-02): M4 leaves them to W3, so the release guard reads `disputeStatus`, and `unknown` denies release outside a sandbox.** | S12 registers them; their schemas are M4's. |
| A5 | M4's quote refuses a composition whose profile is preview-only (doc 16). After S2, an approved v2 profile is what lets a real order be quoted. | The M4 and M5 plans agree one rule: quote and release both require `supplier_approved`. |

## 5. Design decisions (proposed content of the M5 ADR)

One ADR holds D1 to D16 with a section per step, as ADR-0021 and ADR-0022 do. The founder may override any decision at plan review.

**D1 Ownership and projection.** Neon owns production state, QA, manifests and holds. Medusa owns payment, fulfilment and tracking. The customer-visible order status is a **read-only projection** of Medusa payment and fulfilment plus Neon `production_jobs.state` (doc 11); it is never a third writable state. Production state moves on production evidence; money and tracking move on Medusa evidence; the two are reconciled, never merged.

**D2 Journals and tables.** Journal `packages/db/production-migrations/` (schema `vynvori_production`, `requires` identity and composition, one-way references only, advisory-lock key 6), **created by M4 S8 as `0001_production_jobs_intake` under a one-time grant and owned by M5 from `0002` on** (reconciliation C-02, R1). Its runner is copied from `composition-migrations.ts` (loopback-only, pinned SHA-256, advisory lock, journal-versus-schema drift check, guarded rollbacks, the journal schema dropped by `0001`'s down script so up, down, up works) and is M4 S8's deliverable, not M5's. Test databases `vynvori_m5_<name>_test`, one per DB test file. Plus one composition-journal migration for F1, numbered after `0003`, M3-F3b and M8a SA9. Tables (columns are fixed in the ADR, not here):

| Table | Purpose | Written by |
|---|---|---|
| `production_jobs` | one row per paid line item; `state`, current proof and master binding, `storefront_id`, frozen composition and profile refs. **Created by M4 S8 in production `0001`;** M5 hardens it additively | definer commands only, from `0001` |
| `production_events` | append-only transition log: from, to, actor, evidence kind and ref, time | same transaction as each transition |
| `qa_decisions` | append-only human decisions (D4) | `record_qa_decision` definer |
| `production_holds` | append-only create and lift; scope job, line item or storefront | `place_hold`, `lift_hold` definers |
| `print_profile_approvals` | append-only supplier approval evidence per profile version | founder-executed command, never a migration seed |
| `render_artifact_manifests` | immutable manifests: original, derivative, master and proof hashes, lineage, renderer and profile versions | the render-result command |
| `partner_releases`, `partner_evidence` | release record and acknowledgement, printed-proof, packing and courier evidence (events, not states) | S11 definers |
| `fulfilment_sync_events`, `shipment_evidence` | inbound Medusa and carrier evidence with source ids, for monotonic status | S12 definers |
| `shipping_rate_tables`, `shipping_batches`, `shipping_batch_lines` | versioned admin-verified rate tables, AU batches, per-customer chain of custody | S13 |

**D3 Guarded state, in the database.** Every Plane E transition is a `SECURITY DEFINER` function that: loads the job `FOR UPDATE`; checks the edge with the contract graph; verifies the evidence the edge needs; writes the new state and a `production_events` row in one transaction. Direct writes are rejected by guard triggers that require `current_user` to be the function owner (a depth-only guard is bypassable, executed in the M7 S2 review). Rollout needs the dedicated owner role (founder-executed grants, as in M7 S9); until then everything is synthetic.

**D4 The human QA decision.** `qa_decisions` is append-only with: actor `issuer + subject`, role snapshot, session-assurance marker, `proof_sha256`, `master_sha256`, profile id and version, composition version id and scene hash, rights checklist outcome (an explicit item, never implied), decision (`approved`, `rejected`, `request_customer_reapproval`, `hold`), a required reason for anything but `approved`, evidence references, and a database-assigned time. An approval is **bound to the exact hashes**: the release function compares them with the job's current binding, so a new proof, profile or composition version makes the approval unusable by construction, not by application code. The actor may not be the order's own customer (staff cannot approve their own order). A policy snapshot per job can require two distinct approvers; the mechanism is built, the threshold is a founder value and unset means one human decision.

**D5 Preflight is mechanics, not numbers.** A pure, deterministic function maps frozen scene, resolved asset facts and an approved profile v2 to a `PreflightReportV2`: bounds against zone, forbidden overlap, effective PPI per raster layer from original crop width over printed width, missing pixels and alpha, unembedded or unlicensed fonts, oversize, unsupported format, missing source hash, small-stroke and gradient advisories, white-underbase proof notes. Which checks are hard and which advisory, and every threshold, come from the profile; an incomplete profile returns `PROFILE_INCOMPLETE` and the job goes to `preflight_blocked`. The report is canonical JSON with a content hash and is stored with the versions it used. The M3 `runPreviewPreflight` stays preview-only and is not edited.

**D6 Renderer determinism and isolation.** `POST /v1/render/print` (doc 16): service identity only; the worker never accepts URLs; it resolves assets by id and expected hash through a trusted metadata port; decodes with size, pixel and dimension caps (typed config, unset closes); applies orientation and colour-profile normalisation; rasterises only the bundled, licensed fonts in a controlled environment; applies physical-mm transforms; draws layers in z-order with deterministic clipping and alpha; emits a transparent print artifact and a **separate** proof overlay. The manifest records pixel size, physical mm, effective PPI per raster layer, format, alpha and edge checks, colour-profile information, coverage, engine version and file SHA-256. The idempotency key is the SHA-256 of the canonical request (composition version hash, profile version, variant, output variant, engine version); the same key returns the stored manifest and a replay must reproduce the byte-identical hash, which CI checks twice, in-process and inside the built container. Output format: only formats an approved profile lists; v1 implements PNG, anything else is a typed `UNSUPPORTED_OUTPUT_FORMAT` hard error. DPI metadata alone is never evidence of resolution. The library choice is a dependency decision (P1, then root's dependency PR); candidates are judged on determinism across platforms, advisory record, size and licence, not on convenience.

**D7 Lineage and artifacts.** Originals are never mutated; a new profile reprocesses an original into a **new** manifest and leaves old approvals untouched. Public mockup, derived preview, proof and print master are distinct artifacts with distinct rights checks. Production artifacts are private R2 objects with opaque, content-hash keys, written once; the customer sees a proof only through an owner-checked, short-lived, single-use grant (the M3 C6 pattern, code in a header, never in a URL, log redaction required). Staff and partner access is separate and logged. Metadata of any public derivative drops EXIF and location.

**D8 Material change and reapproval.** "Material" is mechanical, not a judgement: any change of the proof SHA-256 caused by a scene, asset, font, profile or reviewer-requested adjustment. A re-render that reproduces the same SHA-256 is not a change. The founder may define a tolerance; none is invented (Q5). A material change invalidates every earlier approval (D4), sends the job to `needs_customer_reapproval` (or back to `awaiting_human_qa` from `approved_for_print` once root's G2 edge exists), requires the customer's explicit hash-bound approval of the new proof, then a fresh human QA decision. The customer's approval is not QA, and QA is not the customer's approval.

**D9 Payment and refund checks at release.** The release command performs, in this order and inside the job lock: a fresh authoritative payment fetch through `PaymentVerificationPort` (a view of M4's `MedusaCommercePort`; absent means deny), a refund and dispute check (`disputeStatus` `open` or `unknown` denies release outside a sandbox, because an absent dispute source must not read as "no dispute"), current hash comparison, profile approval check, rights check (D10), hold check, approval check, and the feature flag. Each result is stored as evidence on the release row. The honest limit, stated in the ADR as M7 stated it: the database binds and stores the evidence; the authority for payment truth is the server-side Medusa fetch, not the database. A refund or chargeback after release moves the job to `production_exception` and stops further steps; a cancellation before release moves it to `cancelled_before_release`; history is never erased.

**D10 Rights gate.** `RightsDecisionPort` returns a versioned decision per source asset and per font for the print use. Absent implementation means deny, so production release is impossible until the founder supplies the rights process. The QA checklist carries the rights item explicitly with the storefront shown, for every order and every brand.

**D11 Staff authorization.** **One foundation, built by M8a SA2 (reconciliation C-01, R2); M5 consumes it.** Roles follow doc 11: support, QA reviewer, fulfilment operator, finance analyst, administrator, as Vynvori-managed grants on `issuer + subject`, founder-seeded; a central claim never grants. SA2 carries from the start the permissions M5 needs, prefixed by domain (C-11): `qa:review`, `qa:approve`, `production:release`, `production:hold`, `asset:view_private`, `shipping:edit_rate_table` (refund issuing is M4 and M8a). M5 keeps `StaffDirectoryPort` as a type only (S1); S8 implements it as a thin adapter over SA2's `requireStaff` and reuses `StaffAssertionV1`, so M5 builds no second staff table, role map, step-up or audit store. Absent means deny. Approving print needs a recent step-up marker; **the maximum age is one founder value whose key is owned by the staff foundation (proposed name `M8A_STAFF_STEP_UP_MAX_AGE_SECONDS`), not an `M5_*` key**, and unset means deny. Every action writes an immutable audit row (SA2's). Medusa Admin authentication reaches the Vynvori QA API only through a signed service call carrying the staff assertion; it does not open Neon assets.

**D12 Events.** Versioned schemas with fixtures for every version: consumed `commerce.order_paid_verified.v1`, `commerce.payment_refunded.v1`, `commerce.order_canceled.v1` (M4's spellings, reconciliation C-04; M5 edits its text, M4 builds the schemas and fixtures); produced `composition.preflight_completed.v1`, `production.qa_decision.v1`, `production.partner_release.v1` (doc 25). Doc 10 requires that further preflight and fulfilment signals have reviewed versioned schemas before implementation, so S1 proposes them as typed schemas with serialisation tests and implements none without that review. Outbox rows commit with the state change. No customer address, payment detail, artwork bytes or prompt on the bus. Duplicate, out-of-order and replayed delivery converge on one effect.

**D13 Satellite brands and holds.** `storefront_id` is a required column on jobs, manifests, batch lines and QA items, copied from M4's order projection; a missing or unknown value is a `production_exception`, never a default (it needs the root Plane E superset, F4). M4's quote already refuses untagged compositions (reconciliation C-08), so a missing value at intake is an anomaly, not a normal case. The QA queue filters and shows it. `production_holds` lets staff stop a job, a line item or a whole storefront with an evidence reference (the IP-complaint path from the registry, 2026-12-03); an active hold blocks release and is checked in the release function. The per-brand cap or preorder window that the satellite verdict asks for before a campaign is a founder value (Q8); the queue exposes pending counts per storefront so a cap can be enforced later.

**D14 Customer status projection.** A pure mapping from (Medusa payment and fulfilment evidence, Neon production state, open holds, open reapproval) to the doc 11 labels: Checking artwork, Preparing proof, Awaiting human quality approval, Awaiting customer proof approval, Approved for production, Sent to print partner, Printing, Packed, Awaiting dispatch, Shipped, Delivered, Support review. Rules, each a test: never `Printing` before human QA; shipping events cannot bypass payment or partner evidence; `shipped` needs valid carrier evidence and Medusa reconciliation (doc 22); a stale carrier update never regresses status (monotonic by evidence time and source sequence); anything unmapped shows `Support review`; no invented ETA (an ETA appears only from an approved rate-table version).

**D15 Partner workflow.** Approved job, packaged print manifest, scoped short-lived partner access to that job's artifact only, partner acknowledgement, printed-proof photo, packing evidence, courier handoff. Acknowledgement, inspection and evidence uploads are **events**, never job states (doc 22 table). The partner sees the print artifact and the shipping label data it needs, and no other customer data. M5 defines a typed `PartnerReleaseTransport` port and ships a mock; the real transport depends on a supplier that is not chosen. Vynvori keeps final QA authority; the partner's physical checks after printing are separate evidence.

**D16 Shipping mechanics.** Versioned, admin-verified, manual rate tables with `source`, `verified_by`, `verified_at`, `effective_from`, `approval_status` (doc 17); no dynamic carrier APIs (doc 09). US direct: customs and documentation data model, ETA grounded in the effective table version. AU consolidation: a pure evaluator of `international_bundle_cost + import/GST/fees + Marcus_handling + local_post + delay_risk` against feasible direct shipment; dispatch on minimum economical batch or the earliest customer's contractual wait ceiling; at the deadline the lowest-cost method that meets the promise, otherwise consent to an alternative or cancel and refund; a batch manifest keeps each line's recipient, tracking, declared value and customs documents. All inputs are typed and unset; the feature stays behind `shipping.australia_batch` false, and checkout region readiness is a query M4's gate calls.

### 5.1 Values and actions the founder must provide (single table)

| Area | What is needed | Unlocks |
|---|---|---|
| Supplier and profile | Chosen supplier(s); per size and placement zone dimensions; platen or sheet area; bleed and safety margins; minimum effective PPI and its basis; accepted colour or ICC profile; accepted output formats; transparent-background and white-underbase rules; small-line and gradient thresholds; which checks are hard; supplier **sign-off** of the profile | `PrintProfileV2` approved row; ACC-16, ACC-38 |
| Physical samples | DTF samples on 220 and 240 GSM (identical artwork), wash, handfeel, colour, stretch, dimensional change, with the manufacturer's sign-off | ACC-18 |
| Operators | Approved QA reviewer and fulfilment operator list (issuer and subject), roles, whether two-person review applies and above what value, step-up maximum age. **These values are asked once and stored in the staff and policy tables of M8a (SA2, SA4); M5 does not ask again (reconciliation Q-09)** | `StaffDirectoryPort`, release |
| Payment and rights | Rights process for source assets, fonts and per-storefront IP; payment re-check maximum age; merchant and payment eligibility (ACC-25) | `RightsDecisionPort`, `PaymentVerificationPort` live use |
| Operational limits | Render pixel, byte and dimension caps; maximum render attempts; stuck-job thresholds; proof and master retention; partner access TTL; per-storefront queue cap or preorder window; whether any proof difference is tolerated as non-material | fail-closed config keys |
| Shipping | US carrier rate table, ETA, duties and returns-sender terms; AU: Marcus handling, GST and import fees, local post, minimum batch, maximum wait ceiling, fallback consent wording | ACC-19, ACC-20 |
| Partner interface | How the partner receives artifacts and returns evidence (scoped link, API), acknowledgement format, courier handoff proof | real `PartnerReleaseTransport` |
| Cloud and dependency actions (founder only) | Choose the renderer library after P1; deploy the renderer to Cloud Run when wanted and approve its cost; execute the dedicated owner roles and runtime grants in any non-synthetic database; set flags per deployment | real renders, rollout |
| Medusa | Confirm Medusa Cloud use (the plugin stays disabled until the founder opts in) and the fulfilment provider configuration | S12 live wiring |

## 6. Steps, dependencies and lanes

One step is one branch, one PR, one thread. Steps run in the registry's sliding window only when their dependencies are merged **and** their files and journal numbers do not overlap a running step. Tiers are recommendations; the coordinator decides.

```mermaid
flowchart LR
 P1[P1 renderer options paper] --> D1{{root dependency PR + ADR}}
 M4S8[M4 S8: production 0001] --> S1[S1 foundation]
 S1 --> S2[S2 profile v2 + approval]
 S1 --> S3[S3 preflight engine]
 S2 --> S3
 D1 --> S4[S4 print renderer]
 S1 --> S4
 S2 --> S4
 S4 --> S5[S5 manifests + lineage]
 S1 --> S5
 G{{root contract PR: Plane E superset}} --> S6[S6 job store + QA + holds]
 S2 --> S6
 S5 --> S6
 S3 --> S7[S7 intake + preflight orchestration]
 S5 --> S7
 S6 --> S7
 S6 --> S8[S8 QA API, adapter over staff foundation]
 SA2[M8a SA2 staff foundation] --> S8
 S8 --> S9[S9 Medusa Admin extension]
 S6 --> S10[S10 customer proof + status]
 S6 --> S11[S11 partner manifest + access]
 S11 --> S12[S12 Medusa fulfilment sync]
 S6 --> S13[S13 shipping]
 S7 --> S14[S14 reconciliation + invariants]
 S12 --> S14
 S13 --> S14
 S14 --> S15[S15 acceptance + evidence + grants]
 S9 --> S15
 S10 --> S15
```

| Step | Title | Migration | Depends on | Tier |
|---|---|---|---|---|
| P1 | Renderer options paper (docs only) | none | none | Sonnet |
| D1 | Renderer dependency and ADR (root, dependency lane) | none | P1, founder choice | root |
| S1 | Foundation: the M5 ADR, contracts, test fixture and harness, event schemas | none (M4 S8 creates the production journal and its runner) | M4 S8 merged | Sonnet |
| S2 | Supplier profile v2, approval record, composition CHECK relaxation | composition (next after `0003`, F3b and SA9), production `0002` onward | S1 | Opus (security-relevant approval gate) |
| S3 | Deterministic preflight engine | none | S1, S2 | Sonnet |
| S4 | Print renderer service | none | S1, S2, D1 | **Opus, security-critical** |
| S5 | Manifests, lineage, artifact storage and grants | production `n` | S1, S4 | Sonnet |
| S6 | Job store, Plane E guards, QA decisions, holds, release guard | production `n` (several) | S2, S5, root contract PR | **Opus, security-critical** |
| S7 | Intake and preflight-to-proof orchestration | production `n` if needed | S3, S5, S6 | Sonnet |
| S8 | QA API and the staff adapter over M8a SA2 | none | S6, M8a SA2 | **Opus, security-critical** |
| S9 | Medusa Admin extension (queue, proof review, decisions) | none | S8 | Sonnet (+ `react-reviewer`) |
| S10 | Customer proof reapproval, status projection, account order view | none | S6 | Sonnet (+ `react-reviewer`) |
| S11 | Partner manifest, scoped access, evidence intake, transport port | production `n` | S6 | **Opus, security-critical** |
| S12 | Medusa fulfilment sync | production `n` | S6, S11, M4 S6 and S9 | **Opus, security-critical** |
| S13 | US rate table, AU consolidation evaluator, batch manifests | production `n` | S6 | Sonnet |
| S14 | Reconciliation and invariant checks (read-only) | none | S7, S12, S13 | Sonnet |
| S15 | Acceptance suite, evidence record, grants proposal | none | all | Sonnet |

Likely parallel pairs once S6 is merged and their files and journal numbers do not collide: S7 with S8; S10 with S11; S13 with either. Migration numbers are requested per step in the order steps start; two steps never hold the same number.

## 7. Step briefs

Each brief is pasted to a worker together with sections 2 and 3. The worker also reads `AGENTS.md`, the registry, `docs/technical/08`, `09`, `10`, `11`, `12`, `22`, the M5 ADR (after S1), ADR-0022 for the asset and scan rules, and ADR-0021 for the definer pattern. Common exit criteria: `npm ci`, `npm run lint`, `npm run typecheck`, `npm test`, `npm run security:audit`; PostgreSQL tests skip locally and are reported `NOT_RUN`; the PR body has the ADR link, the migration and its rollback, contract changes, security-review notes, flags unchanged, and an evidence table with a NOT RUN column citing `db-integration` and `container` log lines. Security-critical steps get `/orch-review`, the `security-reviewer` agent and the `security-review` skill before the founder looks at them.

### P1 — Renderer options paper (docs only; one new file)
**Goal.** Give the founder a decision paper for the compositing and font-rasterisation library for S4, like M3's scanner options paper. **Tasks.** Compare at least: a native libvips binding, a pure-Rust resvg-style renderer, a Skia canvas binding, and a pure JavaScript compositor. For each: determinism across Linux and the CI container (same inputs, same SHA-256), colour-profile and alpha handling, font control, decode safety (decompression-bomb limits), advisory history and what `security:audit` would do, licence, image size and cold start on Cloud Run, maintenance. Use current sources and cite them. Recommend one and name the fallback. **Out of scope.** Choosing; editing `package.json`.

### S1 — Foundation (no business logic; Sonnet)
**Files.** `docs/implementation/ADR-<number>-*.md` (the M5 ADR, number from the registry); additive `packages/contracts/src/production-internal.ts` (server-only), `production-public.ts`, `print-profile-v2.ts` and export lines (root grant, serialized with M4 S2's export lines); `packages/db/tests/production-fixture.ts` and unit tests; `packages/db/package.json` `exports` only. The journal plan, skeleton, rollback and runner (`packages/db/production-migrations/`, `src/production-migrations.ts`) are **M4 S8's**, not built here. **Tasks.** ADR D1 to D16 final wording and the M4 boundary as merged; fixture on top of M4 S8's runner (loopback and `synthetic` only, per-file database, connection budget enforced); strict Zod schemas for `PrintProfileV2`, `PreflightReportV2`, `RenderRequestV1`, `RenderResultV1`, `PrintManifestV1`, `QaDecisionV1`, `PartnerReleaseV1`, the production error codes, and the event schemas of D12 with serialisation fixtures; ports as types only (`PaymentVerificationPort` as a view of M4's `MedusaCommercePort`, `RightsDecisionPort`, `StaffDirectoryPort`, `PartnerReleaseTransport`, `AssetResolverPort`) with no implementations and no throwing stubs; `findLeakedInternalFields` clean; internal module absent from the public barrel; no numeric defaults. **Tests.** Schemas strict (the plan-tamper, `TARGET_REJECTED` and up, down, up tests belong to M4 S8's runner); fixtures round-trip for every event version; static test that nothing under `apps/` imports `@vynvori/db/production*` yet.

### S2 — Supplier profile v2, approval record, CHECK relaxation (Opus)
**Files.** composition migration (the next number after `0003`, M3-F3b and M8a SA9) plus rollback and `plan.json`; production migration (`0002` onward) plus rollback; `packages/db/src/print-profiles.ts`; `packages/commerce/src/composition.ts` and `composition-index.ts` (profile resolution only; M3 files, by explicit grant); `packages/contracts/src/print-profile-v2.ts`. **Tasks.** Relax the composition CHECKs additively so a row can carry `supplier_approved` and `print_release_eligible` true **only** with an approval reference (`approval_ref` and `approval_sha256` columns, CHECK `supplier_approved = false OR approval_ref IS NOT NULL`); `print_profile_approvals` append-only in the production journal; a profile version is immutable once stored and approval is a separate append-only row, never an UPDATE; approval is written by a founder-executed command that takes supplier sign-off evidence, never by a migration seed; a profile is `print_release_eligible` only with an approval row, complete required fields and no later revoke row. **Tests.** Cannot store an approved row without an approval row; cannot edit a stored version; revoke blocks release eligibility; every existing M3 test still passes unchanged; rollback refuses while any approved row exists and otherwise restores the old CHECKs; no profile is seeded approved anywhere.

### S3 — Deterministic preflight engine (Sonnet)
**Files.** `packages/commerce/src/print-preflight.ts` and tests. **Tasks.** D5 as a pure function with canonical-JSON report and content hash; stable issue ordering; the hard or advisory flag per check read from the profile. **Tests.** One test per check class from doc 08 (bounds, overlap, effective PPI, alpha, font licence, oversize, unsupported format, missing source hash, small stroke, gradient, underbase note); incomplete profile gives `PROFILE_INCOMPLETE`; same input gives the same report hash; no numeric threshold appears in `src/` (static test); synthetic profile fixtures only.

### S4 — Print renderer service (Opus, security-critical; needs the root dependency PR)
**Files.** `services/image-processing/src/**`, `tests/**`, `Dockerfile`, `cloud-run.yaml` (placeholders only). **Tasks.** D6. New route beside the dry-run; service-to-service bearer as today, constant-time compare; strict request schema with a body cap; asset bytes arrive only through `AssetResolverPort` by id and expected hash; decode caps from typed config; fonts bundled and hash-checked; deterministic composition; separate proof overlay; content-hash idempotency; `workerConfig` keeps rejecting any non-`false` `VYNVORI_*`. **Tests.** Golden fixtures with synthetic art; byte-identical output across two runs and in the container (`container` job); decompression bomb, truncated and malformed PNG, JPEG and WebP, animated input, oversize, hash mismatch, wrong font hash, arbitrary URL in a request (rejected, no fetch), missing auth, replayed request returns the stored manifest, physical-dimension measurement in mm, low-PPI layer reported, alpha checkerboard illusion versus real alpha, print artifact differs from a UI screenshot fixture. **Out of scope.** Any Cloud Run deployment.

### S5 — Manifests, lineage, artifact storage (Sonnet)
**Files.** production migration `n` plus rollback; `packages/db/src/render-manifests.ts`; `packages/commerce/src/production-storage.ts`. **Tasks.** Immutable `render_artifact_manifests`; production key scheme from the ADR; write-once private objects through the existing storage adapter; owner-checked single-use proof grant (C6 pattern); lineage linking original, derivative, master and proof; same-key replay compares SHA-256 and rejects a different hash. **Tests.** Immutability; key opacity (no user ID, no guessable path); stolen or expired grant fails; cross-owner `NOT_FOUND`; master never served to a customer; public derivative strips EXIF.

### S6 — Job store, Plane E guards, QA decisions, holds (Opus, security-critical; needs the root contract PR)
**Files.** production migrations `n` to `n+k` plus rollbacks; `packages/db/src/production-jobs.ts`, `production-qa.ts`, `production-holds.ts`. **Tasks.** D2, D3, D4, D9, D13. Definer functions for each transition, `record_qa_decision`, `place_hold`, `lift_hold`, `release_to_partner`; guard triggers; append-only events; two-approver mechanism; actor-is-not-customer rule; the extra G1 and G2 edges from root's merged contract. **Tests.** Every legal edge and a sample of illegal edges; direct `INSERT` or `UPDATE` as the runtime role rejected; a role-owned `TEMP`-table trigger cannot forge a transition (the M7 attack); approval with a different proof hash cannot release; re-render invalidates the approval; payment fetch absent, stale, refunded or disputed (`disputeStatus` `open` or `unknown`) all deny; hold blocks release; double-send release ignored; approval by the order's own customer rejected; two-person mechanism; cancelled payment cannot print; **concurrent release and re-render races yield one consistent outcome** (one concurrency file, declared connection budget); rollback up, down, up.

### S7 — Intake and preflight-to-proof orchestration (Sonnet)
**Files.** `packages/commerce/src/production-intake.ts`; small db helpers. **Tasks.** Build the in-process claim and ack runner over M4's inbox and outbox store functions, invoked by the operator reconciler command (no network dispatcher; G-08), and register the `commerce.order_paid_verified.v1` consumer on it; verify each source asset (hash, scan `clean`, rights decision, font licence); run S3; call S4 through the trusted port; persist manifests; emit `composition.preflight_completed.v1`; move `pending_asset_verification -> preflight_pending -> awaiting_human_qa | preflight_blocked`. A render timeout retries only under the same content-hash key and a typed attempt cap (unset closes). **Tests.** Duplicate and out-of-order events create one job; receiver crash after commit before ack converges; a scan state other than `clean` blocks; payment captured with a failed profile never reaches QA (API-R2-09); every blocked reason is recorded.

### S8 — QA API and the staff adapter (Opus, security-critical; needs M8a SA2)
**Files.** `packages/commerce/src/production-http.ts`, `staff-authorization.ts` (a thin adapter implementing `StaffDirectoryPort` over SA2's `requireStaff`, reusing `StaffAssertionV1`); `apps/web/src/app/api/v1/production/**` route handlers. The static import rule of M8a D14 must allow these QA routes to import the staff module (reconciliation, M8a row 7). **Tasks.** D11. `POST /api/v1/production/:id/qa-decisions`, queue read, proof read, hold commands; signed service call carrying the staff assertion; role and permission checks; step-up check; uniform `NOT_FOUND`; audit rows; idempotency key per mutation; rate limits through typed config. **Tests.** Unauthorized employee cannot approve; support cannot approve; QA reviewer cannot release; QA approval requires the exact proof hash; replayed decision converges; CSRF and forged-assertion negatives; no private asset URL in JSON; correlation ids, no secrets or signed URLs in logs.

### S9 — Medusa Admin extension (Sonnet; `react-reviewer` required)
**Files.** `apps/medusa/src/api/admin/vynvori/**`, `apps/medusa/src/admin/**`, additive route entries in `apps/medusa/src/api/middlewares.ts` (grant). **Tasks.** Start from the Admin route and widget facts that M4 S1 recorded on 2.23.1 and stop and escalate only if they differ (reconciliation C-10 c); route entries in `middlewares.ts` are additive after M4 S6 merges; queue with per-storefront counts; proof and preflight review; approve, reject, request reapproval, hold; the doc 11 and doc 21 AD-01 content: print checks, original, proof and master hashes, rights, payment verification, exceptions. Calls S8 only. **Tests.** Role-gated rendering; keyboard and accessibility sweep; approve control inert when hashes mismatch; no direct Neon access from Medusa code.

### S10 — Customer proof, status projection, account order view (Sonnet; `react-reviewer`)
**Files.** `packages/commerce/src/production-status.ts`; `apps/web/src/app/account/orders/[id]/**`, `apps/web/src/app/api/v1/orders/**`; one new `scripts/browser-order-status.mjs` fixture. **Tasks.** D8 customer approval route; D14 projection; the order page shows the doc 11 labels, the proof the customer must approve, and never a printing label before human QA. QA disclosures and the proof screen are shared across brands. **Tests.** The doc 11 rules as table tests; monotonic carrier updates; foreign order `NOT_FOUND`; reapproval needs the matching hash; route axe scans with `wcag21a`; brand tokens do not change the copy of QA disclosures.

### S11 — Partner manifest, scoped access, evidence intake, transport port (Opus, security-critical)
**Files.** production migration `n`; `packages/db/src/partner-release.ts`; `packages/commerce/src/partner-manifest.ts`, `partner-access.ts`. **Tasks.** D15. **Tests.** Partner grant covers one job and expires; unrelated job and customer data unreachable; acknowledgement and evidence never change job state; unknown transport outcome goes to reconciliation, no blind resend; double release ignored.

### S12 — Medusa fulfilment sync (Opus, security-critical)
**Files.** `apps/medusa/src/workflows/**` (fulfilment steps), `packages/commerce/src/fulfilment-sync.ts`, production migration `n`; **no second receiver**: it adds event types (for example `commerce.fulfillment_updated.v1`) to M4 S9's one signed receiver (C-10 b). **Tasks.** Outbound release into a Medusa fulfilment through a Medusa workflow only; inbound fulfilment updates arrive through that receiver, signed, replay-bound, deduped; M5 is the only writer of the release marker whose shape M4 S6 defines (C-10 d); refund, cancel and chargeback handling (D9); `shipped` only with carrier evidence plus Medusa reconciliation. **Tests.** Wrong signature, replay outside the window, duplicate and out-of-order delivery, late refund during fulfilment, stale carrier status cannot regress delivery, Medusa outage after release, Neon outage after capture, partial refund. Verify the workflow mechanism on 2.23.1 first.

### S13 — Shipping mechanics (Sonnet)
**Files.** production migration `n`; `packages/db/src/shipping-*.ts`; `packages/commerce/src/shipping-*.ts`. **Tasks.** D16. **Tests (synthetic tables only).** Batch threshold; deadline fallback; least-cost method meeting the promise; none feasible gives the consent or refund path; per-customer chain of custody preserved; an unapproved or expired table closes the region; no ETA without an approved table.

### S14 — Reconciliation and invariants (Sonnet)
**Files.** `packages/db/src/production-invariants.ts` and tests. **Tasks.** Read-only, report-only checks in a `READ ONLY` `REPEATABLE READ` transaction: paid order with no job, job released with a blocking refund, state versus event trail, approval hash versus current binding, Medusa shipped versus Neon state, jobs stuck beyond a **required** cut-off argument (no default); trigger and function manifests with the M7 S8 maintenance rule (any later migration updates the manifests in the same PR). **Tests.** Clean state gives no findings; each invariant corrupted on a disposable database; the checker changes nothing.

### S15 — Acceptance suite, evidence, grants proposal (Sonnet)
**Files.** `packages/db/tests/production-acceptance.test.ts`, `docs/implementation/M5-Evidence.md`, `docs/implementation/M5-Runtime-Grants-Proposal.md`, M5 ADR addendum. **Tasks.** Section 9 as one traceable suite; evidence per check with command, result, CI job and log line, and an explicit NOT RUN list; a **proposal, not applied** for the owner roles, definer ownership and runtime `EXECUTE` list. Proposed ACC changes go to the coordinator.

## 8. Resources requested from root (requested, not allocated)

| Resource | Request | Holder proposed |
|---|---|---|
| ADR numbers | one for M5 (production QA, lineage, renderer service), sections per step, no new ADR per step (the ADR-0022 F2 rule); one for the renderer dependency. **Not allocated:** ADR-0025 (storefront id tag), ADR-0026 (M6a) and ADR-0027 (M8a) are taken; M5 takes the next free numbers, after M4's | M5 track; root for the dependency one |
| Production journal | `production-migrations/` is created by **M4 S8 as `0001_production_jobs_intake`** under a one-time grant (C-02, R1); M5 takes `0002` onward, one per migration step, assigned in start order, and owns the journal | M4 S8 then M5 |
| Composition journal | one number for S2's CHECK relaxation, **the next after `0003` (storefront tag), M3-F3b (`0004` if it needs one) and M8a SA9**; composition runner lock key 3 is reused | M5 (S2 only) |
| Advisory-lock key | **`(742110, 6)`** for the production journal (reserved by the coordinator; 5 is M4's commerce journal, 8 is M8a's). No runtime advisory lock is planned; row locks are used | M5 |
| Contracts lane | additive new files `production-internal.ts`, `production-public.ts`, `print-profile-v2.ts` and export lines; (serialized with M4 S2's export lines); **separately**, a root-authored PR for gaps G1 and G2 in `state-machines.ts`, the Plane E superset (edges `awaiting_human_qa -> production_exception`, `needs_customer_reapproval -> production_exception`, `approved_for_print -> production_exception`, `pending_asset_verification -> production_exception`, `preflight_pending -> production_exception`, and a guarded `approved_for_print -> awaiting_human_qa` for invalidation) before S6, and before M4 S8 if M4 wants the exit | M5 additive; root for the graph |
| Dependency lane | after P1 and the founder's choice, one root PR adding the renderer dependency to `services/image-processing` with `security:audit` green and its ADR | root |
| `.env.example` | commented key **names** only, in an `M5_*` family, requested per step in the ADR: render caps, attempt cap, payment re-check age, proof and partner grant TTLs, stuck-job cut-off, queue cap. The step-up age key is owned by the M8a staff foundation, not requested here | root, per step |
| M3 files | `composition.ts` and `composition-index.ts`, profile resolution only, for S2 | explicit grant for S2 |
| Medusa middleware | additive route entries in `apps/medusa/src/api/middlewares.ts` for S9 and S12, **after M4 S6 has replaced the blanket Store-write denial** | explicit grant |
| Connection budget | declared peaks: one concurrency file up to 30 connections, every other M5 DB file 5; root sums with M7 (about 112), M3 (20 + 5 per file) and M1b under the 250 ceiling (230 usable) and serialises with `--test-concurrency=1` only if the sum cannot fit | root |
| Registry rows proposed | hard gates "M5 definer-only QA and release path", "no real print release without approved profile, rights process and operator directory", "stage 2 scanner before real-customer BYO printing"; owed decisions from section 12; the production flag stays false | root |
| Threads | at most the sliding window; model tiers per section 6 | coordinator |

## 9. Test and evidence matrix

Everything database-backed counts only from the CI `db-integration` job; container and determinism evidence from `container`; browser evidence per engine from CI.

| Source | Required test | Step |
|---|---|---|
| Doc 08 | malicious SVG (rejected; SVG is not accepted), decompression bombs, EXIF stripping, asset IDOR, quote with missing assets, oversized image, alpha checkerboard versus real alpha, scene visual golden fixtures, true physical-dimension measurement, low-PPI threshold, versioned fonts, stolen presigned URL, idempotent duplicate render, no print release absent human sign-off, print artifact differs from UI screenshot | S4, S5, S6 |
| Doc 11 | unauthorized employee cannot approve; approval requires exact proof hash; cancelled payment cannot print; re-render invalidates old approval; double-send release ignored; stale carrier status cannot regress delivery; AU batch threshold, deadline and fallback with configurable inputs | S6, S8, S10, S12, S13 |
| Doc 14 | print guard (new approved version needs reapproval; low-PPI blocked per approved profile; no automated path bypasses QA); financial replay (the same capture event N times gives exactly one production job); BYO happy path to a QA-held job without an AI charge | S6, S7, S15 |
| Doc 10 | duplicates, out-of-order, crash after commit before ack, Medusa outage during release, Vynvori outage after capture, wrong signature, replay outside window, partial refund, failed checkout with stale composition, late refund during fulfilment, manual replay, reconciliation alert after induced mismatch | S7, S12, S14 |
| Doc 25 | API-R2-06 duplicated or reordered Medusa event never duplicates production jobs; API-R2-09 payment captured with failed profile never releases | S7, S15 |
| New (M7 lessons) | direct writes by the runtime role rejected; temp-table trigger forgery; definer functions pin `search_path`; manifests of triggers and functions checked | S6, S14 |
| Satellites | job, manifest and queue carry `storefront_id`; storefront-scope hold blocks release; no brand-specific branch in guards (static test) | S6, S9, S10 |

**Cannot run in the cloud sandbox:** every PostgreSQL test (reported `NOT_RUN` locally), the container determinism check, Firefox and WebKit, any Cloud Run, Medusa Cloud, R2 or partner round trip, and the physical DTF validation.

**ACC rows the coordinator is asked to consider proposing at close** (nothing is edited here; `20-acceptance-matrix.md` is protected and the founder decides): ACC-16 **IN_PROGRESS** (mechanics only; go-live stays BLOCKED on the supplier specification); ACC-17 **IN_PROGRESS** (human QA gate proven with synthetic evidence); ACC-20 **IN_PROGRESS** (evaluator with synthetic tables; live blocked); ACC-23 and ACC-10 contribute replay evidence alongside M4 and M7; ACC-38 **IN_PROGRESS** (lineage and renderer mechanics; BLOCKED on a supplier profile, and for real-customer BYO on B5). **ACC-18 and ACC-19 stay BLOCKED**; no row is claimed PASSED.

## 10. Security review plan

`security-reviewer` agent and `security-review` skill on every step; `/orch-review` on S2, S4, S6, S8, S11 and S12. Standing checklist: parameterised SQL only; every predicate owner- or role-scoped; uniform `NOT_FOUND`; definer functions with pinned `search_path` and owner role; no way for the runtime role to mint an approval, a release or a hold lift (the M7 forged-settle class); evidence bound to the exact hashes; idempotency keys never logged or public; grants and download codes redacted in logs (`x-vynvori-download-grant` precedent); the renderer decodes untrusted images under caps and never fetches a URL; service identity compared in constant time; partner scope is one job; no secret, signed URL, customer address or artwork bytes on the event bus or in logs; Medusa never writes Neon assets and Neon never writes Medusa.

## 11. Rollback strategy

- Code: revert the PR; nothing is deployed and `production.print_release` stays false.
- Data: each migration has a guarded `rollback/*.down.sql` that refuses while rows exist, and CI runs up, down, up on a disposable database. Rollbacks apply in reverse order. S2's composition migration is rolled back only while no approved profile row exists. Because QA decisions, events and holds are append-only, removing real data is **restore from backup**, not a down script (the M7 caveat).
- Nothing is applied to staging or production by this milestone. A future apply needs the founder's remote-database approval, a native backup, a pinned target in `plan.json`, and the owner roles and runtime grants from the S15 proposal.

## 12. Open questions for the founder (defaults chosen by the plan author; none blocks P1)

| # | Question | Default taken in this plan | Why |
|---|---|---|---|
| Q1 | Pull the M4-independent steps (P1, S3, S4, S5) forward into W2's spare slots once M3 is PASSED? | **No, until M3 PASSED and M4 merged**; P1 (docs only) may run any time the founder says go | The registry blocks W2 and W3 on explicit gates; S1 depends on M4's contracts |
| Q2 | Root to add Plane E edges G1 and G2 (F4), as the superset of reconciliation C-09? | **Yes**, as a root-owned contract PR before S6 | Docs 22 and 11 require them; without them a re-render cannot invalidate an approval and a pre-release failure has no exception state |
| Q3 | Which milestone owns `production_jobs`? (reconciliation Q-06) | M4 S8 creates the table and the journal (`0001`) with a definer intake function; M5 owns the journal afterwards and hardens the table | M4's acceptance says a sandbox purchase creates exactly one job |
| Q4 | Renderer library (reconciliation Q-07) | decided after P1; founder chooses; root adds the dependency (`sharp` provisional per PR #91, `@napi-rs/canvas` fallback, a never-merged spike first) | Dependency lane and `security:audit` |
| Q5 | Is any proof difference tolerated as non-material? | **No**: any new proof SHA-256 is material | No tolerance may be invented |
| Q6 | Two-person review threshold | mechanism built, threshold unset, one human decision applies | Doc 11 calls it optional policy |
| Q7 | Partner access: scoped link or partner API | typed port and mock only | No supplier chosen |
| Q8 | Per-storefront queue cap or preorder window | none enforced; per-storefront counts exposed | The cap is a founder value (satellite verdict) |
| Q9 | Customer notifications for QA, dispatch, delivery | M5 emits events only; delivery and templates belong to M8a | Doc 19 makes notifications M8a's |
| Q10 | Retention and deletion of proofs, masters and evidence | none; no deletion in M5; garbage collection is a later step | Policy unset; chargeback and legal-hold needs |
| Q11 | Real-customer BYO printing before the stage 2 scanner | **Not before**; intake requires `clean` and records the adapter; B5 still gates it | Founder decision 2026-11-28 |
| Q12 | Production flag in tests | tests inject an evaluator argument; the flag is never true in any file | Constraint 4 |

## 13. Risks, assumptions and known gaps

- **M4 coupling.** The largest risk is a mismatch with M4's job table, inbox and events. Mitigation: A1 to A5, a re-read before S1, and the plan mutation protocol.
- **Renderer determinism.** Cross-platform byte-identical output is the hardest requirement; CI proves it in-process and in the container, and a library that cannot meet it is rejected at P1.
- **Single human queue.** All brands share one QA queue (satellite verdict). Capacity and staffing are an operations question; M5 provides counts, holds and filters, not capacity.
- **Medusa extension mechanism.** Admin widget, route and fulfilment workflow details are not verified on 2.23.1 (F7); S9 and S12 start by verifying and stop if the docs differ.
- **Evidence trust.** As in M7, the database stores and binds caller-supplied evidence; the authority is the server-side Medusa fetch and the staff directory. A compromised definer-caller is not defended by SQL alone; the owner-role and grants proposal narrows who can call.
- **No clock invented.** There is no time-based approval expiry, retention or auto-release anywhere in M5.
- **Known gaps accepted for this plan.** No real supplier, carrier, partner or merchant integration; no notification delivery; no export render variant; no garbage collection of artifacts.

## 14. Review log and plan mutation protocol

**Revision 1 (2026-12-03).** First draft by the M5 plan thread. No adversarial review, no council and no founder review yet. Items a reviewer should attack first: the M4 boundary (A1 to A5); the F1 CHECK-relaxation design in S2; G1 and G2; whether S6 should be split (jobs and transitions, then QA decisions and holds) to keep each PR reviewable; the step count (15 plus P1), and the S13 shipping scope landing before any shipping values exist.

**Revision 2 (2026-12-03).** Applied the M5 row of section 6 of Plans-Reconciliation-2026-12.md in a docs-only PR (see the record at the top). No adversarial review, council or founder review was run, and no number is allocated.

**Plan mutation protocol.** Workers stop and message the coordinator if they need a numeric business value, a dependency or lockfile change, a workflow or security-policy change, a canonical-conflicting contract change, to touch Medusa data or another milestone's journal, or if a decision here proves unworkable. Mutations (split, insert, skip, reorder, a changed boundary with M4) are made by the coordinator in a new docs-only PR with a log appended here; the founder re-approves anything that changes scope, lanes or an ADR-level decision.

_Founder review outcome: pending._
