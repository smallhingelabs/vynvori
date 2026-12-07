# ADR 0030 — M4 sandbox commerce on Medusa 2.23.1

2026-12-05. Status: **proposed** (nothing here is approved; the founder decides by merging). Step: M4 S1, "verify the Medusa 2.23.1 commerce surface". Root grants for this step, recorded by the coordinator on 2026-12-05 after the founder's go ("M4 base plus P3 now": steps S1, S2, S5 and S6): ADR-0030 (this document), commerce migration journal numbers `0001_commerce_core` and `0002_order_intake` (no migration is written by S1, S2, S5 or S6), advisory-lock key 5, the `packages/contracts` additions listed for S2, commented `M4_*` names in `.env.example` (none added by S1), and the registry rows of this pull request. Workflow edits and new dependencies are **not** granted. The plan is [M4-Plan.md](M4-Plan.md), the payment track is [ADR-0029](ADR-0029-Payment-Tenders-Stripe-and-Ctokens.md) and [Payments-Plan.md](Payments-Plan.md). Founder decisions already made: M4 Q1 (a sandbox-only quote status) and Q2 (the narrow W2 reading) on 2026-12-04, and Q3 to Q8 as the plan recommends.

## Context

M4 delivers, behind closed flags and for sandbox use only, the commerce path from a frozen composition to a paid sandbox order that creates exactly one production-intake job on QA hold. The plan listed what it could not confirm about Medusa 2.23.1 (its finding F7). S1 replaces that list with executed facts. It adds **no product code**: a harness (`scripts/test-medusa-commerce.mjs`) and synthetic probes (`apps/medusa/tests/commerce-surface/`) that assert every fact below, so a change in Medusa fails the harness instead of silently invalidating this ADR. Every fixture value is `SYNTHETIC_*` and lives under `tests/`.

## Executed facts (each is a `PROBE` line the harness prints and asserts)

| # | Fact on Medusa 2.23.1 with Postgres | Probe |
|---|---|---|
| 1 | Medusa amounts are decimals in the currency's **major unit**: `unit_price: 29.99` is USD 29.99, and an order of one such line plus a flat 7 shipping totals 36.99. They are not minor units. | `line.server_unit_price_is_major_unit_decimal`, `order.after_complete` |
| 2 | `addToCartWorkflow` accepts a per-item `unit_price`; the line is stored with `is_custom_price: true`. | same |
| 3 | Lines merge when the variant, the metadata (deep equality) and the custom price all match: adding the same quote-bound line twice gives **one line with quantity 2**. A different metadata value, or a different price, makes a distinct line. | `line.same_variant_metadata_price_merges_quantity`, `line.different_metadata_makes_distinct_lines`, `line.different_price_same_metadata_makes_distinct_line` |
| 4 | `addToCartWorkflow` takes the cart lock itself **only as the outermost workflow** (`acquireLockStep` skips on a sub-workflow). Nested in a wrapper without its own lock, six concurrent identical adds produced **six lines**; with the wrapper holding `acquireLockStep` and `releaseLockStep`, they produced one line of quantity 6. | `lock.nested_without_wrapper_lock_observed`, `lock.explicit_wrapper_lock_serialises_concurrent_adds` |
| 5 | The stock Store line-item route accepts a client `metadata` record and ignores `unit_price` (source: `StoreAddCartLineItem` in `@medusajs/medusa`). A variant with no catalogue price cannot be added without a server price ("do not have a price"), and with a server price the order completes. | `unpriced_variant.stock_add_fails`, `unpriced_variant.server_price_add_and_order_succeed` |
| 6 | A cart created with only an `email` silently creates and binds a guest customer. A cart created with `customer_id` keeps that customer, and the order keeps the customer, the sales channel and the line metadata. | `cart.email_only_creates_implicit_customer`, `cart.bound_by_customer_id`, `order.after_complete` |
| 7 | `completeCartWorkflow` has hooks `validate`, `beforePaymentAuthorization` and `orderCreated`, run in that order. `validate` sees each line's metadata and custom price. The system payment provider **authorizes at completion** (collection `authorized`, payment not captured). | `hook.completeCart.order_and_payload`, `order.after_complete` |
| 8 | Capture is a separate step (`capturePaymentWorkflow`). After capture the collection is `completed` with `captured_amount` equal to the total, and **the order status stays `pending`**. | `order.after_capture` |
| 9 | Events carry **ids only**: `order.placed {id: order}`, `payment.captured {id: payment}`, `payment.refunded {id: payment}` (no amount and no refund id). A partial refund of 5 recorded `refunded_amount: 5` on the collection. | `event.*`, `events.payloads_carry_ids_only`, `order.after_partial_refund` |
| 10 | **Cancelling an order whose payment is captured refunds it in full by itself and emits `order.canceled` and `payment.refund.created`, but not `payment.refunded`.** Cancelling an order whose payment is only authorized cancels the payment and refunds nothing. | `cancel.captured_payment`, `cancel.authorized_payment` |
| 11 | The event bus is `LocalEventBusService`, in process. A subscriber that throws is called once and not retried, an event with no listener is dropped and not queued, and an event group queued before a restart cannot be released by the new process. | `bus.local_in_process_no_retry_no_queue`, `restart.*` |
| 12 | `createOrderFulfillmentWorkflow` has **only an after-the-fact hook** (`fulfillmentCreated`). A throw there aborts the workflow and rolls everything back: no fulfilment, fulfilled quantity 0, inventory unchanged, and no fulfilment, reservation or inventory event is released. With the manual provider no external call exists to leak. | `fulfilment.hook_throw_aborts_workflow`, `fulfilment.guard_rolls_back`, `fulfilment.allowed_when_marker_present` |
| 13 | Every Store route, including a custom one, passes the publishable-key middleware: `req.publishable_key_context.sales_channel_ids` is exactly the channels linked to the key, and a missing or unknown key answers 400. | `store.publishable_key_context` |
| 14 | A custom `POST` route under `/store` answers **403 `M2_OPERATION_DISABLED`** from `foundationBoundary` even with a valid key. | `store.custom_write_route_is_blocked_by_foundation_boundary` |
| 15 | `/store/products` is channel scoped (each key sees only its own product, and a product of another channel is 404). **Upstream issue #18112 reproduces:** with a channel A key, the collection, category, tag and type routes with `fields=*products` all return the channel B product. `/store/regions` is not channel scoped either. | `store.products_are_channel_scoped`, `store.issue_18112_reproduces_on_2_23_1`, `store.regions_are_not_channel_scoped` |
| 16 | A Medusa source file cannot import a `packages/commerce` `*-core.ts` module: `tsc` stops at **TS1479** (the package is an ES module, `apps/medusa` compiles to CommonJS), and a build experiment showed the output root moves to the repository root (`.medusa/server/apps/medusa/...`), which breaks the container layout. The two `COPY ...-core.ts` lines already in `apps/medusa/Dockerfile` are not used by any import in `apps/medusa/src` today. | `build.direct_import_of_commerce_core_rejected` |
| 17 | A custom Admin API route is a file under `src/api/admin/<path>/route.ts` with native Admin authentication (the existing `m2-readiness` route is the example). Admin widgets need `admin.disable: false` and `@medusajs/admin-sdk`, which is **not installed**. | `admin.mechanism` |

Not run by S1 (reported `NOT_RUN`, never passed): the container build (no Docker daemon in the thread sandbox), the CI `db-integration` job (Root has to add the harness step, see "Rollout"), a persistent or multi-process Medusa, a real payment provider, a non-manual fulfilment provider, and whether the fulfilment hook's input lets a guard find the order and its line metadata (S6 resolves that first; the workflow input has `order_id`, the hook input is `{fulfillment, additional_data}`). The local runs used a throwaway PostgreSQL 16 on loopback, which is feedback only.

## Decision (D1 to D16 in final wording; **bold** marks what S1 changed)

**D1 Catalog.** One product family (black oversized tee), size variants, per-variant stock, one stock location, mock shipping. The size list, currency, regions, stock and prices are founder-supplied sandbox configuration read by an idempotent seed command from a file kept outside the repository (the M3 limits pattern). CI uses `SYNTHETIC_*` fixtures. The repository never contains a real size, price or region. **Changed (fact 5): the seed creates variants with no catalogue price.** The quote price policy is the only price source, a stock add of a variant fails, and the public catalogue route shows prices from the policy, not from Medusa.

**D2 Quote.** A Neon-persisted, immutable, signed record `commerce_quotes` (fields as in the plan: owner, storefront, channel, composition version and `scene_sha256`, print profile and version, variant, zones, region, currency, price components, price and tax policy versions, issue and expiry times, content hash, key id). HMAC-SHA256 over a canonical encoding, a key id and two active keys for rotation; key and lifetime are per-deployment values; the injected clock treats `now == expires_at` as expired. Creation is idempotent on `Idempotency-Key` plus the canonical request hash. **Changed (fact 1): price components stay integer minor units in the quote, and the conversion to Medusa's decimal major unit happens in one place, in the shared core module, using the currency exponent (2 for USD) with integer arithmetic and no floating point; a test proves that the converted line total equals the quote total.**

**D3 Quote and the print profile.** Founder-approved (Q1, 2026-12-04): a new sandbox-only status (working name `sandbox_quote_only`) that is stamped into the quote, refused at cart completion and at intake in any deployment that is not a sandbox, and never makes a version print-eligible. Real profiles still block a `preview_only` quote.

**D4 Personalized line.** Metadata carries `quote_id`, `composition_version_id`, `scene_sha256` and a personalization key derived from the quote id; the server sets `unit_price`. The browser never supplies a price, discount, owner or zone price. Quantity is 1 per line (Q6). **Changed (facts 3 and 4): (a) lines with the same quote merge into quantity 2, so the wrapper workflow first looks for an existing line with the quote's personalization key and returns without adding (an idempotent re-add), and refuses any quantity other than 1; (b) the wrapper takes the cart lock itself (`acquireLockStep` before, `releaseLockStep` after the nested `addToCartWorkflow`), because the nested workflow takes none; the lock timeout and TTL are typed configuration, not constants invented here.**

**D5 Ownership and carts.** A cart is created for and bound to the mapped Medusa customer in the deploy brand's sales channel. The add-item route verifies, with the signed private-bridge pattern of ADR-0013, that the cart's customer equals the quote owner's mapping, that the key's channel equals the quote's channel and that the quote verifies and is unexpired. A different user's cart, quote, composition or order returns `NOT_FOUND`. No guest cart (Q7). **Changed (fact 6): carts are always created with `customer_id`, never with an email alone (which would create an unmapped guest customer).** **Changed (facts 5 and 14): the stock Store cart routes stay closed, because the stock line-item route lets a client write arbitrary `metadata`, which could forge a personalization key onto a stock line. Only the S6 route and the cart and payment steps checkout needs are allowlisted (D12 and S6).**

**D6 Satellite brands.** One backend, one sales channel and publishable key per brand, selected by the deploy's `BRAND`; `storefront_id` is required on every M4 table and part of every quote hash; compositions are tagged by ADR-0025. **Changed (fact 15): issue #18112 reproduces on 2.23.1. The public catalogue is served only from `/store/products`, which is channel scoped, and the boundary (S6) denies `GET` on the collection, product-category, product-tag and product-type Store routes, which no VYNVORI page uses. `/store/regions` is not channel scoped; a region carries a country and a currency, no product data, and no brand secret is placed in a region name.**

**D7 Payment in the sandbox.** The tender layer is [ADR-0029](ADR-0029-Payment-Tenders-Stripe-and-Ctokens.md). The built-in system provider remains the CI provider. **Changed (facts 7 and 8): "paid" is read from the payment collection (`captured_amount` equal to the order total and no refund beyond policy), never from the order status, which stays `pending` after capture.**

**D8 Events: push accelerates, pull guarantees.** Unchanged in principle and confirmed (fact 11): the local bus has no persistence, no retry and no queue, so a restart or a missing listener loses an event, and the pull reconciler is the delivery guarantee (Q4). **Changed (facts 9 and 10): the subscriber set is `payment.captured`, `payment.refund.created`, `order.canceled` and `order.placed`. `payment.refund.created` replaces `payment.refunded` as the refund trigger because it fires on both the explicit refund path and the cancel-with-captured-payment path, while `payment.refunded` fires only on the first. Payloads are ids only, so ingestion always fetches the order, payments, captures and refunds from Medusa before it believes anything; the refund amount comes from the fetched refund, never from the event.**

**D9 Ingestion and intake.** As in the plan (one Neon transaction; verification per personalized line; quarantine on any mismatch; `production_jobs.state` restricted by a `CHECK` to `pending_asset_verification`, `cancelled_before_release` and `production_exception`; credit-package and unknown line kinds parked). **Changed (fact 8): the captured-amount check reads the payment collection's `captured_amount`, and the order-paid check does not use the order status.** The known Plane E graph gap (reconciliation C-09) stays a root contract follow-up.

**D10 Refund, cancel, out-of-order.** As in the plan. **Changed (fact 10): a cancel of a captured order arrives as `order.canceled` plus a refund with no `payment.refunded`, so a refund is detected from the fetched refund list. Cancelling an authorized-only order produces no refund and a canceled payment.**

**D11 Outbox.** Unchanged: Neon `integration_outbox` committed with the local change; no Medusa-side outbox. S1 found no hook that commits in the same transaction as the Medusa change: workflow steps commit per module and events are released after the workflow succeeds (fact 9, and the group release in the local bus). That is read from the workflow structure and the executed ordering, not proven for every path, so a Medusa-side outbox would share the direct-push loss window and is not built.

**D12 Fail-closed fulfillment guard.** **Changed (fact 12): the guard is a `fulfillmentCreated` hook that throws unless the Vynvori release marker is present, which rolls the fulfilment back completely (executed). That hook runs after the fulfilment step, so for any provider that makes an external call the call would already have happened. The guard therefore has a second layer: an Admin route middleware on the fulfilment-creation routes (`POST /admin/orders/:id/fulfillments`) that refuses before the workflow starts. The first layer is the one the probe proves; the second is built and tested in S6 and is what protects a non-manual provider. M4 uses only the manual provider.** S6 defines the marker's shape; M5 S12 is its only writer; M4 never sets it.

**D13 Not reachable by the ledger.** A static test asserts M4 modules import nothing from `@vynvori/db/ledger*` and register no grant source.

**D14 Closed by default.** `M4_COMMERCE_SANDBOX_ENABLED` must be set explicitly, the staging identity canary must be on, `VERCEL_ENV` must not be `production`, and the Medusa side must be marked sandbox. Rate limits and lock timing are per-deployment values; unset means closed.

**D15 Mock shipping.** A manual fulfillment provider with flat, clearly synthetic options for the regions the founder configures. No carrier API, no real rate, no ETA.

**D16 Errors and HTTP.** As in the plan (existing codes where they exist; 409, 422, 429, 503 mapping; `Idempotency-Key`, expected revision and quote id on financial commands).

**D17 (new) Shared verifier for Medusa.** **Changed (fact 16): reconciliation R9's fallback is adopted. S4 writes `commerce-quote-core.ts` in `packages/commerce` (the BFF imports it) and a byte-identical copy under `apps/medusa/src/` (Medusa imports it); a unit test pins the two with a SHA-256 comparison and fails when they differ. The copy lives inside the Medusa app, so the Dockerfile needs no change, and the two unused `COPY ...-core.ts` lines stay as they are until a founder or Root decision removes them.**

**D18 (new) Admin surface for M5.** **Changed (fact 17): M5 builds its operator actions as Admin API routes and operator scripts (as the payments plan already does), not as dashboard widgets. A widget needs `admin.disable: false` and a new dependency (`@medusajs/admin-sdk`), which is a separate dependency-lane request.**

## What each finding changed in the plan

| Finding | Steps affected |
|---|---|
| 1 major-unit decimals | S2 (price components stay integers), S4 and S6 (one conversion function, tested) |
| 3, 4 merge and lock | S6 (idempotent re-add, quantity 1, explicit cart lock) |
| 5, 6, 14 stock route and customer binding | S5 (unpriced variants), S6 (allowlist, `customer_id` always), S7 |
| 9, 10 event payloads and cancel | S9 (subscriber set), S8 and S10 (refund read from the fetched refund list) |
| 12 fulfilment hook | S6 (hook guard plus Admin route pre-check, marker shape), M5 S12 |
| 15 channel leakage | S5 (catalogue from `/store/products` only), S6 (deny the four taxonomy routes) |
| 16 core import | S4 (copied, pinned verifier), S6 (imports the copy) |
| 17 admin | M5 (Admin API routes and scripts, no widgets) |

## S2 addendum (contracts, 2026-12-05)

**Founder decision (omor, 2026-12-05 09:44Z, message `cmsg_01L7Nx1wY6F6wRJ3AY2nhcr5YYtYLmri7JdbNRDXk4iN8K`, accepting the recommendation):** Medusa variants carry **no catalogue price**. Sandbox prices live only in the quote price policy, read from the out-of-repo sandbox catalogue file; this confirms D1 as changed by fact 5. The repository keeps synthetic values only.

S2 adds these contracts under the S2 grant to `packages/contracts`, with no runtime caller yet:

- `storefront.ts`: the shared `StorefrontIdSchema` (pattern pinned equal to SA1's support pattern by a test; `support-internal.ts` is not edited).
- `commerce-quote.ts` (public): `CommerceQuoteViewV1` (quantity 1, zones unique and sorted, integer minor-unit components that sum to the unit price, expiry after issue), price component kinds, quote profile status (`approved`, `sandbox_quote_only`) and `PersonalizedLineMetadataV1` (D4).
- `commerce-catalog.ts` (public): `CatalogProductV1`, with sizes (availability only, never a stock count) and print options priced from the policy.
- `commerce-internal.ts` (`server-only`): the stored signed quote record, the Medusa order and payment snapshots (refunded never above captured, dispute state explicit) and the `MedusaCommercePort` interface the reconciler calls.
- `commerce-events.ts` (`server-only`): doc 10 envelopes for `payment_captured`, `order_paid_verified`, `order_canceled` and `payment_refunded`, with a producer allowlist per type and `aggregateId` equal to `payload.medusaOrderId`. `payment_refunded` is fed by Medusa's `payment.refund.created` (fact 10).

Internal names are absent from the barrel, and the public schemas reject internal fields; tests in `packages/contracts/tests/commerce-contracts.test.ts` pin both.

## S5 addendum (sandbox catalogue, 2026-12-05)

**D14 amended (Root grant, 2026-12-05):** the environment opener `M4_COMMERCE_SANDBOX_ENABLED` is replaced by the registry flag `commerce.sandbox` ([ADR-0028](ADR-0028-Typed-Flag-Registry-and-Protected-Activations.md): environment may only close a flag). It is a launch-gate flag, risk financial, owner M4, requiring `identity.central_sso`, with **no brand, no deployment and no activation row**, so it is closed everywhere. The catalogue route additionally refuses a production deployment. The other D14 conditions (sandbox-marked Medusa, unset limits close) are unchanged.

What S5 adds:

- **Founder file schema** (`apps/medusa/src/catalog/sandbox-catalog-file.ts`, `sandbox-catalog.v1`): strict; storefronts (one channel and publishable key each), regions (currency and countries, a country in at most one region), one stock location, mock shipping (flat amounts per region in minor units, manual provider, D15), products (size variants with SKU and stock, the channels that sell them) and the price policy (print options with zones and minor-unit prices). The path comes from `M4_CATALOG_SEED_FILE`. A missing, relative or invalid file refuses, naming field paths and never a value. A file inside a checkout must be a `SYNTHETIC` fixture, and a synthetic or in-checkout file seeds only a local Medusa, so no repository value reaches a deployed sandbox.
- **Idempotent seed** (`apps/medusa/src/catalog/seed.ts`, run as `medusa exec ./src/scripts/seed-sandbox-catalog.ts`): finds each entity by its natural key and creates only what is missing. It never edits or deletes, and stops with `CATALOG_DRIFT` when an existing entity disagrees with the file. It marks the store `metadata.vynvori_sandbox = true`. Variants are created with `prices: []` and an explicit `variant_rank` (size-chart order). **The seed never writes the price policy into Medusa** (founder decision 2026-12-05).
- **Catalogue core and route** (`packages/commerce/src/commerce-catalog.ts`, `GET /api/v1/catalog/black-oversized-tee`): flag, then configuration (`M2_MEDUSA_ORIGIN`, `M4_MEDUSA_PUBLISHABLE_KEY`, deploy `BRAND`), then the price policy port, then `/store/products` only, with the brand's publishable key. Sizes are listed in variant-rank order. Availability is a boolean (managed stock above zero; no oversell), never a count. Responses: 503 `CATALOG_DISABLED`, 503 `CATALOG_NOT_CONFIGURED`, 503 `PRICE_POLICY_NOT_CONFIGURED`, 404 `CATALOG_NOT_FOUND`, 503 `CATALOG_UNAVAILABLE` (retryable). Cache lifetime is `M4_CATALOG_CACHE_SECONDS`, and unset means `no-store`.
- **Price policy until S4.** The policy port belongs to S4 (not yet in a founder go). Every deploy uses `unconfiguredPricePolicyPort`, so the route answers `PRICE_POLICY_NOT_CONFIGURED` even with the flag open. Tests and the harness use a synthetic port.

Harness facts added to `scripts/test-medusa-commerce.mjs`:
- `s5.seed_refuses_without_file`
- `s5.seed_refuses_repository_fixture_on_staging`
- `s5.seed_is_idempotent` (21 created, then 0)
- `s5.store_products_are_channel_scoped`
- `s5.variants_have_no_catalogue_price`
- `s5.catalog_core_reads_own_channel`
- `s5.catalog_core_cannot_read_other_channel`

They count as `NOT_RUN` until Root's CI step runs the harness.

Owed by the founder before a sandbox seed (the file, kept outside the repository; values already given are in the founder's messages of 2026-12-05):
- a flat mock shipping amount per region;
- the street line of the Docklands stock location;
- the country list for "worldwide";
- which storefronts sell the tee;
- the zone names behind "front, back and side".

## S3 addendum (commerce journal 0001 and store, 2026-12-05)

S3 adds the commerce journal `packages/db/commerce-migrations/` (allocated journal number `0001`, advisory-lock key `(742110, 5)`), its loopback-only runner `src/commerce-migrations.ts`, and the store `src/commerce-store.ts`. Nothing under `apps/` imports either yet; S4 is the first caller. No flag, route, grant, role, dependency or Medusa change.

- **Schema `vynvori_commerce`.** Three tables, all protected against `DELETE` and `TRUNCATE` by triggers:
  - `commerce_quotes` (D2): fully immutable. Unique on `quote_id`, on `content_sha256` and on `(owner_user_id, idempotency_key)`. It also stores `request_sha256`, the hash of the canonical create request, so the same key with a different request is a conflict and never a second quote. Composite foreign keys point to the frozen composition version and to the print profile. A `BEFORE INSERT` trigger also checks that the owner, storefront, scene hash and profile are the frozen version's own (D6, C-08), so a mismatched quote cannot be stored even by a buggy caller.
  - `integration_inbox` (D8): unique on `(producer, event_id)` and on `(producer, nonce)`. Only the status moves, and only forward: `received` to `processed`, `quarantined` or `parked`, and `parked` to `processed` or `quarantined`. `quarantined` and `parked` need a reason code.
  - `integration_outbox` (D11): the message (topic, aggregate, key, payload, hash) is immutable. Delivery bookkeeping uses `pending`, `in_flight` with a lease and claim token, `delivered` and `dead`. `delivered` and `dead` are final, and a dead letter is replayed by enqueuing a new row under a new key. The transition trigger allows only these moves, even for direct SQL:
    - a claim (`pending` to `in_flight`, or re-claiming an expired lease under a new token), which adds exactly one attempt;
    - extending a live lease under its own token;
    - `in_flight` to `pending`, `delivered` or `dead`;
    - `pending` to `dead`.

    A live lease cannot be taken over. Insert triggers make every new inbox row `received` and every new outbox row `pending` with no attempt.
- **No business value in the DDL or the store.** There is no default lifetime, lease, retry delay, attempt cap or batch size. Every number is a required argument from the caller's typed configuration, and a missing one is `INVALID_ARGUMENT` before any SQL runs. The store signs and prices nothing: it stores the S4-signed record as given. It rejects a timestamp that would not round-trip byte-for-byte through `timestamptz`, because the signature covers the string.
- **Store semantics.**
  - `insertQuote` is idempotent on `(owner, key)` and returns `replayed: true` with the stored row.
  - `getQuoteForOwner` returns `null` for another owner's quote, exactly as for a missing one.
  - `receiveInboxEvent` reports a redelivery as a same-payload duplicate. A reused event id or nonce with another payload is a duplicate with `samePayload: false`, which the caller must not process.
  - `claimInboxEvents` uses `FOR UPDATE SKIP LOCKED` inside the caller's transaction.
  - `enqueueOutbox` runs in the caller's transaction and is idempotent on its key; a different payload under the same key is `EVENT_CONFLICT`.
  - `claimOutbox` is one statement over a materialized `SKIP LOCKED` pick, so the limit holds under concurrency. It re-leases expired leases with a fresh token, and it dead-letters (`ATTEMPTS_EXHAUSTED`) a due message that already used the caller's `maxAttempts`, so a message that crashes every worker cannot loop forever.
  - `ackOutbox` and `failOutbox` need the live token, otherwise `STALE_CLAIM`.
  - Delivery is at least once, and consumers deduplicate on the key.
  - Callers run under READ COMMITTED (the default), so an idempotent replay sees the row another transaction committed.
  - Payload hashes use canonical JSON. Only plain objects, arrays, strings, finite numbers (not `-0`), booleans and null are accepted. **For S4:** `jsonb` reorders the keys of the stored `components`, so the quote's content hash and signature must be computed over canonical JSON and re-verified on read, never over the stored text.
- **Rollback** `rollback/0001_commerce_core.down.sql` is one `DO` block under the runner's lock, with `search_path` pinned and READ COMMITTED required. It takes `ACCESS EXCLUSIVE` locks on the three tables before its emptiness check, so a row cannot be committed between the check and the drop. It refuses while a later commerce migration is journaled or while any quote, inbox or outbox row exists: real commerce data is restored from backup, never dropped. Otherwise it drops the three tables and four functions by name, drops `vynvori_commerce` without `CASCADE`, then drops the journal schema, so up, down, up passes the drift check.
- **Tests** (`packages/db/tests/commerce-{fixture,migrations,store}.test.ts`). A read-only security review of this step found no critical or high issues. Its three medium findings (a rollback race, holes in the outbox transitions, and lease expiry with no attempt cap) are fixed above and covered by tests. Disposable databases are named `vynvori_m4_<name>_test` and reached on loopback as the synthetic superuser, through `M4_TEST_POSTGRES_URL` or CI's `M2_CREATIVE_DATABASE_URL`. Under `CI_REQUIRE_PG_TESTS=1` a missing URL fails the run; locally it skips and is `NOT_RUN`. The tests cover:
  - up, replay, drift, a missing prerequisite, and down then up;
  - down refusing with rows and with a later migration;
  - append-only and immutability;
  - the same key and payload giving one row, and the same key with a different payload conflicting;
  - 50 concurrent quote creates and 50 concurrent inbox deliveries each giving one row;
  - two-worker inbox and outbox claims never overlapping;
  - stale tokens after lease expiry;
  - retry delay and the dead-letter cap.

  The race pool is capped at 60 connections, within the budget under Resources.
- **Prerequisite order.** The commerce runner requires `vynvori_identity` and `vynvori_composition`. No staging or production apply is authorized: that needs the founder's separate remote-database approval.

**D8 note (payments P1 finding, 2026-12-05; recorded here, not acted on).** On Medusa 2.23.1, when a payment provider's `authorizePayment` returns `captured` (true for both tenders: ctokens per ADR-0029 D3, and Stripe with automatic capture), cart completion creates the Payment and the Capture without calling `capturePayment`. It emits no `payment.captured`: only `payment.capture.created`, `payment.payment.created` and `order.placed` fire (harness fact `pay.captured_in_authorize_events`, payments P1). So D8's `payment.captured` subscription would never fire for either tender, and only the pull reconciler would ingest paid orders. The open choice for S9 is to subscribe to `order.placed` and/or `payment.capture.created`, or to rely on pull only. S3 does not depend on it, because the inbox is producer- and event-type-agnostic. S9 needs the founder's go.

## S4 addendum (quote core and service, 2026-12-06)

S4 adds `packages/commerce/src/commerce-quote-core.ts` (exported as `@vynvori/commerce/quote-core`), its byte-identical Medusa copy `apps/medusa/src/commerce/commerce-quote-core.ts` (D17; a test pins the two by SHA-256), and the service `packages/commerce/src/commerce-quote.ts` (`@vynvori/commerce/quote`). Nothing under `apps/web` calls them yet: S7 wires the routes, S6 the Medusa checks. No flag, env name, route, migration, dependency or contract change.

- **Core (no I/O, imports only `node:crypto`).**
  - **Canonical encoding:** sorted fixed field names; every signed field is required; integers only (no `-0`); strings JSON-escaped; components limited to exactly four known keys, in a fixed order, so `jsonb` key reordering cannot change the encoding.
  - **Signing:** HMAC-SHA256 with a domain prefix, under the ring's signing key id, which is itself signed.
  - **Verification:**
    - The key ring holds at least one key and at most two (for rotation). Each key is at least 32 bytes, keys are distinct, and none may be all one byte value.
    - The content hash and the HMAC are compared in constant time.
    - Timestamps must be in `toISOString` form.
    - The structural invariants are re-checked: quantity 1, non-negative components that sum to the unit price, and zones unique and sorted.
    - On the clock, `now >= expiresAt` is expired and `now < issuedAt` is refused.
  - `personalizationKey(quoteId)` is the D4 line key. It keeps lines distinct and is never proof of authenticity.
  - `minorToMajor` and `majorToMinor` are the single conversion point for fact 1. They use integer arithmetic only, take ISO 4217 exponents for a small set of currencies, refuse any other currency, and return an exact decimal string. A test proves the converted line total equals the quote total.
- **Service.** `issueQuote(deps, ownerUserId, body, signal)` works as follows:
  - **Request:** only `compositionId`, `compositionVersionId`, `medusaVariantId` and `Idempotency-Key`. Any other field, such as a price, owner, brand, zone or currency, is `INVALID_REQUEST`. A static test proves the service reads no other request field.
  - **Owner:** the composition is read first through the owner-scoped store, so another owner's work is `NOT_FOUND`.
  - **Brand:** an untagged composition is `COMPOSITION_UNTAGGED`. A composition tagged for another brand is `NOT_FOUND` (C-08).
  - **Version:** it must be the current frozen version, and the draft must still equal it; otherwise `VERSION_STALE`. A blocked version is `VERSION_BLOCKED`.
  - **Profile:** the status comes from a `ProfileQuoteStatusPort`. No port, or no status, means not quotable. `sandbox_quote_only` is refused outside a sandbox deployment (D3). An `approved` profile never quotes a preview-only version (doc 16).
  - **Zones:** only pages with layers count; no printed zone is `NOTHING_TO_PRINT`.
  - **Price:** it comes from exactly one price-policy option whose zone set equals the printed zones. None, or more than one, is `ZONES_NOT_OFFERED`. No policy is `PRICE_POLICY_NOT_CONFIGURED`. This implements the founder's six fixed options as policy data, and the repository holds synthetic values only.
  - **Variant:** it must be offered in the brand's catalogue (`VariantCataloguePort`); otherwise `VARIANT_NOT_OFFERED`.
  - **Config:** channel, region, tax-policy version, lifetime (1 s up to a one-day ceiling), key ring and the sandbox switch are required config. A missing or invalid value is `QUOTE_NOT_CONFIGURED`, and nothing is defaulted.
  - **Order of checks:** every check runs before the idempotent insert (S3 `insertQuote`), so a replay is re-checked.
  - **Replay:** it returns the stored quote only while that quote still verifies and its price-policy version is the current one. Otherwise it is `QUOTE_REPLAY_STALE`, and the client asks again under a new key.
- `verifyQuoteFor(record, context, ring, now)` is the S6/S7 re-check. It runs signature and expiry through the core, then binds owner, brand, channel and sandbox. Callers also compare the quote's variant, region and currency with the cart and line they act on, and never trust an issue response in place of this check.
- **Security review** (read-only reviewer pass) found no critical or high issues. Two medium findings, replay freshness and structural re-checks in the verifier, are fixed and tested. So are four low findings: canonical timestamps, element-wise zone matching, a domain-separated HMAC, and distinct, non-constant ring keys. Clock skew between the BFF and Medusa is not allowed for: `NOT_YET_VALID` is strict. If a skew allowance is ever needed, it is a typed configuration value with no default.
- **Open for S7 (founder):** where the deployed BFF reads its runtime values. Those are the price policy (today only in the out-of-repo sandbox catalogue file), the quotable-profile list, the HMAC key ring, the lifetime and the tax-policy version. Each needs a named configuration source, and the key ring needs a secret store. No value is chosen here.

## S6 addendum (Medusa personalization and boundary, 2026-12-06)

S6 adds, under `apps/medusa/src/workflows/`:
- `vynvori/personalized-line-rules.ts`: pure rules. These are the hard parts:
  - **Binding:** every quote is verified through the pinned core (D17), then bound to the authenticated context. The checks are: the owner equals the BFF's mapped owner; the cart customer equals the bridge-proven customer (no guest carts, Q7); the brand maps to this deployment's channel, and the quote, the cart and the publishable key all name that channel; region and currency match; `sandbox_quote_only` is accepted only on a sandbox Medusa (D3). Every binding failure is the same `QUOTE_REJECTED`.
  - **Line:** built only from the verified quote: the quote's variant, quantity 1, the server price (from the core's `minorToMajor`) and the D4 metadata. A re-add of the same quote is idempotent. Any other line carrying the quote's key is `LINE_CONFLICT`, never "fixed".
  - **Completion re-check:** every line must be backed by exactly one supplied quote that still verifies and binds, and must match it exactly: variant, quantity 1, custom price, metadata. A stock line, an extra or repeated quote, or an empty cart is refused.
- `vynvori/add-personalized-line.ts`: `addPersonalizedLineWorkflow`. It takes the cart lock itself, with the stock key (the cart id) and settings-driven timeout and TTL (fact 6). It re-reads the cart under the lock, plans the line, runs `addToCartWorkflow` only for a new line, reads the line back, and releases the lock. The lock step's compensation releases it on failure.
- `vynvori/personalization-settings.ts`: the key ring, the brand-to-channel map, the sandbox switch and the lock timings. These live only in the container, never in workflow input or output, and they fail closed until a loader registers valid settings. That loader waits for the config grant.
- `vynvori/commerce-guards.ts` and `hooks/vynvori-commerce-guards.ts`. The guards cover a cart or order that carries a personalized line or that sells in one of this deployment's brand channels. Other channels keep stock behaviour, which is what the synthetic harness channels need.
  - **`completeCartWorkflow.validate`:** a guarded cart completes only with the custom route's proof (`input.vynvori`: quotes plus proven identity) and the completion re-check. The check runs under the stock completion lock, before payment authorization. A cart that is already completed is passed through, because stock re-completion creates nothing.
  - **`createOrderFulfillmentWorkflow.fulfillmentCreated` (D12):** a guarded order is fulfilled only when the release marker `order.metadata.vynvori_release_v1 = {schemaVersion: "vynvori-release.v1", releasedLineIds, qaDecisionId, releasedAt}` is exactly well formed and lists every fulfilled line. M5 S12 is its only writer, and it writes through the order module. M4 never sets it, so M4 fulfils no guarded order. An order that cannot be read is refused.
- `api/middlewares.ts`:
  - The boundary denies `GET` on the collection, product-category, product-tag and product-type Store routes (D6, fact 15).
  - `releaseMarkerWriteGuard` on `/admin/*` refuses any Admin write whose parsed body names the marker key at any depth. Medusa's body parser runs before custom middlewares. Routes that turn the body parser off, such as uploads, carry no order metadata.

**New executed facts (2.23.1)**, each confirmed by a local run (feedback only) and to be asserted by the s6 harness section:
- `unit_price` on an add sets `is_custom_price`.
- An extra completion input key reaches the `validate` hook.
- **A workflow hook takes exactly one handler** ("Cannot define multiple hook handlers"), so the production guards and the S1 probes' observer handlers on the same two hooks cannot coexist. The founder decides the probe change.
- The order-fulfilment link exists before `fulfillmentCreated`.

**Grants (founder, 2026-12-06, "yes to all five").**
1. The `.env.example` names `M4_MEDUSA_COMMERCE_SANDBOX`, `M4_QUOTE_VERIFY_KEYS_JSON`, `M4_MEDUSA_SALES_CHANNEL_IDS_JSON`, `M4_CART_LOCK_TIMEOUT_SECONDS` and `M4_CART_LOCK_TTL_SECONDS`. No value has a default. The marker accepts only `"true"`. Once it is set, every other value is required, and an invalid one stops startup.
2. The proof allowlist: `/store/vynvori/carts` and `/store/vynvori/carts/:id/{personalized-lines,shipping,payment-session,complete}`, in both identical proof copies.
3. An append-only s6 harness section (`p7-s6-personalization.cjs`, 26 asserted facts).
4. The S1 probes p1 and p2 no longer register handlers on `completeCart.validate` and `fulfillmentCreated`. The same facts are now proven through the production guards, plus the new fact `hook.single_handler_per_hook`.
5. The six #18112 routes now answer 403 under the boundary (`store.issue_18112_routes_denied_by_boundary`). **Re-check upstream's leak at every Medusa upgrade.**

**Routes (D5, D6).** S6 adds five POST routes, each built on `commerce-route.ts`:
- **Request checks:** JSON only, and the URL must be exactly the canonical path.
- **Settings:** must be registered, otherwise 503.
- **Body:** a strict schema of flat strings, every one signed by the bridge proof.
- **Identity:** `privateMedusaBridge.commerceActor` runs the same checks as `owned`: proof, customer bearer, a live central identity check and the customer binding. It is an additive method in `private-bridge.ts`, a file outside the plan's S6 list that the proof grant requires.
- **Cart access:** the publishable-key channels must include the cart's channel, and the cart must belong to the proven customer; anything else is 404.
- **Inputs:** the server builds every Medusa input. Payment-session `data` is always `{}`. Errors are fixed codes.
- **Boundary:** `foundationBoundary` passes exactly these paths, for POST only, and only when the private bridge is enrolled and the settings are registered. Every stock Store write stays 403.

**Security review (read-only, independent pass)** found no critical issues.
- **Fixed and tested:**
  - **HIGH:** an absolute-form request target such as `http://host/store/...` skipped the boundary's prefix checks while Express still routed it. This predates S6. The boundary now accepts only origin-form targets and answers 400 otherwise.
  - **MEDIUM:** completion now refuses any cart promotion, line adjustment or shipping adjustment, so the quote is the whole price.
  - **LOW:** stale re-check comments.
- **Recorded for M5:**
  - **Gate:** the fulfilment guard runs after the provider's `createFulfillment` call. Medusa's state rolls back, but a real supplier provider would already have the job. **No supplier fulfilment provider may be registered unless it also enforces the release marker inside `createFulfillment`.**
  - **Webhook completion:** completion triggered by a payment webhook (`completeCartAfterPaymentStep`) carries no quotes, so it can never complete a guarded cart. M5 or S9 must design for that.
  - **Quote reuse:** one quote may back orders in more than one cart until it expires. If quotes must be single-use, M5 adds a consumed-quote record.
  - **Replay:** bridge proofs have no nonce. Replays within 30 seconds are bounded by idempotent steps.
  - **Unset settings:** with settings unset, brand channels are not recognized, so the boundary and the closed routes are the only controls.

**M1b reviewed-source fingerprints.** `middlewares.ts`, both proof files and `private-bridge.ts` are listed in `security/m1b-source-ci-policy.json`. Their recorded digests are now stale. That policy is the audit's fallback path, and `security:audit` passes without it. Re-pinning is a Root security-lane change after the founder's review; no step PR may edit it.

## S7 addendum (BFF commerce routes, 2026-12-06)

**Scope and grant.** The founder gave the S7 go on 2026-12-06 09:43Z. At 09:51Z the founder granted ("Grant both") two things. The first is S7 edits to four M1b files: `packages/commerce/src/medusa-private.ts`, `customer-access.ts`, `auth-sessions.ts`, and the `./commerce-http` export in `packages/commerce/package.json`. The second is a limiter and idempotency migration on a Root-allocated journal number. **Journal swap (Root, 09:53Z):** commerce `0002` is S7 (`0002_bff_limits.sql`), and S8 moves to `0003`. The runner requires applied files to be a prefix of `plan.json`, so the first migration to merge takes the lower number. Lock key 5 is unchanged. Root records the swap in the registry, and `M4-Plan.md` still names `0002_order_intake` for S8.

**Shape.** `packages/commerce/src/commerce-http.ts` is a Request/Response core with ports, following the `composition-http` pattern. `apps/web/src/server/commerce-runtime.ts` wires it, and six route files forward to it. They live under `apps/web/src/app/api/v1/`: `compositions/[id]/quote`, `commerce/carts`, `commerce/carts/[id]`, `commerce/carts/[id]/items`, `commerce/carts/[id]/checkout` and `commerce/orders/[id]`.

Every Medusa write goes to the S6 `/store/vynvori/*` routes through the new `commerceStep`, which runs as the session's own Medusa customer. The step uses the M1b cached customer credential and the bridge proof, and the browser never sees the publishable key, the customer token or any Medusa credential. The step uses native `fetch` because the Medusa JS SDK drops the nested S6 error code. It is pinned to the configured origin, with `redirect: "error"`, a 10 s timeout and a 32 KiB response cap. It returns only ids that are validated against `^[A-Za-z0-9_]{1,128}$`.

**Controls on every route.**
- **Gate (D14):** the `commerce.sandbox` flag, never a production deployment, plus the staging identity canary. While the gate is closed, every route answers `503 COMMERCE_DISABLED` before reading any session.
- **Mutations:** each one needs:
  - the exact origin;
  - `Sec-Fetch-Site: same-origin` when the browser sends it;
  - the M1b double-submit CSRF token;
  - an `Idempotency-Key`;
  - a bounded strict JSON body.
- **Owner:** the owner comes only from the M1b session, never from the body. Cart and order ownership is enforced by Medusa through the S6 `commerceActor`, so there is no web cart table. Another owner's composition, quote, cart or order is `NOT_FOUND` (API-R2-08).
- **Checkout revision:** the expected revision for checkout is the exact set of `quoteIds`, which Medusa re-verifies under the completion lock.
- **Errors (D16):** errors map to fixed `COMMERCE_*` codes, and an unknown failure becomes `COMMERCE_UNAVAILABLE`. No internal text leaves the server.

**Migration 0002** adds two tables:
- `vynvori_commerce.rate_limit_buckets` is a fixed window on the database clock, keyed `^(QUOTE|CART_WRITE|CHECKOUT|READ):<uuid>$`.
- `vynvori_commerce.bff_idempotency` is keyed by owner, operation and key. Its triggers keep the states honest:
  - a row is born `pending`;
  - it becomes `done` exactly once;
  - only a `pending` row may be removed;
  - TRUNCATE is refused.

**Rollback:** `rollback/0002_bff_limits.down.sql` is one guarded block under lock 5. It refuses to run if a later commerce migration is applied or if any idempotency row exists. In practice it is one-way after the first sandbox checkout. Once that has happened, the code rollback is to revert the pull request and leave the tables in place.

**Idempotency rule.**
- **Known refusals (4xx):** stored, so a replay gets the same answer.
- **Unknown outcomes (5xx or no answer):** never stored and never retried. The key stays held, and the client reads state and uses a new key.
- **Nothing was sent:** a refusal that means nothing was sent (reauth, commerce setup, configuration) releases the key, but only if no earlier step of the same request acted. Once a step has been sent, `commerceStep` reports a failure, including the session re-check that follows it, as `unavailable`, never as reauth.
- **Storage fails after Medusa acted:** the caller still gets the answer, and the key stays held.

**Configuration** is per deployment and has no default. Each value that is unset or invalid closes only what needs it, with `503 COMMERCE_NOT_CONFIGURED` for a signed-in caller.

| Name | What it holds |
| --- | --- |
| `M4_QUOTE_SIGNING_KEYS_JSON` | Same format as Medusa's verify ring. Keys must be at least 32 bytes and not constant. |
| `M4_QUOTE_TTL_SECONDS` | Must be at or below the S4 ceiling. |
| `M4_MEDUSA_REGION_ID`, `M4_MEDUSA_SALES_CHANNEL_ID`, `M4_TAX_POLICY_VERSION` | Region, sales channel and tax policy version. |
| `M4_PRICE_POLICY_JSON` | The founder's out-of-repository prices. |
| `M4_QUOTE_PROFILES_JSON` | Only `sandbox_quote_only` can be set; `approved` is a founder decision. |
| `M4_LIMIT_JSON_MAX_BYTES` | Structural ceiling of 1 MiB. |
| `M4_LIMIT_RATE_{QUOTE,CART_WRITE,CHECKOUT,READ}_{WINDOW_SECONDS,MAX}` | Rate limits. |

The `.env.example` names wait for the founder's confirmation through Root and are not in this pull request.

**Security review (read-only, independent pass):** no critical or high findings.
- **Fixed and tested:**
  - **MEDIUM, released key:** a session re-check after a step had acted could release the idempotency key. It is now an unknown outcome.
  - **MEDIUM, later steps:** a reauth on a later checkout step released the key after shipping had acted. That refusal is now stored instead.
  - **MEDIUM, lost answer:** a failure to store the outcome lost the order id. The answer is now returned anyway.
  - **MEDIUM, reads:** the two read routes were not rate-limited. They now use the new `READ` operation.
  - **LOW:** the cookie parser now requires `=`.
- **Recorded:**
  - **One-way rollback:** as described above.
  - **Order lookup cap:** `readOrder` looks only at the newest 50 owned orders, so older orders are `NOT_FOUND`.
  - **Abort signal:** the step uses its own 10 s timeout, not the request's abort signal.
  - **Held keys:** pending keys from unknown outcomes have no sweeper, and old rate buckets have no pruning schedule. `pruneCommerceRateBuckets` exists and S10 or M5 schedules it.
  - **Bridge refusals:** a `BRIDGE_FORBIDDEN` refusal maps to `UNAVAILABLE`.
  - **Catalogue prices:** the catalogue route still shows no price, because wiring the price policy there needs `catalog-runtime.ts`, which is outside S7's list.
  - **Untested re-check path:** the "sent, then the re-check fails" path in `auth-sessions.ts` has no executed test. Its database-backed suite (`packages/db/tests/auth-state.test.ts`) is outside the grant, so the path is covered by review only.

**M1b reviewed-source fingerprints.** The four granted files are listed in `security/m1b-source-ci-policy.json`, and their digests are now stale. Root re-pins them in a Root pull request after the founder's review, and no step pull request edits that policy.

## S8 addendum (order intake, 2026-12-06)

**Go and allocations.** The founder resumed the overnight run on 2026-12-06 at 12:54Z, and the coordinator (Root, delegated) started S8. At 12:55Z Root allocated the following, all recorded here and in the S8 pull request:
- **Commerce journal:** `0003_order_intake` (lock 5), as already swapped at 09:53Z.
- **Production journal:** `0001_production_jobs_intake`, with advisory lock `742110/6`.
- **Grant:** creating `packages/db/production-migrations/` (runner, `plan.json`, rollback and tests), plus the `@vynvori/db` exports `./production-migrations` and `./commerce-intake`.

M5 owns the production journal after `0001`. The registry update is a Root pull request.

**Commerce 0003** adds four tables to `vynvori_commerce`, each guarded by triggers:
- **`commerce_orders`:** the verified order mirror. It is immutable, has the PK `medusa_order_id`, and holds the mock shipping option ids, the region, `captured_minor = total_minor` and `dispute_status_at_intake` (none or unknown).
- **`commerce_order_events`:** capture, refund and cancel history. It is append-only.
- **`digital_entitlements`:** born `paid_pending_artifact` and forward-only. The UNIQUE key is (line, export kind, source version, export profile version). A revoked or refunded entitlement keeps its artifact record, because the ready artifact is immutable.
- **`reconciliation_findings`:** born `open` and resolved once, with who and why. Rows are never edited or deleted.

**Production 0001** adds `production_jobs`, whose D9 state CHECK allows exactly three states: `pending_asset_verification`, `cancelled_before_release` and `production_exception`. Its keys are UNIQUE(order, line) and UNIQUE(`quote_id`), so one signed quote prices one garment. The migration also adds the append-only `production_job_transitions` and two SECURITY DEFINER functions.
- **Owner guards:** triggers let a job be inserted only by the owner of `intake_production_job`, and updated only by the owner of `cancel_production_jobs_before_release`. The only legal move is from pending to cancelled_before_release. A missing function fails closed.
- **Intake checks:** `intake_production_job` re-checks that the frozen version belongs to the given owner and brand, with the same scene hash and profile. It is idempotent per (order, line).
- **No writer for `production_exception`:** none exists (the C-09 gap), and a later step adds one.

**`ingestCapturedPayment`** lives in `packages/commerce/src/commerce-ingest.ts`, behind `MedusaCommercePort`. It fetches the order and the payment state, then runs these checks:
- payment: currency and total, not cancelled, not refunded, dispute not open, `captured == total`, and the named capture, or the latest one by time;
- order: the deploy channel and at least one shipping method;
- owner: the `ready` M1b mapping, never an email;
- every line, against its quote:
  - owner-scoped lookup;
  - hash and HMAC at issue time;
  - the order placed inside the quote's window;
  - brand, channel, region, variant, currency, unit price, version, scene and personalization key;
  - sandbox profile only on a sandbox deployment;
  - no quote used twice;
- the personalized lines' sum is not above the total.

It then calls `recordVerifiedIntake` in `packages/db/src/commerce-intake.ts`. That is one transaction for the inbox row, the mirror, the capture row, one job per line (only through the definer) and one `commerce.order_paid_verified.v1` outbox row.

The concurrency rules:
- Delivery of the same event is serialized by `FOR UPDATE` on the inbox row.
- When the push and the pull race, the first commit ingests. Every later event for that order is `already_ingested` when its total, owner, brand and set of lines and quotes match the mirror. Otherwise it is `ORDER_DRIFT` and is quarantined with a finding.
- A reused quote rolls the whole transaction back, then the event is quarantined as `QUOTE_REUSED`.

When something fails, nothing is created and nothing corrects itself:
- **Mismatch:** it is quarantined with a coarse code and one finding.
- **Medusa unavailable, or a port that throws:** the event parks without a finding, and the reconciler decides when to look again. A response that does not parse parks with a finding.
- **Any line that is not personalized, such as a credit package:** the whole order parks with a finding and grants nothing.

`pullCaptureEvent` gives the reconciler one event id per capture: `capture:{captureId}`.

**Decisions taken in S8** (overnight authority; listed for the founder's review):
- **(a) Synthetic port only.** The real `MedusaCommercePort` needs a service-level Medusa read route and a proof allowlist, which are outside S8's file list. S8 ships with the synthetic port, and S9 brings the bridge-backed port with its own grant.
- **(b) No entitlements yet.** S8 creates the entitlement table but no entitlement rows, because garment lines create jobs and export-line entitlements are S12. "One entitlement" is proved by a 50-way race on the unique key.
- **(c) Mixed orders park.** An order with any unsupported line is parked whole.
- **(d) Cancel function now.** Production `0001` already carries the cancel definer so that S10 can implement D10.
- **(e) Expiry against placement time.** An expired quote on an already-paid order is accepted only when the order was placed inside the quote's window.

**Security review (independent read-only pass):** no critical or high findings.
- **Fixed and tested:**
  - **M1, definer trusted its caller:** it now checks version, owner, brand, scene and profile.
  - **M2, `already_ingested` dropped changed facts:** these are now `ORDER_DRIFT`.
  - **M3, expiry never enforced:** a `QUOTE_EXPIRED` check against `placedAt` was added.
  - **M4, quote reuse across orders:** now blocked by UNIQUE(`quote_id`) plus `QUOTE_REUSED`.
  - **L1:** an unparseable response raises a finding.
  - **L2:** the latest capture is chosen by time.
  - **L3:** history birth rows are accepted only from intake, and later rows only from cancel.
  - **L5:** the sum of the lines must not exceed the total.
- **Recorded:**
  - **L4, rollout precondition:** the guards only bind if the rollout gives the two definer functions a dedicated owner role that has table privileges and is not the runtime role. That role is cloud and rollout work for the founder.
  - **L6:** a sandbox deployment accepts an `approved` quote, but no approved profile exists today.
  - **Test databases:** local Postgres results are feedback only, and the database suites count only in CI `db-integration`.

## S9 addendum (signed events and pull reconciler, 2026-12-06)

**Go and grants.** S9 runs under the founder's overnight go of 2026-12-06 12:54Z. The coordinator (Root, delegated) granted the following, all recorded here and in the S9 pull request:
- **13:29Z:** commented `.env.example` names `M4_EVENT_SIGNING_KEYS_JSON`, `M4_EVENT_TIMESTAMP_SKEW_SECONDS`, `M4_EVENT_MAX_BYTES`, `M4_EVENT_RECEIVER_URL`, `M4_RECONCILE_PAGE_SIZE`; option A (a bridge-proofed Medusa internal read route, its proof allowlist entries in `apps/medusa/src/auth/medusa-proof.ts` and `packages/commerce/src/medusa-proof-core.ts`, and the `medusa-private.ts` RPC); commerce journal `0004_reconcile_cursor`, lock `742110/5`.
- **13:30Z:** the service-read proof (below), with conditions: this addendum, a fresh-context security review that covers cross-domain replay and minimal fields, tests that a service proof fails on every user route and a user proof fails on the service routes, env names commented only, and the service key read only in the receiver and reconciler paths.
- **13:42Z:** an append-only section in `scripts/test-medusa-commerce.mjs` and the probe `apps/medusa/tests/commerce-surface/probes/p8-s9-events.cjs`. The payments P4/P5a section merged first as section 7, so S9 runs as section 8 (renumbered on merge, content unchanged).

Root re-pins the M1b fingerprints of `medusa-proof.ts`, `medusa-proof-core.ts`, `medusa-private.ts` and `packages/commerce/package.json` in its own pull request after review. This step does not touch the policy file.

**New trust path, for the founder's review.** A server-to-server proof that binds no user: domain `vynvori-private-medusa-service-v1`, prefix `s1.`, its own key ring `M4_MEDUSA_SERVICE_PROOF_KEYS_JSON` and `M4_MEDUSA_SERVICE_PROOF_KEY_ID`, and exactly two paths:
- `POST /vynvori/internal/orders/read` `{orderId}`: one order's ids, amounts, line metadata keys, captures and refunds (the S2 `MedusaOrderSnapshotV1` and `MedusaPaymentStateV1` fields). No email, name, address, phone or provider data. Dispute is always `unknown` (no dispute source yet).
- `POST /vynvori/internal/orders/changed` `{afterUpdatedAt, afterId, limit, salesChannelId}`: order ids and activity times only, strictly after the cursor, for the deploy's own sales channel.

The user-bridge proof (`v1.`) and the service proof never cross: tests sign with the same key bytes under both domains and every crossing is refused. A service key that equals a bridge key or an event-signing key, compared as decoded bytes, refuses the configuration. On the website the service ring is read only by `apps/web/src/server/commerce-events-runtime.ts` (receiver and reconciler), never by the customer routes.

**Coordinator decision 2026-12-06 13:31Z (delegated), for the founder's review: hint-only subscribers.** Medusa subscribes to `order.placed`, `payment.capture.created`, `payment.captured`, `payment.refund.created` and `order.canceled`, and posts an HMAC-signed, ids-only hint (`medusa-hint.v1`, producer `vynvori-medusa`, header `x-vynvori-event-signature: e1.<keyId>.<unix seconds>.<base64url>`, domain `vynvori.commerce-event.v1\n`). The receiver never trusts a hint's content: it always re-fetches the order through the service read. Refund and cancel hints park as `NOT_HANDLED_YET` until S10. The pull reconciler is the delivery guarantee (D8): a lost hint costs only latency. Publishing is off while both hint settings are unset.

**Executed facts (local probe, feedback only until CI runs section 8):**
- `s9.capture_moves_order_updated_at` = false: a capture after placement does not move `order.updated_at` in Medusa 2.23.1. A pull keyed on the order row would never see a late capture whose hint was lost.
- So the changed listing is keyed on an order's **activity**: the latest of the order row, its live payments, and their captures and refunds, truncated to milliseconds, with the id as tie-break (`s9.capture_moves_order_activity`, `s9.refund_returns_order_to_pull`, `s9.changed_orders_cursor_exact`). These table names are Medusa 2.23.1 internals: recheck at every Medusa upgrade.
- `s9.changed_orders_channel_scoped`, `s9.changed_orders_horizon_holds`, `s9.service_read_route`, `s9.hint_events_on_place_and_capture`, `s9.subscriber_hints_resolve_order`, `s9.cancel_refund_hints_and_read`, `s9.subscriber_off_when_unset`.

**Commerce 0004** adds `reconcile_cursors` (stream, position, lease). The position only moves forward, rows are never deleted, and the lease stops two runs paging one stream at once. Rollback drops only that table and its functions; losing it only makes the next run re-read orders, because every ingestion is idempotent. `scripts/commerce-reconcile.mjs` takes `--stream`, `--lease-seconds` and `--max-pages` as required arguments; the page size comes only from `M4_RECONCILE_PAGE_SIZE`. Each run first rechecks parked `MEDUSA_UNAVAILABLE` and `NOT_CAPTURED` events in keyset pages, then pages the changed listing.

**Security review (fresh context).** No critical or high findings.
- **Fixed and tested:**
  - **MEDIUM-1, the changed listing crossed brands:** it now filters on the deploy's sales channel, which is in the proof-bound body.
  - **MEDIUM-2, a keyset cursor could skip a late commit:** a row's time is taken when its transaction starts but it is visible only at commit. The listing now stops before the start of the oldest transaction still open on the database (`pg_stat_activity`), so such a row waits for a later page.
  - **MEDIUM-3, key separation compared raw strings:** keys are now compared as bytes, against both the bridge ring and the event ring, in Medusa and on the website.
- **Recorded:**
  - **Horizon residuals:** timestamps written from the application clock rather than the database clock are only as safe as the skew between them; and a role without `pg_read_all_stats` cannot see other roles' transactions, so the horizon assumes Medusa writes with the same role that reads. Both are rollout checks.
  - **LOW-1:** replaying a valid hint inside the skew window costs one Medusa fetch before the inbox absorbs it. Keep the skew small.
  - **LOW-2:** the hint receiver URL has no host allowlist; it is operator configuration.
  - **Exposure:** the `/vynvori/internal/*` routes sit outside the foundation boundary; they are protected by the service proof and, in staging, by Cloud Run IAM.
  - **INFO:** the activity query scans the channel's orders; parked `NOT_CAPTURED` events accumulate until S10 handles them.

**NOT_RUN in this step:** the database suites and section 8 of the harness count only in CI; every local Postgres result is feedback.

## S10 addendum (refund, cancel and out-of-order, 2026-12-06)

**Grant.** On 2026-12-06 at 14:12Z the coordinator (Root, delegated under the founder's overnight go) granted S10 these files beyond the plan's list:
- `packages/db/src/commerce-intake.ts` (`recordReversal`);
- `packages/commerce/src/commerce-reconcile.ts` (routing and pull detection);
- `apps/web/src/server/commerce-events-runtime.ts` (wiring);
- `packages/commerce/tests/commerce-reversal.test.ts`;
- this addendum.

The plan's own files are `commerce-ingest.ts` and `packages/db/tests/commerce-reversal.test.ts`. The grant also carries the planned behaviour below.

Three consequential edits to earlier M4 tests, recorded for review:
- **S8 static test:** no longer forbids the word `digital_entitlements` in intake. It still forbids creating an entitlement.
- **S9 tests:** expect refund and cancel hints to be handled rather than parked.
- **Commerce test fixture allow-list:** gains `reversal`, as its own comment asks.

No migration, journal, lock, env name or contract changed. Commerce `0003` and production `0001` already held everything S10 needs.

**Behaviour.** Every refund or cancel event is only a pointer to an order. `ingestReversal` always fetches the payment state from Medusa first, and the store gets the fetched refund list and cancel flag, never the event's content. A cancel of a captured order arrives as `order.canceled` plus `payment.refund.created` (fact 10), so refunds are always read from the fetched list.

`recordReversal` is one transaction per event:
- **History:** it appends one `commerce_order_events` row per refund id and one per cancel, each unique, and never erases anything.
- **Fully reversed** (cancelled, or refunded up to the captured amount the **mirror** verified at intake):
  - every pending job moves to `cancelled_before_release` through the production definer, with reason `ORDER_CANCELED` or `FULL_REFUND` and a transition row;
  - every live entitlement moves to `refunded` (money returned) or `revoked`.
- **Partial refund:** history is recorded and a `PARTIAL_REFUND` finding is raised. The jobs stay pending, held for a human, and M5 re-fetches the payment state at release.
- **Late refund or cancel on an already cancelled job:** history only. The job does not move again.
- **Outbox:** one row per newly recorded refund (`commerce.payment_refunded.v1`, key `payment_refunded:{refundId}`) and one per cancel (`commerce.order_canceled.v1`, key `order_canceled:{orderId}`), with producer `vynvori-reconciler`. The S2 contract allows only `vynvori-medusa` or `vynvori-reconciler` for these event types, and S10's facts are reconciled, fetched facts.

**Out of order:**
- **Before intake:** a reversal for an order not yet ingested parks as `ORDER_NOT_INGESTED`, with one `REVERSAL_BEFORE_INTAKE` finding per order. The reconciler re-checks it only once the order has a mirror, and then the reversal applies.
- **Nothing captured:** an authorized-only cancel is processed with nothing to reverse.
- **Pull path:** the pull derives one event per refund (`refund:{refundId}`) and one per cancel (`cancel:{orderId}`). It does not ingest the capture of a reversed order. So an order refunded, even partly, before its capture was ingested gets **no job**: a human decides from the finding. This is a deliberate manual path, for the founder's review.
- **Manual replay:** `replayStoredEvent` re-dispatches a stored event from its own envelope. A processed or quarantined event answers `duplicate`, and a poison envelope answers `unreadable` without throwing or touching Medusa or the store.

**Security review (fresh context).** No critical findings. All of the following are fixed and tested:
- **HIGH H1, one order's reversals did not serialize:** two racing events that together refund everything could both judge the order "partial" and leave its jobs pending. Every reversal now locks the inbox row of the event that created the mirror. That row is one the runtime already updates, so no new privilege is needed, and no lock cycle exists. The regression test failed 2 of 2 runs without the lock.
- **MEDIUM M1, re-checking reversals forever:** a reversal parked before intake was re-checked on every run, even when the order would never be ingested. It is now re-checked only once a mirror exists.
- **MEDIUM M2, no job for a reversed order:** this is documented above as the manual path.
- **MEDIUM M3, Medusa not found:** it now parks with a finding instead of quarantining, so a parked event can still be processed when the pull derives the same event id.
- **LOW L1, pull cancel event not byte-stable:** it now uses a fixed `occurredAt` marker, because the payment state carries no cancel time. A second pull is now a duplicate, not a conflict.
- **LOW L2, stuck job:** a full reversal that cannot move a job (a `production_exception` job today, or a released state once M5 adds one) raises `REVERSAL_NOT_APPLIED`. No writer of `production_exception` exists yet, so this path is untested.
- **LOW L3, malformed refund lists:** a duplicate refund id or an unbounded refund list from Medusa parks with a finding.

**NOT_RUN in this step:** database suites count only in CI `db-integration`. Local Postgres runs are feedback only.

## S11 addendum (cart and sandbox checkout UI, 2026-12-06)

- **Gate closed (every deploy today).** `/cart` renders `CartPreview`, the original page body moved into `components/commerce/cart-preview.tsx`. A test pins the element-tree digest of the pre-S11 page per brand (vynvori, memeskins), and the new component matches both. `/checkout` calls `notFound()`. Both pages are `force-dynamic`, so a build never freezes the D14 gate and a runtime `FLAGS_KILL` still closes it. Two side effects follow and are recorded here. First, the open cart's stylesheet (`commerce.css`, loaded through `cart-styled.tsx`) joins the `/cart` route CSS. Second, Next 16 answers `notFound()` in a dynamic page with HTTP 404, noindex headers and meta, and the not-found boundary, but draws the branded 404 page on the client, as it already does for `/studio/fixtures/[screenId]`. `scripts/browser-commerce.mjs` checks both: the raw response (status, noindex, no checkout markup) and the hydrated page (heading, axe).
- **Gate open.** `cartCapabilities(env)` is server-only and returns null while the gate is closed. When open, it reports `regionReady` and `priceReady` from the S7 configuration, `shippingReady: false` and `tenders: []`. No server source exists yet for delivery options or tenders. The payments plan's P5b supplies tenders as the generic `card | ctokens`, never a provider id. Every view comes from one pure `deriveCartState`. Precedence: placed order, then sign-in, unavailable, empty, region, price, expired quote, ready. A line price shows only in a ready bag and only for a live quote. Delivery, duties and taxes, and the total are always slots. Place order is `aria-disabled` with a stated reason in every state.
- **Bag source.** The bag is held in `sessionStorage` (`vynvori.bag.v1`) and is untrusted. Each line is re-validated against `CommerceQuoteViewV1Schema` and the deploy's brand, de-duplicated, and capped at 50 lines. A stored order id is ignored. A placed order shows only from the server's answer to placing it, which a later step wires.
- **No network call in S11.** The open cart makes no request. This removed the need for the smoke-script `fetch(` allowlist entry (coordinator grant b, unused). `scripts/browser-commerce.mjs` uses `node:http` for readiness and for the raw response.
- **Gaps carried forward.**
  - No proof-thumbnail endpoint exists for an owned frozen version. Each line shows the tee illustration and links to the approved proof's review page.
  - No server-backed cart contents, delivery options or tenders exist yet, so checkout cannot complete.
  - The open states are proved by component tests with synthetic state (ruling QA). Their axe check in a browser is NOT_RUN until a server-backed path exists.
- **Reviews.**
  - `react-reviewer` HIGH: a price showed in price-unavailable and expired states. Fixed. MEDIUM: an empty-bag flash before storage was read, a stale clock, and a tender choice not tied to the offer. All fixed: a busy page until the bag is read, a clock re-read on tab return and at the earliest expiry, and the choice counted only while offered. LOW: an unsafe-integer subtotal now gives no subtotal.
  - Accessibility review HIGH: the natively `disabled` Place order button left the tab order. It is now `aria-disabled` with a reason. MEDIUM: `role="status"` on first-render text and `role="note"` were removed; proof links are disambiguated by version; the fieldset no longer reuses the button's description. LOW: slot text is read as "label: not set yet" without brackets.
- **CI.** One additive step in the `browser` job (coordinator grant c) runs `scripts/browser-commerce.mjs` on each engine.

## S11b addendum (delivery options for the owner's cart, 2026-12-06)

**Why.** After S11, nothing listed a cart's delivery options. S5 seeds them, and the S6 shipping step and the P5a payment route both *accept* a `shippingOptionId`, but no route, bridge call or BFF route *returned* one. So the cart's `shippingReady` had no source. No M4 step owned the gap. Root (delegated) approved S11b on 2026-12-06 at 18:35Z, as two PRs from main. This addendum covers S11b-1, the server read. S11b-2 wires the bag in the browser.

**Grants (Root, 2026-12-06 18:35Z):**
- proof allowlist entries in `apps/medusa/src/auth/medusa-proof.ts` and `packages/commerce/src/medusa-proof-core.ts`. The two files stay byte-identical. Root re-pins them after merge, together with `medusa-private.ts` and `customer-access.ts`;
- an append-only harness section, numbered **10** because payments P6 took 9;
- a security review for S11b-1, and React and accessibility reviews for S11b-2.

**Design.**
- `POST /store/vynvori/carts/:id/shipping-options` is a bridge-proofed step through the shared `commerceStep`. Its body is the actor only. Proof, identity, cart owner and channel are all checked before Medusa is asked. A completed cart answers `CART_NOT_OPEN`.
- It runs Medusa 2.23.1's `listShippingOptionsForCartWorkflow` and registers no hook, keeping to one handler per hook (fact).
- Only `{ id, name, amountMinor, insufficientInventory }` leaves Medusa. The provider id and data, zones, locations, rules and price lists are dropped.
- The amount is Medusa's flat price, converted with the one `majorToMinor`. It is never computed or defaulted.
- These options are left out: non-flat options, tax-inclusive options, options with unsafe names (controls, zero-width or bidi characters), and malformed or duplicate options. A raw list over 200, or more than 20 usable options, answers `COMMERCE_UNAVAILABLE` rather than a partial list.
- `medusa-private.ts` re-validates every field. Exact keys, id shape, bounds and name characters are checked, and the answered `cartId` must equal the one requested. One bad option fails the whole answer.
- The BFF route `GET /api/v1/commerce/carts/:id/shipping-options` is a `READ` operation: rate-limited, owner from the session and `no-store`.
- No ETA is returned or shown. Delivery times stay an unset slot (D15).

**Executed facts** (local probe `p10`, feedback only until CI runs section 10):
- `s11b.options_are_medusa_flat_amounts_minimal_fields`: the fixture's flat 7 USD lists as 700 minor units, with 4 keys and the provider id dropped.
- `s11b.options_scoped_to_cart_channel`: the other channel's option is never listed.
- `s11b.listed_option_sets_same_amount`: setting the listed option creates a method of exactly that amount.
- `s11b.no_address_listing_recorded`: with no shipping address, Medusa 2.23.1 still lists the zone's option. The website must not read "listed" as "address accepted".

**Security review (fresh context).** No critical or high findings.
- **MEDIUM-1, the route's own checks were untested:** a route-level test now drives the real route through `commerceStep` with a foreign owner, another channel's cart, another channel's key, a completed cart, an extra body field and a query string. None of them reaches the workflow.
- **LOW-2, spoofable names:** zero-width, bidi and C1 characters are now refused on both sides.
- **LOW-3, the bound counted dropped options:** the bound now applies after filtering.
- **LOW-4, calculated options still resolve:** Medusa still resolves calculated options before the filter. This is recorded, not fixed. The READ rate limit bounds it.
- **INFO-5, tax-inclusive amounts:** these options are now left out.
- **INFO-6, stock flag:** the stock flag is shown for the owner's own cart only. This is accepted.

**NOT_RUN in this step:** harness section 10 and every database suite count only in CI `db-integration`.

## S11c addendum (confirmed total at checkout, order by cart, 2026-12-06)

Asked by the payments P5b-1 work (#174) through the coordinator on 2026-12-06 18:47Z. Root gave a delegated go within the S11b grants plus the route and handler files below.

- **Confirmed total.** `POST /api/v1/commerce/carts/:id/checkout` now requires `expectedTotalMinor` (a safe integer, 0 to 999,999,999,999) and `currencyCode` (`^[a-z]{3}$`) beside `quoteIds`. Anything else is 400 before Medusa is called. Both fields are part of the idempotency request hash. The S6 complete route requires them as strings (`^(0|[1-9][0-9]{0,14})$`) and passes them in `input.vynvori`.
- **Where it is checked.** In the `completeCartWorkflow` validate hook, which runs after Medusa takes the cart lock (key = cart id) and reads the cart with its totals, payment collection and sessions. `confirmedTotalMatches` requires all of these in the confirmed currency, in minor units: the cart total, the payment collection amount, and every live (not canceled) payment session amount, with at least one live session. Amounts are read from Medusa's raw decimal string where it has one, so float noise cannot flip the check. A mismatch throws `Cart total changed`, which the route maps to 409 `TOTAL_CHANGED`, the bridge passes by name, and the BFF answers as `COMMERCE_TOTAL_CHANGED` ("The total changed since you confirmed it. Review your bag and confirm again."). The hook throw rolls the workflow back before any authorization, so nothing is charged and no order is made (probe fact `s11c.changed_total_authorizes_nothing`).
- **Why the session amounts too.** Medusa authorizes the session amount and does not compare it with the cart total. A session created before a cart change could otherwise authorize a different amount than the one confirmed (security review MEDIUM-1, fixed).
- **Idempotency.** A refused total is a final 4xx answer, so it is stored under its Idempotency-Key and replayed. A customer who confirms the new total must send a new key; the same key with a new total is `IDEMPOTENCY_CONFLICT` (review LOW-2, tested in `commerce-http.test.ts`).
- **Scope of the guard.** The total check runs inside the S6 guard, which applies to personalized lines and brand channels only. Stock synthetic channels keep stock Medusa behaviour (review LOW-3, recorded).
- **Order by cart.** New Medusa step `POST /store/vynvori/carts/:id/order` (bridge-proofed through `commerceStep`, actor only) reads the `order_cart` link. No link gives `{orderId: null}`; more than one link or a malformed id is an error; an order of another customer gives null. BFF `GET /api/v1/commerce/carts/:id/order` (READ limit) answers `{order: null | {orderId}}`, and 404 for a cart the caller does not own. This is the recovery read when the checkout answer is lost.
- **Grants used.** Proof allowlist entry `order` in `apps/medusa/src/auth/medusa-proof.ts` and `packages/commerce/src/medusa-proof-core.ts` (byte-identical regex). Root re-pins the M1b fingerprints of both proof files, `medusa-private.ts` and `customer-access.ts` after merge. Append-only harness section 11 in `scripts/test-medusa-commerce.mjs` asserts at least 3 `s11c` facts.
- **Consequential edit.** `apps/medusa/tests/commerce-surface/probes/p7-s6-personalization.cjs` now sends the confirmed total on every completion and prints the three `s11c` facts, because the S6 completion path it drives now requires them.
- **Security review (fresh context).** No critical or high. MEDIUM-1 payment amount not compared: fixed. LOW-1 float noise: fixed with raw decimals. LOW-2 refused total held under its key: documented and tested. LOW-3 guard scope: recorded. INFO: the probe uses a float total and a fixed currency; acceptable for a sandbox probe.
- **NOT_RUN locally.** DB-backed suites and the harness (sections 6 and 11) count only from CI.

## S11b-2 addendum (bag to server cart, delivery step, confirmed total, 2026-12-06)

Second half of S11b (Root, 2026-12-06 18:35Z), plus the cart summary step Root approved at 19:09Z under omor's delegated overnight go.

- **Cart summary (server).** New Medusa step `POST /store/vynvori/carts/:id/summary` goes through `commerceStep`, so the owner, channel and proof checks run first. A completed cart is `CART_NOT_OPEN`. It answers `{cartId, currencyCode, itemTotalMinor, shippingTotalMinor, taxTotalMinor, totalMinor, lines: [{lineId, quoteId|null}]}`.
  - Amounts are minor units read from Medusa's raw decimals, with the same `amountMinor` reader as the S11c completion check. An unreadable figure is UNAVAILABLE.
  - Query is asked only for totals, line ids and line metadata. No address, email, customer, payment or provider field is requested or returned.
  - The private bridge re-checks exact keys, whole non-negative amounts, the cart id echo, line and quote id shapes, and no duplicates. One bad field fails the whole answer.
  - The BFF `GET /api/v1/commerce/carts/:id` grows additively to `{cart: {cartId, summary}}`. `summary` is null once the cart is completed.
  - The harness's p7 probe proves on real Medusa 2.23.1 that the summary total is Medusa's cart total and is the total completion then accepts. Fact `s11b2.summary_total_is_the_total_completion_accepts`, asserted by append-only harness section 12.
- **Cart client.** `apps/web/src/lib/commerce/cart-client.ts` is the one commerce cart file allowed to call `fetch` (security-smoke allowlist, Root grant). It is same-origin, with no cache and no redirects. A path guard refuses anything but `/api/auth/csrf` and the `/api/v1/commerce/carts*` routes, and writes carry the double-submit CSRF header and the caller's Idempotency-Key. `apps/web/tests/commerce-delivery.test.ts` pins it.
- **Flow.** Nothing runs on page load.
  - "Continue to delivery" makes the owner's cart (one key per action, reused after no answer, so a retry replays instead of making a second cart or line). It then adds each bag line, reads the summary and lists the delivery options. Cart and line ids are written back to the bag.
  - A cart holding a line the bag does not hold is left alone and a new cart is made, because no step removes a line. A completed cart answers the order it became (S11c read).
  - "Continue to payment" sends the address, the option and the tender in the existing `/payment` step, then reads the summary again. Only a summary that is still exactly the bag reaches the confirm phase.
  - The Summary shows that summary's own subtotal, delivery, taxes and total. P5b-1's `usePayment` receives that total as the confirmed total, and S11c re-checks it under the completion lock.
- **Capabilities.** `shippingReady` is now true wherever the region is configured, because S11b gives delivery options a server source. Tenders stay empty until payments supplies them, so with today's configuration the pay button stays unavailable.
- **Gaps carried forward.**
  - Nothing writes the bag yet. Root allocated that to S11d: add to bag on the proof review page.
  - The country is a two-letter code input, because no client-side country list is approved. Medusa refuses a country outside the region (STEP_REFUSED).
  - An orphan empty cart can remain if the create answer is lost and the page is reloaded, because the create key lives only in memory.
  - Delivery estimates stay unset (D15).
- **One payment session per kept checkout (payments rule, 2026-12-06).** Opening the payment step again replaces the session, and for a card that means a new PaymentIntent while the first may already be authorized. So while P5b-1 keeps a sent checkout attempt for the cart (`vynvori.checkout-attempt.v1`), the delivery step refuses to call `/payment` (`PAYMENT_IN_PROGRESS`), the page passes the cart straight to `usePayment` so the attempt resumes as "checking", and the delivery panel offers no restart. The card client secret from the payment answer is carried in the confirm phase in page state only, never stored, for P5b-2's card form.
- **Reviews (fresh context, 2026-12-06).**
  - Security: M1, a payment key could be reused for a different address after an answer, was fixed (the key is the cart plus the sorted body, and is dropped once any answer arrives). L1, a confirm phase outliving a tender change, was fixed (the phase falls back to delivery). L2, `readCart` answers `summary: null` for any `CART_NOT_OPEN`, is accepted: the summary is display data and S11c re-checks the total. L3, an unescaped text-guard regex, was fixed.
  - React: HIGH-1 (a phase used for another bag or tender) and HIGH-2 (stale closures in start and save) were fixed with a bag signature on every server phase and refs for the latest values. Unmounted updates, double submits and a lost bag on blocked storage were fixed. LOW notes left as they are.
  - Accessibility: focus now moves to each new phase's heading and to the first problem on a blocked submit, a status region is always present, every field and radio has a label and its error or note by `aria-describedby`, and invalid fields get a thicker border, not colour alone.
- **Root re-pins after merge:** `medusa-proof.ts`, `medusa-proof-core.ts`, `medusa-private.ts`, `customer-access.ts` (entry `summary`), and `scripts/security-smoke.mjs` if it is pinned.

## S11d addendum (add to bag on the proof review page, 2026-12-06)

Root (delegated) granted S11d at 19:20Z: `apps/web/src/components/editor/review.tsx`, a new add-to-bag component and tests, using the existing S7 quote route and S5 catalogue projection. At 19:40Z Root added a one-prop edit in `apps/web/src/app/customize/[compositionId]/review/page.tsx`. Nothing wrote the S11 bag before this step.

- **Closed gate.** The page reads `commerceGateOpen(process.env)` per request (`force-dynamic`, as `/cart` does) and passes it as `commerce`. With it false, or with no prop, the review renders byte-for-byte as M3's, with no extra request. `apps/web/tests/commerce-add-to-bag.test.ts` pins sha256 goldens of every state, taken from main ebff0cb's `review.tsx`. M3 acceptance is unchanged.
- **Open gate (ED-03, doc 21: "obtain server quote, put in cart if enabled").**
  - Sizes come only from the catalogue projection (`GET /api/v1/catalog/black-oversized-tee`, `CatalogProductV1`). An unavailable size is shown but cannot be chosen, and a closed or malformed answer hides the add.
  - Pressing Add to bag asks the S7 quote route for `{compositionVersionId, medusaVariantId}` with the CSRF header and an Idempotency-Key. The key is per composition, version and size, and is kept until a definite answer (a readable body below 500), so a retry replays the same quote.
  - The quote is used only if it parses and names exactly this version and variant (ED-03 invariant). The add is also disabled when the review's identity does not match the opened version, when the version is blocked, or when the page moved to another version while the quote was in flight.
  - The line goes into `vynvori.bag.v1` as an S11 line: no line id, with the projection's size label. The existing bag is re-read through `parseBag`, so lines the cart would drop are not written back. The same quote twice is one line, and a bag at the 50-line ceiling refuses.
  - The S11b-2 flow then makes the server cart.
- **Fetch policy.** Every call is in `review.tsx`, the editor file already on the security-smoke `fetch(` allowlist. They are same-origin, with no cache, `redirect: "error"` and a 30 s bound. The add-to-bag component and its model call nothing.
- **Reviews.**
  - React: HIGH mounted-ref (StrictMode), per-version keys, and in-flight version change were fixed; MEDIUM csrf network error and key release on unreadable answers were fixed.
  - Accessibility: HIGH blocked-press announcement plus `aria-describedby`, and radiogroup `aria-invalid`, were fixed; MEDIUM error description on the radios, focus kept while adding, and no double announcement were fixed; LOW whole-row labels.
  - Accepted and not changed: other-brand bag lines are dropped on write (one deploy serves one brand per origin, so none exist); the M3 issue list's plain codes (a closed-page change is out of scope); a quote's expiry is not re-checked before writing (it was just issued, and the cart shows expired quotes).
- **Gaps.** No new CSS: the proof styles live in `missing-piece.css`, which is outside the grant, so the section uses existing classes. Size, legend and radios use browser defaults until a styling grant.
- **Root re-pins after merge:** `review.tsx`, and `page.tsx` if pinned.

## Resources

- **Connection budget.** S1 uses only Medusa's own pool (at most 5 connections per Medusa process in this repository's config). The declared M4 peak stays the plan's: one concurrency file at most 60, every other file at most 5, at most 8 other files, so at most 100 of the 230 allowed. Root confirms the sum with M3, M7 and M1b or serializes the Postgres suites with `--test-concurrency=1`. The CI-measured number is recorded when S8 closes.
- **Journal and lock.** Commerce `0001` and `0002` and lock key 5 are allocated. S1 writes no migration and no table.
- **Dependencies.** None added. `@medusajs/payment-stripe` is already present in `node_modules` as a Medusa dependency; declaring it directly is Root's P0 step.

## Rollout and rollback

Rollout is **not authorized**: this step changes no production behaviour. It adds an ADR, a test harness, synthetic probes and registry rows. **Rollback** is reverting the pull request; nothing runs at startup and no data, migration, flag or setting changes. The harness writes only to a disposable database and a temporary directory, and it removes the one test route it copies into the generated build output.

To run it: build Medusa (`npm run build:medusa`), point `M2_MEDUSA_DATABASE_URL` at a **disposable** local Postgres with the database name `vynvori_medusa_staging` (the config requires that name locally), and run `node scripts/test-medusa-commerce.mjs`. It adds synthetic regions in four countries, so a second run needs a fresh database. **Root action owed:** add a `db-integration` step after "Medusa boots against Postgres" that runs `node scripts/test-medusa-commerce.mjs` (the plan puts the workflow edit in R0; it is not granted to the step thread). Until that step runs and is green, the facts above are local feedback and count as `NOT_RUN` for acceptance.

## Security review notes

No endpoint, credential, flag, route or privilege is added. The harness opens a loopback-only server on port 19002 for the HTTP facts, uses random per-run secrets, and its test route is never in `src/`. Facts 5, 14 and 15 are findings for the S6 allowlist review: they are the reasons the stock Store writes and the four taxonomy routes must stay closed.
