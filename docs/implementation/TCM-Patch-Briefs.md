# TCM patch briefs TP-1 to TP-8 (ADR-0029, step P8)

**Prepared 2026-12-06. These are inputs, not decisions.** Each brief is the starting point for that patch's own council, grilling and plan, owned in the TCM repositories (ADR-0029 "TCM patches", Payments-Plan section 8). No VYNVORI thread changes a TCM repository, the relics configuration or the Portal. The "example shape" in a brief is a sketch to argue with, not a design.

Evidence cited here is from ADR-0029's research section: `service.relics` at HEAD `dce63b9` (2026-11-16) and the TCM identity code. It was read once, from the founder's local copy, and may have moved since. Each patch's own plan should re-read the current code first.

| Patch | Gates in VYNVORI | Owner |
|---|---|---|
| TP-1 | live ctokens (`payments.ctokens_live`) | relics, Portal |
| TP-2 | buying ctokens, P7 (`payments.ctokens_purchase`) | relics |
| TP-3 | live ctokens | relics |
| TP-4 | live ctokens | relics |
| TP-5 | sandbox ctokens (checklist K1 to K5) | relics configuration, owner action |
| TP-6 | live ctokens | Portal |
| TP-7 | nothing in VYNVORI (estate hygiene) | relics |
| TP-8 | ctoken packs on storefronts (later) | Portal |

---

## TP-1: User-bound consent for merchant payment authorizations

**Problem.** A merchant client secret alone can place a hold on, or capture, **any** account. Relics' own `docs/security-audit.md` lists this as Critical. VYNVORI keeps the secret only on the Medusa server and checks the account against the verified Portal subject (D9), but relics cannot tell VYNVORI's honest call from a leaked secret.

**What VYNVORI needs.** Proof, checked by relics at authorize, that the account owner approved this payment: this client, this account, this amount (or a ceiling), once.

**Example shape.** A one-time payment grant. The customer approves on a Portal screen, or with a short-lived signed token that Portal issues to the customer's session. The grant is bound to client id, account id, amount and expiry, and relics consumes it at authorize. VYNVORI would pass the grant with the authorize call and never see a relics user token.

**VYNVORI side once TP-1 lands.** It adds the grant step to the ctokens checkout (P5b) and the grant to the relics client (P3). The client's pinned refusal texts gain the new refusals.

**Acceptance VYNVORI will run.**
- An authorize without a grant, or with a grant for another account, amount or client, is refused before any hold.
- A grant used twice is refused the second time.

**Questions for the TCM council.**
- Should approval be in Portal UI or token-based?
- How long should a grant live?
- How should it work for AI Studio spending (ADR-0029 Q12), where many small payments may need one standing grant with a ceiling?

---

## TP-2: Purchase-only merchant checkout

**Problem.** `POST /api/checkout` creates relics' embedded Stripe Checkout, but it accepts only a user JWT signed with relics' `TOKEN_SECRET`. VYNVORI signs in through Portal strict mode with another key, so relics (correctly) rejects VYNVORI's tokens. A storefront therefore cannot start a ctokens purchase.

**What VYNVORI needs.** A right on the merchant client that can **start** a checkout for a verified `accountId`, and can never debit, hold or credit.

**Example shape.**
- `POST /api/relics/merchant-checkouts` with client credentials, `accountId` and a whole number of ctokens. It returns the embedded Checkout `client_secret`.
- Optionally it carries brand metadata and a statement suffix on relics' PaymentIntent, so card statements name the storefront.
- Relics' own webhook still credits the buyer, unchanged.

**VYNVORI side once TP-2 lands.** P7, which is not built: a server route that calls this with the signed-in subject, a page that mounts Stripe Embedded Checkout with relics' publishable key (`NEXT_PUBLIC_PAYMENTS_RELICS_STRIPE_PUBLISHABLE_KEY`), and a CSP review. The flag `payments.ctokens_purchase` stays false until the founder opens it.

**Acceptance VYNVORI will run.**
- The right cannot call authorize, capture or a transfer.
- The account is the verified subject, never a request value.
- A test-mode purchase credits exactly the bought amount once.

**Question.** Who sets the per-client purchase limits?

---

## TP-3: Authorize replay comparison and an authorization read endpoint

**Problem.** `authorizationId` is derived from `clientId:merchantReference`. A replay with the same reference returns the existing hold **without comparing amount or account**. There is no read endpoint and no event for authorizations.

**VYNVORI today.**
- The P3 client returns `matchesRequest.amount` and `matchesRequest.accountId`, and P4 refuses a mismatch.
- The P6 pass has to replay authorize to learn whether a lost call reached relics, and must then release the hold it may have just placed.
- The balance shown at checkout comes from a stored-balance route under `/api/discord/` that is not net of holds.

**What VYNVORI needs.**
- Relics refuses a replay whose amount or account differs.
- `GET` an authorization by id: status, amount, account, capture and refund state.
- Ideally, a balance read net of active holds on the merchant surface.

**Acceptance VYNVORI will run.**
- A mismatched replay is refused by relics.
- The P6 pass reads instead of replaying, and the fake-relics harness gains the read route.

---

## TP-4: Chargeback signal and a waiting period for card-bought ctokens

**Problem.** Card refunds and chargebacks of ctoken purchases never take ctokens back. The council flagged a cash-out path: buy ctokens with a stolen card, spend them on physical merch, and the chargeback lands on the shared Stripe account while the shirt ships.

**What VYNVORI needs.**
- A waiting period before card-bought ctokens can pay for **physical** merch. AI spending is not delayed.
- A signal for chargebacks and refunds of ctoken purchases that VYNVORI's reconcile pass and M5's release gate can read.

**Example shape.**
- Relics tracks the purchase lots of an account. Authorize for a merchant client flagged "physical goods" refuses when the amount needs lots younger than N days.
- A per-account flag, or a read, says whether a purchase was charged back.

**VYNVORI side.** ctokens `disputeStatus` is always `unknown` today (P6). M5 has to decide whether `unknown` blocks print release; this signal would let it read `open` or `none` instead.

**Questions.**
- N is a policy value for the founder and TCM. VYNVORI will not invent it.
- Does "physical goods" belong to the client or to the call?

---

## TP-5: Provision the VYNVORI merchant client (configuration only)

**What.** In each relics environment, development first, create the `RelicDeveloperClient` for VYNVORI with:
- `enabled`
- `allowedRelicTypes: ['ctokens']`
- a `maxTransferAmount` (TCM's backstop above VYNVORI's own caps)
- a treasury user
- **payout currency USD** (no FX quote at capture)

Also confirm the `ctokens` definition row exists in development.

**Why.** It is the only TCM item the ctokens sandbox needs (checklist K1 to K5). The client id and secret go to the founder for the sandbox Medusa only. They are never sent to a thread or the repository.

**Acceptance.**
- The P3 client's balance read and an authorize, capture and refund of a small amount on a test account succeed.
- A call with `relicType` other than `ctokens` is refused.

---

## TP-6: Written confirmation that `sub` is global and stable

**Problem.** VYNVORI uses the Portal OAuth `sub` as the ctokens account id. The code shows `sub` is the Portal user `_id`, global and not pairwise, in both the legacy provider and Portal strict mode. That is the same id relics uses as `accountId`. ADR-0012 gate G1 asks for TCM's written confirmation that this holds across OAuth clients and will not change without notice.

**What VYNVORI needs.**
- A dated statement from the Portal owner.
- Notice before any change to `sub` issuance, for example pairwise subjects.

**Acceptance.** The statement is linked from the registry. No code change.

---

## TP-7: Estate hygiene seen during the audit (not read further)

Recorded for TCM. VYNVORI does not depend on any of these:
- Relics tracks `.env.production` with secrets. Check that `SKIP_WEBHOOK_VERIFICATION` is off, and rotate those secrets.
- `delegated-transfer` can overdraft, because its check and `$inc` are not atomic.
- Holds are soft for every other debit path, so concurrent holds can overbook.

---

## TP-8: A scoped Portal API for ctoken packs, trials and the membership discount

**Problem.** `/mana/ctoken-packs/*` uses the global relics admin key today. VYNVORI will never hold that key.

**What VYNVORI needs (later).** A Portal API scoped to listing packs and starting a pack purchase for the signed-in customer, with the membership discount applied server-side. It would build on TP-2's purchase-only right.

**Gate.** Packs on storefronts only. Nothing in P1 to P8 waits on it.
