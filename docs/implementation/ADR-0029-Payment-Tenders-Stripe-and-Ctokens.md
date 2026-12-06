# ADR-0029: Payment tenders: Stripe on the shared 4traders account, and ctokens through service.relics

Status: **accepted by the founder's decisions of 2026-12-05 and proposed in the docs-only plan PR. Nothing is implemented.** The steps are in [Payments-Plan.md](Payments-Plan.md). Every flag stays off. No step in this ADR turns on any flag, touches the Stripe account, or authorises a cloud, Vercel, Neon or deployment action. **A plan is not permission to implement**: each step starts only on the founder's explicit go.

ADR-0029 was allocated by the coordinator (Root) on 2026-12-05. **No migration journal number and no advisory-lock key is allocated**, because this ADR keeps all payment state in Medusa (D10). If a later step needs Neon state, it asks Root first.

## Context

The founder wants two ways to pay on VYNVORI and on every satellite storefront (memeskins and later ones):

1. **Card, through Stripe.** Use the Stripe account that TCM (registered as 4traders Pty Ltd, Australia) already runs, which many other TCM services share. Threads never touch its settings or keys, and no key ever enters the repository.
2. **ctokens**, the TCM platform currency kept in `service.relics`. Customers sign in through the TCM Portal (ADR-0012), so their ctokens balance belongs to the same TCM account.

On 2026-12-05 the founder added two more facts. ctokens will also pay for AI Studio artwork generation, and customers must be able to buy ctokens on the satellite storefronts.

### Facts this ADR relies on

These come from read-only audits of the TCM repositories on 2026-12-05. VYNVORI threads do not modify them. The source paths are given so a later step can re-check them.

**service.relics** (`D:\dev\raum\tcm\service.relics`, HEAD `dce63b9`, 2026-11-16):
- `ctokens` is one currency key (`src/util/relicTypes.js:6`, preset at `:155-185`) in a generic MongoDB ledger. The balance is stored, not derived (`UserRelic.relicAmount`, a double rounded to 2 decimals for ctokens). **100 ctokens = 1 USD** (`payoutRatioRelics: 100`, `payoutCurrency: 'USD'`), so **1 ctoken is 1 US cent**.
- There is a merchant payment-authorization API, documented in `RELIC_PAYMENT_AUTHORIZATIONS.md`:
  - authorize: `POST /api/relics/payment-authorizations`
  - capture: `POST .../{authorizationId}/capture`
  - reversal: `POST .../{authorizationId}/reversal`
  - refund: `POST .../{authorizationId}/refund`

  It authenticates a developer client id and secret (checked against the Portal) and needs a `RelicDeveloperClient` row with `enabled`, `allowedRelicTypes`, `maxTransferAmount` and `treasuryUserId`. Amounts must be positive integers. `authorizationId` is derived from `clientId:merchantReference`, so **`merchantReference` is the idempotency key, but a replay returns the existing hold without comparing amount or account.** Capture is transactional and idempotent: it has a fingerprinted `FinancialOperation` and a guarded `$gte` debit, and it moves the ctokens to the merchant treasury. It then snapshots a settlement lot and calls an FX quote if the merchant's payout currency is not USD. Refund works only after capture, and is refused once the settlement lot has been paid out. There is **no read endpoint and no event** for authorizations.
- Relics' own `docs/security-audit.md` (L9-14) lists two Critical findings. **Merchant payment authorization has no user-bound consent**: the client secret alone can hold or capture any account. **Holds are soft**: concurrent holds can overbook, and other debit paths ignore holds. Card refunds and chargebacks of ctoken purchases never take ctokens back.
- `POST /api/checkout` creates an **embedded Stripe Checkout** for any whole number of ctokens and returns `client_secret`. Relics' own webhook then credits the buyer. It accepts only a user JWT signed with relics' `TOKEN_SECRET` (`src/util/auth.js`).

**TCM identity** (`service.oauthprovider`, `Portal.Service`):
- The OAuth `sub` is the Portal user `_id` (24 hex). It is global, not pairwise, in the legacy provider (`src/legacy/service/oauthService.js:599`) and in Portal strict mode (`src/service/oauthStrictAuthority.js:64`). **It is the same id relics uses as `userId` / `accountId`**, so no mapping table and no email are needed. This is code evidence for ADR-0012 gate G1, which still needs TCM's written confirmation.
- VYNVORI signs in through Portal strict mode, which signs with `PORTAL_STRICT_OAUTH_SIGNING_KEY`, not relics' `TOKEN_SECRET`. Relics therefore rejects VYNVORI's access tokens. That is correct, because relics checks neither scope nor audience on user tokens.
- No OAuth scope grants spending. The `relics` scope is a stub.

**Medusa 2.23** (already on the lock tree: `@medusajs/payment-stripe` 2.23.1 and `stripe` 23.2.0, as transitive dependencies):
- One payment collection cannot hold two live providers. `createPaymentSessionsWorkflow` deletes the existing sessions, and the source comment says "we don't support split payments".
- If a provider's `authorizePayment` returns `captured`, Medusa records the payment as authorized and captured in one step (`authorizePaymentSession_`). Medusa passes the session id as `idempotency_key`, and if its own write fails after the provider succeeded it calls `cancelPayment`.
- Refunds are per Payment, partial refunds are allowed, and `refundPaymentWorkflow` takes an idempotency key.
- The stock Stripe provider maps `metadata` but **not** `statement_descriptor_suffix`. Session `data` comes from the storefront call and must be overridden on the server. Providers are enabled per region, not per sales channel.

**Stripe:**
- A card PaymentIntent cannot set `statement_descriptor`; doing so returns an error. Only `statement_descriptor_suffix` is allowed. The prefix is set per account. The full text is `PREFIX* SUFFIX`, 5 to 22 Latin characters.
- Metadata allows 50 keys. An account can have up to 16 webhook endpoints, each with its own secret.
- Manual card authorizations last about 7 days.

**Prior art** (`D:\dev\raum\tcm\medusa-lld`, Medusa 2.15.5):
- A sibling TCM shop shares the Stripe account. It tags every PaymentIntent `metadata.service` and ignores webhooks with another service's tag, which is proven in production.
- It models relics as a fixed-amount **promotion**, with a reservation made through the global relics admin key. The tender is invisible to Medusa's payment module, partial refunds never return tokens, the pending confirm and credit-back states are never retried, and customers are linked by email.
- VYNVORI reuses the service-tag pattern and rejects the rest.

## Council (2026-12-05)

A four-voice council (Architect, Skeptic, Pragmatist, Critic) answered "how should one shared Medusa take card and ctokens on several brand sites".

- **Consensus:** one tender per order. No mixed payments in v1, no promotion hack, and no second copy of the ctokens balance (for example, Medusa store-credit lines).
- **Strongest dissent (Skeptic):** do not build ctokens until TCM fixes relics. The Skeptic and the Critic both flagged that card-bought ctokens can be cashed out as physical merch, because chargebacks never take the ctokens back.
- **Resolution:** build both behind closed gates, and let only card go live first. ctokens go live after the TCM patches in section "TCM patches" land.

## Founder decisions (2026-12-05, project thread)

Round 1 was answered "Yes to all" at 08:31Z. Round 2 was answered at 08:50Z, "agreed to everything else", with Q13 sent back for investigation. Revised Q13 was answered "ok" at 09:05Z.

| # | Decision |
|---|---|
| Q1 | Each order is paid **all by card or all in ctokens**. Mixed payment needs a later ADR. |
| Q2 | Build the ctokens provider now, **sandbox only, gate closed**. Live ctokens waits for TCM patch TP-1 (user-bound consent), not for a founder risk acceptance. |
| Q3 | ctokens price = the Medusa order total in **USD cents** (items, shipping and tax). ctokens are offered only in a USD region. The relics rate is snapshotted and re-checked at payment, and a changed rate refuses. |
| Q4 | Refunds go back to **the same tender**, partial refunds allowed. A refund refused after TCM's settlement payout goes to a human queue. |
| Q5 | **Per-order and per-customer daily ctokens caps.** The founder sets the values later. Unset means ctokens are closed. TCM is asked for a chargeback signal. |
| Q6 | Card payments are **captured automatically** at order placement. A QA rejection is refunded. |
| Q7 | **Per-brand statement suffix** and server-set metadata (`service`, `brand`, `cart`, `session`). Webhooks tagged for other services are ignored. The founder gives the suffix text. |
| Q8 | **The founder (or the TCM owner) creates** one dedicated webhook endpoint and one restricted key on the 4traders account, test mode first. Threads never touch Stripe settings or keys. |
| Q9 | TCM provisions **one VYNVORI relics merchant client**: ctokens only, with a transfer cap, its own treasury user, and **payout currency USD** so capture never calls FX. Brands are told apart by reference. |
| Q10 | **Only customers signed in through the TCM Portal issuer** can pay with ctokens. The relics account is always their verified subject, never a browser value. |
| Q11 | This is a **payment track under M4** with this ADR. Adding the Stripe provider package goes through Root's dependency step. |
| Q12 | The **AI Studio charges ctokens directly against relics**: a fixed quoted price captured at job start and refunded on failure. The M7 ledger keeps the quote, reservation and charge record but no VYNVORI balance. |
| Q13 (revised) | **Buying ctokens is headless**: our page embeds relics' Stripe Checkout. It needs TCM patch TP-2, which gives our merchant client a purchase-only right to start a checkout for a verified account id. Buying stays closed until TP-2. Packs and membership discounts come later, through a scoped Portal API, never the relics admin key. |
| Q14 | The M7 plan to sell **credit top-ups through Medusa is dropped** in favour of Q13. `credits.purchasing` stays false until a later ADR retires it or gives it a new purpose. |
| Q15 | **Free promo credits stay VYNVORI-only entitlements**: not ctokens, not money. The Studio spends promo first, then ctokens. |
| Q16 | TCM is asked for a **waiting period before card-bought ctokens can buy physical merch**. They can still be spent on AI straight away. Until it exists, the Q5 caps apply. |
| Q17 | This ADR **records the divergences** from docs 06, 09 and 17. The canonical chapters stay untouched until the founder edits them. |
| Q18 | This ADR sets the direction for merch and Studio. **The plan covers merch payments and buying ctokens.** Moving the Studio onto ctokens is its own M7 plan step later. |
| 09:05Z | The relics patches go into the plan as their own items. **Each one later goes through the same council, grilling and planning flow.** |

## Decisions

**D1 Two tenders, one per order.** A cart is paid by exactly one provider: `vynvori-stripe` (card) or `ctokens`. The ctokens session can only be created when the cart's region currency is USD, the customer is a TCM Portal identity, and the ctokens gate (D11) is open. Switching tender replaces the session, which is Medusa's own behaviour. Mixed tender, store-credit lines, promotions used as a tender and Medusa gift cards are all out of scope.

**D2 Card: a thin Stripe provider for the shared account.** `apps/medusa/src/modules/vynvori-stripe` extends the stock `@medusajs/payment-stripe` 2.23.1 provider. It does not fork it.
- `initiatePayment` **discards every browser-supplied field** that can change money or routing: `capture_method`, `metadata`, `payment_method_options`, `statement_descriptor*`, `confirm`, `off_session`, `return_url`, `payment_method_configuration`. It then sets them from typed server configuration:
  - `metadata.service`: the VYNVORI service tag, from config
  - `metadata.brand`: the storefront id
  - `metadata.cart_id`, `metadata.payment_collection_id`, `metadata.session_id`
  - `statement_descriptor_suffix`: the brand's suffix from config
- The brand comes from the cart's sales channel, resolved on the server (S1 of M4 verifies how; see P1). It is never taken from the request body.
- An unset service tag, an unknown brand or an unset suffix **refuses to initiate**.
- Capture is automatic (`capture: true`, Q6).
- `getWebhookActionAndData` returns `not_supported` for any event whose `metadata.service` is not ours, so other TCM services' events on the same account are ignored. Events without `metadata.session_id` are already ignored by the base class.
- The Stripe secret, webhook secret and service tag are per-deployment secrets set by the founder. Their key names reach `.env.example` only through Root.

**D3 ctokens: a custom Medusa payment provider.** `apps/medusa/src/modules/ctokens` implements `AbstractPaymentProvider` over relics' merchant API with the VYNVORI developer client (Q9). Only the Medusa server holds that client secret. The relics admin key (`RELICS_API_SECRET_KEY`) is **never** used.
- `initiatePayment` makes **no money call**. It records in session data:
  - `account_id`: the verified Portal subject (24 hex) from the M1b commerce mapping (D9)
  - `amount_ctokens`: the session amount in USD minor units, which must be an integer
  - `rate`: the relics ctokens rate read from relics at that moment
  - `brand`
  
  It refuses if the region currency is not USD, the rate is not 100 ctokens per USD, the amount exceeds the per-order cap, or the customer's daily total would exceed the daily cap (D4).
- `authorizePayment` re-reads the rate, which must equal the snapshot. It then calls authorize and **immediately** capture, and returns `captured`. Medusa records the payment as authorized and captured, so a soft hold is never left open.
  - `merchantReference` is `vyn:<session_id>:<amount_ctokens>`. The session changes when the cart amount changes, and the amount is in the reference, so a stale hold can never be replayed at a new amount.
  - The provider **verifies the returned `amount` and `accountId`** against the session before capturing, to close the replay gap. A mismatch is a hard refusal and raises a finding.
  - Capture failing with "insufficient" reverses the hold and returns `error`.
- `cancelPayment` (Medusa's compensation when its own write fails after the provider succeeded) refunds the captured ctokens with a deterministic `refundReference` (`vyn:cancel:<session_id>`).
- `refundPayment` refunds integer ctokens with `refundReference` = `vyn:refund:<Medusa refund idempotency key>`. Relics refusing because the lot has been paid out is not retried. It becomes a reconciliation finding for a human (Q4).
- A timeout or a 5xx from relics is an **unknown outcome**. The provider returns `pending` or `error` and never loops. Only the reconciler (D10) resolves it.
- `getWebhookActionAndData` is not used, because relics emits no events.

**D4 Caps and fraud.** Two typed configuration values, `PAYMENTS_CTOKENS_MAX_PER_ORDER` and `PAYMENTS_CTOKENS_MAX_PER_CUSTOMER_PER_DAY` (names proposed, allocated by Root). **Unset means the ctokens tender is closed.** The relics client's `maxTransferAmount` is TCM's backstop. Card-bought-ctokens waiting period: TCM patch TP-4. No value is invented here.

**D5 Refunds.** Same tender only (Q4), through Medusa's refund workflow, so both tenders produce real Medusa `Refund` rows. A card refund is Stripe's own idempotent refund. A ctokens refund is D3. There is no cash refund of a ctokens order and no ctokens refund of a card order. A refund before print release follows M4 D10, and after release it follows doc 10 (hold and escalate).

**D6 Pricing and FX.** The catalogue is in USD. 1 ctoken = 1 US cent is relics' current definition, not a VYNVORI constant: it is read from relics, snapshotted per session and re-checked (Q3). VYNVORI does no FX. Relics' settlement FX is avoided by the USD payout currency (Q9). Non-USD regions offer card only.

**D7 ctokens are not VYNVORI credits.**
- No ctokens balance is ever copied into Neon.
- Medusa merch payments never touch the M7 ledger, as M4 D13 already requires.
- The AI Studio will charge ctokens directly against relics (Q12). The M7 ledger keeps quotes, reservations and charge evidence, with the relics capture as the verified external evidence that the ADR-0021 hard gate asks for. That change is a separate M7 plan step, which needs its own ledger journal number from Root.
- VYNVORI promo credits stay ledger entitlements (Q15).
- Medusa credit top-ups are dropped (Q14), so `credits.purchasing` stays false.

**D8 Buying ctokens (headless).** After TP-2, the web app's server asks relics to create an embedded Checkout for the signed-in customer's verified account id and a whole number of ctokens, using the merchant client's purchase-only right. The page mounts Stripe Embedded Checkout with relics' publishable key and the returned `client_secret`. Relics' webhook credits the account, and the page then shows the balance read from relics.
- **VYNVORI never credits ctokens** and holds no credential that can.
- Mounting Stripe's script and frame needs a CSP change, which is a `security/**` lane edit through Root.
- Packs, trials and membership discounts are out of scope until TCM offers a scoped API (TP-8).

**D9 Identity.** The ctokens `accountId` is the `subject` of the customer's verified `(issuer, subject)` pair, only when `issuer` is the TCM Portal issuer configured by ADR-0012, and only when the subject is 24 hex. Any other issuer, or a malformed subject, refuses ctokens. The account is taken from the server-side commerce mapping, never from the request. No email is used anywhere.

**D10 Reconciliation, with no Neon state.** Medusa's Payment, Capture and Refund rows are the record for both tenders. The provider keeps its relics `authorizationId`, `merchantReference` and capture or refund results in the payment `data`. The M4 S9 pull reconciler gains a payments pass, run by an operator or a scheduler (M4 Q4):
- It lists recent Stripe PaymentIntents by `metadata.service` and matches them to Medusa sessions and payments.
- It replays the relics authorize call by `merchantReference`, which is idempotent and returns the current state, for every ctokens session in an unknown state.
- An orphan active hold is **reversed**, never captured.
- Every mismatch, refused refund or unknown outcome becomes a finding for a human.

It never retries a capture or refund in a loop. Nothing here needs a journal or a lock.

**D11 Gates.**
- **Sandbox:** card in Stripe **test mode** and ctokens against a TCM development relics, both only under `M4_COMMERCE_SANDBOX_ENABLED` (M4 D14).
- **Live card:** `payments.live` and `commerce.checkout_live`, both false.
- **Live ctokens:** a new registry flag, proposed as `payments.ctokens_live` (financial, owner M4, `brands: []`), added under ADR-0028's rules and false. Its activation requires TP-1, TP-3 and TP-4 to be done, plus D4 values set.
- **Buying ctokens:** proposed `payments.ctokens_purchase`, false, requiring TP-2.

No step adds an activation row.

**D12 Stripe account operations are the founder's.** The webhook endpoint, the restricted key and their secrets are created and stored by the founder or the TCM owner. Threads never do this (Q8).
- **The restricted key's scope (proposed):** PaymentIntents write, Refunds write, and Charges and Events read.
- **Subscribed events:** the `payment_intent.*` events that the stock provider handles, and `charge.dispute.*` for the M4 `disputeStatus` port (G-02).

## Divergences from canonical chapters (not edited)

| Chapter | Says | This ADR |
|---|---|---|
| 09 (line 25) | "No provider selected until legal merchant and payment eligibility approved"; "Avoid direct custom wallet payments bypassing Medusa" | The founder selected Stripe on the 4traders account (Q8, Q11). Live stays closed behind the doc 17 merchant artifact. The ctokens wallet goes **through** Medusa as a payment provider (D3), so it does not bypass Medusa. |
| 09 (line 48) | Multiple businesses on a shared Medusa is a non-goal | Already superseded by the satellite decision of 2026-12-03 (registry). Brands are separated by sales channel, metadata and suffix (D2). |
| 06 | Credits are whole units with no currency, top-ups come through Medusa capture, and shirts get a partial discount from spent design credits | The AI Studio will spend ctokens through relics (Q12, D7). Medusa top-ups are dropped (Q14). The design-credit merch discount is unchanged and still unbuilt. |
| 17 (line 15) | Merchant gate: legal entity, processor, bank and FX, tax | The processor and entity are named by the founder. Bank, tax and the eligibility record stay open. Sandbox only. |
| 01 (line 57) | The payment and refund provider needs an ADR | This is that ADR. |

## TCM patches (requests to TCM, each its own council, grilling and plan)

VYNVORI cannot change TCM services. Each patch below is a request. Per the founder (09:05Z), each one later goes through the same flow: council, then grilling, then a plan, then implementation in the TCM repository by its owner.

| # | Patch | Service | Why VYNVORI needs it | Blocks |
|---|---|---|---|---|
| **TP-1** | **User-bound consent for merchant payment authorizations.** Today a merchant secret alone can hold or capture any account (relics `docs/security-audit.md` Critical). Example shape: a one-time, user-approved payment grant bound to client, account and amount, verified at authorize. | relics (+ Portal for the approval screen or token) | ctokens spend must be provably the customer's | live ctokens (D11) |
| **TP-2** | **Purchase-only merchant checkout.** Let a merchant client create the existing embedded Checkout for a given verified `accountId`, with a right that can start a purchase but never debit. Optionally carry brand metadata and a statement suffix on relics' PaymentIntent. | relics | headless buying on storefronts, since VYNVORI's Portal strict tokens are not relics tokens | buying ctokens (D8) |
| TP-3 | Authorize replay must compare `amount` and `accountId` and refuse a mismatch. Add a read endpoint for an authorization by id. | relics | defence in depth for D3, and a cleaner D10 than replaying authorize | live ctokens |
| TP-4 | Chargeback and refund signal for card-bought ctokens, plus a waiting period before card-bought ctokens can pay for physical merch. AI spending is not delayed. | relics | card-fraud cash-out through merch (council) | live ctokens |
| TP-5 | Provision the VYNVORI merchant client in each relics environment: `allowedRelicTypes: ['ctokens']`, a `maxTransferAmount`, a treasury user, **payout currency USD**, and the `ctokens` definition row in development. | relics (configuration, owner action) | D3, D6 | sandbox ctokens |
| TP-6 | Confirm in writing that `sub` is global and stable across OAuth clients (ADR-0012 G1). The code says it is. | Portal | D9 | live ctokens |
| TP-7 | **Hygiene seen during the audit** (not read further): relics tracks `.env.production` with secrets; check that `SKIP_WEBHOOK_VERIFICATION` is off and rotate those secrets. `delegated-transfer` can overdraft (non-atomic check and `$inc`). Holds are soft for all other debit paths. | relics | the estate's safety; VYNVORI does not depend on them | nothing in VYNVORI |
| TP-8 | A scoped Portal API for ctoken packs, trials and the membership discount, instead of the global relics key that `/mana/ctoken-packs/*` uses today | Portal | packs on storefronts (later) | packs only |

## Consequences

- Both tenders produce real Medusa payments and refunds, so M4's events, intake (D9 and D10) and M5's re-fetch at release work the same for card and ctokens.
- Card can reach sandbox evidence with no TCM change. ctokens sandbox needs only TP-5. Live ctokens needs TP-1, TP-3, TP-4 and TP-6.
- **Accepted limits:**
  - There are no mixed payments.
  - ctokens work only in USD regions.
  - A ctokens refund after TCM's payout needs a human.
  - The statement prefix is TCM's account-wide prefix, and only the suffix is per brand.

## Rollback

Every step is additive and behind closed gates:
- Removing the two provider modules from `medusa-config` and reverting the step returns the system to M4's system-provider sandbox.
- No migration is added.
- Turning card off is `payments.live` false, which it already is. The same applies to ctokens with its own flag.
- If ctokens are ever shut after live use, Medusa keeps the Payment and Refund history. Relics keeps the ledger, and TCM owns that.

## Open items (founder)

1. The statement suffix text per brand (Q7), the VYNVORI service tag value, and the D4 cap values.
2. When to create the Stripe test-mode webhook endpoint and restricted key (Q8, D12).
3. Handing TP-1 to TP-8 to TCM, and the order in which to run their council, grilling and planning.

## P3: Relics merchant client (implemented)

**Order.** P3 ran before P1 by the founder's choice on 2026-12-05 ("M4 base plus P3 now"), relayed by the coordinator. P1 waits for M4 S1, S2, S5 and S6. To stay off the `packages/contracts` lane, the error classes live in `apps/medusa/src/modules/ctokens/relics-errors.ts`. P1 re-exports them from `packages/contracts/src/commerce-payments.ts`. No dependency, contract, `.env.example`, flag, migration or lock key changed.

**Files.**
- `apps/medusa/src/modules/ctokens/relics-client.ts`: `RelicsClient`
- `apps/medusa/src/modules/ctokens/relics-schemas.ts`: strict response schemas (`@medusajs/framework/zod`, already used by `apps/medusa/src/auth/provision-schema.ts`)
- `apps/medusa/src/modules/ctokens/relics-errors.ts`: error classes and the pinned texts
- `apps/medusa/tests/ctokens/fake-relics.ts` and `apps/medusa/tests/ctokens-relics-client.test.ts`: a synthetic fake relics and 17 tests

**Source read.** `service.relics` at `dce63b9` (2026-11-16), read-only on 2026-12-05:
- the four payment-authorization routes
- `src/server/lib/paymentAuthorizationResponses.js` and `paymentAuthorizationRefund.js`
- `src/app/api/relics/currencies/route.js`
- `src/app/api/discord/external-currency/balance/route.js`

**Operations.**

| Operation | Route | Credentials |
|---|---|---|
| ctokens rate | `GET /api/relics/currencies` | none (public) |
| balance | `GET /api/discord/external-currency/balance?userId=&relicType=ctokens` | HTTP Basic header |
| authorize | `POST /api/relics/payment-authorizations` | JSON body |
| capture | `POST .../{authorizationId}/capture` | JSON body |
| reversal | `POST .../{authorizationId}/reversal` | JSON body |
| refund | `POST .../{authorizationId}/refund` | JSON body |

`relicType` is always `ctokens`. The client has no other route: no credit, transfer, checkout or admin call. A static test pins this list, and another test checks that the relics admin key name appears in no source file.

**Facts found while building, for P4 and P5.**
1. **The balance read is not on the payment-authorization surface.** The only relics route that takes merchant client credentials for a balance is the external-currency balance route under `/api/discord/`. It takes the credentials as an HTTP Basic header, because a GET has no body. This is the one exception to "secret only in the body". The secret is never in a URL. That route returns the **stored** balance, not net of active holds, so it is a display value for P5 and never an authorization check. TP-3's read endpoint should give a better surface.
2. **Capture idempotency includes `settlementReference`.** Relics fingerprints `authorizationId`, the client, `settlementReference` and the treasury user. P4 must use a deterministic settlement reference per session, or a second capture call is refused as `capture_conflict`, not replayed.
3. **Authorize replay does not compare amount or account** (TP-3). The client returns `matchesRequest.amount` and `matchesRequest.accountId`, and P4 refuses when either is false.
4. **Relics gives no structured error codes on these routes.** Classification uses the HTTP status plus the pinned exact texts below. Where relics reports an error by a thrown message that does not reach a 4xx, the client sees a 500. An example is capture's `Reservation already processed with status …`. A 500 is an unknown outcome.

**Rules as built.**
- **Unset closes.** A missing base URL, client id, client secret or timeout means `config_closed`, with no call. (Amended in P1: an unset timeout is the 15 s default, and a timeout outside 1 to 60 s is `config_invalid`.)
- **Base URL.** It must be `https:`, or `http:` only for a loopback host. Userinfo, query and fragment are refused.
- **Input checks before any call** (`refused` / `invalid_request`, no call):
  - account ids must be 24 lowercase hex (D9)
  - amounts must be positive safe integers
  - references must be 1 to 200 printable ASCII characters, with no spaces
  - notes must be at most 500 characters, with no control characters
- **One call, no retry.** There is exactly one network call site. It sends one request with `redirect: "manual"` and `AbortSignal.timeout(timeoutMs)`. A redirect is never followed, so credentials never reach another host.
- **Unknown outcome.** A timeout, network failure, 3xx or 5xx is `unknown_outcome`. So is a 2xx that fails the strict schema, a 2xx for another authorization, client, reference or currency, a capture that is not `confirmed`, or a 4xx whose text is not pinned.
- **Errors carry no secrets.** An error carries only the operation, class, reason, HTTP status and whether a call was made. It never carries upstream text, bodies, balances or credentials. The secret is held in a private field and does not appear in `inspect` or `JSON.stringify` (tested).

**Pinned refusal texts** (49 rows, each pinned by a test; any other 4xx text is `unknown_outcome`). 401 on any route is `client_rejected` by status alone, because relics returns it only from the credential check before any write, and its text can be Portal's own.

| Operation | Status | Text | Reason |
|---|---|---|---|
| balance | 400 | `A canonical Portal user _id is required for cTokens`; `userId is required` | `invalid_request` |
| balance | 403 | `Developer client is disabled for relic integrations` | `client_not_configured` |
| balance | 403 | `Developer client is not allowed to use this relic branch` | `currency_not_allowed` |
| balance, authorize | 404 | `Relic branch not found` | `currency_not_found` |
| authorize | 400 | `accountId and merchantReference are required`; `amount must be a positive integer`; `notes cannot exceed 500 characters`; `expiresAt must be a valid date` | `invalid_request` |
| authorize | 400 | `Amount exceeds client authorization limit of <n>` | `client_limit_exceeded` |
| authorize | 400 | `Insufficient available relics. Available: <x>, Requested: <n>` | `insufficient_funds` |
| authorize, capture | 400 | `User not found` | `account_not_found` |
| authorize, capture, reversal | 403 | `Client is not configured for relic payment authorizations` | `client_not_configured` |
| authorize, capture, reversal | 403 | `This client is not allowed to authorize` / `capture` / `reverse that currency` | `currency_not_allowed` |
| authorize | 409 | `Authorization reference already exists for another client` | `reference_conflict` |
| capture, reversal | 400 | `authorizationId is required`; `notes cannot exceed 500 characters` | `invalid_request` |
| capture | 400 | `No treasury account configured for this client` | `client_not_configured` |
| capture | 400 | `Relic branch payout ratio is not configured correctly` | `currency_misconfigured` |
| capture | 400 | `Authorization cannot be captured from status <s>`; `Reservation not found or expired` | `authorization_not_capturable` |
| capture | 400 | `Insufficient relics to confirm reservation` | `insufficient_funds` |
| capture, reversal | 403 | `Authorization does not belong to this client` | `foreign_authorization` |
| capture, reversal | 404 | `Authorization not found` | `authorization_not_found` |
| capture | 409 | `Capture request conflicts with the confirmed authorization`; `Operation ID conflicts with a different request`; `Reservation was already confirmed` + one of `to a different settlement user`, `with a different settlement reference`, `by a different client`, `with a different capture request` | `capture_conflict` |
| reversal | 400 | `Authorization cannot be reversed from status <s>` | `authorization_not_reversible` |
| reversal | 404 | `Reservation not found or already processed` | `authorization_not_reversible` |
| refund | 400 | `A refundReference (up to 200 characters) and positive integer amount are required` | `invalid_request` |
| refund | 403 | `Client is not allowed to refund this authorization` | `refund_not_allowed` |
| refund | 404 | `Authorization not found for this client` | `authorization_not_found` |
| refund | 409 | `Only captured authorizations can be refunded` | `not_captured` |
| refund | 409 | `Captured settlement lot does not match the authorization` | `settlement_mismatch` |
| refund | 409 | `Refund exceeds the remaining captured amount` | `over_refund` |
| refund | 409 | `Captured value is already allocated or paid out; merchant settlement review is required` | `paid_out` (a human, Q4) |
| refund | 409 | `Merchant treasury is unavailable` | `treasury_unavailable` |
| refund | 409 | `Insufficient available merchant treasury balance` | `treasury_insufficient` |
| refund | 409 | `Operation ID conflicts with a different request` | `reference_conflict` |

**Not done here (later steps).**
- The provider: session snapshot, caps, rate re-check, `vyn:` references, cancel and refund mapping, and the 50-way concurrency test (P4).
- The typed environment parser (P1). Key names come from Root in P0. Until then nothing constructs a `RelicsClient` outside tests.
- Registration in `medusa-config.ts` (P4).

**Rollback.** Revert the step. Nothing imports the module outside its own tests.

## P1: Payment surface verified on Medusa 2.23.1; configuration and contracts (implemented)

**Order and grants.** P1 started after P0 ([#141](https://github.com/smallhingelabs/vynvori/pull/141)) and M4 S2 ([#140](https://github.com/smallhingelabs/vynvori/pull/140)) merged. It uses three things Root granted:
- the payments contracts grant (registry, P0), for the new `packages/contracts/src/commerce-payments.ts` and its subpath export
- an append-only payments section at the end of `scripts/test-medusa-commerce.mjs`, granted on 2026-12-05 because CI runs only that harness
- the P0 key names in `.env.example`, which are read and not edited

It adds no migration, lock key, dependency, flag or `.env.example` change.

**Files.**
- `apps/medusa/src/payments/config.ts`: the typed parser
- `packages/contracts/src/commerce-payments.ts`: server-only, subpath export `./commerce-payments`
- `apps/medusa/tests/payments-surface/`:
  - `probe-provider/index.cjs`: a test-only provider, `pp_vynprobe_probe`, that records every call
  - `probes.cjs`: facts through `medusa exec`
  - `harness.mjs`: copies the built server, wraps its config with the probe provider, runs the probes, then boots the copy for the HTTP facts
- `apps/medusa/tests/payments-config.test.ts`: parser, contracts and pins
- the appended section 5 of `scripts/test-medusa-commerce.mjs`

The probe provider is never in `src/` or `medusa-config.ts`, and a test checks that.

**Executed facts.** These run in the CI `db-integration` job ("Medusa commerce surface probes") and are asserted, so a Medusa change fails the job. A local Postgres 16 run was used only for feedback and counts as NOT RUN.

| # | Plan question | Fact on 2.23.1 | Fact name | Consequence |
|---|---|---|---|---|
| 1 | `authorizePayment` returning `captured` | Completion creates **one Payment and one Capture**, and `captured_at` is set. The collection is `completed` and the captured amount equals the total. **Medusa never calls `capturePayment`.** A second completion returns the same order and calls the provider zero times. **No `payment.captured` workflow event is emitted.** Only module events fire: `payment.capture.created {id: capt_…}`, `payment.payment.created`, and `order.placed {id}` | `pay.captured_in_authorize`, `pay.captured_in_authorize_events`, `pay.completion_idempotent` | D3 holds. **Contradiction, escalated to Root:** ADR-0030 D8 pushes intake on `payment.captured`, which never fires for a capture inside authorize. That covers ctokens and the stock Stripe provider with automatic capture (Q6). Until M4 decides (`order.placed` or `payment.capture.created`, or pull only), the pull reconciler is the only ingestion path for both tenders |
| 2 | Compensation when Medusa's own write fails | After the provider answers `captured` and Medusa's write fails (induced with a value jsonb cannot store), Medusa calls `cancelPayment` **exactly once**, with the provider's returned data. Completion fails. The session stays `pending`, with no payment and no `authorized_at` | `pay.cancel_after_medusa_write_failure`, `pay.session_after_cancel` | D3's `cancelPayment` refund is the right hook. **For P4:** the same session can be completed again, and relics replays the original `merchantReference`, a hold that is already captured and then refunded. So P4 must not reuse the reference after a cancel: it refuses until a new session exists |
| 3 | Can the browser inject session `data`? | Yes. **Every key of the request's `data` reaches `initiatePayment`** (plus `session_id`). Medusa **stores `{...request data, ...provider answer}`**, so any key the provider does not return persists, and `authorizePayment` later receives it. A key the provider returns overrides the browser's value (`capture_method` tested). The stock Store route `POST /store/payment-collections/:id/payment-sessions` passes the body's `data` straight through. On VYNVORI it is **403 `M2_OPERATION_DISABLED`** (foundation boundary) | `pay.session_data_merge`, `pay.stock_store_session_route_blocked` | D2 "discard browser fields" means **read nothing from `data` except the provider's own key**. Contracts put all server-owned data under `data.vynvori` (`PAYMENT_DATA_KEY`). The server must create sessions through its own route (M4 S6 allowlist, P5). It calls `createPaymentSessionsWorkflow` with data it computed, and it never forwards a browser `data` |
| 4 | Is the brand reachable at session creation? | **No.** The provider context holds only `customer` and `idempotency_key` (= the session id). The provider's module container has neither `query` nor `remoteQuery`. Server-side, `payment_collection → cart.sales_channel_id` resolves through Query | `pay.initiate_context`, `pay.sales_channel_reachable_server_side` | The brand cannot be derived inside a provider. The server route (P5) resolves the cart's sales channel, maps it to the storefront id and passes it in the server-owned data. P2 and P4 trust `data.vynvori.brand` only on that route, which is why fact 3's route rule matters |
| 5 | Webhook path for a custom provider | `POST /hooks/payment/<identifier>_<id>` (and the `pp_`-prefixed form) returns 200 and passes VYNVORI's foundation boundary. The provider's `getWebhookActionAndData` runs a few seconds later (Medusa delays it). An unknown provider returns 400 | `pay.webhook_route` | P2's webhook URL is `/hooks/payment/vynvori-stripe_<id>` (identifier plus registration id), set by the founder (D12) |
| 6 | Provider on one region only | A session for a provider not enabled in the cart's region is refused (`Payment provider … is not enabled in the cart's region`), and the provider is never called | `pay.provider_is_region_scoped` | D1 and D6 hold: enable `ctokens` only on USD regions |
| 7 | Refund after a capture inside authorize | `refundPaymentWorkflow` calls `refundPayment` once with the workflow's `idempotency_key` in `context.idempotency_key`. **The amount arrives as a BigNumber, not a plain number.** A replay with the same key creates no second refund and makes no provider call. An over-refund is refused by Medusa before the provider is called. Partial refunds add up as rows | `pay.refund_after_capture_in_authorize` | D5 holds. P4 converts the BigNumber, and refuses anything that is not a whole number of cents, before calling relics |
| 8 | Does the stored `data` merge deeply? | **Yes.** The session row is created with the request's `data` and then updated with the provider's answer, and the jsonb update **deep-merges**. A field the provider returns inside `data.vynvori` wins, but **a nested browser key the provider does not return survives inside `data.vynvori`** (`forged: true` stayed). A provider that throws from `initiatePayment` leaves no session row, and Medusa makes no delete call | `pay.session_data_deep_merge`, `pay.initiate_refusal_leaves_no_session` | Fact 3's rule is not enough on its own. **P2 and P4 refuse (throw from `initiatePayment`) when the request `data` has any key other than `session_id` and the server-owned `vynvori` built by the S6 route.** Every reader parses `data.vynvori` with the strict v1 schema, so an extra key fails closed and raises a finding |
| 9 | Can `client_data` rewrite server data? | The Store route `POST /store/payment-collections/:id/payment-sessions/:session_id` runs `updatePaymentSessionClientDataWorkflow`. `updatePayment` receives the **stored** data plus the browser's object under **`data.client` only**, and Medusa stores what `updatePayment` returns (deep-merged). `client_data` cannot change `data.vynvori`, a top-level key or the amount | `pay.client_data_update` | P2 and P4 ignore `data.client`, and `updatePayment` returns only server-computed data. The route stays behind the foundation boundary unless M4 S6 allows it |
| 10 | Provider throws from `cancelPayment` during compensation | Completion fails with a generic `Payment authorization failed`. **The cancel error is not surfaced, `cancelPayment` is not retried, and no order or payment exists.** The session stays `pending` | `pay.cancel_throws_after_medusa_write_failure` | **A failed cancel leaves no trace in Medusa.** P2 and P4 must record a finding *before* throwing from `cancelPayment` (for card: refund the succeeded PaymentIntent, see the card compensation note below). The P6 pass must look for captured provider objects with no Medusa payment |
| 11 | Provider throws from `capturePayment` | The workflow fails with the error. The provider is called once. **The Capture row is deleted** and `captured_at` stays unset. A manual retry succeeds, but **with a new idempotency key** (the new Capture id) | `pay.capture_throws` | Medusa treats a throw as "nothing captured", so a provider must never throw on an unknown outcome it cannot rule out. It returns an error result and raises a finding, and P6 reconciles. Capture idempotency at the provider must not rely on Medusa's capture key. It uses a key derived from the session, as P3 already does with `settlementReference` |
| 12 | Provider throws from `refundPayment` | The workflow fails with the error. The provider is called once. The Refund row is marked `failed` and soft-deleted. **A retry with the same `idempotency_key` resumes that row** and reaches the provider with the same key, and the row ends `succeeded` | `pay.refund_throws` | Refund retries are key-stable. The operator refund command (P6) always passes an explicit `idempotency_key` and reuses it on retry |

**Also observed (for P4).** Medusa amounts are decimals in the currency's **major** unit (M4 S1 fact `line.server_unit_price_is_major_unit_decimal`; a USD total of 36 means $36.00). `amount_ctokens` is therefore the total × 100, and it must come out as an integer. A non-integer result refuses.

**Card compensation (review A1).** Fact 2 applies to card too: with automatic capture, the stock Stripe provider can answer `captured` and then get `cancelPayment` after Medusa's write fails. A succeeded PaymentIntent cannot be cancelled. **P2's `cancelPayment` must refund the intent with the key `vyn:cancel:<session_id>`, or record a finding and throw if the refund outcome is unknown.** It must never swallow the error. Fact 10 shows Medusa keeps no trace, so the finding is the only record. P2 tests this path.

**Push ingestion (review A4).** Until Root and M4 decide on fact 1, D10's push events do **not** speed up ingestion for either tender. P6 assumes pull only.

**Carried to P4 (P3 review follow-ups, already on `main`).**
- The relics client gets a response size cap.
- An `authorize()` replay answers `ok` even for a hold that has been released or rejected, so P4 checks the hold's status before treating it as live.
- The rule that a 401 means refused is checked against the TCM `service.relics` source.

**Startup wiring (review A7).** P2 or P4 calls `parsePaymentsConfig` from `medusa-config.ts`, so that a malformed key really stops startup, and tests that wiring.

**Configuration (`parsePaymentsConfig`).**
- **Closed unless set.** A tender stays closed until all its keys are set. The closed state reports `reason: "unset"` (nothing set) or `"partial"`.
- **Card** opens when all three are set:
  - `PAYMENTS_STRIPE_SECRET_KEY`: a **test-mode** `sk_test_` or `rk_test_` key only; a live key stops startup
  - `PAYMENTS_STRIPE_WEBHOOK_SECRET`: `whsec_…`
  - `PAYMENTS_SERVICE_TAG`
- **Per-brand suffix.** `PAYMENTS_STRIPE_SUFFIX_<BRAND>` must name a known brand in upper case, and the value must follow Stripe's suffix rules:
  - Latin characters
  - 1 to 22 characters
  - at least one letter
  - none of `< > \ ' " *`
  - no surrounding spaces

  Rules read from Stripe's statement-descriptor page on 2026-12-05. `cardSuffix(config, brand)` returns undefined for a brand without a suffix, so card refuses for it (D2).
- **ctokens** opens when the relics URL, client id and secret and both caps are set (the timeout has a default):
  - the relics URL must be `https` with no credentials, query or fragment
  - the timeout and caps must be positive whole numbers
  - **the relics timeout is 1 to 60 seconds (1,000 to 60,000 ms), and 15 seconds when unset.** omor decided this on 2026-12-05 (project message `cmsg_01L7Nx1wY6F6wRJ3AY2nhcr5NS4soHhY84KUMwMN4aTPLS`, review B1). A value outside the range stops startup and is never clamped. `RelicsClient` enforces the same range and default (`RELICS_TIMEOUT_MIN_MS`, `_MAX_MS`, `_DEFAULT_MS`); out of range closes it as `config_invalid`. The bound also stays well clear of Node's timer limit, above which `AbortSignal.timeout` throws or fires after 1 ms
  - the client id must not contain `:`, because it is sent in an HTTP Basic header (review A6)
  - the per-order cap must not exceed the daily cap
- **Daily cap window: the UTC calendar day.** This is the plan's fallback while no zone is named (`ctokensCapWindowStart`). A zone needs a new key name from Root.
- **Malformed values stop startup.** A set but malformed value throws `PaymentsConfigError`, which names the key and never the value (tested).
- **Secrets are redacted when logged.** The open card config and the relics config print `[redacted]` for every secret through `JSON.stringify` and `util.inspect`. Code still reads the values. The objects are frozen (tested, review A5).
- **Service tag pattern.** `SERVICE_TAG_PATTERN` in the contracts is pinned equal to the parser's pattern, and `CardPaymentDataV1.service` uses it (review A8).
- **Brand list pinned.** `PAYMENT_BRAND_IDS` is pinned equal to the web brand registry. Every key name is pinned to `.env.example`.

**Contracts (`commerce-payments.ts`, additive).**
- `PAYMENT_TENDERS` (`card`, `ctokens`) and `PAYMENT_DATA_KEY` (`vynvori`)
- strict `CardPaymentDataV1` and `CtokensPaymentDataV1`, with no secret fields (tested)
- the relics error classes (P3's local copy is pinned equal by a test, because the CommonJS Medusa build cannot import contracts)
- the payments finding codes for P6

**Rollback.** Revert the step. Nothing in product code uses the parser yet (P2 and P4 do). The harness section and the probe files are test-only.

## P2: `vynvori-stripe` card provider (implemented)

**Files.**
- `apps/medusa/src/modules/vynvori-stripe/{service,index}.ts`: extends the stock `StripeProviderService` (2.23.1); no fork.
- `apps/medusa/src/payments/providers.ts`: the only place providers are chosen. It also parses the payment configuration at startup, which closes review A7.
- `apps/medusa/medusa-config.ts`: one generic block that registers whatever `paymentProviderRegistrations` returns. P4 and later steps change only `providers.ts`.
- `apps/medusa/src/catalog/seed.ts`: regions get each registered provider.
- `apps/medusa/tests/vynvori-stripe.test.ts`

**Registration (D11).**
- The provider registers only when `M4_MEDUSA_COMMERCE_SANDBOX` is exactly `true` and the card configuration is complete. The parser refuses a live key, so this is Stripe test mode only.
- Medusa id: `pp_vynvori-stripe_card`. Webhook path: `/hooks/payment/vynvori-stripe_card`.
- No flag is read or opened.

**Seed.** The seed links every registered provider to each sandbox region, beside `pp_system_default`. Linking a missing provider to an existing region is the seed's one additive change. It never removes a provider.

**Behaviour.**
- **Initiate.**
  - The request `data` may hold only Medusa's `session_id` and the server-built `vynvori` input (`payments-card-input.v1`: `brand`, `cartId`, `paymentCollectionId`). Any other key refuses, nested ones included, which closes the deep-merge gap of P1 fact 8. A refusal leaves no session (fact `pay.initiate_refusal_leaves_no_session`).
  - The PaymentIntent request is built only from server values: amount, currency, `capture_method: automatic`, `payment_method_types: ["card"]`, the brand's suffix, and metadata `service`, `brand`, `cart_id`, `payment_collection_id` and `session_id`.
  - An unknown brand, an unset suffix, or an idempotency key that is not the session id refuses.
  - One Stripe call. The stock provider's retry loop on connection errors is not used.
  - Stored data is the contract's `CardPaymentDataV1` under `data.vynvori`, beside Stripe's intent fields.
- **Authorize** retrieves the intent and refuses (`error`, plus finding `amount_mismatch`) when its service tag, session id, amount or currency differs from the session.
- **Cancel, which is Medusa's compensation.**
  - A cancellable intent is cancelled.
  - A succeeded intent is refunded in full with the key `vyn:cancel:<session_id>`, as review A1 asked.
  - A failed refund records finding `refund_refused` and throws. An unknown cancel state records `unknown_outcome` and throws, and never refunds blindly.
- **Refund** is the stock behaviour: one call with Medusa's idempotency key (P1 fact 12).
- **Webhooks.** The signature is verified first by the base class. Any intent whose `metadata.service` is not this deployment's tag returns `not_supported`.
- **Findings** are written as `PAYMENT_FINDING {tender, code, sessionId, detail}` log lines with Medusa ids only. P6 persists and lists them.
- **Secrets.** The provider serialises and inspects as its identifier only. No key reaches session data, logs or errors (tested).

**Choice made here.** Card-only `payment_method_types`. With async methods, a paid order could exist without a succeeded intent, and D3/Q6 assume capture inside authorize.

**Not in P2.**
- The S6 payment-session route still passes `data: {}`, so card refuses until P5 builds the server input, which is the closed default.
- The `security/m1b-source-ci-policy.json` re-pin of `medusa-config.ts` is a Root step after merge. The sealed M2 policies keep their historical digests.

**Rollback.** Revert the step. With no sandbox marker or no card configuration, nothing registers.

## P4: `ctokens` payment provider (implemented)

**Files.**
- `apps/medusa/src/modules/ctokens/{service,index}.ts`: a custom `AbstractPaymentProvider` over the P3 relics client.
- `apps/medusa/src/payments/providers.ts`: ctokens registration and the USD-only region rule. `medusa-config.ts` is unchanged, as P2 planned.
- `apps/medusa/tests/ctokens-provider.test.ts`, against the P3 fake relics.

**Registration (D11).**
- The provider registers only on the commerce sandbox (`M4_MEDUSA_COMMERCE_SANDBOX` exactly `true`), with the full ctokens configuration (three relics values and both caps), and only when the Portal bridge is enabled. The bridge supplies the Portal issuer that the provider checks (D5).
- Medusa id: `pp_ctokens_ctokens`. No webhook route (relics emits no events).
- The seed links it to USD regions only (D6). No flag is read or opened.

**Behaviour.**
- **Initiate** makes no money call. The request `data` may hold only Medusa's `session_id` and the server-built input under `vynvori_input` (`payments-ctokens-input.v1`: `brand`, `issuer`, `subject`, `spentTodayCtokens`). The input key is not the stored `vynvori` key: Medusa deep-merges the request data into the stored session data, so input under `vynvori` would leave its keys inside the stored payment data and break its strict parse at authorize. The P5a harness on Postgres showed exactly that, and a unit test replays the merge. It refuses a non-USD session, a non-Portal issuer, a subject that is not 24 hex, an amount that is not whole cents, either cap, and a rate other than 100 ctokens per USD. Stored data is the contract's `CtokensPaymentDataV1` under `data.vynvori`, with the rate snapshot and merchant reference `vyn:<session_id>:<amount_ctokens>`.
- **Authorize** re-reads the rate (it must equal the snapshot), authorizes, and captures only an `active` hold whose amount and account match (`vyn:settle:<session_id>`). It returns `captured`.
  - Insufficient funds at authorize refuses. A refused capture reverses the hold (`vyn:reverse:<session_id>`) and returns `error`.
  - A replayed hold for another account or amount returns `error` with finding `relics_replay_mismatch`. A replayed hold in any state but `active` is never captured again.
  - An unknown outcome at authorize or capture returns `pending` with one call only and a finding. P6 resolves it.
- **Cancel** (Medusa's compensation) refunds the captured amount with `vyn:cancel:<session_id>`, or reverses an uncaptured hold. A failure raises a finding and throws.
- **Refund** uses `vyn:refund:<Medusa idempotency key>`. A refusal after payout, any other refusal and an unknown outcome each raise a finding and throw, with no retry. Medusa's same-key retry resumes safely (P1 fact 12).
- **Secrets.** The provider serialises and inspects as its identifier only. No secret or balance reaches session data, findings or errors (tested).

**Divergence from the plan, recorded here.**
- The plan computes the daily cap inside the provider from Medusa's captured ctokens payments. A provider cannot query Medusa, so the payment-session route supplies `spentTodayCtokens` from Medusa's own payments (UTC day, `ctokensCapWindowStart`), and the provider enforces the cap. P5 builds that value and re-checks it at completion.
- "50 concurrent completions of one cart" is tested here as 50 concurrent authorizations of one session, giving one debit. Cart-level serialisation is the S6 cart lock (stock lock key = cart id); the P8 harness proves the end-to-end case on CI.

**Not in P4.**
- The S6 payment-session route still passes `data: {}`, so ctokens refuses until P5 builds the server input. That is the closed default.
- Live ctokens stays closed: flag `payments.ctokens_live` is false and waits on TCM TP-1.

**Rollback.** Revert the step. Without the sandbox marker, the full ctokens configuration or the Portal bridge, nothing registers.

## P5a: Tender choice, server half (implemented)

P5 is split (Root, 2026-12-06): P5a is the Medusa route and website BFF; P5b is the checkout UI after M4 S11.

**Tender, not provider.** The browser names a tender from the closed set `card`, `ctokens`, `sandbox`. The Medusa payment-session route maps it to `pp_vynvori-stripe_card`, `pp_ctokens_ctokens` or `pp_system_default`. `sandbox` is refused unless this Medusa's registered settings say it is the commerce sandbox (ADR-0030 D7). Whether the region offers the provider stays Medusa's own check.

**Provider input is built on the server** (`apps/medusa/src/payments/tender.ts`, `apps/medusa/src/api/store/vynvori/payments-step.ts`):
- The brand comes from the cart's sales channel. A channel that is not exactly one payment brand refuses.
- The Portal issuer and subject come from the live-verified private bridge (`commerceActor` now returns them).
- ctokens spent today is read from Medusa's own captured ctokens payments on the customer's orders, UTC day. Refunds do not restore the allowance, so the cap errs on the side of refusing (founder note).
- The input travels under `vynvori_input`, never under the stored `vynvori` key, because Medusa deep-merges request data into the stored session data (fact `pay5.ctokens_session_from_server_input`).

**Caps at completion (security review HIGH 1).** The spent-today value in the session is a snapshot. Two carts opened before either captured would each pass it. The complete route therefore completes a cart that holds a ctokens session under one lock per customer (`vynvori:ctokens-cap:<customer>`), and re-reads the caps from Medusa just before authorize, which captures. Fact `pay5.daily_cap_rechecked_at_completion` shows the second cart refused with relics untouched. A capture whose outcome is unknown is not yet a Medusa capture, so it does not count. P6 reconciles it.

**Balance read.** `POST /store/vynvori/carts/:id/ctokens-balance` (bridge-proofed, owner only) answers the cart total in ctokens, the relics balance before and after, `sufficient` and `withinCaps`. It answers no cap values. relics' balance is not net of holds, so `after` is a preview, and authorize is the real check.

**Website BFF** (`packages/commerce/src/commerce-http.ts`):
- `POST /api/v1/commerce/carts/:id/payment`: shipping plus tender. Card answers the PaymentIntent client secret once. The stored replay leaves it out (`cardClientSecretOmitted`), so a replay must call again with a new key.
- `GET /api/v1/commerce/carts/:id/ctokens-balance`: the confirmation figures, rate-limited as a read.
- `POST /api/v1/commerce/carts/:id/checkout`: `quoteIds` only, and it completes. Card authorizes the intent Stripe.js confirmed. ctokens holds, then captures.
- New code `TENDER_UNAVAILABLE` (422).
- The transport (`medusa-private.ts`) accepts the tender only when it echoes the requested one. It accepts a client secret only for card and only in its `pi_…_secret_…` shape. It accepts ctokens figures only as safe integers that add up.

**Harness section 7** runs the real ctokens provider in Medusa against the P3 fake relics: 6 `pay5.*` facts. Card against Stripe test mode is P8.

**Root follow-ups.** M1b re-pin of `private-bridge.ts`, `medusa-proof.ts`, `middlewares.ts` and the other pinned files after merge.

**Rollback.** Revert the step. The S7 checkout contract returns to its single call with a provider id.

## P6: Reconciliation pass and operator refund (implemented)

**Where it runs (Root decision, 2026-12-06, a deviation from the plan's file list).** The plan put the payments pass in M4 S9's `commerce-reconcile`. That reconciler runs in the website and holds neither the Stripe key nor the relics client secret, and it must not get them. So the pass runs inside Medusa, where both already live in the provider configuration. `packages/commerce/src/commerce-reconcile.ts` is unchanged.

**The pass** (`apps/medusa/src/payments/reconcile.ts`, route `POST /admin/vynvori/payments/reconcile`):
- It runs only under Medusa's native admin authentication, and only on the commerce sandbox Medusa. Elsewhere it answers 404.
- It needs a signed-in admin **user** (not a secret API key) and a JSON body.
- Every option is required, with no defaults: `mode` (`report` or `apply`), `since` (a window of at most 180 days), `minAgeSeconds`, `maxPages`, `pageSize` and `refreshSeconds`. One call is one bounded pass.
- `minAgeSeconds` has a floor of 900 seconds, which is longer than any checkout completion. A session is also re-read just before a reversal, and one that has become a payment since the listing is left alone. A listing that hits its bound, or a source that is unreachable, makes the pass `partial` and names what is missing.
- **It is stateless.** Findings are worked out again from Medusa, Stripe and relics on every run, so a finding stays listed until a human fixes its cause. There is no Neon state, journal or lock key (D10).
- **Card.**
  - It searches PaymentIntents by this deployment's `metadata.service` and checks them against Medusa's card payments in both directions.
  - Findings: `stripe_intent_without_medusa_payment` (money received with no payment; an intent fully refunded by `cancelPayment` compensation counts as settled), `medusa_payment_without_stripe_intent`, `amount_mismatch`, `refund_refused` (Medusa records a refund that Stripe did not make), `unknown_outcome` (the intent has not succeeded) and `dispute_opened`.
- **ctokens.**
  - Payments: the captured and refunded ctokens stored by the provider must equal Medusa's captures and refunds.
  - Sessions without a payment that reached relics: `report` mode makes no relics call and lists them as `unknown_outcome`.
  - A session whose capture was sent (its settlement reference is stored) and whose outcome is unknown is never replayed, reversed or captured. Relics may still settle it, so it is an `unknown_outcome` finding for a human (security review HIGH 1).
  - Otherwise `apply` mode replays authorize with the session's own merchant reference. If relics never received the lost call, the replay places the hold, which the same pass then releases. An `active` hold is **reversed** (`orphan_hold_reversed`, or `orphan_hold_reversal_failed`). A hold that relics already captured is never captured again and never refunded by the pass: it is a finding for a human. A replay that reports another amount or account is `relics_replay_mismatch`.
  - To mark which sessions reached relics, the provider's authorize now records the authorization id relics derives (`pay_auth_` from client id and reference) when authorize has an unknown outcome. Medusa keeps the data of a `pending` authorize (fact `pay6.pending_authorize_keeps_derived_id`).
- **Disputes.**
  - Stripe disputes are pulled; nothing is pushed by webhook, per this ADR's push-ingestion note. Each card payment whose intent checked out gets `payment.metadata.vynvori_dispute = {schemaVersion "payments-dispute.v1", source "stripe", status none|open|won|lost, checkedAt}`.
  - The marker is written only in `apply` mode, and only when its status changes or it is older than `refreshSeconds`. A second run soon after writes nothing. The write re-reads the payment's metadata first, so other keys are kept.
  - A dispute listing that stopped early never writes `none`. A dispute state this code does not know folds to `open`.
- **What it never does.** It never captures, never refunds, and never calls a provider twice for the same thing in one run.

**The service read's `disputeStatus`** (M4 `service-read.ts`, Root grant):
- `open` for an open or lost dispute.
- `none` only when every live payment carries a clear marker (`none` or `won`) no older than `PAYMENTS_DISPUTE_FRESH_SECONDS` (security review HIGH 2: a marker that is not fresh must not hide a new dispute). **This value is owed by the founder.** While it is unset, a clear marker never reads `none`.
- `unknown` otherwise. That covers ctokens payments, which have no dispute source, card payments not yet checked, and stale checks.
- Payment metadata is read only for the marker and never crosses the boundary (fact `pay6.dispute_marker_service_read`).

**Open for M5 (release gate).** A ctokens order always reads `disputeStatus: unknown`, because relics has no dispute or chargeback source (card refunds and chargebacks of ctokens purchases are TCM's, see the relics facts above). M5's release step has to decide whether `unknown` blocks the print release of a ctokens order, or whether ctokens orders take another rule. Until then `unknown` fails closed wherever the consumer treats it so. A card order also reads `unknown` until the founder sets `PAYMENTS_DISPUTE_FRESH_SECONDS`.

**The refund command** (`apps/medusa/src/payments/refund.ts`, route `POST /admin/vynvori/payments/refund`). It runs only under admin authentication and only on the commerce sandbox, so card is in Stripe test mode and ctokens on a development relics. The body is strict: order, tender, a whole amount in minor units, a printable reason and an operator key. Under one lock per order it refuses:
- `TENDER_MISMATCH`: a tender other than the payment's.
- `OVER_REFUND`: more than captured minus refunded.
- `MULTIPLE_PAYMENTS` or `NO_LIVE_PAYMENT`.
- `RELEASED_ESCALATE`: the order carries the M5 release marker (doc 10 holds and escalates instead).
- `KEY_REUSED`: the key was used on another payment, or with another amount.
- `RESUME_WINDOW_PASSED`: a failed attempt under the same key is older than 23 hours, past Stripe's 24-hour idempotency window.

It holds one lock per order and one per operator key, and needs an admin user and a JSON body. It then runs Medusa's `refundPaymentWorkflow` with `idempotency_key = vyn-op:<key>`. Medusa 2.23.1 matches that key under its payment row lock:
- A succeeded refund replays with no provider call (`REPLAYED`).
- A failed one resumes with the same provider key.
- The captured total is re-checked.

A workflow failure answers `REFUND_OUTCOME_UNKNOWN`: the provider may have moved the money, so only the same key may be tried again, after checking Stripe or relics. The refund records the operator's user id as `created_by`. Fact `pay6.refund_route`: the refusals call relics for nothing, the refund reaches relics once, the same key replays, and the key with another amount is refused.

**Operator commands.** `scripts/payments-reconcile.mjs` and `scripts/payments-refund.mjs` sign in through `/auth/user/emailpass`:
- The email comes from `PAYMENTS_OPERATOR_EMAIL`. Root adds that name to `.env.example`.
- The password comes from standard input only, through a hidden prompt on a terminal. It is never read from an environment variable or an argument (Root condition).
- The origin comes from `M1B_MEDUSA_ORIGIN`: https, or http on 127.0.0.1.
- The commands print codes and ids. They never print a token, password or money amount, and they retry nothing.

**Harness section 9** runs the real ctokens provider in Medusa against a fresh fake relics process. That process now has a loopback control server, used to inject faults and read call counts. Section 9 records 7 `pay6.*` facts. The card half of the pass (Stripe search, intents, disputes) is unit-tested with a fake Stripe client. A run against Stripe test mode is P8.

**Root follow-ups.**
- Add `PAYMENTS_OPERATOR_EMAIL` and `PAYMENTS_DISPUTE_FRESH_SECONDS` to `.env.example`.
- Add `vynvori_dispute` to the admin metadata write guard in `middlewares.ts` (defence in depth; no stock admin route writes payment metadata today).
- Re-pin M1b if `service-read.ts` or the new admin routes are fingerprinted.

**Rollback.** Revert the step. No data migration is involved. Dispute markers left in `payment.metadata` are inert without this code, and the service read returns to `unknown`.

## P5b: Checkout payment UI (implemented in two PRs)

Root split P5b on 2026-12-06 (18:34Z). P5b-1 is the payment states (PR #174). P5b-2 is the card form. Delivery options and the bag-to-server-cart wiring belong to M4, not to this step. `cart-capabilities.ts` still gives no tenders and the card client secret has no source, so in every deployment the pay path stays inert until M4 wires the cart.

- **P5b-1 (#174).**
  - The browser derives every payment state from the server's answers. "Pay N ctokens" shows only the server's figures and parses them strictly, and it reads them again just before sending.
  - After a checkout is sent, only two answers are definite: a 201 with an order id, or a refusal the server gives on the first send before any payment step. Anything else shows "checking".
  - "Check again" re-sends the same Idempotency-Key and body, and is read strictly: paid or checking, never a refusal.
  - The sent attempt (cart id, key and quote ids) is kept per cart in session storage, so a reload returns to "checking".
- **P5b-2 (card).**
  - Founder approval, in omor's own words (2026-12-06 18:38Z): "add the @stripe/stripe-js package and open those Stripe domains, test mode only".
  - Dependency: `@stripe/stripe-js` 10.5.0, pinned exact. It has no dependencies, `npm audit` reports 0 findings, and no waiver was added.
  - CSP: `script-src` gains `https://js.stripe.com`. `connect-src` gains `https://api.stripe.com`. `frame-src` becomes `'self' https://js.stripe.com https://hooks.stripe.com`, where `'self'` keeps what `default-src` gave frames before. Nothing broader was added. Stripe's guide also lists the optional `https://*.js.stripe.com` ("to improve performance... where possible"); it is not added.
  - Test mode only: `apps/web/src/lib/commerce/card-sdk.ts` accepts only a `pk_test_` publishable key from `NEXT_PUBLIC_PAYMENTS_STRIPE_PUBLISHABLE_KEY`. A live key leaves the card form closed, and a test checks this.
  - Only that file imports Stripe.js, through the `pure` entry, so no script loads until a form mounts. The Payment Element is card only, with no wallets and with `redirect: "if_required"`, so 3D Secure runs in Stripe's own frame.
  - The attempt is kept before the card is confirmed. An unclear confirmation only ever re-reads the intent and never confirms again.
  - If the card was charged but the checkout is then refused, the phase is `charged_no_order`. That phase never says "nothing was charged" and never allows a second payment. The P6 pass reports the intent (`stripe_intent_without_medusa_payment`) for a person.
- **Requirements on M4 (delivery step):**
  - Do not call the payment step again for a cart that has a kept attempt. A new call replaces the session and creates a new PaymentIntent.
  - Read the intent's status when the page mounts.
- **Server follow-ups:**
  - The checkout should accept the total the customer confirmed.
  - Add a read that finds an order by its cart, so "checking" can resolve after a 5xx.
- **Founder check before M4 enables the form:** run one test-mode card payment in a real browser under this CSP, including a 3D Secure test card.

## P5b-3: Resolving "checking" from the order the cart became (implemented)

A cart completes at most once, so the order it became answers an unclear attempt. While a sent attempt is kept, the payment step reads `GET /api/v1/commerce/carts/:id/order` (M4 S11c, owner-only, rate-limited as READ): once when a reload restores the attempt, and before each "check again" re-sends it. A 200 naming an `order_…` id is paid and drops the kept attempt; any other answer (`order: null`, a refusal, no answer) proves nothing and leaves the page on checking, after which "check again" re-sends the same request with the same key as before. The read is a GET with no CSRF token or idempotency key and never releases the attempt, so it cannot open a second payment.

With the card form still open (`card_checking`), the intent decides and the order is not read first. If this tab's card was charged while the cart became an order through another tab's attempt (attempts are kept per tab), the order read would show paid and hide the extra charge; the checkout replay answers `charged_no_order` instead, and the orphaned intent is left to the P6 reconciliation pass. After a reload the card form is gone, the page is on "checking", and the order read does apply: in that cross-tab case it shows the placed order, and the extra intent is still found by P6. Not verified by a running hook test (the web tests render server-side only, where effects do not run); the ordering is pinned by a source test.

## P8: Evidence, founder checklists and TCM patch briefs (docs)

Coordinator go 2026-12-06 22:46Z: P8 without P7, as a docs PR. It adds three documents and changes no code, flag or acceptance row.
- [Payments-Evidence.md](Payments-Evidence.md): what CI ran for P0 to P6 and P5b, with job and log-line citations, what did not run, and the proposed ACC effects. Rows that depend on P7 read `BLOCKED (TP-2)`.
- [Payments-Sandbox-Checklists.md](Payments-Sandbox-Checklists.md): the founder's Stripe test-mode and relics development steps, with expected results and rollback.
- [TCM-Patch-Briefs.md](TCM-Patch-Briefs.md): one brief per TP-1 to TP-8, as input for each patch's own council, grilling and plan.

**The acceptance suite (second P8 PR, Root grant 2026-12-06 22:52Z).** It is harness section 13 rather than the plan's `apps/medusa/tests/payments-acceptance*` name. The files are `apps/medusa/tests/payments-surface/acceptance-probes.cjs`, `fake-stripe.cjs` and `fake-card-provider/`, and `tender-harness.mjs` gains `card: true`.
- Both real providers run on two brands: `vynvori-stripe` with only its Stripe transport replaced by an in-process fake (test mode, no real key), and `ctokens` against the fake relics.
- Nine `pay8.*` facts are recorded: card orders and ctokens orders per brand, completion replay is inert, an open card confirmation is not paid, card partial then full refund, ctokens partial refund, foreign-service webhook ignored, one clean reconcile pass, and no Stripe Customer for a card buyer (below).
- Real Stripe and real relics stay `NOT_RUN` (the founder checklists), and buying ctokens stays `BLOCKED (TP-2)`.

**Decided (found by the suite).** For a card session that names a Medusa customer, Medusa's stock Stripe base created a Stripe Customer (`createAccountHolder`). It sent the customer's email, and their name, phone and billing address when present, to the shared account.
- The founder chose "Turn it off" on 2026-12-07.
- The suite PR overrides `createAccountHolder`, `updateAccountHolder`, `deleteAccountHolder` and `listPaymentMethods` in `vynvori-stripe` to answer empty without a Stripe call. Medusa therefore keeps no account holder for the card provider.
- `savePaymentMethod` and `deletePaymentMethod` refuse.
- Card payments are unchanged: the PaymentIntent never named a Stripe customer.
