# M4 sandbox commerce: founder checklists (step S13)

**Prepared 2026-12-06. Nothing in this document has been executed.** It expands [M4-Plan.md section 8](M4-Plan.md) into exact steps. It is the founder-only part of M4. A thread never runs these items: each one needs a cloud account, a secret, a real person or a decision only the founder can make. It approves nothing, picks no value, changes no flag and does not change any acceptance row. The record of what ran is in [M4-Evidence.md](M4-Evidence.md). The architecture is in [ADR-0030](ADR-0030-M4-Sandbox-Commerce.md).

Conventions (as in [M3-Closure-Checklists.md](M3-Closure-Checklists.md)):

- `NOT_RUN` means no execution evidence exists. Nothing in this file is evidence.
- **Evidence artifacts.** An artifact name (for example `p4-env-names.txt`) is a file the founder produces and keeps **outside the repository**, unless it is redacted and a coordinator PR adds it.
- **Never commit:** a key, a connection string, a customer record, artwork or a real session value.
- **Blocked** lists exactly what is missing and who owns it. Nothing is substituted, mocked or guessed.

## 0. What can and cannot happen today

| Capability | State on `main` (plus the open M4 PRs) | Why |
|---|---|---|
| `/cart`, `/checkout` | **Closed.** `/cart` is the preview and `/checkout` is a 404 (S11). | The D14 gate is closed: flag `commerce.sandbox` has no activation row, and the staging identity is not live. |
| Delivery step, cart summary and confirmed total on `/cart` (S11b, S11c) | **Closed** with `/cart`. Open, the total a customer confirms is Medusa's own cart total, and completion refuses any other. | Same gate; delivery options also need the region (P4) and a seeded shipping option (P1). |
| "Add to bag" on the proof review page (S11d, PR #185) | **Closed.** The review page renders exactly as in M3 (pinned by tests). | Same gate; a real quote also needs the sandbox quote profile and the catalogue and price values (P4). |
| Quotes, carts, checkout routes (S7) | **Closed.** 404 when the gate is closed. Each value below unset also closes them. | P4 values unset; P5 and P6 not done. |
| Event receiver and pull reconciler (S9) | **Closed.** 404 and a refusal to start until every value is set. | P4 values unset; P7 not decided. |
| Order intake, production jobs (S8, S10) | Code and journals exist; **nothing has run against a real Medusa**. | P1 and P2. |
| Digital-export intake (S12) | **Parked.** | Founder values (section 5). |
| Printing | **Never from M4.** A paid order creates a job in `pending_asset_verification`. Only M5's human QA writes the release marker. | AGENTS.md 8 and ADR-0030 D12. |

## 1. Decisions the founder still owes (questions, no cloud work)

| # | Decision | Default while unanswered | Evidence artifact |
|---|---|---|---|
| Q3 | Persistent sandbox host: (A) CI only, (B) self-hosted again with a new approval window, (C) a dedicated Medusa Cloud project | A: CI only | a dated note in the project |
| Q4 | Accept pull reconciliation as the delivery guarantee (push only accelerates), and say who or what runs the reconciler | operator-invoked only | the same note |
| Q6 | Two identical shirts: two quote-bound lines, or a unit split on one job | one per line; anything else 422 | the same note |
| S12 | Keep S12 parked, or supply the export SKU, the export-line metadata contract, and the export profile, rights policy and terms versions | parked | the same note |

## 2. Sandbox infrastructure (P1, P2, P6, P7)

| # | Action (founder) | Expected result | Evidence artifact | Rollback |
|---|---|---|---|---|
| P1 | Decide and provision the persistent Medusa sandbox host (per Q3), separate from any live merchant. If it is Medusa Cloud, opt in to the plugin first (founder rule 11). | A Medusa 2.23.1 sandbox reachable only from the staging web deploy | `p1-host.txt` (host kind, region, no URL secrets) | delete the sandbox project |
| P2 | Create the Neon branch and databases for sandbox Medusa and for the Vynvori commerce and production journals, with scoped roles (the M3 B1 pattern). Back up, then apply commerce `0001` to `0004` and production `0001` with their runners. | `vynvori_commerce` and `vynvori_production` schemas at the journal heads; the runner's drift check is clean | `p2-plan-digests.txt` (the plan SHA-256 values the runner printed) | the down scripts in reverse order, which refuse when rows exist, then drop the branch |
| P6 | A staging Vercel deployment at the ADR-0012 origin, with the staging identity canary on. Never Production: the gate refuses `VERCEL_ENV=production` in code. | `/api/health` answers on staging; `/cart` is still the preview until P8 | `p6-deploy.txt` | remove the deployment |
| P7 | Decide who runs `reconcileOnce` (operator routine or scheduler) and how often (Q4) | a written routine | `p7-routine.md` | stop the routine |

## 3. Values and secrets (P3, P4); names only in the repository

Values live in the staging deployment's environment and in the out-of-repo catalogue file, **never** in `.env.example`, `src` or a PR. `.env.example` holds these names as commented, value-less lines.

| # | Action (founder) | Names | Expected result | Evidence artifact |
|---|---|---|---|---|
| P3 | Finalise the sandbox catalogue file. The draft is `/mnt/project-files/m4/sandbox-catalog.draft.json` (both brands, sizes M to 2XL, six fixed print options, flat 2500-minor shipping, 50 per size, 164 countries). Confirm the country list; carrier coverage is **not verified**. | `M4_CATALOG_SEED_FILE`, `M4_CATALOG_CACHE_SECONDS` | the S5 seed validates the file against `sandbox-catalog.v1` and refuses anything else | `p3-catalog-sha256.txt` |
| P4a | Quote signing and verification keys, lifetime and policies | `M4_QUOTE_SIGNING_KEYS_JSON`, `M4_QUOTE_VERIFY_KEYS_JSON`, `M4_QUOTE_TTL_SECONDS`, `M4_PRICE_POLICY_JSON`, `M4_QUOTE_PROFILES_JSON`, `M4_TAX_POLICY_VERSION` | `POST /api/v1/compositions/{id}/quote` answers instead of `COMMERCE_NOT_CONFIGURED` | `p4-env-names.txt` (names only) |
| P4b | Medusa ids, the sandbox marker and cart locks | `M4_MEDUSA_REGION_ID`, `M4_MEDUSA_SALES_CHANNEL_ID`, `M4_MEDUSA_SALES_CHANNEL_IDS_JSON`, `M4_MEDUSA_PUBLISHABLE_KEY`, `M4_MEDUSA_COMMERCE_SANDBOX`, `M4_CART_LOCK_TIMEOUT_SECONDS`, `M4_CART_LOCK_TTL_SECONDS` | the S6 routes accept a bridge-proofed request on the sandbox channel only | same file |
| P4c | Request limits (one window and maximum per operation) | `M4_LIMIT_JSON_MAX_BYTES`, `M4_LIMIT_RATE_{QUOTE,CART_WRITE,CHECKOUT,READ}_{WINDOW_SECONDS,MAX}` | rate-limited answers carry `COMMERCE_RATE_LIMITED`; unset closes the route | same file |
| P4d | Event signing, the receiver and the service-read proof ring. **Distinct bytes** from the M1b bridge keys and from each other; the runtime refuses any overlap. | `M4_EVENT_SIGNING_KEYS_JSON`, `M4_EVENT_TIMESTAMP_SKEW_SECONDS`, `M4_EVENT_MAX_BYTES`, `M4_EVENT_RECEIVER_URL`, `M4_RECONCILE_PAGE_SIZE`, `M4_MEDUSA_SERVICE_PROOF_KEYS_JSON`, `M4_MEDUSA_SERVICE_PROOF_KEY_ID` | the receiver answers 401 to an unsigned hint and 202 to a signed one | same file |

## 4. Identity and the gate (P5, P8)

| # | Action (founder) | Expected result | Evidence artifact | Rollback |
|---|---|---|---|---|
| P5 | Complete the M1b live gates for the staging identity: central trust remedy, live migration and grants, live negatives, sign-off | a signed-in staging user has a `ready` commerce mapping (issuer plus subject, never email) | the M1b acceptance record | M1b runbook |
| P8 | Open `commerce.sandbox` for **one** brand on **staging** only, under ADR-0028. The founder's own message names the flag, the brand and the deployment; an agent then drafts the activation-row PR, and the founder's merge is the approval. | `/cart` shows the open cart; `/checkout` renders; the closed-gate browser spec is expected to fail on that deployment only | the activation PR link | `FLAGS_KILL=commerce.sandbox` in the deployment settings and a redeploy (minutes, no code change; see Flags-Runbook.md), then a PR removing the row |

## 5. Click-through (only after sections 2 to 4)

| # | Action | Expected result | Evidence artifact |
|---|---|---|---|
| C1 | Sign in on staging, save and freeze a design, request a quote | a quote with `profileStatus: sandbox_quote_only` and every unset money figure still a slot | `c1-quote.png` (no personal data) |
| C2 | Add the personalized line, choose shipping, pay with the sandbox system provider | Medusa shows the order captured | `c2-order-id.txt` |
| C3 | Run the reconciler once (or wait for the push) | one production job in `pending_asset_verification`, one `commerce.order_paid_verified.v1`, nothing printed | `c3-intake.txt` (row counts only) |
| C4 | Refund the order fully in Medusa admin; run the reconciler | job `cancelled_before_release` (`FULL_REFUND`), one `commerce.payment_refunded.v1` | `c4-reversal.txt` |
| C5 | Repeat C3 and C4 | no second job, event or history row | `c5-replay.txt` |

When C1 to C5 pass, the founder may ask the coordinator to propose ACC-08, ACC-09 and ACC-10 moves with this evidence. M4 is still not PASSED while M1b and M3 are not PASSED (plan Q2).
