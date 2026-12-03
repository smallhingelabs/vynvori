# Plans reconciliation — M4, M5, M6a and M8a (December 2026)

Status: **PROPOSED, revision 1. Nothing here is approved, allocated or authorized.** Only the founder approves, accepts risk and merges. This file proposes; the coordinator (root role) allocates numbered resources in the registry when a step starts, and the founder decides the questions in section 5. Author: reconciliation thread (docs only), 2026-12-03. Base: `main` @ `b3239f8`.

This is a new file. It edits none of the four plans, the registry, the progress ledger, any canonical chapter, any protected file, any contract or any code.

## 0. What was read

| Input | Where | Head read | Lines |
|---|---|---|---|
| M4 plan | PR #82, `docs/implementation/M4-Plan.md` | `99befa0` | 308 |
| M5 plan | PR #83, `docs/implementation/M5-Plan.md` | `6ada450` | 353 |
| M6a plan | PR #84, `docs/implementation/M6a-Plan.md` | `866c8e2` | 338 |
| M8a plan with M8b outline | PR #90, `docs/implementation/M8a-Plan.md` | `bfd0930` | 374 |
| Registry (merged) and registry refresh | `main`, and PR #89 `076a398` (allocations of 2026-12-03: ADR-0025, composition `0003`, ledger `0008`, lock 7) | | |
| Doc 15, `state-machines.ts`, the storefront tag SQL | `main`; PR #85 `1ea86e3` | | |
| Consulted for facts, not edited | PR #88 `4065b8a` (M3-F3a), PR #86 `7e6e07a` (ADR-0012 addendum), PR #91 `b6c4b0e` (M5 renderer options paper) | | |

All four plans are unmerged, so mentions of `M4-Plan.md`, `M5-Plan.md`, `M6a-Plan.md` and `M8a-Plan.md` resolve only after those PRs merge. Citations such as "M4 §5 D8" refer to the sections of those plans at the heads above.

**Method and its limit.** One reader compared the four plans line by line against each other and against the registry. No adversarial review, council or code run was done, and none of the plans has had a founder review. Findings marked "check" need confirming against code at step start.

## 1. Summary

1. **The four plans are mostly compatible**, because all four were written under the same rules. The real conflicts are few and fixable before any step starts: one table with two owners, one staff foundation built twice, five requested ADR numbers that are not free, one lock key requested twice, and two event names spelled differently.
2. **`production_jobs` has two homes.** M4 puts it in its own commerce journal (`vynvori_commerce`, `0002`). M5 assumes it sits in a new production journal that M4 creates as `0001`. Recommendation (R1): it lives in the production journal, created by M4 S8 under a grant, written only through a narrow definer function from the first migration.
3. **Staff authorization is designed twice.** M5 D11 and M8a D3 both define roles, step-up, audit and a signed staff assertion. Recommendation (R2): one foundation, M8a SA2, which M5 consumes through an adapter.
4. **ADR-0025 is taken** by the storefront tag (#85), yet M4, M5 and M6a each ask for it. Proposed numbers are ADR-0026 to ADR-0030 (section 3).
5. **Lock key 5 is requested by M4 and by M5; M8a suggests 6.** Proposal: 5 commerce, 6 production, 8 support.
6. **Three more faults no plan states:** the Plane E repair (G1) misses an edge M5 itself needs; M5 expects `commerce.order_cancelled.v1` and `commerce.refunded.v1` while M4 builds `commerce.order_canceled.v1` and `commerce.payment_refunded.v1`; and M4 and M5 assume a storefront id on every composition, but the tag in #85 is nullable and informational.
7. **Gaps no plan owns:** issuing a Medusa refund, dispute and chargeback signals, order-lifecycle customer notices, the digital export render, the credit top-up plan, a scheduler for any report-only job, and `storefront_id` on ledger quotes.
8. **Ledger and composition numbers queue behind M7 and M3 work.** Ledger: `0008` S10 (allocated), `0009` S11, `0010` S12, then M8a SA6 `0011`. Composition: `0003` allocated, `0004` M3-F3b if it needs one, then M8a SA9, then M5 S2.
9. **The Postgres connection budget can break.** The declared peaks of the three biggest concurrency files already sum to 232 against 230 usable (C-14).
10. **Recommended order** (section 4): finish the in-flight W1 leftovers, then the M6a and M8a foundations and the M4 sandbox, then M8a SA6 to SA9, and M5 only after M4 S8. M6b and M9 are untouched.
11. **Founder decisions** are consolidated into 16 questions (section 5), each with a recommendation. Q-01 to Q-04 are gate lifts; nothing starts without them.

## 2. Conflicts, overlaps and gaps

Severity: **B** blocks a step from starting cleanly; **R** causes rework later; **N** naming or hygiene.

### 2.1 Conflicts and overlaps

| ID | Sev | Finding | Plans | Proposed resolution |
|---|---|---|---|---|
| C-01 | B | **Staff authorization is built twice.** M5 D11 and S1/S8 define `StaffDirectoryPort`, the five doc 11 roles, separate permissions (view private assets, approve print, release, edit rate tables), a step-up marker with a founder-set maximum age, immutable audit rows and a signed service call carrying a staff assertion, implemented in `packages/commerce`. M8a D3 and SA2 define `staff_grants` and `staff_grant_events` in a new support journal, the same five roles, a longer permission list, step-up, self-case denial, audit rows and `StaffAssertionV1`. M1a's `StaffAuthorizationV1` (`qa:review`, `qa:approve`, `support:read`) is the common ancestor. Doc 15 lists "STAFF separation" under M1b, yet M8a F1 found no staff code in the repo | M5 §5 D11, §6 S8; M8a §5 D1, D3, §15 | **R2.** One foundation: M8a SA2. It carries from the start the permissions M5 and M8b need (`qa:review`, `qa:approve`, `production:release`, `production:hold`, `asset:view_private`, `shipping:edit_rate_table`, `gallery:moderate`) plus M8a's own. M5 S1 keeps `StaffDirectoryPort` as a type only; M5 S8 implements it as a thin adapter over SA2's `requireStaff` and reuses `StaffAssertionV1`. Roles stay Vynvori-managed grants on `issuer + subject`, founder-seeded; a central claim never grants (M8a Q3 and M5 D11 agree). SA2 does not depend on M4, so it can start first. Whether M1b's "STAFF separation" acceptance may cite SA2 is a founder question (Q-08) |
| C-02 | B | **`production_jobs` ownership and journal.** M4 D9 and S8 create `production_jobs` in the commerce journal with a `CHECK` limiting state to three values and a unique `(medusa_order_id, medusa_line_item_id)`. M5 A2 assumes M4 creates it as `0001` of a new `production-migrations` journal (`vynvori_production`), and M5 D3 wants the runtime role to hold no direct write on it | M4 §5 D9, §6 S8; M5 §4 A2, §5 D2, D3 | **R1.** The table lives in the production journal. M4 S8 gets a one-time grant to create production `0001` (`production_jobs` plus a narrow `intake_production_job` definer function with a pinned `search_path` and a dedicated owner role); commerce `0002` keeps the order mirror, `digital_entitlements` and `reconciliation_findings`. Ingestion still commits in one Neon transaction, because both schemas are in one database. The journal's owner after `0001` is M5. Why: moving a table across schemas later is a destructive-looking migration, and keeping it in M4's journal would make M5 alter M4's journal, which the registry forbids without a grant. Cost: M4 S8 carries two journals. The fallback, M5 using the commerce table, breaks M5's "definer-only from the first migration" rule and is not recommended |
| C-03 | R | **M4/M5 boundary assumptions A1 to A5.** Two confirmed, one partly wrong (A2), two need small edits (A3, A4) | M5 §4 | See §2.2 |
| C-04 | R | **Event names differ.** M4 builds `commerce.payment_captured.v1`, `commerce.order_paid_verified.v1`, `commerce.order_canceled.v1`, `commerce.payment_refunded.v1`. M5 consumes `commerce.order_cancelled.v1` and `commerce.refunded.v1`. Docs 10 and 25 name only the first two | M4 §6 S2; M5 §5 D12, §4 A4 | Use M4's names (M4 builds them; the spelling matches Medusa's own `order.canceled`). M5 edits its text. Doc 10 requires a reviewed schema and a serialised fixture per version, which M4 S2 provides |
| C-05 | B | **ADR numbers.** M4 expects ADR-0025, M5 asks for ADR-0025 plus one for the renderer dependency, M6a asks ADR-0025, M8a asks "next free". ADR-0025 is the storefront tag (#85, allocated in #89) | all four | Section 3, table A: five new numbers, ADR-0026 to ADR-0030. Follow-ups use sections of the owning ADR as ADR-0021 and ADR-0022 did |
| C-06 | B | **Advisory-lock key 5 is requested twice** (M4 for commerce; M5 suggests 5 for production). M8a suggests 6. M6a's deferred durable-studio journal also mentions 5. Registry: 2, 5 and 6 are unassigned, 7 is the ledger | M4 §7; M5 §8; M8a §14; M6a §12 | 5 commerce, 6 production, 8 support. 2 stays reserved for root. 9 is held for a future durable-studio journal, not requested now |
| C-07 | R | **Journal numbers are stale in three plans.** M5 asks for "one number after `0002`" in composition; M6a says ledger `0008` is unallocated; M8a asks "next free" for ledger and composition | M5 §8; M6a §12; M8a §14 | Section 3, tables D and E, with the M7 follow-ups (S10 to S12) and M3 follow-ups (F3b) placed first |
| C-08 | R | **One storefront id, three readings.** The tag in #85 (`0003_storefront_tag.sql`) is `NULL`-able, information only, never an access boundary, regex `^[a-z][a-z0-9-]{1,30}$`, set at creation. M4 D6 makes it required and part of every quote hash. M5 D13 makes a missing value a `production_exception` and copies it "from M4's order projection". M6a D2 keeps it in a server-side `StudioScope`. M8a D12 makes it `NOT NULL` on cases and in the staff scope | M4 D6; M5 D13; M6a D2; M8a D12; #85 | (a) One shared Zod `StorefrontIdSchema` plus the regex constant, added by the first step that needs it (expected M4 S2 or M8a SA1) under one additive contracts grant; the others import it. (b) The value always comes from the deploy's `BRAND`, read server-side, never from the request. (c) **Untagged compositions** (written before #85, or by a writer that omitted the tag): M4's quote refuses them, because a quote must carry a storefront; there is no legacy data to lose today. (d) A tagged composition whose tag differs from the deploy's brand is `NOT_FOUND`. Edits needed in M4 S4 |
| C-09 | B | **The Plane E repair (G1) is incomplete.** M5 F4 asks root for edges from `awaiting_human_qa`, `needs_customer_reapproval` and `approved_for_print` to `production_exception`, and a guarded `approved_for_print` to `awaiting_human_qa`. But M5 D13 sends a missing or unknown storefront to `production_exception` at intake, from `pending_asset_verification`, and M5 S7's render failure can come from `preflight_pending`. Neither edge exists in `PLANE_E_GRAPH` (`production_exception` is reachable only from `released_to_partner` onward). M4 D9's `CHECK` already lists `production_exception` as an allowed state with no legal way in | M5 §4 F4, §5 D13, §7 S7; M4 §5 D9 | The root contract PR adds the superset: `pending_asset_verification` and `preflight_pending` to `production_exception` as well as M5's four. One PR, root-owned (`state-machines.ts` stays root's), before M5 S6 and before M4 S8 if M4 wants the exit |
| C-10 | R | **Shared Medusa surfaces.** (a) `apps/medusa/src/api/middlewares.ts`: M4 S6 replaces the blanket Store-write denial (security-critical); M5 S9 and S12 add route entries by grant. (b) Inbound signed receiver: M4 S9 builds one (HMAC, key id, window, nonce, producer allowlist); M5 S12 describes a second "signed, replay-bound" inbound route. (c) Verification harness: M4 S1 builds `scripts/test-medusa-commerce.mjs`; M5 S9 and S12 each need to verify the Admin route and widget and fulfilment workflow mechanisms on 2.23.1 separately. (d) Fulfilment guard: M4 D12 defines it, M5 writes the release marker | M4 §5 D8, D12, §6 S6, S9; M5 §6 S9, S12 | (a) M4 S6 merges first; M5 entries are additive after it. (b) One receiver: M5 S12 adds event types (for example `commerce.fulfillment_updated.v1`) to M4's receiver. (c) M4 S1 also records the Admin mechanism and the fulfilment workflow hooks, so M5 starts from executed facts and stops only if they differ. (d) M4 S6 defines the marker's shape; M5 S12 is its only writer |
| C-11 | N | **Two things called "hold".** M5's `production_holds` stop printing (the IP-complaint path). M8a's holds are ledger `reconciliation_hold` reservations, with permission `hold:resolve`. M5 uses `production:hold`. Same word, different authority | M5 D13; M8a D3, D6 | Rename M8a's permission to `reconciliation:resolve`; keep `production:hold`. Prefix every permission by domain (`case:`, `reconciliation:`, `remedy:`, `asset:`, `qa:`, `production:`, `shipping:`, `gallery:`, `staff:`) |
| C-12 | N | **Environment key names.** M4 `M4_*` (including `M4_LIMIT_*`), M5 `M5_*`, M6a `M6A_STUDIO_MOCK`, M8a `M8A_SUPPORT_ROUTES` and `SUPPORT_LIMIT_*`. M3 uses `M3_LIMIT_*`. `SUPPORT_LIMIT_*` has no milestone prefix | M8a §2 constraint 3, §14 | Rename `SUPPORT_LIMIT_*` to `M8A_LIMIT_*`. One root `.env.example` PR per wave adds commented key names, no values |
| C-13 | R | **Shared files that several steps edit.** `packages/db/package.json` `exports` (every DB step). `packages/contracts/src/index.ts` export lines (M4 S2, M5 S1). `scripts/browser-web.mjs` (M6a SM8, and the sibling scripts of M4 S11, M5 S10, M8a SA11 if called from it). `scripts/security-smoke.mjs` `fetch(` allowlist (M4 S11 asks; M6a UI steps and M8a SA11 likely need entries and do not ask). `apps/medusa/src/api/middlewares.ts` (C-10) | all four | The registry's sliding-window rule already blocks overlap; apply it strictly to these files. M6a and M8a UI steps confirm at step start whether they need a `fetch(` allowlist entry; if so it is a root RESOURCE REQUEST. `browser-web.mjs` has one owner per wave (M6a SM8 first) |
| C-14 | R | **Postgres connection budget.** `db-integration` allows 230. Declared peaks: M7 about 112 (one file), M8a 60 (one file), M4 60 (one file), M5 30 (one file); M3 closure 20 plus 5 per file. `node --test` runs at most `availableParallelism - 1` files at once. Three files of 112, 60 and 60 sum to 232 > 230, and fixtures cannot see other files' use | M4 §7; M5 §8; M8a D15; registry | Root decides before the third heavy concurrency file merges. Options: (a) `--test-concurrency=1` for Postgres suites, which the registry already allows; (b) a matrix splitting `db-integration` by journal, each with its own Postgres service. Recommend (a) first: one line, no new infrastructure; (b) if run time grows too far. Each PR reports its measured peak |
| C-15 | R | **Workflow edits requested across plans.** M4: a Medusa commerce step in `db-integration`, a `container` check that the Medusa image still builds with shared `-core` imports, the `fetch(` allowlist. M5: a `container` determinism check for the renderer. M6a: possibly a browser server with a switch on. M8a: none. All are root-only | M4 §7; M5 §6 S4; M6a §13 Q3 | One root workflow PR per wave: wave D adds M4's Medusa step and the connection decision; the M5 container check waits for M5 S4. No worker edits a workflow |
| C-16 | R | **Roles and grants multiply.** M7's S9 grants proposal (seven ledger roles, not applied), M5 S15 (production owner role and `EXECUTE` list), M8a SA13 (support runtime, definer owner, attested-caller, finance reader, reconciliation reader). M8a D5's attested-caller role also needs `EXECUTE` on one ledger and one composition function, which touches M7's and M3's own proposals | M5 §7 S15; M8a D5, SA13 | One consolidated founder runbook for any real-database rollout, produced by a root step after M8a SA13 and M5 S15 exist: naming scheme, creation order, undo and break-glass. Until then every proposal stays a proposal. No plan change needed now |
| C-17 | R | **Browser-job rulings.** The 2026-11-03 ruling approved flags-off scenarios only, not a server-backed fixture. M6a SM8 wants a second server with its mock switch on (its Q3). M4 S11 and M8a SA11 choose fixtures and synthetic states | M6a §13 Q3; M4 §6 S11; M8a §6 SA11 | Founder question Q-13. Recommend allowing M6a's switch-on server only (no database, cloud or identity) and keeping M4 and M8a fixture-only |
| C-18 | R | **ACC rows touched by several plans**, with differing ambitions: ACC-23 (M4, M5, M7, M8a), ACC-10 (M4, M5), ACC-22 (M4, M5, M6a, M8a), ACC-37 (M5 order status, M6a Studio half), ACC-07 (M5, M8a; stays not passed). M4 proposes ACC-09 as a candidate for `PASSED` on CI evidence; M3, M7 and the other three plans claim none | all four | Section 5.5. Recommend no row `PASSED` from synthetic or CI-only evidence, consistent with M3 and M7 ("local closure complete, not PASSED"). Matrix edits stay the founder's |

### 2.2 The M4/M5 boundary, assumption by assumption (M5 §4 A1 to A5)

| # | M5 assumes | What M4 plans | Verdict |
|---|---|---|---|
| A1 | M4 owns the idempotent inbox and outbox, the signed event envelope and the authoritative Medusa re-fetch | M4 S3 (`integration_inbox`, `integration_outbox`), S9 (receiver, reconciler), S8 (`MedusaCommercePort`) | **Confirmed.** Gap inside it: M4 D11 builds "no remote dispatcher, because its only consumer is M5", while M5 S7 "registers the consumer on M4's inbox". Nothing runs the claim and ack loop. Proposal: M5 S7 builds an in-process claim/ack runner, invoked by the operator reconciler command, using M4's store functions; no network dispatcher (G-08) |
| A2 | M4 creates one minimal `production_jobs` row per `(order_id, line_item_id)` in `pending_asset_verification`, in production journal `0001`, carrying composition version, quote reference, variant, region, **ship method** and `storefront_id` | One row per `(medusa_order_id, medusa_line_item_id)`, state `CHECK` to three values, in the **commerce** journal `0002`. Ship method is not listed; M4 D15 keeps shipping mock-only | **Partly wrong.** The journal differs (C-02, R1). **Ship method is missing** from M4's mirror (G-09): M4 S8 adds the mock shipping option id and region to `commerce_orders`, so M5 S13 has an input. `storefront_id` agrees |
| A3 | M4 supplies the order and line mapping table and a `PaymentVerificationPort` doing the authoritative Medusa fetch | M4 S8 defines `MedusaCommercePort`, used for the fetch at ingestion only | **Rename and extend.** One interface, defined once in M4 (S2 contracts, S8 port) as `MedusaCommercePort`; M5's `PaymentVerificationPort` becomes a narrow view of it. M5 D9 also needs a **fresh payment fetch at release time**, not only at intake, so M4 S8's port must expose "current payment and refund state for this order". M5 edits its text |
| A4 | M4 delivers `commerce.order_cancelled.v1`, `commerce.refunded.v1` and chargeback events on the same inbox | M4 delivers `order_canceled`, `payment_refunded`, `payment_captured`; chargeback and wallet reversal are "W3" | **Names differ (C-04). Chargeback has no owner (G-02).** |
| A5 | M4's quote refuses a preview-only profile; after M5 S2 an approved v2 profile lets a real order be quoted; quote and release both require `supplier_approved` | M4 D3 refuses `preview_only` and proposes a sandbox-only status (`sandbox_quote_only`, M4 Q1) that the deploy marker stamps into the quote | **Compatible, with one clarification.** `sandbox_quote_only` is a deployment property stamped in the quote, never a stored profile status, so it needs no composition-table change and no `PrintProfileV2`. M4 S4 defines the quote-eligibility predicate; M5 S2 extends it (adds `supplier_approved` plus approval row) and does not replace it |

Other confirmations: M4's fulfilment guard and M5's release marker agree (C-10 d). M4's `production_jobs` safe exits (`cancelled_before_release`, `production_exception`) match what M5 hardens. M4 S12's digital-export intake and M5's "no export variant" agree, but see G-04.

### 2.3 Gaps no plan owns

| ID | Gap | Why it matters | Proposed owner |
|---|---|---|---|
| G-01 | **Issuing a Medusa refund.** M8a SA8 says a `monetary_refund` remedy "needs the M4 Medusa refund adapter". M4 builds refund **handling** (events in) but no adapter that issues one. M5 says refunds belong to "M4, M8a" | The remedy path has no executor, so SA8 can only dry-run | An optional, closed, sandbox-only M4 step after S10 (Medusa refund workflow behind a port), or defer to M9. Q-10 |
| G-02 | **Dispute and chargeback signal.** M5's release guard checks "no blocking refund or dispute". No processor is chosen and M4 says chargebacks are W3 | An absent source must not read as "no dispute" | `MedusaCommercePort` returns `disputeStatus: none \| open \| unknown`; `unknown` denies release outside a sandbox. M4 S8 and M5 S6 add the field. Q-12 |
| G-03 | **Order-lifecycle customer notices** (proof ready, approval needed, shipped, delivered). M5 emits events only and defers templates to M8a (M5 Q9). M8a's templates (D9) cover paid-AI events only | Customers get no notice for orders | An `order` template family in M8a SA5, or a later step once M5 events exist. Q-11 |
| G-04 | **Digital export render and entitlement fulfilment.** M5 implements only `print_master` and `qa_proof`. M4 S12 creates the entitlement row (`paid_pending_artifact`). The "export entitlement step in M7 top-ups and M4" that M5 names has no plan | ACC-12 and paid export have no owner | Write an M7 top-ups and export plan after M4 S2 to S8 merge. Not before |
| G-05 | **Credit top-ups plan.** Doc 15: M7 top-ups depend on M4. The no-real-grant-source hard gate means they need the M7 definer path (S10 to S12), M4's verified capture and M8a's reconciliation actor | W3 lists "M7 top-ups" with no plan | Plan after M7 S12 and M4 S8. M4 D13 keeps the ledger unreachable until then |
| G-06 | **Report-only jobs with no scheduler.** M4's reconciler, M5 S14's invariants, M8a SA12's finders and M7 S8's checker are libraries or operator commands; nothing schedules them, and no thread touches cloud | A lost event or an unresolved hold is found only when someone runs the command | One founder decision on where a scheduler runs (Q-14), made with the staging-environment decision |
| G-07 | **`storefront_id` on ledger quotes and reservations**, and on projects, QA items and Medusa-side records. #85 tags compositions and assets only. M6a's deferred item (b) assumed ledger `0008`, now S10 | The satellite verdict wants quotes and orders to carry a storefront | A later ledger migration after M8a SA6 (proposed `0012`), its own step. Blocks no plan today |
| G-08 | **The outbox consumer loop** | See A1 | M5 S7, in-process |
| G-09 | **Ship method and region on the order mirror** | See A2 | M4 S8 |
| G-10 | **Hard-gate overlap for M8a SA6.** SA6 may not start until the definer-only path and the append-only close and delivery evidence are merged (queued as M7 S10 and S11). M7 S12 (promo events bound to command kinds) overlaps SA6's promo `reconciled_*` binding (registry S4 follow-up (a)) | Two migrations would each `CREATE OR REPLACE` the same promo function and each must update the S8 manifests | Order S10, S11, S12, then SA6. SA6 builds only the half S12 leaves open |

## 3. Proposed allocation table (proposals only; Root allocates when a step starts)

Order is **expected start order, not priority**; swap freely. Only plan texts that cite a number change. "Allocated" means already recorded in registry PR #89.

### A. ADR numbers

| Number | For | Notes |
|---|---|---|
| ADR-0025 | Storefront id tag | **Allocated** (#85). The four plans must stop asking for it |
| ADR-0026 | M4 sandbox commerce (D1 to D16, a section per step) | Created in M4 S1 |
| ADR-0027 | M6a mock Studio boundary | Created in M6a SM0 |
| ADR-0028 | M8a paid-AI operational support, including the shared staff foundation (SA2) as a named section | Created in M8a SA1; needs ADR-0025 merged |
| ADR-0029 | M5 production QA, lineage and renderer service | Created in M5 S1 |
| ADR-0030 | M5 renderer library dependency | Root, dependency lane, after the founder's choice (Q-07) |
| addenda, no new number | ADR-0021: S10, S11, S12, M8a SA6. ADR-0022: M3-F3a, F3b, M8a SA9. ADR-0012: per-domain sign-in (#86) | Founder rule of 2026-11-28: follow-ups are sections of the owning ADR |
| ADR-0031 and later | unallocated | |

### B. New migration journals

| Journal | Path and schemas | Owner | First numbers | Notes |
|---|---|---|---|---|
| Commerce | `packages/db/commerce-migrations/`, `vynvori_commerce`, `vynvori_commerce_migrations` | M4 | `0001_commerce_core` (S3), `0002_order_intake` (S8) | `0002` no longer holds `production_jobs` (C-02) |
| Production | `packages/db/production-migrations/`, `vynvori_production`, `vynvori_production_migrations`; requires identity and composition | **M5**; M4 S8 gets a one-time grant for `0001` | `0001_production_jobs_intake` (M4 S8) | Runner copied from composition's. M5 numbers follow in start order (table E) |
| Support | `packages/db/support-migrations/`, `vynvori_support`, `vynvori_support_migrations`; requires identity | M8a | `0001` to `0008` as M8a §6 | |

### C. Advisory-lock keys, `pg_advisory_xact_lock(742110, n)`

| n | Use | Holder | Status |
|---|---|---|---|
| 1 | identity | M1b | existing |
| 2 | reserved | root | unassigned; keep |
| 3 | composition | M3 | existing |
| 4 | M3 runtime quota (single-bigint form) | M3 | existing |
| **5** | commerce journal | M4 | proposed |
| **6** | production journal | M5 (journal created by M4 S8 under grant) | proposed |
| 7 | ledger | M7 | existing |
| **8** | support journal | M8a | proposed |
| 9 | durable-studio journal (M6a deferred item a) | unallocated | held, not requested |

### D. Ledger journal (`packages/db/ledger-migrations/`)

| Number | For | State |
|---|---|---|
| 0008 | M7 S10 definer-only command path | **Allocated** (#89) |
| 0009 | M7 S11 append-only close and delivery evidence | queued, stacks on S10 |
| 0010 | M7 S12 promo events bound to command kinds | queued, stacks on S11 |
| **0011** | M8a SA6 attested hold resolution and promo `reconciled_*` binding | proposed; starts after S12; every migration from 0008 to 0011 updates the S8 manifests in its own PR |
| 0012 and later | `storefront_id` on ledger quotes and reservations (G-07); top-ups (G-05) | unscheduled |

### E. Composition and production journal numbers

| Number | For | State |
|---|---|---|
| composition `0003` | storefront tag | **Allocated** (#85) |
| composition `0004` | M3-F3b guest object GC, only if it needs a migration | queued; if unused the next row moves up |
| composition next | M8a SA9 quarantine release edge | proposed; after F3b settles its number and after #85 merges |
| composition next | M5 S2 relaxation of the preview-only `CHECK`s | proposed; far later (W3, after M4 S8) |
| production `0001` | `production_jobs` and `intake_production_job` | M4 S8 under grant |
| production `0002` onward, expected order | M5 S2 print profile approvals; S5 manifests; S6 job guards, events, QA decisions, holds, release (several); S11 partner; S12 fulfilment sync; S13 shipping | assigned one per step in start order; two steps never hold one number |

### F. Contracts lane (`packages/contracts`), additive only

| Step | Files | Notes |
|---|---|---|
| shared, first user | `storefront.ts` (`StorefrontIdSchema`, regex constant) | C-08; one grant |
| M4 S2 | `commerce-quote.ts`, `commerce-events.ts`, `commerce-catalog.ts`; export lines in `index.ts` | |
| M5 S1 | `production-internal.ts`, `production-public.ts`, `print-profile-v2.ts`; export lines | `index.ts` edits serialized with M4 S2 |
| M8a SA1 | `support-internal.ts` plus a `package.json` `exports` entry, not in the public barrel | includes the shared `StaffAssertionV1` and the full permission set (C-01, C-11) |
| root, separate PR | `state-machines.ts` Plane E superset (C-09) | root-owned file; before M5 S6 |
| M6a | none | `mock-studio.*` types stay app-local until M6b |

### G. `.env.example` (root; commented key names only, no values, none `VYNVORI_*`)

- M4: `M4_COMMERCE_SANDBOX_ENABLED`, `M4_QUOTE_SIGNING_KEY`, `M4_QUOTE_SIGNING_KEY_ID`, `M4_QUOTE_TTL_SECONDS`, `M4_EVENT_SIGNING_KEY`, `M4_EVENT_SIGNING_KEY_ID`, `M4_EVENT_TIMESTAMP_SKEW_SECONDS`, `M4_MEDUSA_SALES_CHANNEL_ID`, `M4_MEDUSA_PUBLISHABLE_KEY`, `M4_CATALOG_SEED_FILE`, `M4_LIMIT_*`.
- M6a: `M6A_STUDIO_MOCK`.
- M8a: `M8A_SUPPORT_ROUTES`, `M8A_LIMIT_*` (renamed, C-12).
- M5: an `M5_*` family named per step in its ADR (render caps, attempt cap, payment re-check age, grant TTLs, stuck-job cut-off, queue cap).
- Staff step-up maximum age: one key owned by the staff foundation (proposed name `M8A_STAFF_STEP_UP_MAX_AGE_SECONDS`), used by M5. M5 does not add its own.
- Batch per wave in one root PR.

### H. Other grants and requests

| Request | From | Proposal |
|---|---|---|
| Renderer library dependency | M5 D1 | One root PR plus ADR-0030, after the founder's choice and a never-merged spike (PR #91 recommends `sharp` provisionally, fallback `@napi-rs/canvas`). M5 S4 waits for it |
| M3 file grants | M5 S2 (`composition.ts`, `composition-index.ts`); M8a SA9 (`composition-store.ts`, narrow edit) | Granted by the M3 track at step start, serialized with F3a and F3b, which edit the same store |
| Medusa middleware | M5 S9, S12 | After M4 S6, additive only |
| Grant to create production `0001` | M4 S8 | Needed by R1 |
| Connection budget | all | C-14, root decision |

## 4. Combined dependency graph and recommended order

### 4.1 Graph

Solid arrows are hard dependencies from the plans or the registry.

```mermaid
flowchart LR
 %% W1 leftovers and queued follow-ups
 T85[#85 storefront tag, ADR-0025, comp 0003] --> F3a[M3-F3a #88 mid-scan access loss]
 F3a --> F3b[M3-F3b guest object GC, comp 0004 if needed]
 S10[M7 S10 definer-only, ledger 0008] --> S11[M7 S11 append-only evidence 0009]
 S11 --> S12[M7 S12 promo events to command kinds 0010]
 A86[#86 ADR-0012 addendum] --> SAT1[M1b-SAT-1 per-domain sign-in code]
 %% gate decisions
 GATE{{founder gate lifts Q-01 to Q-04}} --> SM0
 GATE --> R0
 GATE --> SA1
 %% M6a
 SM0[M6a SM0] --> SM1[SM1]
 SM0 --> UI[SM4 to SM7 screens]
 SM1 --> SM2a[SM2a] --> SM2b[SM2b] --> SM3b[SM3b]
 SM1 --> SM3a[SM3a] --> SM3b
 SM3b --> SM8[SM8 wire and browser]
 UI --> SM8 --> SM9[SM9]
 %% M8a
 T85 --> SA1[M8a SA1 ADR and support journal]
 SA1 --> SA2[SA2 staff foundation]
 SA2 --> SA3[SA3 cases] --> SA4[SA4 policy]
 SA3 --> SA5[SA5 notices]
 S12 --> SA6[SA6 attested hold resolution, ledger 0011]
 SA2 --> SA6
 SA3 --> SA6
 SA6 --> SA7[SA7 reconciliation]
 SA4 --> SA7 --> SA8[SA8 remedy dry runs]
 F3b --> SA9[SA9 quarantine release]
 SA3 --> SA9
 SA5 --> SA10[SA10 routes]
 SA7 --> SA10
 SA8 --> SA10
 SA9 --> SA10 --> SA11[SA11 screens] --> SA13[SA13 acceptance]
 SA7 --> SA12[SA12 finders] --> SA13
 %% M4
 R0[R0 root: ADR, CI step, env names, grants] --> M4S1[M4 S1 Medusa verification, ADR-0026]
 M4S1 --> M4S2[S2 contracts] --> M4S3[S3 commerce 0001]
 T85 --> M4S4
 M4S3 --> M4S4[S4 quote service]
 M4S1 --> M4S5[S5 catalog]
 M4S2 --> M4S6[S6 Medusa personalization and boundary]
 M4S4 --> M4S6
 M4S5 --> M4S6
 M4S3 --> M4S8[S8 intake: production 0001, commerce 0002]
 M4S4 --> M4S7[S7 BFF routes]
 M4S6 --> M4S7 --> M4S11[S11 cart UI]
 M4S6 --> M4S9[S9 receiver, subscribers, reconciler]
 M4S8 --> M4S9 --> M4S10[S10 refund, cancel, order]
 M4S8 --> M4S12[S12 export intake, optional]
 M4S10 --> M4S13[S13 acceptance]
 M4S11 --> M4S13
 M4S12 --> M4S13
 %% M5
 P1[M5 P1 #91 renderer paper] --> D1{{founder choice and spike}} --> RD[root dependency PR, ADR-0030]
 RG[root contract PR: Plane E superset] --> M5S6
 M4S8 --> M5S1[M5 S1 foundation, ADR-0029]
 M5S1 --> M5S2[S2 profile v2 and CHECK relaxation] --> M5S3[S3 preflight]
 RD --> M5S4[S4 renderer]
 M5S2 --> M5S4 --> M5S5[S5 manifests] --> M5S6[S6 job store, QA, holds]
 M5S2 --> M5S6
 M5S3 --> M5S7[S7 intake orchestration]
 M5S6 --> M5S7
 M5S6 --> M5S8[S8 QA API, adapter over SA2]
 SA2 --> M5S8
 M5S8 --> M5S9[S9 Admin extension]
 M5S6 --> M5S10[S10 customer proof and status]
 M5S6 --> M5S11[S11 partner] --> M5S12[S12 fulfilment sync]
 M4S9 --> M5S12
 M4S6 --> M5S12
 M5S6 --> M5S13[S13 shipping]
 M5S7 --> M5S14[S14 invariants]
 M5S12 --> M5S14
 M5S13 --> M5S14 --> M5S15[S15 acceptance]
 M5S9 --> M5S15
 M5S10 --> M5S15
 %% later, unplanned
 M4S8 -.-> TOP[M7 top-ups and export plan, not written]
 S12 -.-> TOP
 SA7 -.-> M8b[M8b gallery and analytics]
 SA2 -.-> M8b
```

### 4.2 Recommended order

Each wave lists work that can run together without touching the same file or journal number. The window fills a slot only with a step whose dependencies are merged.

| Wave | Content | Needs | Notes |
|---|---|---|---|
| **A. Merge and settle** (no gate) | The founder merges the docs PRs: #89 (registry refresh), then #82, #83, #84, #90, #91 and this one. Among code, #85 first (it fixes the composition numbers), then #88, #86, #87, #81. After the plans merge, the coordinator applies the mutations of section 6 in one docs PR | founder | The plans carry stale numbers, so mutating them before the founder reads them saves a reading cycle |
| **B. W1 leftovers** (no gate lift) | M7 S10 (in progress), then S11, then S12 (stacked). M3-F3a (#88), then F3b. M1b-SAT-1 after #86 | #85 for the M3 chain | The ledger, composition and identity chains touch different journals and run in parallel |
| **C. Founder lifts the gates** | Q-01 to Q-04 | founder | Everything below starts only on an explicit go, per round |
| **D. Foundations** | **M6a SM0**, then SM1 and the four UI steps (file-disjoint). **M8a SA1, SA2** (SA1 needs #85 merged). **R0** (root: ADR-0026, `.env.example` names, Medusa CI step, connection decision, `StorefrontIdSchema` grant), then **M4 S1** | gates, #85 | SA2 early because M5 S8, M8b and the staff screens need it. A sensible first six after the gates: M7 S11, M6a SM0, M8a SA1, R0 then M4 S1, M3-F3b, M1b-SAT-1 |
| **E. Sandbox commerce and support core** | M4 S2 to S5 and S8 (production `0001`, commerce `0002`). M8a SA3 to SA5. M6a SM2a, SM2b, SM3a, SM3b. Root: the Plane E contract PR (C-09) | D | M4 S6 is the riskiest PR in the set (it rewrites the Store write boundary). Give it the strongest review and merge it only after the founder has read the S1 findings |
| **F. Money paths** | M4 S6, S7, S9 to S11. M8a SA6 (after S12, SA2, SA3), SA7, SA8, SA9 (after F3b). M6a SM8, SM9 | E | SA6 to SA8 each need the M7 hard gates (definer-only, evidence record) |
| **G. Production and operations** | M5 S1 to S15 in its own graph (S1 needs M4 S8; S8 needs SA2; S6 needs the root contract PR; S12 needs M4 S6 and S9). M4 S12, S13. M8a SA10 to SA13 | M4 S8, SA2 | M5 P1 (#91) and the renderer decision can happen any time earlier; M5 S4 waits for the dependency PR |
| **H. Planned later** | Top-ups and export plan (G-04, G-05), refund issuing (G-01), order notices (G-03), ledger storefront tag (G-07), consolidated roles and grants runbook (C-16), scheduler decision (G-06), M8b, M6b, M9 | M4, M7, M8a, M5 | M6b and M9 stay blocked by their own gates and flags |

**Parallelism limits.** (1) M7 S10 to S12 and SA6 are serial: each replaces ledger functions and updates the S8 manifests. (2) Composition steps serialize on `composition-store.ts`: #85, F3a, F3b, SA9, M5 S2. (3) Journal creators and `package.json` `exports` edits serialize: M4 S3 and S8, M8a SA1, M5 S1. (4) `apps/medusa/src/api/middlewares.ts`: M4 S6, then M5 S9 and S12. (5) Heavy Postgres files: C-14.

## 5. Consolidated founder decisions

Defaults are what each plan assumes if the founder says nothing, which keeps every gate closed. Recommendations are advice, not decisions. IDs are this file's; the owning plan's id is in brackets.

### 5.1 Gates (nothing starts without these)

| ID | Question | Options | Recommendation | Blocks |
|---|---|---|---|---|
| Q-01 | **Lift W2 for M6a, mock only?** [M6a Q1] | A: lift, mock only. B: keep W2. C: fixtures and UI steps only | **A.** The mock touches no identity, database, ledger, Medusa, provider or cloud. No M1b or M3 row changes. The switch stays closed in every deployment | all M6a steps |
| Q-02 | **Lift W3 for M8a, library, schema and closed routes only?** [M8a Q1] | A: lift. B: keep. C: staff foundation and case core only (SA1 to SA5) | **A.** SA6 to SA9 are self-gated by M7 S10 to S12 and by the composition number, so nothing dangerous opens early. C is a fair smaller first cut | M8a, and through SA2 later M5 S8 |
| Q-03 | **Open W2 for M4's sandbox, CI-only, synthetic-fixture steps, on "M1b and M3 local closure complete"?** [M4 Q2] The literal gate cannot open before launch, because M3 PASSED needs the stage-2 scanner, which comes after launch | approve the narrow reading / keep blocked | **Approve the narrow reading.** M4 PASSED and any non-synthetic use stay gated on M1b PASSED and M3 PASSED. Merge S6 only after reading the S1 findings, with an independent security review | all M4 steps |
| Q-04 | **Keep M5 and M7 top-ups behind M4?** [M5 Q1] Doc 15 and the registry already say so | keep / pull M4-independent M5 steps forward | **Keep.** Every M5 step needs M4 S8 or SA2 anyway. Only M5 P1 (docs, #91) and the renderer choice run early | M5, top-ups |

### 5.2 Design decisions that cut across plans

| ID | Question | Recommendation |
|---|---|---|
| Q-05 | **Sandbox quote status.** Approve a deployment-level, sandbox-only quote status (`sandbox_quote_only`) so a sandbox purchase can exist while no supplier print profile does? It extends doc 16, which blocks quotes on a preview-only profile [M4 Q1] | Approve, with M4's limits: stamped in the quote, refused outside a sandbox, never makes anything print-eligible |
| Q-06 | **Where `production_jobs` lives** (C-02) | The production journal, created by M4 S8 under a grant, definer-only from the first migration |
| Q-07 | **Renderer library and dependency** [M5 Q4, PR #91]. Decide in two steps: a provisional library, then a never-merged spike that must prove determinism, then root adds the dependency and ADR-0030 | `sharp` provisionally, `@napi-rs/canvas` as fallback, as #91 itself recommends. Spike before the dependency PR |
| Q-08 | **One staff foundation, Vynvori-managed grants** [M8a Q3, Q9; M5 D11]. The founder seeds the first grants; a central claim never grants. Also: may M1b's "STAFF separation" acceptance cite SA2? | Yes to both |
| Q-09 | **Values that appear twice.** Step-up maximum age (M5 §5.1, M8a #7), two-person threshold (M5 Q6 default one human; M8a Q4 default two approvers for hold resolution), operator directory (M5 §5.1, M8a #13), per-storefront queue cap or preorder window (M5 Q8, M8a #14), seller legal-entity line per storefront (M8a #12) | Ask once and store in the staff and policy tables (SA4). Keep both stricter defaults as written; they govern different actions (print approval versus hold resolution), so they do not conflict |
| Q-10 | **Who issues a Medusa refund?** (G-01) | Add an optional, closed, sandbox-only refund step to M4 after S10, or defer to M9. Recommend adding it, because M8a SA8 needs an executor to dry-run against |
| Q-11 | **Customer notices for order events, and the channel** [M8a Q5, M5 Q9] (G-03) | In-app only now. Add an order template family in M8a SA5 once M5's events are specified. Email is a provider and dependency decision for later |
| Q-12 | **Dispute and chargeback signal** (G-02) | Accept the `none / open / unknown` field, with `unknown` denying release outside a sandbox |

### 5.3 Operations and environment

| ID | Question | Recommendation |
|---|---|---|
| Q-13 | **Browser job with the M6a mock server on** [M6a Q3]. The 2026-11-03 ruling approved flags-off scenarios only | Allow for M6a only. M4, M5 and M8a stay fixture-only |
| Q-14 | **Where scheduled and report-only jobs run, and the staging host** [M4 Q3, Q4, P1, P7; M5 renderer deploy; M8a finders]. One environment, one decision | CI only for now (M4 option A). Revisit when the founder wants a click-through, or before M9. The reconciler stays operator-invoked until then |
| Q-15 | **Connection budget** (C-14) | `--test-concurrency=1` for Postgres suites, by a root workflow PR, before the third heavy concurrency file merges. Split by journal later if run time demands it |
| Q-16 | **Model tier for security-critical steps** (M4 S4, S6, S8, S9; M5 S2, S4, S6, S8, S11, S12; M8a SA2, SA3, SA6 to SA10; M6a SM3a, SM3b) | The 2026-12-03 delegation allows Sonnet high implementers. Keep it, but require the `security-reviewer` agent, the `security-review` skill and one independent fresh-context review of the executed negative tests on SA2, SA6, M4 S6 and M5 S6 before the founder looks |

### 5.4 Values the founder owes before anything real

Combined, duplicates merged. No thread may invent any of them.

| Area | Values | Plans |
|---|---|---|
| Commerce sandbox | size list, currency, regions, **synthetic** sandbox prices and stock, quote lifetime, clock-skew window, rate limits, signing keys and ids (`M4_*`, set per deployment, never in the repository) | M4 §8 |
| Print and supplier | the full profile (dimensions, bleed, PPI floor and basis, formats, colour, underbase rules, hard versus advisory checks), supplier sign-off, DTF samples, render caps, retention, partner TTL, partner interface | M5 §5.1 |
| Shipping | US rate table, ETA, duties, returns; AU handling, GST and fees, local post, minimum batch, wait ceiling, fallback consent wording | M5 §5.1 |
| Staff and policy | operator directory with roles and storefront scope, step-up age, two-person threshold, queue caps | M5, M8a (merged, Q-09) |
| Support policy | maximum hold duration, first-response and remedy deadlines, escalation steps and contacts, remedy terms (F-R04 Option A), notification retry and stale cut-off, evidence limits, case route rate limits | M8a §12 |
| Studio mock | none required; sample amounts and terms are labelled simulations | M6a §13 |
| Satellites | per-storefront seller text, partner 10 percent verification and funding, per-domain OAuth registration for each new domain | registry, #86 |
| Payment and rights | rights process for assets, fonts and storefront IP; merchant and payment eligibility; a processor's test mode if wanted | M5, M4 |

### 5.5 Consolidated acceptance-matrix proposals

The matrix is protected and the founder authorizes any edit (the ACC-11, 15 and 23 authorization is already owed). Proposed, on executed CI evidence only:

| Row | Contributing plans | Proposal |
|---|---|---|
| ACC-08 | M4 | `IN_PROGRESS`; the dedicated Medusa project is still open |
| ACC-09 | M4 | `IN_PROGRESS` rather than M4's "candidate for PASSED", until the live sandbox repeat, to match M3 and M7 |
| ACC-10 | M4, M5 | `IN_PROGRESS`: one job per capture under replay (M4), release guards (M5) |
| ACC-12 | M4 (plumbing only) | no change until G-04 |
| ACC-13 | M6a | `IN_PROGRESS`, mock only |
| ACC-16, 17, 20, 38 | M5 | `IN_PROGRESS`, mechanics with synthetic fixtures; 16, 18 and 19 stay blocked on supplier and carrier inputs |
| ACC-22 | M4, M5, M6a, M8a | contributes; no change until live identity |
| ACC-23 | M4, M5, M7, M8a | `IN_PROGRESS` (already proposed by M7 S9); several halves now tested |
| ACC-35 | M8a | `IN_PROGRESS`, synthetic; stays blocked on values |
| ACC-37 | M5, M6a | evidence split: Studio half (M6a) and order-status half (M5) |
| ACC-07 | M5, M8a | stays not passed |
| ACC-UXC-01 to 06, 28, 30, 31, 34 | M6a, M8a | contributions only, none passed |

No row moves to `PASSED` on synthetic or CI-only evidence.

## 6. Plan mutations required before the founder reads the plans

For the coordinator to apply in a separate docs PR after the four plans merge, or on their branches. None is applied here.

| Plan | Mutation |
|---|---|
| **M4** | (1) ADR-0025 becomes ADR-0026 everywhere. (2) Move `production_jobs` out of commerce `0002` into production journal `0001`, add the definer intake function and the one-time journal grant to §7 (R1, C-02). (3) Lock key 5 stays; note the production journal takes 6. (4) S8: expose a current-payment-and-refund-state operation on `MedusaCommercePort` and the `disputeStatus` field (A3, G-02); add ship method and region to the order mirror (G-09). (5) S4: refuse untagged compositions and a mismatched storefront (C-08). (6) S1: also record the Admin route and widget mechanism and the fulfilment workflow hooks (C-10 c). (7) §9: Q1 and Q2 map to Q-05 and Q-03 here. (8) §10: ACC-09 to `IN_PROGRESS` (C-18) |
| **M5** | (1) ADR-0025 becomes ADR-0029; the renderer dependency ADR becomes ADR-0030. (2) Lock key 6; the production journal is created by M4 S8, so S1 no longer builds the journal skeleton and needs M4 S8 (§4 A2, §6 S1). (3) Event names: `commerce.order_canceled.v1`, `commerce.payment_refunded.v1` (C-04). (4) `PaymentVerificationPort` becomes a view of `MedusaCommercePort` (A3). (5) S8 becomes an adapter over M8a SA2; D11 and §5.1 keep only the policy values; permissions prefixed per C-11; the step-up age key is owned by M8a (C-01). (6) F4 and §8: the root contract PR is the Plane E superset (C-09). (7) S12 reuses M4's receiver (C-10 b). (8) S7 builds the in-process outbox runner (G-08). (9) The composition number is "next after `0003`, F3b and SA9" (C-07) |
| **M6a** | (1) ADR-0025 becomes ADR-0027. (2) Remove the claim that ledger `0008` is unallocated (§12, deferred item b); the storefront tag on ledger quotes is G-07, proposed after `0011`. (3) Lock key 9 is held for a later durable-studio journal. (4) At SM4 to SM7, confirm whether any UI needs a `fetch(` allowlist entry (C-13) |
| **M8a** | (1) The ADR number is ADR-0028. (2) Lock key 8 (the plan suggests 6). (3) Rename `SUPPORT_LIMIT_*` to `M8A_LIMIT_*` and `hold:resolve` to `reconciliation:resolve` (C-11, C-12). (4) SA2 carries the permission set that M5 and M8b need and states that M5 consumes it (C-01). (5) SA6 starts after M7 S10, S11 and S12; its ledger number is `0011` (G-10). (6) SA5 gains an order-notice template family once M5 events are specified, or states the gap (G-03). (7) D14's static import rule must allow M5's QA routes to import the staff module, not only the support routes behind `M8A_SUPPORT_ROUTES` |
| **Registry (root)** | After the plans merge, one PR records ADR-0026 to ADR-0030, the commerce, production and support journals, lock keys 5, 6 and 8, ledger `0009` to `0011`, composition `0004` onward, the contracts-lane grants of table F, the W2 and W3 gate decisions, and the production-journal grant for M4 S8 |

## 7. Plan review status and recommended review order

None of the four plans has had an adversarial or founder review (M4 §13, M5 §14, M6a §14, M8a §17 say so). Recommended order, by blast radius:

1. **M4**, especially D8 (events), D9 (ingestion), S6 (the Store write boundary) and S8. It is first on the critical path and opens writes in Medusa.
2. **M8a**, especially D5 (the attested-command pattern across journals), D6, D8 and SA2. It adds privileged definer paths into the ledger and composition journals.
3. **M5**, especially S2 (relaxing preview-only `CHECK`s), S6, and the G1 and G2 edges.
4. **M6a**, lightest: a closed, in-memory mock with no persistence. A review of its closure switch and static isolation test (constraints 1 and 3) is enough.

The review of the M7 plan (revisions 2 and 4) and M3's plan review are the models.

## 8. What this document does not do

- It does not approve a plan, lift a gate, start a thread or allocate a number.
- It does not decide any question in section 5. Each recommendation is advice to the founder.
- It does not edit the four plans, the registry, the progress ledger, the protected matrix, chapters 00 to 25 or any contract.
- It does not claim an acceptance row passed, a check ran, or a gate was met.

_Founder review outcome: pending._
