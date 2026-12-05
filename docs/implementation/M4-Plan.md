# M4 plan — Medusa sandbox catalog, cart and entitlement commerce (W2)

Status: **PROPOSED, revision 2 (reconciled, see the record below). Nothing here is approved, and nothing in this file authorizes work.** W2 is blocked for M4 (registry wave plan: M1b PASSED and M3 PASSED are both outstanding; the founder lifted W2 on 2026-12-03 for the M6a mock only, see §0), a plan is not permission to implement, and every step below starts only after the founder's explicit go. Author: M4 planning thread (docs only). Written 2026-12-03 against `main` @ `b3239f8` (record the SHA again when the plan is merged). Registry numbers requested in §7 are **requested, not allocated**: ADR numbers, migration journal numbers, advisory-lock keys and every shared-lane edit come from the coordinator.

This document changes no code, schema, flag, workflow, canonical chapter, protected file, registry or ledger. The founder was not available while it was written, so decisions that were open are either taken as the safe default and marked **Default**, or listed in §9 for the founder. Nothing marked Default is a founder decision.

> **Reconciliation record (2026-12-03).** Revision 2 applies the M4 rows of section 6 of [Plans-Reconciliation-2026-12.md](Plans-Reconciliation-2026-12.md) (merged in #93). It changes: (1) the ADR number request (§7): ADR-0025 is the storefront id tag, ADR-0026 is M6a and ADR-0027 is M8a, so M4 asks for the next free number and the text says "the M4 ADR" instead of a number; (2) `production_jobs` moves from commerce `0002` to production journal `0001`, created by S8 under a one-time grant, with a definer intake function (C-02, R1); (3) lock key 5 stays commerce, and key 6 is reserved for the production journal (M5 owns it after `0001`); (4) S8 exposes current payment and refund state and a `disputeStatus` field on `MedusaCommercePort`, and adds ship method and region to the order mirror (A3, G-02, G-09); (5) S4 refuses untagged compositions and a mismatched storefront (C-08); (6) S1 also records the Admin route and widget mechanism and the fulfilment workflow hooks (C-10); (7) the event names `commerce.order_canceled.v1` and `commerce.payment_refunded.v1` are the names M5 consumes (C-04); (8) the Plane E graph lacks the edge that D9's third state needs, which is a root contract follow-up (C-09); (9) ACC-09 is proposed as `IN_PROGRESS` (C-18). Q1 and Q2 below are Q-05 and Q-03 of the reconciliation. No other content changed, and nothing here is approved or allocated.

> **CI names (since PR #42).** Jobs are `changes`, `integrity`, `lint-typecheck`, `unit`, `build`, `security`, `db-integration`, `container` and `browser (chromium|firefox|webkit)`. `db-integration` is the only job that counts as database evidence, and it already boots Medusa against Postgres (step "Medusa boots against Postgres"). Evidence below is cited by these names.

## 0. Gates, and one sequencing problem the founder must resolve

**What M4 is** (`docs/technical/15`, M4): dedicated product and variants, personalized validated frozen-snapshot pricing, signed quote expiration, customer and store ownership, mock shipping, and sandbox capture/payment events with an idempotent Neon outbox/inbox. **Acceptance in doc 15:** quote tamper rejected; no product/cart cross-user confusion; a sandbox purchase creates exactly one entitlement/job and never a live shipment. Dependencies: M2 + M1b + M3 scene contracts.

**Gate status today** (registry and ledger, 2026-11-29 records):

| Prerequisite | State | Effect on M4 |
|---|---|---|
| M2 | closed (synthetic acceptance only). Cloud Run staging service **deleted** | no persistent Medusa exists |
| M1b | local implementation merged, flag off, **not PASSED** (central trust remedy, live migration and grants, live negatives and sign-off owed) | authenticated cart and checkout cannot be exercised against real identity; CI uses synthetic authority, as M1b's own tests do |
| M3 | local closure complete, **not PASSED** (B4 screen-reader pass; B5 real scanning, which is stage 2, after launch) | the frozen version, its `sceneSha256` and the print profile exist; real BYO art for real customers waits for stage 2 |
| W2 gate | **blocked** until M1b PASSED and M3 PASSED | see below |

**The sequencing problem (founder question Q2).** M3 PASSED needs B5, B5 needs the stage-2 scanner, and the founder decided on 2026-11-28 that stage 2 comes only after launch with real customers. But launch needs paid orders, and paid orders need M4. Read literally, W2 cannot open before launch. M4's sandbox work needs no real scanner and no real customer, so this plan proposes that W2 for **sandbox-only, synthetic-fixture steps** opens on "M1b and M3 local closure complete", while **M4 PASSED**, and any non-synthetic use, still waits for M1b PASSED and M3 PASSED as written. That is a founder reading of the gate, not mine to make. Until the founder answers Q2, nothing in §6 starts.

**Gate decision of 2026-12-03 (founder, recorded here, not an M4 approval).** The founder lifted W2 "for M6a mock" and W3 "for M8a, synthetic and closed". Neither covers M4: Q2 is still open, W2 stays blocked for every M4 step, and the sandbox commerce path is not authorized by that decision.

## 1. Objective, scope and outcome

Deliver, behind closed flags and for **sandbox use only**, the commerce path from a frozen composition to a paid sandbox order that creates exactly one production-intake job on QA hold, with signed expiring quotes, ownership everywhere, mock shipping, and a duplicate-safe, replay-safe, reconcilable event path between Medusa and Neon.

**In scope**

| # | Workstream | ACC |
|---|---|---|
| A1 | Sandbox catalog: one black oversized tee product family, size variants, stock, a sales channel and publishable key per brand, mock shipping, sandbox payment provider | ACC-08 |
| A2 | Signed, expiring personalization quote bound to a frozen composition version, variant, zones, price policy version, region, currency, owner and storefront | ACC-09 |
| A3 | Medusa-side validated add-to-cart with server-authoritative price, re-validation at cart completion, distinct lines per personalization, and a fail-closed fulfillment guard | ACC-09, ACC-22 |
| A4 | Neon inbox/outbox, order mirror, `production_jobs` intake (QA hold only), `digital_entitlements` intake, authoritative fetch-and-verify, pull reconciler | ACC-10, ACC-23 |
| A5 | Refund, cancel and out-of-order handling at intake (hold or stop before release; history kept) | ACC-23 |
| A6 | Cart and sandbox checkout UI behind a closed gate | ACC-08, ACC-22 |
| A7 | Evidence, sandbox runbook and founder checklists | all |

**Out of scope (stay closed or belong elsewhere)**

- Human QA, print masters, preflight against a supplier profile, partner release, fulfillment projections: **M5**. M4 `production_jobs` can hold only `pending_asset_verification` plus two safe exits (§5 D9). It cannot reach `released_to_partner`.
- Credit top-up grants, wallet reversal on refund, redemption discounts: **W3, M7 top-ups**. M4 parks credit-package lines as a finding and grants nothing. The hard gate "no real credit grant source" applies to M4 and stays.
- Any payment processor, legal entity, tax setup, carrier quote, real shipping rate or ETA: external gates (doc 17). M4 invents none.
- Partner 10 percent discount, memeskins catalog, per-domain OAuth registration, indexing: open or separate (§8, §12).
- Live checkout. `commerce.checkout_live`, `payments.live`, `exports.paid` and `production.print_release` stay literal `false`.

**Outcome.** M4 can be proposed as **sandbox complete** when the unconditional steps are merged with CI green and the founder checklists are ready. It is **not PASSED** until the founder provides a persistent sandbox and executes the checklist in §8. ACC rows change only with executed evidence (§10).

## 2. Hard constraints (copy into every worker brief)

1. **System of record.** Medusa owns catalog, variants, inventory, cart, payment, order, refund and fulfillment. Neon with Drizzle owns quotes, compositions, inbox/outbox, production intake and entitlements. **Never write Medusa's database from `packages/db`.** No foreign key to Medusa; cross-system references are text IDs with unique indexes. Medusa-side code uses Medusa's own workflows, modules and routes only.
2. **Identity.** Verified `issuer + subject` is the user key. A Medusa customer ID is a commerce actor mapping (M1b `commerce-mappings`). Never email. **No guest cart and no guest checkout** (Default, D5).
3. **No invented values.** No prices, size list, currency, region set, tax treatment, shipping rate or ETA, quote lifetime, clock skew, rate limit or retry bound. Production code carries none of them. They arrive as typed per-deployment configuration, and an unset value fails closed. Numeric and price fixtures exist only under `tests/`, are named `SYNTHETIC_*`, and are never exported from `src/`.
4. **Flags.** Never set a `VYNVORI_*` flag to true and never use that prefix for test or CI variables. The sandbox gate is an `M4_*` environment key (§7), closed in production, and does not touch `featureDefaults`.
5. **No print permission.** Paid never means print. M4 cannot move any Plane E state past intake (D9). Nothing here calls a partner or a carrier.
6. **No uncontrolled retry of a billable call.** M4 makes no provider billable call. A payment capture whose outcome is unknown is reconciled by authoritative fetch, never replayed.
7. **Ownership everywhere.** Every ID is checked in SQL or by the Medusa customer binding. Absent, foreign, expired and wrong-brand cases return the same `NOT_FOUND`. Object keys are never taken from the client.
8. **Migrations** are additive, each with a documented and tested non-destructive rollback (up, down, up; down refuses while rows exist).
9. **Never commit** secrets, signing keys, real customer data, private artwork, a real order or a processor key. `.env.example` holds commented key names only.
10. **Lanes.** Not granted by default: `package-lock.json` and dependency fields, `packages/contracts/**` (granted per step, §7), `security/**`, `scripts/security/**`, `scripts/security-smoke.mjs`, `.github/workflows/**`, `.env.example`, `docs/implementation/M0-protected-files.json` and every file it lists (including `docs/technical/20-acceptance-matrix.md`), the registry, `MILESTONE-PROGRESS.md`, canonical chapters 00 to 25. `scripts/security-smoke.mjs` restricts `fetch(` in `.ts`/`.tsx` to listed files, so browser network calls need a root allowlist entry (§7).
11. **Stop and escalate** (AGENTS.md): Medusa 2.23.1 differs from the docs; checkout cannot safely price a validated composition; an outbox/reconciliation invariant cannot be met; a gate for rights, print, shipping or payment is absent; a change would break an approved requirement; a lane is missing.

## 3. Cloud-sandbox facts (verbatim block for every brief)

- No Docker daemon, no live database, no GCP, Neon, R2 or Vercel access. Database-backed tests skip locally and are reported `NOT_RUN`; only the CI `db-integration` job counts. A throwaway loopback Postgres from locally installed binaries is feedback only. Firefox and WebKit count only from CI.
- Containers are ephemeral and isolated: commit and push work in progress. One designated branch per thread; never push to another branch, never merge, never force-push a shared branch.
- Before reporting ready: `npm ci`, `npm run lint`, `npm run typecheck`, `npm test`, `npm run security:audit`; paste the summary lines. Postgres tests use `{ skip: !url && process.env.CI_REQUIRE_PG_TESTS !== "1" }`.
- Only skills and agents listed in `.claude/VENDORED.md` exist. For security review use `npm run smoke:security`, `npm run security:audit`, the `security-review` skill and the `security-reviewer` agent.

## 4. Verified repository findings (read on `main` @ `b3239f8`)

| # | Finding | Consequence |
|---|---|---|
| F1 | `apps/medusa` is on Medusa **2.23.1** (ADR-0024) with the M1b private bridge (`modules/tcm-auth`, `auth/customer/tcm/{provision,exchange,owned}`). `api/middlewares.ts` `foundationBoundary` answers **403 `M2_OPERATION_DISABLED`** for every non-GET Store route and 401 for `/store/carts`, `/store/orders`, `/store/customers`, even with a valid publishable key. | M4 must replace this blanket denial with a narrow, signed allowlist. That edit is the most security-sensitive change in M4 (S6). |
| F2 | There is no commerce code yet: no `src/workflows` beyond `central-customer`, no subscribers, no catalog, no quote, no outbox or inbox table. `packages/db` has journals for identity, composition and ledger only. `integration_outbox` and `integration_inbox` exist only as rows in doc 04. | New journal and new modules (S3, S8). |
| F3 | M3 produced the inputs M4 consumes: `VersionRecord` (immutable, `sceneSha256`, `printProfileId`, `printProfileVersion`, `preflightState`, `frozenAt`) and `freeze()` idempotent on the scene hash (`composition-port.ts`). Preflight can only return `preview_only` or `blocked`; **no approved print profile exists**, only `SYNTHETIC_PREVIEW_PROFILE`. | See D3 and Q1: doc 16 says a quote must block on a preview-only profile, so a real quote cannot exist without a founder decision. |
| F4 | `packages/contracts/src/account-commerce.ts` holds the `DigitalExportEntitlementV1` internal shape (with `verifiedCaptureId`), its public allowlist, and the commerce screen read models. No quote-for-cart, catalog or event schema exists. | S2 adds those, additively. |
| F5 | `apps/web/src/app/cart/page.tsx` is a static preview (every money and delivery figure is a visible slot). `/account/*` reads owned cart and orders through the M1b bridge. `/products/[handle]` and the memeskins catalogue are static. | S11 swaps the cart for a gated working path and keeps the preview as the default. |
| F6 | `BRAND` is read server-side (`apps/web/src/brands`, unset means `vynvori`, unknown fails startup). One deploy serves one brand. The satellite verdict says quotes and orders must carry a storefront id, and that sales channels are catalog scoping, not isolation. | D6. |
| F7 | Medusa docs (read 2026-12-03; to be re-verified on 2.23.1 in S1): `addToCartWorkflow` accepts a per-item `unit_price`, has a `validate` hook, and when nested inside another workflow needs an explicit cart lock (`acquireLockStep`, `releaseLockStep`). `payment.captured`, `payment.refunded`, `order.placed` and `order.canceled` payloads carry **only an ID**. Publishable keys scope Store routes to sales channels; open upstream PR #18112 reports that collection, category, tag and type routes with expanded products can leak other channels' products. Line-merge behaviour, event-bus durability in `shared` mode, the `completeCartWorkflow` and fulfillment hooks, and the system payment provider's capture path are **not confirmed**; they are the S1 questions. | Event payloads force authoritative fetch (consistent with doc 10). The cross-brand leakage test is mandatory (D6). |
| F8 | ADR-0004: single-service shared mode, no Redis, no durable in-memory event, job or workflow guarantee across restart or scale-to-zero. Medusa events can therefore be lost. | Push events are an accelerator only. **The pull reconciler is the guarantee** (D8). |
| F9 | Doc 15 and doc 06 put credit top-ups in M7 after M4. The ledger registers no grant source, and the runtime role has no `INSERT` on `ledger_grant_sources` (hard gate). | M4 must not import `@vynvori/db/ledger*` (static test, as M7 D13). |
| F10 | CI Postgres is 17.6 with `max_connections = 250`, 20 held for tooling, so at most 230 combined across files. M7 declared about 112 for its one concurrency file and about 7 per other ledger file; M3 closure 20 plus 5 per file. | M4 declares its budget in §7 and the ADR records CI's measured number. |
| F11 | `packages/commerce` already splits dependency-free `*-core.ts` modules (`central-identity-core.ts`, `medusa-proof-core.ts`) beside the I/O modules. | The quote verifier is a `-core` module shared by the BFF and Medusa (S4). S1 confirms the Docker build layout allows the import. |

## 5. Design decisions (proposed content of the M4 ADR)

These are proposals for the founder to override at plan review. S1 verifies the Medusa-dependent ones against the installed 2.23.1 and may amend them; any surprise is an escalation, not a workaround.

**D1 Catalog.** One product family (black oversized tee), size variants, per-variant stock, one stock location, mock shipping. The size list, currency, regions and every price are **founder-supplied sandbox configuration** read by an idempotent seed command from a file kept outside the repository (the M3 limits pattern). CI uses `SYNTHETIC_*` fixtures. The repository never contains a real size, price or region. Doc 09's "$29/$39/$49" are research anchors and are not used as defaults. No oversell without an approved policy.

**D2 Quote.** A Neon-persisted, immutable, signed record `commerce_quotes`: opaque `quote_id`, owner `user_id`, `storefront_id`, `sales_channel_id`, `composition_id`, `composition_version_id`, `scene_sha256`, `print_profile_id` and version, Medusa `variant_id`, requested zones, region, currency, **price components** (garment unit, included placement, per-extra-zone charge, each a minor-unit integer), `price_policy_version`, `tax_policy_version` (the quote carries the version and never computes tax; Medusa owns tax), `issued_at`, `expires_at`, `content_sha256`, `kid`. The signature is HMAC-SHA256 over a canonical encoding with a key id and two active keys for rotation; the key and the quote lifetime are per-deployment values. Expiry uses an injected clock, and `now == expires_at` is expired. A different owner, brand, variant, zone, region, currency or price version changes the hash, so any tamper fails verification. Quote creation is idempotent on `Idempotency-Key` plus the canonical request hash. Renewal inserts a new quote; old quotes are never edited.

**D3 Quote and the print profile (Q1).** Doc 16 requires the quote to block on a mismatch, a stale version or a **preview-only printer profile**, and ACC-16 is blocked on a real supplier profile. So a real quote cannot be issued today. Default: S4 issues a quote only for a profile whose approval status permits quoting, and refuses `preview_only`. To let a sandbox purchase happen at all, the founder must approve a new, explicitly named status (working name `sandbox_quote_only`) that (a) exists only in sandbox deployments, (b) is stamped into the quote, (c) is refused at cart completion and at intake in any deployment that is not a sandbox, and (d) never makes a version print-eligible. This does not relax the live rule, but it extends doc 16, so it is an escalation under AGENTS.md (f). Until the founder answers Q1, S4 to S6 can be built and tested in CI with a synthetic profile, and no sandbox click-through is possible.

**D4 Personalized line.** The Medusa line carries `quote_id`, `composition_version_id`, `scene_sha256` and a **personalization key** (derived from the quote id) in metadata, plus a server-set `unit_price`. The browser never supplies a price, discount, owner or zone price. Two lines with the same variant and different compositions stay distinct because the personalization key differs (S1 confirms Medusa's merge rule; the key makes the answer irrelevant). Re-adding the same quote to the same cart is an idempotent no-op. **Quantity is 1 per personalized line** (Default); a larger quantity is refused with 422 until the founder defines the unit split doc 04 mentions (Q6).

**D5 Ownership and carts.** A cart is created for, and bound to, the mapped Medusa customer of the authenticated user, in the deployment brand's sales channel. The add-item route verifies, with the signed private-bridge pattern of ADR-0013, that the cart's customer equals the quote owner's mapping, that the request's publishable-key channel equals the quote's channel, and that the quote verifies and is unexpired. A different user's cart, quote, composition or order returns `NOT_FOUND`. **There is no guest cart:** a guest signs in and claims (M1b) before quoting. This follows doc 09: "BFF authenticates central identity to Medusa customer bridge".

**D6 Satellite brands.** One Medusa backend, one sales channel and one publishable key per brand, selected by the deploy's `BRAND`. `storefront_id` is a required column on every M4 table that holds a quote, order mirror, job or entitlement, and part of every quote hash. M4 seeds only the VYNVORI channel, but its tests run **two synthetic channels** and prove: a quote for one cannot be added to a cart of the other; a product visible in one is not returned by the other, including through the collection, category, tag and type routes with expanded products (PR #18112) on the installed 2.23.1; the public catalog route reads through channel-scoped `/store/products` or filters by channel itself. M4 adds nothing for the memeskins catalog, the partner discount, per-domain OAuth (needs an ADR-0012 amendment when a domain deploys) or indexing. Adding `storefront_id` to projects and QA items is a follow-up with its own ADR and journal number (§12); compositions and assets already carry a nullable tag from ADR-0025 (#85). **Reconciliation C-08:** (a) one shared `StorefrontIdSchema` and the regex constant `^[a-z][a-z0-9-]{1,30}$` are added to `packages/contracts` by the first step that needs it (expected S2 or M8a SA1) under one additive grant, and the other steps import it; (b) the value always comes from the deploy's `BRAND`, read server-side, never from a request; (c) the composition tag is nullable and informational, so a quote refuses an untagged composition (S4); (d) a tagged composition whose tag differs from the deploy's brand is `NOT_FOUND`.

**D7 Payment in the sandbox.** No processor is chosen. CI and the sandbox use Medusa's built-in system (manual) payment provider; a sandbox capture is an operator-run capture of an authorized payment, which makes Medusa emit `payment.captured`. M4 adds no payment plugin and no dependency, and `payments.live` stays false. The founder may later name a processor's test mode; that is a separate dependency-lane step.

**D8 Events: push accelerates, pull guarantees.** Medusa subscribers (`payment.captured`, `payment.refunded`, `order.canceled`; `order.placed` for the order mirror) build a signed `commerce.*.v1` envelope (doc 10) with ids only and POST it to the BFF receiver. The event names `commerce.payment_captured.v1`, `commerce.order_paid_verified.v1`, `commerce.order_canceled.v1` and `commerce.payment_refunded.v1` are authoritative: the M5 plan consumes exactly these spellings (reconciliation C-04), and the single-l spelling follows Medusa's own `order.canceled`. They are best effort and not durable (F8). The receiver verifies HMAC over timestamp, nonce and body with a key id, a bounded timestamp window, a single-use nonce, a producer allowlist, a body size cap and strict schema validation, then calls the **same ingestion function** the **pull reconciler** calls. The reconciler lists captured payments and orders since a cursor through the private bridge and ingests each; it is the safety net for a lost subscriber event, a Medusa outage, a Vynvori outage after capture, and a crash between commit and ack. Webhook receipt is never final proof (doc 10): ingestion always fetches the authoritative order, payment, customer and line items from Medusa first. In M4 the reconciler is an operator-invoked command; the scheduler is an infrastructure decision owed by the founder (§8).

**D9 Ingestion and intake (one Neon transaction).** `ingestCapturedPayment(orderId, captureId)` fetches and verifies, then in one transaction: inserts the inbox row (`UNIQUE(producer, event_id)`; a synthetic `capture:{captureId}` event id for pull-derived work); creates at most one `commerce_orders` mirror row (including the mock shipping option id and the region, so M5 has the ship method), at most one `production_jobs` row per `(medusa_order_id, medusa_line_item_id)` **in the production journal, written only through the narrow definer function `intake_production_job` (pinned `search_path`, dedicated owner role; reconciliation C-02, R1; both schemas are in one Neon database, so ingestion still commits in one transaction)**, and at most one `digital_entitlements` row per `(medusa_order_line_id, export_kind, source_version_id, export_profile_version)`; and enqueues `integration_outbox` rows (`commerce.order_paid_verified.v1`). **Verification** per personalized line: the quote exists and its hash matches; the quote owner equals the user mapped to the order's customer; storefront and channel match; variant, currency and unit price equal the quote; the composition version still exists with the quoted `scene_sha256`; the captured amount equals the order total; the deployment is a sandbox if the quote is `sandbox_quote_only`. Any mismatch quarantines the inbox row with a coarse reason, creates no job, and raises a finding for a human. Nothing auto-corrects. **`production_jobs.state` is constrained by a `CHECK` to `pending_asset_verification`, `cancelled_before_release` and `production_exception`.** M5, which owns the production journal after `0001`, relaxes that by migration; until then no row can be released, so "never a live shipment" is structural. **Known graph gap (reconciliation C-09):** `PLANE_E_GRAPH` reaches `production_exception` only from `released_to_partner` onward, so the `CHECK`'s third value has no legal entry from `pending_asset_verification` yet. A root contract PR adds the missing edges (a superset that also serves M5); it must merge before S8 if M4 wants that exit, and no M4 step edits `state-machines.ts`. Credit-package and unknown line kinds are parked with a finding and grant nothing.

**D10 Refund, cancel and out-of-order.** `order.canceled` or a refund before release moves the job to `cancelled_before_release` and the entitlement to `refunded` or `revoked`; history is appended, never erased. A refund event for an order not yet ingested parks and re-queries Medusa. A refund after any release state cannot happen in M4. Chargeback and the wallet reversal belong to W3.

**D11 Outbox.** `integration_outbox` rows commit with the local business change. M4 builds the table, enqueue, claim, ack, bounded attempts with backoff and jitter fields, and a visible dead-letter state. It builds no remote dispatcher, because its only consumer is M5. The Medusa side has **no** outbox: a subscriber runs after the capture commit, so a Medusa-side outbox would share the same loss window as a direct push, and the pull reconciler already covers it. S1 re-checks whether a Medusa hook can commit in the same transaction; if it can, that is an ADR amendment, not a silent change.

**D12 Fail-closed fulfillment guard.** A Medusa-side guard refuses to create a fulfillment for an order containing a personalized line unless a Vynvori release marker is present. Only M5 can set that marker. M4 never sets it. S6 defines the marker's shape; M5 S12 is its only writer (reconciliation C-10 d). S1 determines whether a workflow hook exists for fulfillment creation in 2.23.1; if not, the guard is a subscriber plus an admin route check, and the ADR states what that does not cover.

**D13 Not reachable by the ledger.** A static test asserts M4 modules import nothing from `@vynvori/db/ledger*` and register no grant source. A paid credit line therefore cannot become credits in M4.

**D14 Closed by default.** `M4_COMMERCE_SANDBOX_ENABLED` must be explicitly set, a staging identity canary must be on, `VERCEL_ENV` must not be `production`, and the Medusa side must be marked sandbox, as M3's composition gate does. With any of them unset the routes answer closed and the cart page stays the static preview. Rate limits for quote, add-item and checkout are `M4_LIMIT_*` values supplied per deployment; unset means closed (§7).

**D15 Mock shipping.** The sandbox has a manual fulfillment provider with flat, clearly synthetic shipping options for the regions the founder configures. No carrier API, no real rate, no ETA. Storefront ETA shows an unset slot until a rate-table version is approved (doc 09, doc 17).

**D16 Errors and HTTP.** Typed error mapping uses existing codes where they exist (`QUOTE_EXPIRED`, `QUOTE_STALE`, `COMPOSITION_INVALID`, `PRINT_PROFILE_UNAPPROVED`, `COMMERCE_REGION_UNAVAILABLE`, `MEDUSA_PAYMENT_NOT_VERIFIED`, `RIGHTS_BLOCKED`); 409 for stale or already-used mismatches, 422 for invalid scene, quantity or zones, 429 for rate limits, 503 for closed or unavailable. Financial commands require `Idempotency-Key`, expected revision and the quote id. Any new code is an additive internal code.

## 6. Steps, dependencies and lanes

One step = one thread = one branch from `main` = one PR. The registry's sliding window fills a slot only with a step whose dependencies are merged and whose files and journals do not overlap a running step. **R0 is a coordinator step, not a worker step.**

```mermaid
flowchart LR
 R0[R0 root grants] --> S1[S1 Medusa verification + M4 ADR]
 S1 --> S2[S2 contracts]
 S1 --> S5[S5 sandbox catalog]
 S2 --> S3[S3 commerce 0001: quotes, inbox, outbox]
 S3 --> S4[S4 quote service]
 S3 --> S8[S8 commerce 0002, production 0001, ingestion]
 S2 --> S6[S6 Medusa personalization + boundary]
 S4 --> S6
 S5 --> S6
 S4 --> S7[S7 BFF commerce routes]
 S6 --> S7
 S8 --> S9[S9 receiver, subscribers, reconciler]
 S6 --> S9
 S9 --> S10[S10 refund, cancel, out-of-order]
 S7 --> S11[S11 cart and checkout UI]
 S8 --> S12[S12 digital-export intake, optional]
 S10 --> S13[S13 acceptance, evidence, checklists]
 S11 --> S13
 S12 --> S13
```

| Step | Title | Security-critical | Migration | Depends on |
|---|---|---|---|---|
| R0 | Registry, lane grants, `.env.example` names, CI steps (coordinator PR) | — | — | founder go |
| S1 | Verify the Medusa 2.23.1 commerce surface, write the M4 ADR, add the Medusa integration harness | no, but an escalation point | none | R0 |
| S2 | Commerce contracts, event schemas and fixtures | no | none | S1 |
| S3 | Commerce journal and `0001_commerce_core` (quotes, inbox, outbox) + store | review required | `commerce/0001` | S2 |
| S4 | Quote signing, verification and issuance from a frozen version | **yes** | none | S3 |
| S5 | Sandbox catalog seed, channel-scoped public catalog route | no | none | S1 |
| S6 | Medusa validated add-item, cart-completion re-validation, fulfillment guard, store allowlist | **yes** | none (no Medusa module table, D11) | S2, S4, S5 |
| S7 | BFF routes: quote, cart, add item, checkout complete | review required | none | S4, S6 |
| S8 | `0002_order_intake`, production `0001`, and the ingestion function | **yes** | `commerce/0002`, `production/0001` | S3 |
| S9 | Event receiver, Medusa subscribers, pull reconciler | **yes** | none | S6, S8 |
| S10 | Refund, cancel and out-of-order handling | review required | none | S9 |
| S11 | Cart and sandbox checkout UI | no (`react-reviewer`, accessibility) | none | S7 |
| S12 | Digital-export entitlement intake (plumbing only; may move to W3) | review required | none (table in `0002`) | S8 |
| S13 | Acceptance suite, evidence record, sandbox runbook, founder checklists | no | none | S10, S11, S12 |

Model tier: the registry runs security-critical steps (S4, S6, S8, S9) on the strongest model; the coordinator may apply the founder's 2026-12-03 standing instruction for Sonnet implementers instead. **The security review is required either way**, and also for S3, S7, S10 and S12.

| Step | Files (new unless noted) | Lanes |
|---|---|---|
| S1 | `docs/implementation/ADR-<number>-M4-Sandbox-Commerce.md` (number from the registry); `apps/medusa/tests/commerce-surface/**`; `scripts/test-medusa-commerce.mjs` | ADR (request) |
| S2 | `packages/contracts/src/{commerce-quote.ts,commerce-events.ts,commerce-catalog.ts}`; export lines in `index.ts` (edit); `packages/contracts/tests/commerce-*.test.ts`; `packages/contracts/tests/fixtures/commerce/*.json` | contracts (grant) |
| S3 | `packages/db/commerce-migrations/{plan.json,0001_commerce_core.sql,rollback/0001_commerce_core.down.sql}`; `src/{commerce-migrations.ts,commerce-store.ts}`; `tests/{commerce-fixture.ts,commerce-migrations.test.ts,commerce-store.test.ts}`; `package.json` `exports` (edit) | commerce journal (request), ADR addendum |
| S4 | `packages/commerce/src/{commerce-quote-core.ts,commerce-quote.ts}`; tests; contracts additive only if a schema is missing | ADR addendum |
| S5 | `apps/medusa/src/catalog/**` (founder-file schema, idempotent seed); `apps/medusa/src/scripts/seed-sandbox-catalog.ts`; `packages/commerce/src/commerce-catalog.ts`; `apps/web/src/app/api/v1/catalog/black-oversized-tee/route.ts`; tests including two-channel leakage | none beyond ADR |
| S6 | `apps/medusa/src/workflows/**`, `src/api/store/vynvori/**` (route path verified in S1), `src/api/middlewares.ts` (**edit**), hook files; `apps/medusa/tests/**` | ADR addendum; CI Medusa step (root) |
| S7 | `apps/web/src/app/api/v1/compositions/[id]/quote/route.ts`; `apps/web/src/app/api/v1/commerce/**`; `apps/web/src/server/commerce-runtime.ts`; `packages/commerce/src/commerce-http.ts`; tests | `.env.example` names (root) |
| S8 | `packages/db/commerce-migrations/0002_order_intake.sql` + rollback; `packages/db/production-migrations/{plan.json,0001_production_jobs_intake.sql,rollback/0001_production_jobs_intake.down.sql}` and its runner and tests; `plan.json` and `exports` (edit); `src/commerce-intake.ts`; `packages/commerce/src/commerce-ingest.ts`; tests | commerce journal, production journal (one-time grant), ADR addendum |
| S9 | `apps/web/src/app/api/internal/commerce/events/route.ts` (path illustrative); `packages/commerce/src/{commerce-events-http.ts,commerce-reconcile.ts}`; `apps/medusa/src/subscribers/**`; `scripts/commerce-reconcile.mjs`; tests | `.env.example` names (root) |
| S10 | edits to `commerce-ingest.ts`; `packages/db/tests/commerce-reversal.test.ts` | — |
| S11 | `apps/web/src/app/cart/**` (edit), `apps/web/src/app/checkout/**`, `apps/web/src/components/commerce/**`; `scripts/browser-commerce.mjs`; tests | smoke-script `fetch(` allowlist (root) |
| S12 | `packages/commerce/src/commerce-export-intake.ts`; tests | — |
| S13 | `packages/db/tests/commerce-acceptance.test.ts`; `apps/medusa/tests/commerce-acceptance*`; `docs/implementation/{M4-Evidence.md,M4-Sandbox-Checklists.md}` | — |

No step touches `.github/**`, `security/**`, `scripts/security/**`, protected files, the registry, the ledger journal, the composition journal, or M3 and M7 source.

### Step briefs (each is pasted with §2 and §3)

Common exit criteria: `npm ci`; `npm run lint`; `npm run typecheck`; `npm test`; `npm run security:audit`; `npm run smoke:security`. The PR cites the CI job and log lines for anything only CI can prove, with an explicit NOT RUN column; it carries the ADR addendum, migration and rollback, contract diff, security notes, and "flags unchanged".

**S1 — Verify the Medusa 2.23.1 commerce surface.** Goal: replace the F7 "not confirmed" list with executed facts, finalize the M4 ADR, and give later steps a CI harness. Tasks: (1) boot the built Medusa against CI Postgres and record the real store route that adds an item with a server price; whether lines with the same variant and different metadata merge; the events emitted and their payloads on capture, order placement, cancel and refund with the system payment provider; whether the local event bus loses an event across a restart (documented or measured); the hooks available on `completeCartWorkflow` and fulfillment creation; how the publishable key reaches a custom store route; whether #18112's leak reproduces on 2.23.1; whether `apps/medusa` can import `packages/commerce/*-core.ts` in the Docker build; **and, so that M5 starts from executed facts (reconciliation C-10 c), the mechanism for a custom Admin API route and an Admin widget on 2.23.1 and the hooks available on the fulfilment creation workflow.** (2) The M4 ADR with D1 to D16 in final wording, the connection budget, rollout "not authorized", rollback, and a list of what each finding changed. (3) A harness `scripts/test-medusa-commerce.mjs` plus tests under `apps/medusa/tests/commerce-surface/`, runnable by a root CI step (R0). Any finding that contradicts the docs, or makes D4, D8, D11 or D12 unachievable, **stops the step and goes to the coordinator** (AGENTS.md (b)). No product code, no dependency change.

**S2 — Contracts.** Strict Zod schemas, no numeric defaults, for: the signed quote envelope and the price-component list; the personalized line metadata; the `CatalogProductV1` public projection (no private inventory counts); event schemas `commerce.payment_captured.v1`, `commerce.order_paid_verified.v1`, `commerce.order_canceled.v1` and `commerce.payment_refunded.v1` with the doc 10 envelope; an internal-only module for anything carrying keys or capture ids; a serialized fixture per event version (doc 10); the `MedusaCommercePort` data types (order, line, payment and refund state, and `disputeStatus: none | open | unknown`), defined once here and in S8 as the one port M5's payment verification views (reconciliation A3, G-02); and, unless M8a SA1 merged it first, the shared `StorefrontIdSchema` (D6). `findLeakedInternalFields` stays clean. Additive only; no edit to `state-machines.ts`, `operations.ts`, `quote.ts` or ledger files.

**S3 — Commerce journal `0001`.** New journal on the pattern of `composition-migrations.ts` (loopback-only runner, pinned SHA-256, advisory lock, journal-versus-schema drift check, `OUTCOME_UNKNOWN` handling; the down script drops the journal schema too, as ledger `0001` does). Tables: `commerce_quotes` (immutable, append-only trigger, `UNIQUE(quote_id)`, `UNIQUE(owner, idempotency key)`), `integration_inbox` (`UNIQUE(producer, event_id)`, `UNIQUE(producer, nonce)`, status `received|processed|quarantined|parked`), `integration_outbox` (committed with the change, state, attempts, `next_attempt_at`, dead letter). Store: insert quote idempotently, read by owner, inbox claim and mark, outbox enqueue, claim and ack. Tests: up, down, up, and down refuses with rows; append-only; same key and payload gives one row; same key and different payload conflicts; 50-way concurrent duplicate inbox insert gives one row.

**S4 — Quote service (security-critical).** `commerce-quote-core.ts` (no I/O, importable by Medusa): canonical encoding, HMAC with key id and rotation, verification with an injected clock. `commerce-quote.ts`: load the owned frozen version through the composition store port (owner check first), refuse an unfrozen, stale, wrong-owner, wrong-brand, `preview_only` (until Q1) or unquoted-profile version, **an untagged composition (no `storefront_id`) and a tagged one whose tag differs from the deploy's brand (the latter answers `NOT_FOUND`; reconciliation C-08, nothing is lost because no legacy tagged data exists),** take price components from a `PricePolicyPort` whose absence means closed, persist and return the signed quote. Tests: every field tampered rejects; expired and exactly-at-expiry reject; replay under a different owner or brand rejects; the same request twice returns the same quote; a draft edit after freeze cannot reuse the old quote; no price from the client is read anywhere (static test).

**S5 — Sandbox catalog.** Strict schema for the founder's catalog file (sizes, synthetic sandbox prices, currency, regions, stock); an idempotent seed (running twice changes nothing); one stock location; a channel and publishable key per configured brand; mock shipping options; `GET /api/v1/catalog/black-oversized-tee` through channel-scoped routes, cached, with no inventory counts. Tests (CI Medusa): seed idempotent; two synthetic channels do not leak into each other, including the expanded-products routes; an unset file makes the seed refuse; no value from the repository reaches a real deployment.

**S6 — Medusa personalization (security-critical).** A custom workflow that runs under an explicit cart lock and wraps `addToCartWorkflow` with: signed-quote verification through the `-core` module; owner, channel, variant, region and currency checks; server `unit_price` from the quote components; personalization metadata; idempotent re-add; quantity 1. A re-validation hook at cart completion (signature, expiry, brand). The fail-closed fulfillment guard (D12), including the shape of the release marker. S6 merges before any M5 edit to `apps/medusa/src/api/middlewares.ts`; M5's route entries are additive after it (C-10 a). **An edit to `foundationBoundary` that replaces the blanket Store-write denial with an allowlist limited to the new route and the cart and payment steps checkout needs, and only when the private-bridge enrolment and the sandbox marker are present;** every other write stays 403. Tests: tampered, expired, foreign-owner, foreign-brand and foreign-cart attempts rejected with uniform responses; two compositions on one variant make two lines; a stock Store write outside the allowlist still returns 403; the guard blocks a fulfillment for a personalized order; no browser-supplied price is honored.

**S7 — BFF commerce routes.** Thin Next wrappers over a shared Request/Response core in `packages/commerce` (the `composition-http` pattern): CSRF and exact origin on every mutation, bounded body, `Idempotency-Key`, expected revision, session owner taken from the M1b session and never from the body, rate limits from `M4_LIMIT_*` (unset closes), the D14 closed gate, error mapping (D16). Routes: quote, create or fetch cart, add item, complete sandbox checkout, read own order. Tests: a second user gets `NOT_FOUND` for the first user's composition, quote, cart and order (API-R2-08); the closed gate answers closed; no Medusa admin credential reaches the browser.

**S8 — Order intake and ingestion (security-critical).** Two additive migrations with tested rollbacks. Commerce `0002_order_intake`: `commerce_orders` mirror (`UNIQUE(medusa_order_id)`, with the mock shipping option id and region), `digital_entitlements`, `reconciliation_findings`. Production `0001_production_jobs_intake` in the new production journal (`vynvori_production`, requires identity and composition; runner copied from composition's; lock key 6; created under a one-time grant): `production_jobs` with the state `CHECK` of D9 and `UNIQUE(medusa_order_id, medusa_line_item_id)`, and the definer function `intake_production_job`, so the runtime role holds no direct write on the table from its first migration. M5 owns the journal after `0001`. `ingestCapturedPayment` per D9 behind a `MedusaCommercePort` (authoritative fetch through the private bridge; a synthetic port in tests). The port also exposes a **current payment and refund state for an order** operation (M5 re-fetches at release time, not only at intake) and a `disputeStatus` field, `none | open | unknown`; no processor is chosen, so an absent source reads `unknown`, never "no dispute" (G-02). Tests: N parallel and N sequential deliveries of one capture yield one order row, one job, one entitlement and one outbox row; every verification failure quarantines and creates nothing; an unknown or credit-package line is parked and grants nothing; a job cannot be written in any state outside the `CHECK`; the D13 static test.

**S9 — Receiver, subscribers, reconciler (security-critical).** The HMAC receiver (D8) with the full negative matrix: wrong signature, replayed nonce, timestamp outside the window, unknown producer, oversized or malformed body, wrong content type. Medusa subscribers for `payment.captured`, `payment.refunded`, `order.canceled` and `order.placed` that build envelopes with ids only and post best effort. The pull reconciler (library plus operator script) with a cursor, listing through the private bridge and ingesting through the same function. Tests: receiver crash after commit and before ack converges on replay; Medusa unavailable then available converges via reconcile; an induced mismatch raises a finding; a lost push event is recovered by reconcile; a forged event never reaches `ingestCapturedPayment` without an authoritative fetch.

**S10 — Refund, cancel, out-of-order.** D10 in code and tests: cancel before release, partial refund (recorded, job held), refund before capture ingested (parked, then resolved), late refund on an already-cancelled job (no-op), manual replay of a poison event. History is appended; nothing is erased.

**S11 — Cart and sandbox checkout UI.** Replaces the static preview only when the gate is open; with the gate closed the page is byte-for-byte the preview. States: empty, one personalized line (proof thumbnail from the owned frozen version, size, zones, short version hash), expired quote, price unavailable, region unavailable, payment sandbox, order placed (QA hold disclosed: paid is not approved to print). Unset money and delivery figures stay visible slots, never invented numbers. Brand-aware through `activeBrand()` without touching shared proof and checkout terms. Browser tests are flags-OFF plus synthetic-response component states, as in M3 (ruling QA); no server-backed journey.

**S12 — Digital-export intake (optional).** Creates an entitlement in `paid_pending_artifact` for an export SKU line keyed to the exact immutable source version and export profile, with `exports.paid` still false. No export render (M5) and no download. The founder may move this to W3 (Q5).

**S13 — Acceptance, evidence, checklists.** The end-to-end CI suite on real Medusa 2.23.1 plus Postgres with synthetic fixtures: tamper matrix, cross-user and cross-brand matrix, single entitlement per capture under replay, reconcile after induced loss. `M4-Evidence.md` records what ran, what did not, and the CI job and line cites. `M4-Sandbox-Checklists.md`, in the style of `M3-Closure-Checklists.md`, gives exact steps, expected result, evidence artifact and rollback for each founder-only item in §8. Proposed ACC effects only; the protected matrix is not edited.

## 7. Numbered resources and lane grants requested (none allocated)

| Resource | Request | Reason |
|---|---|---|
| ADR number | **one ADR (not allocated; ADR-0028 went to the flag registry and ADR-0029 to the payment tenders, see the registry, so M4 receives the next free number when S1 starts)** for M4, with per-step addenda as ADR-0021 and ADR-0022 did; no second ADR unless S1 finds a change to an accepted ADR | D1 to D16 |
| Migration journal | **new journal `packages/db/commerce-migrations/`**, data schema `vynvori_commerce`, journal schema `vynvori_commerce_migrations`; numbers `0001_commerce_core` (S3) and `0002_order_intake` (S8; it no longer holds `production_jobs`). The registry says a milestone never appends to another's journal | quotes, inbox, outbox, intake |
| Migration journal (one-time grant) | **new journal `packages/db/production-migrations/`**, data schema `vynvori_production`, journal schema `vynvori_production_migrations`, requires identity and composition. **M5 owns it; S8 gets a one-time grant to create `0001_production_jobs_intake`** (`production_jobs` plus the definer function `intake_production_job`). Reason: moving a table across schemas later is a destructive-looking migration, and keeping it in this journal would make M5 alter M4's (reconciliation C-02, R1) | S8 |
| Advisory-lock key | **`(742110, 5)`** for commerce migrations, and **`(742110, 6)`** for the production journal (reserved for M5, whose journal S8 creates). Both are reserved by the coordinator, not yet recorded in the registry; 8 is M8a's. No runtime advisory lock is requested; uniqueness and row locks serialize ingestion | journal runner |
| DB test names and budget | `vynvori_m4_<name>_test`, one database per test file. Declared peak: one concurrency file at most 60 connections, every other file at most 5, and at most 8 other files, so **at most 100**. Existing declared peaks (M7 about 112 for its one file, M3 20 plus 5 per file, M1b) share the 230 ceiling, so root should confirm the sum or serialize the Postgres suites with `--test-concurrency=1`, as the registry already allows | F10 |
| `packages/contracts` lane | additive grant for S2 and S4: new files `commerce-quote.ts`, `commerce-events.ts`, `commerce-catalog.ts`, export lines in `index.ts` (serialized with M5 S1's export lines), the shared `storefront.ts` (`StorefrontIdSchema`) unless M8a SA1 adds it first, and a `server-only` internal module if a key-bearing type is needed | S2 |
| `.env.example` (root lane, **commented key names only**) | proposed names: `M4_COMMERCE_SANDBOX_ENABLED`, `M4_QUOTE_SIGNING_KEY`, `M4_QUOTE_SIGNING_KEY_ID`, `M4_QUOTE_TTL_SECONDS`, `M4_EVENT_SIGNING_KEY`, `M4_EVENT_SIGNING_KEY_ID`, `M4_EVENT_TIMESTAMP_SKEW_SECONDS`, `M4_MEDUSA_SALES_CHANNEL_ID`, `M4_MEDUSA_PUBLISHABLE_KEY`, `M4_CATALOG_SEED_FILE`, and `M4_LIMIT_*` keys for quote, add-item and checkout rates (counts and windows). **No value anywhere in the repository.** The names are proposals; the coordinator allocates them | S5, S7, S9 |
| CI (root lane) | a Medusa commerce integration step in `db-integration` (it already boots Medusa against Postgres) running `scripts/test-medusa-commerce.mjs`; a `container` check that the Medusa image still builds with the shared `-core` imports; the `scripts/security-smoke.mjs` `fetch(` allowlist entry for the S11 browser file. Do not guess `timeout-minutes` | S1, S6, S11 |
| Dependencies | **none requested.** If S1 proves a Medusa test utility or SDK is needed, that is a separate request, and any new advisory fails `security:audit` (ADR-0020) | — |
| Protected files, registry, ledger | untouched. Acceptance-row proposals go in `M4-Evidence.md` for the coordinator and the founder | — |

## 8. What the founder must provide

**Not needed to start any worker step** (CI-only evidence): nothing beyond the go and the answers to Q1 and Q2. Every S1 to S13 acceptance can run in CI against a Medusa built from the repository, a throwaway Postgres and synthetic fixtures, at no cost. That evidence supports ACC-08, ACC-09, ACC-10 and ACC-23 as **IN_PROGRESS with executed CI evidence**.

**Needed before M4 can be proposed PASSED, or before a human can click through a sandbox order** (cloud work stays the founder's; no thread touches it):

| # | Item | Why | Blocks |
|---|---|---|---|
| P1 | **A persistent Medusa sandbox host, and the decision on where it runs.** Doc 09 locks a dedicated Medusa Cloud project; ADR-0004 was a self-hosted Cloud Run direction whose service is now **deleted**; the Medusa Cloud plugin stays disabled until the founder opts in. Self-hosted shared mode has no durable event bus (F8), which D8 tolerates. A new remote-staging approval and policy are needed (precedent ADR-0005 and ADR-0006, retired by ADR-0019) | ACC-08 needs a **dedicated project** and a separate sandbox merchant | click-through, ACC-08 PASSED |
| P2 | Neon branch and databases for the sandbox Medusa and for the Vynvori commerce journal, scoped roles, and a founder-executed backup and migration of commerce `0001` and `0002` (the M3 B1 pattern) | live persistence | click-through |
| P3 | The sandbox catalog file, kept outside the repository: the size list, currency, regions, **synthetic** sandbox prices and stock counts. The plan supplies none | D1 | S5 in a sandbox |
| P4 | Secrets set per deployment: quote signing key and key id, event signing key and key id, quote lifetime, timestamp window, the `M4_LIMIT_*` values, sales channel and publishable key ids. Distinct from the M1b bridge keys | D2, D8, D14 | any sandbox use |
| P5 | M1b live gates for the staging identity: central trust remedy, live migration and grants, live negatives, sign-off | real customer mapping instead of synthetic authority | authenticated sandbox, M4 PASSED |
| P6 | A staging Vercel deployment at the origin pinned by ADR-0012 (`staging.vynvori.com`), with the staging identity canary on | D14 | click-through |
| P7 | A scheduler, or an operator routine, for the pull reconciler, because shared-mode Medusa cannot be relied on to run scheduled work | D8 | production-like reliability |
| P8 | The answer to Q1 (the sandbox quote profile status) | D3 | any sandbox purchase |

**Explicitly not needed for M4:** a payment processor, a legal entity, tax setup, carrier quotes or rates, a supplier print profile or samples, R2 (M4 stores hashes and ids only), a scanner, or any shipping ETA. If the founder later wants a processor's test mode, that is its own dependency-lane step.

## 9. Founder questions

Defaults are safe and keep every gate closed. Nothing is decided by this plan. Q1 and Q2 are Q-05 and Q-03 in the consolidated list of [Plans-Reconciliation-2026-12.md](Plans-Reconciliation-2026-12.md) §5.

| # | Question | Needed by | Default if unanswered | Recommendation |
|---|---|---|---|---|
| Q1 | **Approve a sandbox-only quote profile status** (working name `sandbox_quote_only`) so a quote and a sandbox order can exist while no supplier print profile does. It is stamped in the quote, refused outside a sandbox, and never makes anything print-eligible (D3). Doc 16 says a quote blocks on a preview-only profile, so this extends an approved requirement | S4 (CI works without it, using a synthetic profile) and any click-through | No sandbox purchase is possible; S4 to S6 are built and tested in CI only | Approve, with the limits above |
| Q2 | **Open W2 for sandbox-only, synthetic-fixture steps** on "M1b and M3 local closure complete", leaving M4 PASSED and any non-synthetic use gated on M1b PASSED and M3 PASSED. Reason: the literal gate cannot open before launch (§0) | any M4 worker | W2 stays blocked; nothing starts | Approve the narrow reading |
| Q3 | Persistent sandbox host: (A) CI only for now, (B) self-hosted again on Cloud Run with a new approval window, (C) a dedicated Medusa Cloud project | P1 | A | A now; C or B only when you want to click through, or before M9 |
| Q4 | Accept that **pull reconciliation is the delivery guarantee** and Medusa push is only an accelerator, and say who or what runs the reconciler | D8, P7 | operator-invoked only | Accept |
| Q5 | Keep digital-export intake (S12) in M4, or move it to W3 | S12 | keep it as the last, optional step | Keep, and let S13 not wait for it |
| Q6 | Personalized-line quantity. M4 allows 1 per line. What should two identical shirts do: two quote-bound lines, or a unit split on one job (doc 04, "appropriate unit split")? | before any multi-quantity | 1 only, 422 otherwise | Two quote-bound lines |
| Q7 | Confirm **no guest checkout**: a guest signs in and claims before quoting (D5) | S6, S7 | no guest cart | Confirm |
| Q8 | Confirm the storefront dimension stays on M4 tables only for now, and that adding it to compositions, projects and QA items is a later step with its own ADR and journal number (D6) | S3 | M4 tables only | Confirm |

## 10. Evidence policy and proposed ACC effects

- **Counts:** only CI-executed results, cited by job and log lines. `db-integration` for Postgres and the Medusa suites, `unit` for contracts and web, `container` for the image, `browser (<engine>)` for S11. A local run, local Postgres or local Chromium is reported `NOT_RUN`.
- Every step PR carries the ADR addendum, the migration and its rollback, the contract diff, API examples for each new route, security notes, flags unchanged, and an evidence table with a NOT RUN column.
- **Proposed effects** (the coordinator writes; the founder decides; the protected matrix is not edited by a step PR):

| Row | Today | After the steps, with CI evidence | Still open |
|---|---|---|---|
| ACC-08 | NOT_STARTED | `IN_PROGRESS`: seed, variants, channel scoping and leakage tested on Medusa 2.23.1 in CI | dedicated project and separate sandbox merchant (P1) |
| ACC-09 | NOT_STARTED | `IN_PROGRESS` on CI evidence (reconciliation C-18, consistent with M3 and M7, which claim no `PASSED` from synthetic evidence): tampered zone, price, owner, brand, expiry and version rejected; distinct lines for distinct compositions. The founder decides, since the row text says "Medusa quote server validated" | live sandbox repeat (P1 to P6) |
| ACC-10 | NOT_STARTED | `IN_PROGRESS`: a captured sandbox order produces exactly one production-intake job and one entitlement under replay | persistent sandbox, M1b live identity |
| ACC-12 | NOT_STARTED | plumbing note only (S12): owner entitlement keyed to an exact version; no download, `exports.paid` false | M5 render, licensing, fixed price |
| ACC-22 | NOT_STARTED | owner, cross-brand and BOLA tests for the new routes contribute | live identity (M1b), CSRF on staging |
| ACC-23 | NOT_STARTED | the doc 10 event matrix (duplicate, out of order, receiver crash, Medusa outage, wrong signature, replay, partial refund, induced mismatch) executed in CI for the commerce half. Shared with M7's ledger half | live Medusa, ledger reconciliation (W3) |
| ACC-16, 17, 19, 20, 25, 26 | blocked | unchanged. M4 does not touch print, QA, shipping quotes, legal setup or price cards | external gates |

## 11. Risks, assumptions and known gaps

| # | Item | Mitigation |
|---|---|---|
| R1 | The W2 gate may never open as written (§0, Q2) | founder question; the plan is complete either way |
| R2 | No approved print profile exists, so no real quote (D3, Q1) | sandbox-only status proposal; live rule untouched |
| R3 | Medusa events can be lost in shared mode (F8) | the pull reconciler is the guarantee; push is an accelerator; S1 measures the loss |
| R4 | Replacing `foundationBoundary` opens Store writes | S6 is security-critical; allowlist keyed to private-bridge enrolment, sandbox marker and signed requests; a test proves other writes stay 403; the ADR records the exact allowlist |
| R5 | Medusa line-merge, hook availability and the system provider capture path are unconfirmed | S1 is first and an escalation point; D4, D11 and D12 are written to survive either answer |
| R6 | Channel leakage on Medusa 2.23.1 (PR #18112) | two-channel leakage tests; the BFF filters by channel itself if the leak reproduces |
| R7 | Shared Postgres connection budget with M3, M7 and M1b | declared in §7; root confirms or serializes |
| R8 | One shared human QA queue across brands | not an M4 problem; recorded for M5 (a per-brand cap or preorder window is the founder's value) |
| R9 | The shared `-core` import may break the Medusa Docker build | S1 checks it; the fallback is a copied, test-pinned verifier |
| Gap | Medusa-side migrations (none planned) would need registry accounting if S1 changes D11 | an amendment, not a silent change |
| Gap | Plane E graph: `production_exception` is not reachable from `pending_asset_verification` or `preflight_pending` in `PLANE_E_GRAPH`, and M4's `CHECK` already lists it (C-09) | a root-owned contract PR adds the superset; M4 does not edit `state-machines.ts` |
| Gap | `storefront_id` on projects and QA items, and the brand-aware indexing switch (`X-Robots-Tag` must become brand-aware before any brand opens) | later steps, not M4 |

## 12. Handoffs to other milestones

- **M5** consumes `production_jobs` (production journal) in `pending_asset_verification`, the `commerce.order_paid_verified.v1` outbox rows, the stored `scene_sha256`, the profile version and the order mirror's ship method and region. It owns the production journal after `0001`, relaxes the job state `CHECK` by migration, adds `qa_decisions`, and is the only writer of the fulfillment release marker (D12). It adds its inbound event types (for example a fulfilment update) to **S9's single signed receiver** instead of building a second one (C-10 b), and builds the in-process claim and ack runner for the outbox, because M4 builds no dispatcher (D11, G-08).
- **W3, M7 top-ups** consume the verified-capture ingestion path and the parked credit-package findings. They need their own SECURITY DEFINER grant path and a registered grant source, both still gated.
- **Satellites.** M4 carries the brand dimension on its own tables and proves channel scoping. The memeskins catalog, the partner discount (verification and funding still open), per-domain sign-in, and indexing are separate steps.
- **M6a, M8a, M8b** are not touched. The M8b gallery may read order facts later.

## 13. Review gate record and mutation protocol

**Review record.** No adversarial or independent review has been run on this revision, and the reconciliation edits above were applied by one docs-only thread without one. Recommended before the founder reads it: one independent review of §5 D2 to D12 and §6 S6 and S8 against `docs/technical/09`, `10`, `12`, `16` and `22`, as the M3 and M7 plans received. The coordinator decides whether to commission it.

**Mutation protocol.** Steps may be split, inserted, skipped, reordered or abandoned only by a plan revision PR that states the reason and the affected steps, which the founder approves. A merged step is never rewritten; corrections are new steps. A finding that blocks a step goes to the coordinator, then the founder; a worker never works around a denied lane. After founder approval the coordinator issues one brief per step embedding §2, §3, the step's section and its ADR references verbatim.
