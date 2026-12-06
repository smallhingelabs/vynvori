# M4 sandbox commerce: evidence record (step S13)

**Prepared 2026-12-06** against `main` @ `a10dda5` plus the open M4 pull requests listed below. Architecture is in [ADR-0030](ADR-0030-M4-Sandbox-Commerce.md) and the plan in [M4-Plan.md](M4-Plan.md). Founder-only steps are in [M4-Sandbox-Checklists.md](M4-Sandbox-Checklists.md).

This record approves nothing and changes no flag. It does not edit the acceptance matrix; section 4 lists **proposed** ACC effects, which the founder decides. Following the plan's evidence policy (section 10), only CI-executed results count. A local run, local Postgres or local Chromium is `NOT_RUN`. Every check below is either cited from a CI job or marked `NOT_RUN` or `PENDING`.

## 1. Steps and their state

| Step | What | PR | State on 2026-12-06 | CI on the PR head (all jobs) | `NOT_RUN` |
|---|---|---|---|---|---|
| S1 | Medusa 2.23.1 surface facts, ADR-0030, harness `scripts/test-medusa-commerce.mjs` | #138 | merged 2026-12-05 09:41Z | 11 of 12 green. `security` was red on the head run ([job](https://github.com/smallhingelabs/vynvori/actions/runs/47505272503/job/145628051734)); it was green again from #140 on | live sandbox |
| S2 | Contracts | #140 | merged 2026-12-05 10:01Z | 12/12 green | none |
| S5 | Sandbox catalogue seed and route | #142 | merged 2026-12-05 11:04Z | 12/12 green | live sandbox (P1) |
| S3 | Commerce journal `0001`, store | #144 | merged 2026-12-06 07:16Z | 12/12 green | staging migration (P2) |
| S4 | Quote core and service | #146 | merged 2026-12-06 08:09Z | 12/12 green | real keys and price policy (P4) |
| S6 | Medusa personalization and boundary | #147 | merged 2026-12-06 09:09Z | 12/12 green | live sandbox (P1) |
| S7 | BFF commerce routes, journal `0002` | #149 | merged 2026-12-06 10:23Z | 12/12 green | live identity (M1b), staging (P6) |
| (fix) | `insertQuote` race under concurrent identical create | #153 | merged 2026-12-06 15:38Z | 12/12 green on `a0ae25d` | none |
| S8 | Order intake: commerce `0003`, production `0001` | #154 | merged 2026-12-06 15:38Z | 12/12 green on `df5ab55` | staging migration (P2) |
| S9 | Signed events and pull reconciler, commerce `0004` | #159 | merged 2026-12-06 17:55Z | 12/12 green on `72ed6fc` ([db-integration](https://github.com/smallhingelabs/vynvori/actions/runs/47680188372/job/146179274790): `# pass 1336`, `# fail 0`, 11 S9 harness facts) | live receiver and routine (P7) |
| S10 | Refund, cancel, out of order | #171 | merged 2026-12-06 19:14Z | 12/12 green on `c0f623a` ([db-integration](https://github.com/smallhingelabs/vynvori/actions/runs/47682511706/job/146186837781): `# pass 1380`, `# fail 0`, 7 reversal subtests). The last head `2982063` (main merged in) was green on every S10 job; its browser and brand jobs were red from main's #143 analytics script, fixed by #178 | live Medusa refunds |
| S11 | Cart and sandbox checkout UI | #156 | merged 2026-12-06 18:32Z | 12/12 green on `8ad85bd` | open-gate browser journey (ruling QA) |
| S11b-1 | Delivery options for the owner's cart (ADR-0030 D15, added 2026-12-06 by Root) | #176 | merged 2026-12-06 19:14Z | 9 of 12 green on `b58bfb8`: [db-integration](https://github.com/smallhingelabs/vynvori/actions/runs/47687518817/job/146202647008) `# pass 1388`, `# fail 0`, 4 `s11b.*` harness facts. `browser (chromium)`, `browser (webkit)` and `brand-memeskins` were red from main's #143 analytics script, the same failure as #171, fixed by #178 | real carrier rates (none exist; D15) |
| S11c | Confirmed total at checkout, order by cart (added 2026-12-06 by Root) | #177 | merged 2026-12-06 19:23Z | 12/12 green on `b7d42eb` ([db-integration](https://github.com/smallhingelabs/vynvori/actions/runs/47690504367/job/146211876825): `# pass 1408`, `# fail 0`, 3 `s11c.*` harness facts) | live payment |
| S11b-2 | Bag to server cart, delivery step, cart summary step (Root 18:35Z and 19:09Z) | #183 | merged 2026-12-06 19:47Z | 11 of 12 green on `4208854` ([db-integration](https://github.com/smallhingelabs/vynvori/actions/runs/47692814166/job/146219039052): `# pass 1419`, `# fail 0`, fact `s11b2.summary_total_is_the_total_completion_accepts`). `security` was red ([job](https://github.com/smallhingelabs/vynvori/actions/runs/47692814166/job/146219039067)): a test named a word the smoke scan bans; fixed by #184 | open-gate browser journey |
| (fix) | Security smoke after #183 (one test assertion) | #184 | open, assigned to the founder | 12/12 green on `780f7f5` | none |
| S11d | Add to bag on the proof review page (Root 19:20Z and 19:40Z) | #185 | open, assigned to the founder | 12/12 green on `cf5fe25` ([db-integration](https://github.com/smallhingelabs/vynvori/actions/runs/47694101144/job/146223665156): `# pass 1419`, `# fail 0`). Closed-gate render pinned to M3's by five sha256 goldens in `unit` | open-gate browser journey |
| S12 | Digital-export intake (optional) | none | **Parked** (section 3) | n/a | everything |
| S13 | This record, the founder checklists, `packages/db/tests/commerce-acceptance.test.ts` | #180 | merged 2026-12-06 19:23Z | 12/12 green on `fbca714` ([db-integration](https://github.com/smallhingelabs/vynvori/actions/runs/47690790386/job/146213505376): `# pass 1412`, `# fail 0`, `ok 635 - commerce acceptance against disposable PostgreSQL` with 7/7 subtests) | Medusa-side acceptance probe (section 5) |

## 2. What CI has executed so far

All citations are the `db-integration` job unless the row says otherwise. Each line was read from the job log.

| Evidence | Job | Log lines |
|---|---|---|
| Medusa 2.23.1 surface: 44 core facts, 18 payments-surface facts, 26 S6 facts, asserted by the harness | #154 head, [db-integration](https://github.com/smallhingelabs/vynvori/actions/runs/47655262707/job/146100178011) | `Medusa commerce-surface evidence: ... (44 facts)`, `Payments-surface facts recorded: 18`, `S6 facts recorded: 26` |
| Database suites (identity, composition, commerce `0001` to `0003`, production `0001`, ledger, support) | same job | `# tests 1200` / `# pass 1198` / `# fail 0` / `# skipped 2` |
| Same suites before S8 (S7 merged state) | #149 head, [db-integration](https://github.com/smallhingelabs/vynvori/actions/runs/47638056159/job/146045777289) | `# pass 1160` / `# fail 0` |
| Cart closed gate on three engines (S11 `scripts/browser-commerce.mjs`) | #156 head, `browser (chromium)`, `browser (firefox)`, `browser (webkit)` | conclusion `success` on `1dae99c`. The job log line is `8/8 commerce browser checks passed (<engine>)` |
| S13 acceptance suite, all seven cases (section below) | #180 head, [db-integration](https://github.com/smallhingelabs/vynvori/actions/runs/47690790386/job/146213505376) | `ok 635 - commerce acceptance against disposable PostgreSQL`, subtests `ok 1` to `ok 7`. Also green on #185's head ([job](https://github.com/smallhingelabs/vynvori/actions/runs/47694101144/job/146223665156), `ok 642`) |
| Delivery options on real Medusa (S11b-1, harness section 10) | #176 head, [db-integration](https://github.com/smallhingelabs/vynvori/actions/runs/47687518817/job/146202647008) | `s11b.options_scoped_to_cart_channel`, `s11b.options_are_medusa_flat_amounts_minimal_fields`, `s11b.listed_option_sets_same_amount`, `s11b.no_address_listing_recorded` |
| Confirmed total and order by cart on real Medusa (S11c, harness section 11) | #177 head, [db-integration](https://github.com/smallhingelabs/vynvori/actions/runs/47690504367/job/146211876825) | `s11c.complete_with_changed_total_refused`, `s11c.changed_total_authorizes_nothing`, `s11c.order_for_cart_owner_only` |
| Cart summary total is the total completion accepts (S11b-2, harness section 12) | #183 head, [db-integration](https://github.com/smallhingelabs/vynvori/actions/runs/47692814166/job/146219039052) | `s11b2.summary_total_is_the_total_completion_accepts` |
| Latest database suites (S11d head, every journal) | #185 head, [db-integration](https://github.com/smallhingelabs/vynvori/actions/runs/47694101144/job/146223665156) | `# tests 1421` / `# pass 1419` / `# fail 0` / `# skipped 2` |

### What the S13 acceptance suite covers (executed in CI, see above)

`packages/db/tests/commerce-acceptance.test.ts` drives the whole intake path with real code:
- the S3 store, through `insertQuote`, with real signed quotes;
- the S8 intake and ingest;
- the S9 hint events, exactly as the receiver records them, and the pull reconciler;
- the S10 reversal.

All of it runs against a disposable PostgreSQL. Medusa is synthetic: an in-memory order and payment state, an availability switch and a change feed. The suite covers:

| Matrix | Cases |
|---|---|
| Tamper (quarantined with its code, one open finding, nothing created) | price, variant, version in line metadata, scene hash in line metadata, placed after expiry, sales channel, one quote on two lines, unmapped customer, more captured than the total, open dispute, no shipping method, quote signed under a key the deploy does not hold |
| Cross-user | another user's quote is `QUOTE_NOT_FOUND`. The owner's quote then pays for exactly one order (`QUOTE_REUSED` after) |
| Cross-brand | a memeskins quote on the vynvori deploy, and the reverse, are `STOREFRONT_MISMATCH`. The brand's own deploy accepts its own quote |
| Replay | 20 racing push and pull deliveries give one mirror, one job per line and one `commerce.order_paid_verified.v1` |
| Induced loss | a lost push, a Medusa outage (the pass does not complete and the cursor does not move) and a late capture each end ingested exactly once. Later passes never add a second paid-verified event |
| Receiver crash | the same event delivered again is a duplicate |
| Reversal by pull | a full refund found by the pull cancels the job before release and writes one refund event |

Before CI ran it, a local run against a throwaway PostgreSQL passed 3 times; that was feedback only. The evidence is the CI job above.

## 3. S12 parked

The coordinator decided this on 2026-12-06 under the founder's delegated overnight authority. The registry records it in the next Root PR. S12 (digital-export intake) waits on founder values. None of these exist, and none may be invented:
- an export SKU in the sandbox catalogue;
- the export-line metadata contract;
- the export profile version;
- the rights policy version;
- the terms version.

S8's `digital_entitlements` table exists and stays empty: the acceptance suite asserts that garment lines create no entitlement. Per Q5's plan default, S13 does not wait for S12. ACC-12 keeps no M4 plumbing note until S12 runs.

## 4. Proposed ACC effects (the founder decides; the matrix is not edited here)

| Row | Proposal | On what | Still open |
|---|---|---|---|
| ACC-08 | `IN_PROGRESS` | seed, variants, channel scoping and the #18112 leak checks on Medusa 2.23.1 in CI (44 core facts, 26 S6 facts) | dedicated project and separate sandbox merchant (checklist P1) |
| ACC-09 | `IN_PROGRESS` | quote tamper matrix (S4, S6 and S13), distinct lines for distinct compositions; a changed total refuses completion and authorizes nothing (S11c facts); the confirmed total is Medusa's own cart total (S11b-2 fact) | live sandbox repeat (P1 to P6) |
| ACC-10 | `IN_PROGRESS` (S8 to S10 and S13 are now green in CI, section 2) | one production-intake job per line and one paid-verified event per capture under replay | persistent sandbox, M1b live identity |
| ACC-12 | unchanged | S12 parked | founder values (section 3), M5 render, licensing, fixed price |
| ACC-22 | contributes | owner, cross-user and cross-brand tests (S7 routes, S13 intake) | live identity (M1b), CSRF on staging |
| ACC-23 | contributes (S9, S10 and S13 are now green in CI, section 2) | duplicate, out of order, receiver crash, Medusa outage, replay, partial and full refund, cancel for the commerce half | live Medusa, ledger reconciliation (W3) |

M4 is **not** proposed PASSED. Every sandbox gate stays closed. `commerce.sandbox` has no activation row, and the flags are unchanged in every M4 PR.

## 5. Not run, and why

| Item | State | Reason |
|---|---|---|
| Any live or persistent sandbox (Medusa host, Neon, Vercel staging) | `NOT_RUN` | founder-only cloud work, checklist P1, P2 and P6 |
| A human click-through of a sandbox order | `NOT_RUN` | needs P1 to P8 |
| axe on the open-gate cart states in a browser | `NOT_RUN` | no server-backed open path exists (ruling QA). The states are covered by S11 component tests |
| Medusa-side acceptance probes beyond the S1, S6, S9, S11b-1, S11c and S11b-2 harness facts | `NOT_RUN` | another harness section needs an append-only grant. The intake path is covered against PostgreSQL by S13 |
| Open-gate journeys in a browser: proof review add to bag (S11d), delivery and confirm (S11b-2) | `NOT_RUN` | the gate is closed on every deploy and no live services exist (ruling QA). The states are covered by component render tests in `unit`; the closed review page is pinned to M3's markup |
| Real payment processor, tax, carriers, legal entity | n/a | explicitly out of M4 scope (plan section 8) |

## 6. Owed after merges (Root)

- M1b fingerprint re-pin of `apps/medusa/src/auth/medusa-proof.ts`, `packages/commerce/src/medusa-proof-core.ts`, `packages/commerce/src/medusa-private.ts` and `packages/commerce/package.json`, after S9 merges.
- Registry: commerce `0003` = S8 order intake (swapped with S7's `0002`), commerce `0004` = S9 reconcile cursor, production `0001` with lock 6 = S8, and S12 parked.
- Root's #173 (merged 2026-12-06) carried a re-pin and records for #156 to #172. Whatever it did not cover stays owed: the re-pins after S11b-1 (#176) and S11c (#177) touch the same proof files plus `customer-access.ts`.
- Re-pins after S11b-2 (#183): `medusa-proof.ts`, `medusa-proof-core.ts` (step `summary`), `medusa-private.ts`, `customer-access.ts`, and `scripts/security-smoke.mjs` if pinned. After S11d (#185): `apps/web/src/components/editor/review.tsx`, and the review `page.tsx` if pinned.
- After #184 and #185 merge, set their rows in section 1 to merged.
