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
- **Unset closes.** A missing base URL, client id, client secret or timeout means `config_closed`, with no call.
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
