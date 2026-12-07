# Payments (ADR-0029): evidence record (step P8)

**Prepared 2026-12-06**, updated 2026-12-07 against `main` @ `a18aade` (after #190). Architecture is in [ADR-0029](ADR-0029-Payment-Tenders-Stripe-and-Ctokens.md) and the plan in [Payments-Plan.md](Payments-Plan.md). Founder-only steps are in [Payments-Sandbox-Checklists.md](Payments-Sandbox-Checklists.md), and the TCM patch inputs are in [TCM-Patch-Briefs.md](TCM-Patch-Briefs.md).

This record approves nothing and changes no flag. It does not edit the acceptance matrix: section 5 lists **proposed** ACC effects, and the founder decides them.

The evidence rules are those of Payments-Plan section 2, item 10:
- Only CI-executed results count. Database and Medusa results count only from the `db-integration` job, and Firefox and WebKit only from the `browser` jobs.
- A local run, a local Postgres or a local Chromium is `NOT_RUN`.
- Card and ctokens behaviour against real Stripe or a real relics is `NOT_RUN` in CI by design (plan section 6). Only the founder checklists can prove it.

P7 (buying ctokens) is **not built**. It waits on TCM patch TP-2, so every row that depends on it reads `BLOCKED (TP-2)`.

## 1. Steps and their state

| Step | What | PR | Merged | CI on the merged head (12 jobs) |
|---|---|---|---|---|
| P3 | Relics merchant client (HTTP, schemas, error classes) | #136 | 2026-12-05 09:32Z (`d0898b3`) | 11 of 12 green. `security` was red from advisory GHSA-3924-r96c-gp9w (minimatch, outside this step), fixed by #137. [db-integration](https://github.com/smallhingelabs/vynvori/actions/runs/47504447081/job/145625519334): `# pass 1024`, `# fail 0` |
| P0 | Root: `@medusajs/payment-stripe` declared, `PAYMENTS_*` names, two closed flags, contracts grant | #141 | 2026-12-05 11:23Z (`c4673ca`) | 12/12 green ([db-integration](https://github.com/smallhingelabs/vynvori/actions/runs/47512865393/job/145654918419): `# pass 1040`) |
| P1 | Payment surface on Medusa 2.23.1; config parser; contracts | #145 | 2026-12-05 12:21Z (`ceba25f`) | 12/12 green ([db-integration](https://github.com/smallhingelabs/vynvori/actions/runs/47518749116/job/145670159676): `# pass 1054`, `Payments-surface facts recorded: 18`) |
| P2 | `vynvori-stripe` card provider | #151 | 2026-12-06 15:38Z (`8a84f28`) | 12/12 green, after one `db-integration` re-run for an M4 S3 quote race fixed by #153 ([db-integration](https://github.com/smallhingelabs/vynvori/actions/runs/47653575540/job/146098322806): `# pass 1173`) |
| P4 | `ctokens` payment provider | #158 | 2026-12-06 16:02Z (`b1cff26`) | 12/12 green ([db-integration](https://github.com/smallhingelabs/vynvori/actions/runs/47668506483/job/146141940744): `# pass 1233`) |
| P5a | Tender choice, server half | #163 | 2026-12-06 16:26Z (`833413e`) | 12/12 green ([db-integration](https://github.com/smallhingelabs/vynvori/actions/runs/47670894727/job/146149546291): `# pass 1291`, `Payments tender facts recorded: 6`) |
| P6 | Reconciliation pass and operator refund | #172 | 2026-12-06 18:33Z (`41bc371`) | 12/12 green ([db-integration](https://github.com/smallhingelabs/vynvori/actions/runs/47684734669/job/146193763422): `# pass 1384`, `Payments reconcile facts recorded: 7`) |
| P5b-1 | Checkout payment states (UI) | #174 | 2026-12-06 19:23Z (`ea21913`) | 12/12 green ([db-integration](https://github.com/smallhingelabs/vynvori/actions/runs/47690436179/job/146211765108): `# pass 1404`) |
| P5b-2 | Card form (Stripe.js 10.5.0, CSP for three Stripe hosts, test mode only) | #181 | 2026-12-06 20:01Z (`263c87c`) | 11 of 12 green. `security` was red from `main`'s `commerce-delivery.test.ts` (#183, fixed by M4's #184). [db-integration](https://github.com/smallhingelabs/vynvori/actions/runs/47693895479/job/146222502195): `# pass 1419`, `# fail 0` |
| P5b-3 | Resolve "checking" from the order the cart became | #190 | 2026-12-07 05:38Z (`df227a8`) | 11 of 12 green. `security` was red only from `main`'s `commerce-delivery.test.ts` (fixed by #184). `db-integration` was green after one re-run: its first run hit a `support-staff.test.ts` flake (1 run in 1,024), since fixed by #191 |
| P7 | Buy ctokens (headless, embedded relics Checkout) | none | **not built** | `BLOCKED (TP-2)` |
| P8 | This record, the checklists, the TCM patch briefs | this PR | open | docs only |
| P8 suite | Payments acceptance suite, harness section 13 (Root grant 2026-12-06 22:52Z) | the suite PR (opened 2026-12-07 after #193) | open | `PENDING` until its `db-integration` job runs |

## 2. What CI has executed

Every row cites the `db-integration` job of run [47693895479](https://github.com/smallhingelabs/vynvori/actions/runs/47693895479/job/146222502195) (`main` after #181), unless it says otherwise. The line numbers are lines of that job log.

### 2.1 Medusa 2.23.1 payment surface (harness section 5, 18 facts, log lines 9753 to 9773)

| Fact | What it proves |
|---|---|
| `pay.provider_is_region_scoped` | A provider not linked to the cart's region is refused |
| `pay.session_data_merge`, `pay.session_data_deep_merge`, `pay.client_data_update` | Medusa deep-merges session `data`, so providers refuse any request key other than the server-built input (ADR-0029 P1 fact 8). The input key is `vynvori_input` |
| `pay.initiate_context` | The provider gets the session id as its idempotency key; amounts are major-unit numbers |
| `pay.sales_channel_reachable_server_side` | The brand comes from the payment collection through Query, never from the request |
| `pay.initiate_refusal_leaves_no_session` | A refused initiate leaves no session |
| `pay.cancel_after_medusa_write_failure`, `pay.cancel_throws_after_medusa_write_failure`, `pay.session_after_cancel` | Medusa calls `cancelPayment` when its own write fails after the provider succeeded |
| `pay.captured_in_authorize`, `pay.captured_in_authorize_events` | Capture inside authorize gives one Payment and one Capture. The workflow emits **no** `payment.captured` event (escalated at P1; M4 S9 reads `order.placed` and `payment.capture.created` instead, plus pull) |
| `pay.completion_idempotent` | A second completion makes no provider call and emits nothing |
| `pay.capture_throws`, `pay.refund_after_capture_in_authorize`, `pay.refund_throws` | Throw and resume behaviour of capture and refund, and Medusa's refund idempotency key |
| `pay.webhook_route` | Path `/hooks/payment/<identifier>_<id>`; an unknown provider gets 400 |
| `pay.stock_store_session_route_blocked` | The stock Store payment-session route is 403. Only the M4 S6 server route creates sessions |

### 2.2 Tender choice with the real ctokens provider and a fake relics (harness section 7, 6 facts, lines 9809 to 9817)

`pay5.ctokens_provider_registered_on_region`, `pay5.ctokens_session_from_server_input`, `pay5.ctokens_completion_captures_once` (debited once), `pay5.spent_today_from_medusa` (counted per customer), `pay5.daily_cap_rechecked_at_completion` (refused under the completion lock, balance unchanged) and `pay5.daily_cap_refuses_second_cart`.

### 2.3 Reconciliation and operator refund (harness section 9, 7 facts, lines 9834 to 9843)

`pay6.pending_authorize_keeps_derived_id`, `pay6.apply_reverses_orphan_hold`, `pay6.second_run_changes_nothing`, `pay6.query_reads_ctokens_payment`, `pay6.refund_route` (wrong tender and over-refund refused, first refund once, same key replays), `pay6.refund_reconciles` and `pay6.dispute_marker_service_read`.

### 2.4 Unit suites run in CI (`unit` and `db-integration` jobs)

| Suite | Covers |
|---|---|
| `apps/medusa/tests/ctokens-relics-client.test.ts`, `apps/medusa/tests/ctokens/*` | Relics HTTP client: schemas, the error-text table (unknown text is an unknown outcome), no retry, timeout bounds, secrets never logged |
| `apps/medusa/tests/payments-config.test.ts` | Unset closes; test-mode keys only; suffix and service-tag rules; relics timeout 1,000 to 60,000 ms (founder, 2026-12-05) |
| `apps/medusa/tests/vynvori-stripe.test.ts` | Card provider with an injected fake Stripe client: strict input, intent built from server values only, authorize mismatch refusal, cancel refunds a succeeded intent with a fixed key, foreign service tag ignored, no secret in output |
| `apps/medusa/tests/ctokens-provider.test.ts` | Registration only on the sandbox with full configuration and USD regions; replay mismatch refused; caps |
| `apps/medusa/tests/payments-tender.test.ts` | Route-side tender choice and spent-today counting |
| `apps/medusa/tests/payments-reconcile.test.ts`, `payments-operator-scripts.test.ts` | Card half of the pass against a fake Stripe client; operator scripts read the password from standard input only |
| `apps/web/tests/commerce-payment.test.ts`, `commerce-card.test.ts` | Payment states, the strict re-check, the kept attempt, the card SDK refusing a non-`pk_test_` key, the client's call allowlist |
| `apps/web/tests/seo.test.ts` | The CSP string with exactly the three Stripe hosts |

## 3. What has not run

| Check | State | Why, and what proves it |
|---|---|---|
| Card order on Stripe **test mode** through a real browser, including a 3DS card, per brand | `NOT_RUN` | Needs founder items F1 and F2. Checklist C1 to C3 |
| `calculated_statement_descriptor` per brand against the real account prefix (22-character limit) | `NOT_RUN` | Needs the real prefix and suffixes (F1). Checklist S3 |
| Card refund and partial refund on Stripe test mode, and the reconcile pass finding nothing afterwards | `NOT_RUN` | Checklist C4 and C5 |
| A foreign service's Stripe event being ignored by a deployed webhook | `NOT_RUN` | Unit-tested only. Checklist C6 |
| ctokens order against the TCM **development** relics | `NOT_RUN` | Needs TP-5 (F3). Checklist K1 to K4 |
| Card and ctokens orders end to end through Medusa and Postgres, on **two brands** in one run, with replay, refunds and a reconcile pass | `PENDING` | Built as harness section 13 (`apps/medusa/tests/payments-surface/acceptance-probes.cjs`, 9 `pay8.*` facts) in the suite PR opened after #193. It counts only once that PR's `db-integration` job runs it. A local Postgres run passed, which is feedback only |
| One M4 intake per capture under replay, per tender | Partly | Section 13 asserts one `payment.capture.created` and one `order.placed` per order for both tenders, and none on a replayed completion (the events M4 intake reads). Intake itself (Neon rows) is M4's evidence ([M4-Evidence.md](M4-Evidence.md)), run with the sandbox system provider |
| Buying ctokens (P7) | `BLOCKED (TP-2)` | Not built |
| Live ctokens | `BLOCKED (TP-1, TP-3, TP-4, TP-6)` | Flag `payments.ctokens_live` stays false |
| Hook-level test of P5b-3's order read | `NOT_RUN` | The web tests render on the server only, where effects do not run. The ordering is pinned by a source test |
| Firefox and WebKit for the card form | `NOT_RUN` for a real card | The `browser` jobs ran green on #181, but no browser test mounts Stripe.js (no key in CI) |

## 4. Open items

**Founder values and decisions owed** (none is invented here; each stays unset and keeps its feature closed):
- F1: the statement suffix per brand, the service tag, the two ctokens cap values and the cap window's time zone.
- F2: the Stripe test-mode restricted key and the webhook endpoint.
- `PAYMENTS_DISPUTE_FRESH_SECONDS`. While it is unset, a card payment never reads `disputeStatus: none`.
- The M5 rule for ctokens orders, whose `disputeStatus` is always `unknown`.
- Founder note recorded at P5a: a refund does not restore the daily ctokens allowance.

**Found by the acceptance suite and decided by the founder (2026-12-07, decision card "Turn it off"):** Medusa's stock Stripe base, which P2 extends, created a **Stripe Customer** on the shared 4traders account for every signed-in card buyer. It sent the customer's email, and their name, phone and billing address where Medusa had them. The suite PR overrides the account-holder calls in `vynvori-stripe`, so no Stripe Customer is made and Medusa stores no account holder for the card provider. Saved payment methods are refused. Fact `pay8.card_session_creates_no_stripe_customer`, plus a unit test in `apps/medusa/tests/vynvori-stripe.test.ts`.

**Root follow-ups owed:**
- M1b re-pins of `apps/web/next.config.mjs`, `scripts/security-smoke.mjs`, the P5a bridge and proof files, and the P6 admin routes where they are fingerprinted.
- `vynvori_dispute` in the admin metadata write guard.

**TCM:** TP-1 to TP-8 ([TCM-Patch-Briefs.md](TCM-Patch-Briefs.md)).

## 5. Proposed acceptance effects (not applied; the founder decides)

The matrix in `docs/technical/20-acceptance-matrix.md` is protected, and this PR does not touch it.

| Row | Today | Proposal |
|---|---|---|
| ACC-10 Payments to Neon | NOT_STARTED | No change from this record. Payments now produce real Medusa Payment and Capture rows in CI for the ctokens tender (`pay5.ctokens_completion_captures_once`). The exactly-once job creation is M4's evidence |
| ACC-15 Provider metering | IN_PROGRESS | Could cite, as commerce-side evidence: no retry of a billable payment call (relics client and card provider), unknown outcomes left to the reconcile pass, and a sent capture never replayed (`pay6.apply_reverses_orphan_hold`, P6 review HIGH 1). Still not PASSED: no real provider is connected |
| ACC-23 Cross-system events | IN_PROGRESS | Could add the payments reconcile facts (`pay6.second_run_changes_nothing`, `pay6.refund_reconciles`) next to M4 S9's |
| ACC-25 Legal and payment setup | BLOCKED: external | No change. The merchant record, tax setup and live keys are F6 |
| ctokens purchase (no row of its own) | n/a | `BLOCKED (TP-2)`. No row exists, and none is proposed here |
