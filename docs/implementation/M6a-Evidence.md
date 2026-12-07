# M6a mock Studio: evidence record (step SM9)

**Prepared 2026-12-06 against `main` @ `3d8a871` (after #181 to #183).** This is the record of what ran for the M6a mock Studio and what did not. It approves nothing, changes no flag and edits no protected file. Every statement of evidence below is **typed mock acceptance of Design Release 1.1**: it shows that the synthetic mock behaves as the specification says it must, with fixtures, a deterministic in-memory engine and house art. It is **not production acceptance and not backend acceptance** (doc 24). No case is `PASSED`, and no `ACC-xx` row changes because of this file: the coordinator proposes any matrix change from executed CI evidence and the founder decides.

Companion: [M6a-Closure-Checklists.md](M6a-Closure-Checklists.md) (the founder-only part). Plan: [M6a-Plan.md](M6a-Plan.md) section 9. Boundary and the case-to-scenario table: [ADR-0026](ADR-0026-M6a-Mock-Studio-Boundary.md).

## 1. How to read the status column

| Status | Meaning |
|---|---|
| `MOCK_UNIT_EVIDENCE` | A named unit test in the `unit` job proves the behaviour against the synthetic engine or the golden fixtures, and `apps/web/tests/studio-acceptance.test.ts` proves the test still exists, is unique and cites the case. It is **local feedback until the CI `unit` job log line is cited**; it never means `PASSED`. |
| `NOT_RUN` | No execution evidence exists. Out of scope for M6a, or a human run the founder owns. |

The browser column names the SM8 scenario that exercises the case in a real browser. A browser result counts **only from the CI `browser (chromium|firefox|webkit)` and `brand-memeskins` jobs**. Firefox and WebKit never count from a local run.

## 2. Checks that ran

Command results are from the cloud thread on 2026-12-06 and are feedback. The CI column is what counts.

| Check | Command | Result in this thread | CI job and log line |
|---|---|---|---|
| Acceptance suite | `node --conditions=react-server --import tsx --test apps/web/tests/studio-acceptance.test.ts` | PASS: 60 tests, 0 failed (58 cases, catalogue, proof and record tests) | `unit`: the `ok N - CF-xx: catalogued, anchored ...` lines (one per case) and the `proof:` and `record:` lines |
| Whole test suite | `npm test` | PASS, exit 0. `test:m0` (includes the whole Studio suite and the acceptance file): 578 tests, 0 failed, 0 skipped. `test:contracts` 75 of 75. `test:m2`: 885 tests, 704 passed, **181 skipped** (database-backed, `NOT_RUN` here). the remaining suites in the chain passed; the clone was unshallowed first, because the security-policy test needs the baseline commit | `unit` |
| Lint | `npm run lint` | PASS, exit 0 (Biome checked 611 files, 4 pre-existing warnings, none in this step) | `lint-typecheck` |
| Typecheck | `npm run typecheck` | PASS, exit 0 (the web app's `tests/**` are in its tsconfig) | `lint-typecheck` |
| Security audit | `npm run security:audit` | PASS, exit 0 (`ACCEPTED_WITH_DATED_WAIVER`, 0 findings in the unfiltered audit) | `security` |
| Security smoke | `node scripts/security-smoke.mjs` | **FAILS on a clean `main`**, before and after this step: `Unexpected unsafe surface in apps/web/tests/commerce-delivery.test.ts` (open PR #184 fixes it). None of this step's files contains a banned word (checked by grep); `security:audit` does not run the smoke | `unit` (the smoke test) |

Added CI time of this step: the acceptance file runs 60 tests in 0.8 s (measured locally), inside a `test:m0` run of 10.4 s for 578 tests. It adds no browser time, no build step and no workflow change.

## 3. Case table

One row per in-scope case of M6a-Plan section 9. The **scenario** and **screens** columns are generated from `apps/web/src/studio/fixtures/scenarios.ts`; the **unit proof** column is the test file and a distinctive fragment of the test title, checked by the acceptance suite (a renamed or deleted test fails it). `this file` means a proof written in `studio-acceptance.test.ts` because no earlier test cites the case.

| Case | Scenario | Screens | Unit proof | Browser proof (SM8, CI only) | Status |
|---|---|---|---|---|---|
| CF-01 | `standard-final-unqualified` | ST-00 ST-06 ST-08 | studio-engine-concepts.test.ts: authorize refused: no qualified Standard final (CF-01); studio-engine-finish.test.ts: final not offered at ask time (CF-01 after purchase) | none (unit only) | MOCK_UNIT_EVIDENCE |
| CF-02 | `apparel-route-unverified` | ST-00 ST-06 ST-08 | studio-engine-pre.test.ts: quote: a qualified Standard final and a downstream use give a quote the guard accepts | none (unit only) | MOCK_UNIT_EVIDENCE |
| CF-03 | `standard-revoked-before-authorize` | ST-06 ST-08 | studio-engine-concepts.test.ts: authorize refused: Standard final qualified at the offer and revoked before the press (CF-03); studio-engine-pre.test.ts: quote: a revoked qualification or a changed price makes the shown quote stale | none (unit only) | MOCK_UNIT_EVIDENCE |
| CF-04 | `director-ok-concept-unavailable` | ST-04 ST-05 ST-08 | studio-engine-concepts.test.ts: authorize refused: no qualified Standard final (CF-01), concept route unavailable (CF-04) | none (unit only) | MOCK_UNIT_EVIDENCE |
| CF-05 | `insufficient-credits` | ST-08 | studio-engine-concepts.test.ts: authorize refused: insufficient credits (CF-05); studio-engine-pre.test.ts: quote: an insufficient wallet still shows the quote | insufficient credits keep the authorize disabled | MOCK_UNIT_EVIDENCE |
| CF-06 | `topup-returns-to-changed-quote` | ST-08 | studio-engine-concepts.test.ts: authorize refused: insufficient credits (CF-05) keeps the quote visible; studio-engine-pre.test.ts: quote: a revoked qualification or a changed price makes the shown quote stale | insufficient credits ... a stale tab is refused | MOCK_UNIT_EVIDENCE |
| CF-07 | `sso-interrupted-before-consent` | ST-03 ST-08 | studio-engine-concepts.test.ts: authorize refused: not signed in (CF-07) | none (unit only) | MOCK_UNIT_EVIDENCE |
| CF-08 | `promo-two-devices` | ST-06 ST-07 | studio-engine-pre.test.ts: promo: two presses race for one claim; studio-engine-pre.test.ts: promo: a second project of the same owner cannot claim again | a free preview first, then the package quote | MOCK_UNIT_EVIDENCE |
| CF-09 | `promo-then-bundle` | ST-06 ST-07 ST-08 ST-11 | studio-engine-concepts.test.ts: authorize after a promo: the paid package is separate; studio-engine-pre.test.ts: promo: needs the simulated sign-in, takes one atomic claim | a free preview first, then the package quote | MOCK_UNIT_EVIDENCE |
| CF-10 | `promo-unknown-then-zero-charge` | ST-07 | studio-engine-pre.test.ts: promo: an unknown outcome and a failed persistence both end under review | none (unit only) | MOCK_UNIT_EVIDENCE |
| CF-11 | `promo-persistence-fails` | ST-07 | studio-engine-pre.test.ts: promo: an unknown outcome and a failed persistence both end under review; studio-engine-concepts.test.ts: a stored concept that cannot be saved (D-03, CF-11) | none (unit only) | MOCK_UNIT_EVIDENCE |
| CF-12 | `batch-0-1-2-3` | ST-09 ST-10 ST-11 | studio-engine-concepts.test.ts: batch: 0/3 to 3/3 are three independent cards | concepts go from 0 of 3 to 3 of 3 only through Advance | MOCK_UNIT_EVIDENCE |
| CF-13 | `two-persisted-third-zero-charge` | ST-10 | studio-engine-concepts.test.ts: one slot verified zero-charge (CF-13) | none (unit only) | MOCK_UNIT_EVIDENCE |
| CF-14 | `two-persisted-third-unknown` | ST-10 | studio-engine-concepts.test.ts: one slot unknown among three (CF-14) | an unknown slot keeps its hold | MOCK_UNIT_EVIDENCE |
| CF-15 | `three-stored-settlement-pending` | ST-11 | studio-engine-concepts.test.ts: 3/3 stored with settlement pending (CF-15) | none (unit only) | MOCK_UNIT_EVIDENCE |
| CF-16 | `skip-1-use-2` | ST-12 ST-13 | studio-engine-finish.test.ts: refinement: authorize runs one included slot with no quote | refinements are started, skipped and restored | MOCK_UNIT_EVIDENCE |
| CF-17 | `skip-both-reopen` | ST-12 ST-14 | studio-engine-finish.test.ts: refinement: skip and restore are reversible and idempotent | refinements are started, skipped and restored | MOCK_UNIT_EVIDENCE |
| CF-18 | `refinement-disliked` | ST-12 ST-13 ST-16 | studio-engine-finish.test.ts: open case: a disliked refinement is optional | none (unit only) | MOCK_UNIT_EVIDENCE |
| CF-19 | `switch-concept-after-branch` | ST-11 ST-12 ST-17 | studio-engine-finish.test.ts: refinement: a used slot stays bound to its source after the selection moves; studio-engine-finish.test.ts: history (ST-17): oldest first | a saved final can be used and reported, and the history keeps it | MOCK_UNIT_EVIDENCE |
| CF-20 | `edit-brief-after-approval` | ST-05 ST-08 ST-11 ST-12 | studio-engine-concepts.test.ts: a brief edit after the package is authorized is refused; studio-engine-pre.test.ts: brief edit after approval: a new plan is needed | none (unit only) | MOCK_UNIT_EVIDENCE |
| CF-21 | `final-quote-viewed-only` | ST-14 ST-16 | studio-engine-finish.test.ts: final quote (ST-14): a separate, itemised quote that shows the unused-slot notice BEFORE consent | the final quote shows its disclosure before the consent | MOCK_UNIT_EVIDENCE |
| CF-22 | `final-unknown` | ST-14 ST-16 | studio-engine-finish.test.ts: final unknown (CF-22, PE6-09) | an unknown final is reported as not confirmed | MOCK_UNIT_EVIDENCE |
| CF-23 | `final-uncharged-failure` | ST-16 | studio-engine-finish.test.ts: final verified uncharged failure (CF-23, PE6-08) | none (unit only) | MOCK_UNIT_EVIDENCE |
| CF-24 | `final-delivered-saved` | ST-16 ST-17 | studio-engine-finish.test.ts: final delivered (CF-24); studio-engine-finish.test.ts: use and save (CF-24) | a saved final can be used and reported | MOCK_UNIT_EVIDENCE |
| CF-25 | `final-objective-defect` | ST-16 | studio-engine-finish.test.ts: open case: records a person to look; it changes no receipt | a saved final can be used and reported | MOCK_UNIT_EVIDENCE |
| CF-26 | `final-aesthetic-complaint` | ST-16 | studio-engine-finish.test.ts: an aesthetic complaint about a final does not refund or reopen (CF-26) | none (unit only) | MOCK_UNIT_EVIDENCE |
| CF-27 | `billed-no-persisted-deliverable` | ST-16 | studio-engine-finish.test.ts: billed but no persisted deliverable (CF-27) | none (unit only) | MOCK_UNIT_EVIDENCE |
| CF-29 | `reconnect-two-devices` | ST-09 ST-10 ST-16 | studio-engine-finish.test.ts: two devices see the same project; studio-routes-post.test.ts: status, the finish views and the operation reads are read-only on two devices during a run | a reload during every running stage | MOCK_UNIT_EVIDENCE |
| CF-30 | `narrow-widths` | ST-05 ST-08 ST-10 ST-16 | this file | every screen of the journey fits 320x480, 390x568, 390x844 (axe, 200% text, reduced motion); keyboard-only path | MOCK_UNIT_EVIDENCE |
| CF-32 | `no-final-expiry-not-configured`, `final-forfeiture-notice` | ST-13 ST-14 | this file | none (unit only) | MOCK_UNIT_EVIDENCE |
| D-01 | `no-qualified-downstream-use` | ST-08 | studio-engine-concepts.test.ts: no downstream use (D-01) | none (unit only) | MOCK_UNIT_EVIDENCE |
| D-02 | `route-revoked-after-bundle-paid` | ST-09 ST-10 | studio-engine-concepts.test.ts: the concept route fails after authorization (D-02, PE6-13); studio-engine-finish.test.ts: the concept or final route is revoked after purchase (CF-03, D-02) | none (unit only) | MOCK_UNIT_EVIDENCE |
| D-03 | `billed-but-storage-failed` | ST-10 | studio-engine-concepts.test.ts: a stored concept that cannot be saved (D-03, CF-11) | none (unit only) | MOCK_UNIT_EVIDENCE |
| D-04 | `compare-partial-no-final` | ST-10 ST-11 | studio-engine-concepts.test.ts: select: refused before a package exists and at every partial state | none (unit only) | MOCK_UNIT_EVIDENCE |
| D-05 | `rights-unavailable-planning-works` | ST-05 ST-08 | studio-engine-concepts.test.ts: rights not eligible (D-05) | none (unit only) | MOCK_UNIT_EVIDENCE |
| D-06 | `final-forfeiture-notice` | ST-14 | this file | the final quote shows its disclosure before the consent | MOCK_UNIT_EVIDENCE |
| PE6-01 | `edit-brief-after-approval` | ST-05 ST-08 ST-11 ST-12 | studio-engine-pre.test.ts: director: one job per brief revision, no plan until an explicit advance; studio-engine-pre.test.ts: plan approval: freezes exactly three directions against the brief revision | none (unit only) | MOCK_UNIT_EVIDENCE |
| PE6-02 | `edit-brief-after-approval` | ST-05 ST-08 ST-11 ST-12 | studio-engine-concepts.test.ts: a plan approval alone never allocates a slot; studio-engine-pre.test.ts: plan approval: freezes exactly three directions against the brief revision | none (unit only) | MOCK_UNIT_EVIDENCE |
| PE6-08 | `final-uncharged-failure` | ST-16 | studio-engine-finish.test.ts: final verified uncharged failure (CF-23, PE6-08) | none (unit only) | MOCK_UNIT_EVIDENCE |
| PE6-09 | `final-unknown` | ST-14 ST-16 | studio-engine-finish.test.ts: final unknown (CF-22, PE6-09) | an unknown final is reported as not confirmed | MOCK_UNIT_EVIDENCE |
| PE6-10 | `promo-persistence-fails` | ST-07 | studio-engine-pre.test.ts: promo: an unknown outcome and a failed persistence both end under review | none (unit only) | MOCK_UNIT_EVIDENCE |
| PE6-11 | `director-quota-reached` | ST-04 | studio-engine-pre.test.ts: director: quota reached leaves a saved brief | none (unit only) | MOCK_UNIT_EVIDENCE |
| PE6-12 | `director-ok-concept-unavailable` | ST-04 ST-05 ST-08 | studio-engine-concepts.test.ts: authorize refused: no qualified Standard final (CF-01), concept route unavailable (CF-04) | none (unit only) | MOCK_UNIT_EVIDENCE |
| PE6-13 | `route-revoked-after-bundle-paid` | ST-09 ST-10 | studio-engine-concepts.test.ts: the concept route fails after authorization (D-02, PE6-13) | none (unit only) | MOCK_UNIT_EVIDENCE |
| PE6-17 | `refinement-disliked` | ST-12 ST-13 ST-16 | studio-engine-finish.test.ts: open case: a disliked refinement is optional, opens a note, and keeps the slot used (CF-18, PE6-17) | none (unit only) | MOCK_UNIT_EVIDENCE |
| PE6-19 | `switch-concept-after-branch` | ST-11 ST-12 ST-17 | studio-engine-finish.test.ts: refinement: a used slot stays bound to its source after the selection moves; studio-engine-finish.test.ts: history (ST-17): oldest first | none (unit only) | MOCK_UNIT_EVIDENCE |
| PE6-21 | `strict-public-boundaries` | ST-08 ST-16 | this file | none (unit only) | MOCK_UNIT_EVIDENCE |
| PE6-23 | `revised-final-uncharged-failure` | ST-16 | studio-engine-finish.test.ts: a revised final: priced separately, never reopens the closed package | none (unit only) | MOCK_UNIT_EVIDENCE |
| PE6-25 | `strict-public-boundaries` | ST-08 ST-16 | this file | none (unit only) | MOCK_UNIT_EVIDENCE |

## 4. Out of scope, left `NOT_RUN`

| Case | Reason | Status |
|---|---|---|
| CF-28 | Staff RBAC and remedies belong to M8a. | NOT_RUN |
| CF-31 | A documentation statement, repeated here: **visual approval is separate from backend acceptance.** The founder's approval of how the Studio looks (Design Release 1.1) is not evidence that any backend, provider, ledger or entitlement works. Nothing in M6a can produce it. | NOT_RUN |
| PE6-18 | Audited remedy execution belongs to M8a. | NOT_RUN |
| PE6-24 | Remedy replay belongs to M8a. | NOT_RUN |
| PE6-25:staff | The staff half of PE6-25 (the staff projection) belongs to M8a. Only the customer half is in scope and runs above. | NOT_RUN |

The recovery cases PE6-03 to 07, 14 to 16, 20 and 22 belong to the editor, account and commerce milestones and are not catalogued here.

## 5. What the mock does that production must not copy

These are recorded so no reader mistakes mock behaviour for a product decision. None is a defect to fix in M6a.

- **CF-13, same-slot retry.** There is no retry command. A verified zero-charge failure follows the support-case path; a second `authorize_bundle` with a new key is refused. The founder's decision (CF-13 keeps safe behaviour) is recorded in ADR-0026. Revisited at M6b with real provider evidence.
- **CF-20, brief edit after purchase.** Refused with `WRONG_STAGE`. A post-purchase new-plan branch is not modelled. Revisited at M6b.
- **CF-32 and D-06, final terms.** Every terms version is the placeholder `mock-terms-not-approved`. The golden variant `Terms not approved` shows the paid flow blocked, but the mock engine's own final quote stays authorizable so the journey can be walked. No expiry value, closure wording or price is invented; real terms are a founder and M6b decision.
- **Quote expiry is not modelled.** There is no clock, so `QUOTE_EXPIRED` is shown only by a golden variant. Staleness comes from the plan, the capability snapshot and the price policy.
- **"Two devices" in the promo race (CF-08)** is two concurrent presses by one owner: exactly one wins.
- **State is per process.** The in-memory store gives idempotency and reconnect inside one server process only. No deployment receives `M6A_STUDIO_MOCK`; a hosted walkthrough needs the durable adapter (plan deferred item a, question Q4).
- **The mock wallet is a fixture** and says nothing about credits working across brands (Q6).

## 6. NOT RUN

Everything in this list has no execution evidence from this step.

| Item | Why it did not run |
|---|---|
| Firefox and WebKit runs of every SM8 scenario | CI only. A local result is feedback and never counts. |
| Chromium run of the SM8 scenarios as evidence | Counts only from the CI `browser (chromium)` job. |
| `BRAND=memeskins` main-path run | Counts only from the CI `brand-memeskins` job. |
| Screen-reader pass on the Studio (B4-style) | Human run, founder-owned: checklist section 2. |
| Founder keyboard-only and 200% text walkthrough on a real device | Human run: checklist section 1. |
| Copy-placeholder review | Founder-owned: checklist section 3. |
| Durable-adapter decision (Q4) | Founder decision: checklist section 4. |
| Database-backed tests | None exist for M6a: the mock has no database. |
| Real generation, real rights evidence, real receipts, real identity race | M6b and later. |

## 7. Proposed ACC effects (proposal only; the coordinator writes, the founder decides)

From M6a-Plan section 10. **No row is claimed `PASSED`.** `docs/technical/20-acceptance-matrix.md` is a protected file and this step does not edit it.

| Row | Today | After CI evidence of this record | Still open |
|---|---|---|---|
| ACC-UXC-01 to ACC-UXC-06 | NOT_RUN | mock evidence executed per row (screens, snapshots, negative fixtures, responsive and keyboard runs, route and deep-link fixtures) | the human keyboard and screen-reader runs (checklist sections 1 and 2) |
| ACC-37 | NOT_RUN | Studio half (ST-00 to ST-17) at mock level; the ED, CO, AC, GA and AD families are not covered | the non-Studio screens |
| ACC-13 | NOT_STARTED | IN_PROGRESS, mock only (one brief from both entries, 3 concepts, 2 refinements, version history) | real generation, M6b |
| ACC-28, ACC-30, ACC-31, ACC-34 | NOT_RUN | mock-level contribution recorded; not passed | real identity race (M1b with the M7 S4 claim table), real R2 failure recovery, real receipts |
| ACC-29, ACC-32, ACC-33, ACC-35, ACC-36 | BLOCKED | unchanged | model and rights evidence, expiry and forfeiture policy, final terms, M8a, an approved remedy |
| ACC-39 | NOT_RUN | unchanged: founder visual approval is separate from backend acceptance (CF-31) | |

The M1b and M3 rows do not move.

## 8. Rollback

Revert the pull request. It adds one test file and two documents; nothing is deployed, stored or migrated, and no flag, workflow, dependency, contract or protected file is touched.
