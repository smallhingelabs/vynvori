# Payments plan: Stripe card and ctokens tenders for VYNVORI and the satellites

Status: **plan, docs-only. A plan is not permission to implement.** Each step starts only on the founder's explicit go, after the M4 prerequisites named for it have merged. The coordinator starts the implementation thread, and a separate review and PR thread follows it.

- Architecture: [ADR-0029](ADR-0029-Payment-Tenders-Stripe-and-Ctokens.md), allocated by Root on 2026-12-05. That file records the founder decisions Q1 to Q18, the council verdict and the TCM patches TP-1 to TP-8.
- Starting commit: `main` at `74c6157`.
- Root allocations: ADR-0029. **No migration journal number and no advisory-lock key** (ADR-0029 D10). A step that finds it needs Neon state stops and asks Root.
- Parent milestone: **M4.** This is M4's payment track. It replaces M4 D7's "system provider only" for the tender layer and keeps every other M4 decision.

## 1. Goal

When every step below is merged:
- A sandbox cart on any brand can be paid **all by card** (Stripe test mode, on the shared 4traders account) or **all in ctokens** (a TCM development relics). Either way it produces real Medusa Payment, Capture and Refund rows.
- Brand separation, idempotency and reconciliation are proven in CI.
- Buying ctokens headlessly is built and waits on TCM patch TP-2.
- Nothing is live. `payments.live`, `commerce.checkout_live`, `payments.ctokens_live` and `payments.ctokens_purchase` stay false.

## 2. Invariants (copy into every worker brief)

1. **Medusa is the record** of cart, payment, capture, refund and order for both tenders. Nothing in `packages/db` writes Medusa. No ctokens balance is copied anywhere (ADR-0029 D7). **M4 modules never import the ledger** (M4 D13).
2. **One tender per order** (D1). No mixed payment, no store-credit lines, no promotion used as a tender, no gift cards.
3. **Identity is `(issuer, subject)`.** The ctokens account is the verified TCM Portal subject from the commerce mapping, never a request value, and never an email (D9).
4. **No uncontrolled retry of a billable call.** Stripe and relics money calls happen once per Medusa action, with deterministic idempotency keys or references. A timeout or 5xx is an *unknown outcome* that only the reconciler resolves (D3, D10). There is no retry loop anywhere.
5. **No invented values.** The statement suffixes, service tag, cap values, rates, relics URLs and client ids arrive as typed per-deployment configuration. **Unset means closed.** Fixtures are `SYNTHETIC_*` and live under `tests/` only.
6. **No secrets in the repository**, and none in logs, errors or session `data`. That covers the Stripe key, webhook secret, relics client secret and any token. `.env.example` gains commented **names** only, through Root.
7. **Threads never touch the Stripe account, TCM services, Vercel, Neon or any cloud.** Test-mode keys, webhook endpoints and relics client provisioning are founder or TCM actions (D12, TP-5).
8. **Flags stay off.** No `VYNVORI_*` value other than `false` or unset, and no activation row (ADR-0028).
9. **A paid order is not permission to print.** Payment events feed M4 intake (QA hold) unchanged.
10. **One step is one PR from `main`**, never stacked, within the files listed for it. Each step appends its own section to ADR-0029. Before calling a step done, run `npm ci`, `npm run lint`, `npm run typecheck`, `npm test` and `npm run security:audit` and paste the summary lines. The PR carries an evidence table with an explicit NOT RUN column. Database and Medusa evidence counts only from the CI `db-integration` job, and Firefox and WebKit only from CI.

## 3. Prerequisites

| Needed | From | Why |
|---|---|---|
| Founder go for M4 (Q2 narrow W2 reading approved 2026-12-04) and M4 **S1** merged | M4 | The verified Medusa 2.23.1 surface and the CI Medusa harness (`scripts/test-medusa-commerce.mjs`) |
| M4 **S2** (contracts, `MedusaCommercePort` with payment and refund state and `disputeStatus`) | M4 | P1 and P6 extend these types |
| M4 **S5** (one sales channel and publishable key per brand, regions) | M4 | D2 brand resolution; USD region for ctokens |
| M4 **S6** (Store write allowlist, cart-completion hook) | M4 | The payment-session and complete routes must be in the allowlist |
| M4 **S7, S9, S11** | M4 | BFF tender choice (P5), reconciler pass (P6), UI (P5) |
| TP-5 (VYNVORI merchant client in TCM **development** relics) | TCM, owner action | ctokens sandbox click-through only. CI uses a fake relics |
| Stripe **test-mode** restricted key and webhook endpoint | founder (D12) | card sandbox click-through only. CI uses an injected fake Stripe client |

## 4. Steps

| Step | Title | Security-critical | Depends on | Lanes |
|---|---|---|---|---|
| P0 | Root: lanes, names, dependency declaration | n/a (Root) | founder go | dependencies, `.env.example`, flags registry rows, CSP |
| P1 | Verify the payment surface; payment config and contracts | review required | M4 S1, S2, P0 | contracts (additive grant) |
| P2 | `vynvori-stripe` provider | **yes** | P1, M4 S5, S6 | none beyond P0 |
| P3 | Relics merchant client (HTTP, schemas, error classes) | **yes** | P1 | none |
| P4 | `ctokens` payment provider | **yes** | P3, M4 S5, S6 | none |
| P5 | Tender choice: BFF, store route checks, checkout UI | **yes** (BFF) | P2, P4, M4 S7, S11 | CSP (Root, from P0) |
| P6 | Payments reconciliation pass and operator refund command | **yes** | P2, P4, M4 S9 | none |
| P7 | Buy ctokens (headless, embedded relics Checkout) | **yes** | P5, **TP-2** | CSP (Root) |
| P8 | Acceptance, evidence, sandbox checklists, TCM patch briefs | no | P6 (P7 optional) | none |

P2 and P3 can run in parallel. P7 can wait without blocking P8.

### P0: Root step (coordinator PR)

- **Dependencies.** Declare `@medusajs/payment-stripe` (2.23.1, already in the lock tree as a transitive dependency of `@medusajs/medusa`, as is `stripe` 23.2.0) as a direct dependency of `apps/medusa`. No new package version may enter the lock, and any new advisory fails `security:audit` (ADR-0020). If the lock would change versions, stop and ask the founder.
- **`.env.example` names** (commented, no values), proposed:
  - `PAYMENTS_STRIPE_SECRET_KEY`, `PAYMENTS_STRIPE_WEBHOOK_SECRET`
  - `PAYMENTS_SERVICE_TAG`, `PAYMENTS_STRIPE_SUFFIX_<BRAND>`
  - `PAYMENTS_RELICS_BASE_URL`, `PAYMENTS_RELICS_CLIENT_ID`, `PAYMENTS_RELICS_CLIENT_SECRET`, `PAYMENTS_RELICS_TIMEOUT_MS`
  - `PAYMENTS_CTOKENS_MAX_PER_ORDER`, `PAYMENTS_CTOKENS_MAX_PER_CUSTOMER_PER_DAY`
  - for the web app's Stripe.js in P5 and P7: `NEXT_PUBLIC_PAYMENTS_STRIPE_PUBLISHABLE_KEY` and `NEXT_PUBLIC_PAYMENTS_RELICS_STRIPE_PUBLISHABLE_KEY`

  Root allocates the final names.
- **Flags.** Two registry rows under ADR-0028's rules, both `false` with `brands: []` and no activation:
  - `payments.ctokens_live`: financial, owner M4, prerequisites TP-1, TP-3, TP-4, TP-6 and D4 values set
  - `payments.ctokens_purchase`: financial, owner M4, prerequisite TP-2
- **CSP.** Root decides the CSP lane edit (in `security/**`) that P5 and P7 need for Stripe.js and its frames: `js.stripe.com`, `*.js.stripe.com`, `api.stripe.com`, `hooks.stripe.com`, checked against Stripe's current CSP guidance at the time. It is done only when P5 starts.

### P1: Verify the payment surface; config and contracts

Run on the M4 S1 harness against real Medusa 2.23.1 and Postgres in CI. **Record executed facts, and stop and escalate to the coordinator if any contradicts ADR-0029:**

1. `authorizePayment` returning `captured` creates one Payment and one Capture, emits `payment.captured`, and is idempotent on a second completion call.
2. Medusa calls `cancelPayment` when its own write fails after the provider succeeded (induced failure).
3. How a custom store route or a workflow hook can make the **server** set payment-session `data` (brand, account), and whether the browser can still inject fields. D2 assumes the provider discards them all.
4. How the cart's sales channel, and so the brand, is reachable when the payment session is created.
5. The webhook path for a custom provider id (`/hooks/payment/<identifier>_<id>`).
6. That a provider can be enabled on one region only (USD for ctokens).
7. Refund workflow behaviour for a provider that captured inside `authorizePayment`.

**Files:**
- `apps/medusa/tests/payments-surface/**`
- `apps/medusa/src/payments/config.ts`: a typed parser where unset closes. It rejects an unknown brand and any suffix outside Stripe's character rules. The account prefix is unknown to the repository, so the full 22-character limit is checked in P8 against the real prefix
- `packages/contracts/src/commerce-payments.ts` (additive): tender enum `card | ctokens`, the payment `data` shapes stored by each provider (no secrets), the finding codes
- the ADR-0029 P1 section

**Tests:** config parser closed-by-default matrix; contract fixtures; the seven facts as executed tests.

### P2: `vynvori-stripe` provider (security-critical)

**Files:**
- `apps/medusa/src/modules/vynvori-stripe/**`: extends the stock provider
- `medusa-config.ts`: registration only when `M4_COMMERCE_SANDBOX_ENABLED` and the P1 config are complete
- the region's provider list in the M4 S5 seed

**Behaviour:** ADR-0029 D2.
- Discard browser money and routing fields.
- Set server metadata (`service`, `brand`, `cart_id`, `payment_collection_id`, `session_id`) and `statement_descriptor_suffix` from config.
- Capture automatically.
- Pass the session idempotency key through.
- Return `not_supported` for foreign `metadata.service` webhooks.

**Tests**, with an injected fake Stripe client and no network:
- a browser-supplied `capture_method`, `metadata` or `statement_descriptor*` never reaches Stripe
- suffix per brand; an unknown brand or unset suffix refuses
- two brands on one Medusa produce distinct metadata and suffix
- a webhook from another service tag (for example `relics` or `lucky-little-devil`) is ignored
- a forged webhook signature is rejected by the base class
- the same completion twice makes one PaymentIntent request with the same idempotency key
- refund and partial refund pass Medusa's idempotency key
- no secret appears in logs, errors or session `data` (static and runtime checks)

### P3: Relics merchant client (security-critical)

**Files:**
- `apps/medusa/src/modules/ctokens/relics-client.ts`
- strict Zod response schemas in `apps/medusa/src/modules/ctokens/relics-schemas.ts`
- a fake relics server for tests under `apps/medusa/tests/ctokens/`

**Operations:**
- read the ctokens rate (the currencies list documented in `RELIC_PAYMENT_AUTHORIZATIONS.md`)
- read an account's available balance with client credentials
- authorize, capture, reversal and refund

**Rules:**
- One call per invocation, with a timeout from config. **No retry.**
- Every response is parsed strictly. Unknown shapes are `unknown_outcome`.
- Errors are classified into `refused` (4xx with a known meaning), `unknown_outcome` (timeout, 5xx, malformed) and `config_closed`.
- Classification uses status codes and structured fields where relics gives them. Where relics only gives message text, the match is pinned by a test with the exact text and listed in the ADR section, so a relics change is noticed.
- The client secret is sent only in the body, as relics requires, and is never logged.
- The relics admin key name must not appear anywhere (static test).

### P4: `ctokens` payment provider (security-critical)

**Files:**
- `apps/medusa/src/modules/ctokens/**` (the provider)
- `medusa-config.ts` (registration, same gate as P2, plus the P1 config)
- the USD region's provider list in the M4 S5 seed

**Behaviour:** ADR-0029 D3, D4, D6, D9.
- `initiatePayment` makes no money call. It snapshots account, amount, rate and brand, and checks the USD region, the Portal issuer, the 24-hex subject and both caps.
- `authorizePayment` re-checks the rate, authorizes with `vyn:<session_id>:<amount_ctokens>`, verifies the returned amount and account, captures immediately, and returns `captured`.
- On "insufficient", it reverses and refuses.
- `cancelPayment` refunds with `vyn:cancel:<session_id>`.
- `refundPayment` uses `vyn:refund:<idempotency key>`.
- Unknown outcomes return `pending` or `error` with no retry.
- The daily cap is computed from Medusa's own captured ctokens payments for that customer, so there is no Neon state. Its window is defined in P1 configuration (the founder gives the zone or uses UTC).

**Tests** against the fake relics:
- a non-USD region, a non-Portal issuer, a malformed subject, a per-order cap and a daily cap each refuse
- a rate change between initiate and authorize refuses
- replay with the same reference returns the same hold, and a hold whose amount or account differs is refused and raises a finding
- "insufficient" at capture reverses and refuses
- a timeout at authorize or capture leaves the session non-authorized, with no second call
- Medusa write failure after capture triggers exactly one refund
- partial refunds add up, and over-refund is refused by Medusa
- relics refusing a refund after payout raises a finding with no retry
- 50 concurrent completions of one cart produce one capture

### P5: Tender choice at checkout (BFF security-critical)

**Files:**
- M4 S7 BFF routes (edit): the tender in the checkout request, validated against the closed set and the gates; the ctokens balance read through the Medusa server, never the browser
- M4 S6 allowlist (edit) for the payment-session routes P1 identified
- M4 S11 checkout UI (edit), with these states:
  - card form (Stripe Elements with the test-mode publishable key)
  - ctokens: explicit "Pay N ctokens" confirmation showing the balance before and after; the button is disabled when the gate is closed, the region is not USD or caps are unset
  - insufficient balance
  - payment unknown: "we are checking your payment", never "failed, try again"
  - paid, with a QA-hold disclosure
- `scripts/browser-commerce.mjs`

**Tests:**
- a second user can't read or pay the first user's cart (uniform `NOT_FOUND`)
- a tender outside the set and a closed gate refuse
- the UI never shows an invented number, and unset values stay slots
- the browser runs flags-OFF and synthetic states, with Firefox and WebKit counted from CI only
- CSP is checked with the P0 lane change

### P6: Reconciliation pass and operator refund (security-critical)

**Files:** M4 S9 `commerce-reconcile` (edit: a payments pass), `scripts/payments-reconcile.mjs` and `scripts/payments-refund.mjs` (operator commands through Medusa's Admin API with native user auth, since there is no admin UI), with tests.

**The reconciliation pass** (ADR-0029 D10):
- Stripe PaymentIntents listed by `metadata.service` and matched to sessions and payments.
- Relics authorize replayed by reference for ctokens sessions in unknown state.
- Orphan active holds are **reversed**, never captured.
- Findings cover: mismatches, refused refunds, a captured Stripe intent with no Medusa payment, and a Medusa payment with no Stripe intent.
- Dispute events (`charge.dispute.*`) set M4's `disputeStatus`. An absent source reads `unknown`.

**The refund command** takes an order, an amount and a reason. It refunds through Medusa's workflow to the same tender, with an operator idempotency key. This closes the "refund issuing has no owner" gap for payments (G-01 in [Plans-Reconciliation-2026-12.md](Plans-Reconciliation-2026-12.md)).

**Tests:**
- every finding class
- the reconciler run twice changes nothing more
- induced Stripe and relics unknowns converge without a second capture
- the refund command refuses another tender and over-refunds

### P7: Buy ctokens, headless (security-critical, blocked on TP-2)

**Files:**
- `apps/web/src/app/api/v1/ctokens/checkout/route.ts`: CSRF, exact origin, `Idempotency-Key`, rate limit from config (unset closes), the session owner from M1b, and gate `payments.ctokens_purchase`
- the Medusa-side or server-only relics call using TP-2's purchase-only right with the verified account id and a whole-number amount
- `apps/web/src/components/ctokens/**`: Stripe Embedded Checkout mounted with relics' publishable key and the returned `client_secret`, then a balance refresh read from relics

**VYNVORI never credits ctokens.**

**Tests:**
- the gate is closed by default
- a foreign or unauthenticated user refuses
- the amount must be a positive integer within configured bounds
- no relics credential reaches the browser
- a static test that no code path can call a relics credit endpoint

If TP-2's shape differs from this description, the step stops and asks.

### P8: Acceptance, evidence, checklists, TCM patch briefs

**Files:**
- `apps/medusa/tests/payments-acceptance*`: the end-to-end suite on Medusa plus Postgres, with fake Stripe and fake relics
  - card and ctokens orders on two brands
  - replay, unknown, refund and partial refund
  - one M4 intake per capture under replay
- `docs/implementation/Payments-Evidence.md`: what ran, what did not, with CI job and line cites
- `docs/implementation/Payments-Sandbox-Checklists.md`: founder steps for each item below, with expected results and rollback
  - Stripe test-mode key and webhook endpoint creation
  - checking `calculated_statement_descriptor` for each brand's suffix against the real account prefix
  - a test-card order per brand
  - a refund
  - a foreign-service event being ignored
  - the TCM development relics client (TP-5) and a ctokens sandbox order
- `docs/implementation/TCM-Patch-Briefs.md`: one brief per TP-1 to TP-8, written as the input for that patch's own council, grilling and plan

Proposed ACC effects only. The protected matrix is not edited.

## 5. What the founder or TCM provides (no thread does these)

| # | Item | Needed for |
|---|---|---|
| F1 | Statement suffix text per brand, the service tag value, D4 cap values and the cap window's time zone | P2 and P4 sandbox runs |
| F2 | Stripe **test-mode** restricted key (D12 scope) and one webhook endpoint for the sandbox Medusa, stored as per-deployment secrets | P8 card checklist |
| F3 | TP-5 in the TCM **development** relics | P8 ctokens checklist |
| F4 | TP-1, TP-3, TP-4, TP-6 done and evidenced | `payments.ctokens_live` |
| F5 | TP-2 done | P7 click-through, `payments.ctokens_purchase` |
| F6 | The doc 17 merchant eligibility record, tax setup and live keys | `payments.live` (far later) |

## 6. Evidence each PR attaches

The PR body sections are:
- the ADR-0029 section link
- "migration: none"
- contract changes
- security review notes for security-critical steps
- "flags unchanged"
- the five command summaries
- an evidence table with columns *check, where it ran (local or CI job), result, NOT RUN reason*

Card and ctokens behaviour against real Stripe or relics is **NOT RUN** in CI by design. It is proven only by the P8 founder checklists.

## 7. Risks

| Risk | Mitigation |
|---|---|
| Relics merchant secret can debit any account (TP-1 open) | Live ctokens gated on TP-1. Secret only on the Medusa server. Caps. Relics `maxTransferAmount` |
| Card-fraud cash-out through ctokens merch | TP-4 waiting period and signal; caps; QA hold before print |
| Relics changes error text | Pinned tests (P3). Unknown text is an unknown outcome, never a success |
| Merch disputes raise the shared account's dispute ratio | Per-brand suffix (D2), dispute events feed `disputeStatus` (P6) |
| A Stripe event from another TCM service processed by us, or ours by them | Service-tag filter (D2). Ask other services to filter too (prior art does) |
| Medusa 2.23 behaviour differs from the ADR | P1 executes it first and stops on contradiction |
| The account prefix plus suffix exceed 22 characters | Stripe truncates the suffix; P8 checks `calculated_statement_descriptor` |

## 8. Handoffs

- **M7:** a separate plan step moves the AI Studio onto ctokens (ADR-0029 D7, Q12). It needs a ledger journal number from Root and the TP-1 consent model. Promo credits stay in the ledger (Q15). `credits.purchasing` stays false (Q14).
- **M5:** re-fetches payment and refund state through `MedusaCommercePort` at release time for both tenders. `disputeStatus` comes from P6.
- **TCM:** TP-1 to TP-8 (ADR-0029), each through council, grilling and plan, owned in the TCM repositories.
