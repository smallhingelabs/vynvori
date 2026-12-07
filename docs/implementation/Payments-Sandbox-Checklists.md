# Payments (ADR-0029): founder sandbox checklists (step P8)

**Prepared 2026-12-06. Nothing in this document has been executed.** It is the founder-only part of [Payments-Plan.md](Payments-Plan.md) section 5. A thread never runs these items, because each one needs the Stripe account, a secret, the TCM relics or a real browser with a real person. What CI has proven is in [Payments-Evidence.md](Payments-Evidence.md).

Conventions (as in [M4-Sandbox-Checklists.md](M4-Sandbox-Checklists.md)):
- `NOT_RUN` means no execution evidence exists. Nothing in this file is evidence.
- An evidence artifact (for example `s2-webhook.txt`) is a file the founder keeps **outside the repository**, unless it is redacted and a coordinator PR adds it.
- **Never commit** a key, a webhook secret, a client secret, a card number, a customer record or a session value.
- **Test mode only.** The configuration parser refuses a live Stripe key (`sk_live_`, `rk_live_`), and the card form refuses any publishable key that is not `pk_test_`. Nothing here opens a flag: `payments.live`, `commerce.checkout_live`, `payments.ctokens_live` and `payments.ctokens_purchase` stay false.

## 0. Prerequisites (from M4)

These come first, from [M4-Sandbox-Checklists.md](M4-Sandbox-Checklists.md):
- P1: the sandbox Medusa host.
- P2: databases and journals.
- P4: the `M4_*` values, including `M4_MEDUSA_COMMERCE_SANDBOX` exactly `true` on the sandbox Medusa only.
- P5: the staging identity.
- P6: the staging web deployment.
- P8: `commerce.sandbox` open for one brand on staging, by the founder's own message.

Until they are done, the payment routes stay closed whatever is set below.

## 1. Values (founder item F1); names only in the repository

| # | Action (founder) | Names (`.env.example` lines 156 to 174) | Expected result | Evidence artifact |
|---|---|---|---|---|
| V1 | Choose the service tag. It is a short value unique to this deployment on the shared 4traders account, and other TCM services must not use it | `PAYMENTS_SERVICE_TAG` | card configuration parses. A wrong pattern is a startup error | `v1-names-set.txt` (names only) |
| V2 | Choose the statement suffix for each brand, within Stripe's character rules | `PAYMENTS_STRIPE_SUFFIX_<BRAND>` (for example `_VYNVORI`, `_MEMESKINS`) | each brand's card session carries its own suffix. An unset suffix refuses card for that brand | same file |
| V3 | Set the two ctokens caps and say which time zone the daily window uses. The code counts the UTC day today, so a different zone is a change request | `PAYMENTS_CTOKENS_MAX_PER_ORDER`, `PAYMENTS_CTOKENS_MAX_PER_CUSTOMER_PER_DAY` | the ctokens tender opens. Unset keeps it closed | same file |
| V4 | Set how fresh a dispute check must be before a card payment reads `disputeStatus: none` | `PAYMENTS_DISPUTE_FRESH_SECONDS` | M4's service read can say `none`. Unset means never `none` | same file |
| V5 | Set the operator account for the reconcile and refund commands (a Medusa admin user, created in Medusa admin) | `PAYMENTS_OPERATOR_EMAIL` | `scripts/payments-reconcile.mjs` signs in. The password is typed at a prompt and is never stored | same file |

## 2. Stripe test mode (founder item F2)

| # | Action (founder) | Expected result | Evidence artifact | Rollback |
|---|---|---|---|---|
| S1 | In the 4traders Stripe account, **test mode**: create a restricted key with ADR-0029 D12's proposed scope (PaymentIntents write, Refunds write, Charges and Events read) plus Disputes read, which the P6 pass lists. Store it as `PAYMENTS_STRIPE_SECRET_KEY` on the sandbox Medusa only | The sandbox regions list `pp_vynvori-stripe_card`. A live key is refused by the configuration parser | `s1-key-scope.png` (the permission list, no key) | delete the key in Stripe |
| S2 | Create one webhook endpoint for `https://<sandbox medusa>/hooks/payment/vynvori-stripe_card` with the `payment_intent.*` events that Medusa's Stripe provider handles. Disputes are pulled by the reconcile pass, not pushed. Store its signing secret as `PAYMENTS_STRIPE_WEBHOOK_SECRET` | Stripe's "send test webhook" gets 200 | `s2-webhook.txt` (endpoint id, event list) | delete the endpoint |
| S3 | For each brand, take one test PaymentIntent from C1 and read `calculated_statement_descriptor` in the Stripe dashboard | The prefix plus the brand suffix fits in 22 characters and is not truncated. If it is truncated, shorten the suffix (V2) and repeat | `s3-descriptors.txt` | n/a |
| S4 | Set `NEXT_PUBLIC_PAYMENTS_STRIPE_PUBLISHABLE_KEY` to the **test** publishable key (`pk_test_…`) on the staging web deployment | The card form opens on `/checkout`. With any other key it stays closed ("Card payment is not connected yet") | `s4-card-form.png` | unset the value |

## 3. Card click-through (after sections 0 to 2)

| # | Action | Expected result | Evidence artifact |
|---|---|---|---|
| C1 | On brand A, pay a sandbox cart with Stripe's success test card | "Paid" with an order reference. Medusa shows one Payment and one Capture. The intent carries `metadata.service` = the tag and the brand's suffix | `c1-order.txt` (order id, intent id) |
| C2 | Same on brand B | As C1, with brand B's suffix and sales channel | `c2-order.txt` |
| C3 | Pay with a 3DS test card, once completing and once failing the challenge | Complete gives "Paid". Fail gives "The card was not charged", and the same form can be tried again. No second intent is charged | `c3-3ds.txt` |
| C4 | Run `node scripts/payments-refund.mjs` for a partial refund of C1, then repeat the same command with the same key | The first run answers `REFUNDED`, the repeat `REPLAYED`. Stripe shows one refund | `c4-refund.txt` (codes only) |
| C5 | Run `node scripts/payments-reconcile.mjs` with `--mode report`, then `--mode apply`, with the other arguments its usage line lists | No findings. A second `apply` writes nothing | `c5-reconcile.txt` |
| C6 | From another TCM service, or with a test PaymentIntent whose `metadata.service` differs, send an event to the endpoint | Medusa logs `not_supported` and changes nothing | `c6-foreign.txt` |
| C7 | Reload the page while the payment shows "We are checking your payment" (P5b-3, after #190) | The page reads the order and shows "Paid", or stays on checking with "Check again". It never offers a new payment | `c7-checking.png` |

## 4. ctokens on the TCM development relics (founder item F3, TP-5)

| # | Action (owner) | Expected result | Evidence artifact | Rollback |
|---|---|---|---|---|
| K1 | TCM owner: provision the VYNVORI merchant client in **development** relics per TP-5 ([TCM-Patch-Briefs.md](TCM-Patch-Briefs.md)). Store the client id and secret on the sandbox Medusa only | `pp_ctokens_ctokens` registers on USD regions | `k1-client.txt` (client id only) | revoke the client |
| K2 | Set `PAYMENTS_RELICS_BASE_URL` (the development relics) and, if wanted, `PAYMENTS_RELICS_TIMEOUT_MS` (1,000 to 60,000; 15,000 when unset) | The balance shows on `/checkout` for a signed-in test account | `k2-balance.png` | unset |
| K3 | Pay a USD sandbox cart with ctokens from a test account with enough balance | "Paid". Relics shows one capture for the order's ctokens and the balance falls by that amount once | `k3-order.txt` |
| K4 | Pay a second cart that would pass the daily cap | Refused before any hold ("over the ctokens spending limit"). The balance is unchanged | `k4-cap.txt` |
| K5 | Run the reconcile pass (`--mode report`, then `--mode apply`) | No findings | `k5-reconcile.txt` |

## 5. Blocked

| Item | Blocked on | Owner |
|---|---|---|
| Buying ctokens on a storefront (P7) | TP-2 | TCM |
| Live ctokens (`payments.ctokens_live`) | TP-1, TP-3, TP-4, TP-6, plus V3 | TCM and founder |
| Live card (`payments.live`) | F6: merchant eligibility record, tax setup, live keys | founder |

When sections 2 and 3 pass, the founder may ask the coordinator to propose the ACC effects listed in [Payments-Evidence.md](Payments-Evidence.md) section 5 with this evidence.
