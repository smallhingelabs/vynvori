# M8a plan — minimal paid-AI operational support (W3, gated), with an M8b outline

Status: **PROPOSED, revision 2 (reconciled, see the record below). Not approved. A plan is not permission to implement.** The founder lifted the W3 gate for M8a on 2026-12-03, "synthetic and closed" (section 0); the lift does not approve this plan or any step, and no M1b, M3 or ACC row changes (registry authority rule 2). Author: M8a plan thread (docs only), started by the coordinator. Base: `main` @ `b3239f8` (after #80). Date: 2026-12-03.

Authority: none granted yet. The ADR number, the migration journal, the ledger and composition migration numbers, the advisory-lock key, the contracts grant and the `.env.example` key names are **requested in section 14 and not allocated**; the coordinator allocates them in the registry. This document changes no code, schema, flag, workflow, dependency, contract, `.env.example` or protected file. It is one new file.

> **Reconciliation record (2026-12-03).** Revision 2 applies the M8a row of section 6 of [Plans-Reconciliation-2026-12.md](Plans-Reconciliation-2026-12.md) (merged in #93) and records the founder's gate decision. It changes: (1) the ADR number is **ADR-0027** (ADR-0025 is the storefront id tag, ADR-0026 is M6a), as allocated by the coordinator on 2026-12-03; (2) the support journal advisory-lock key is **8** (the plan suggested 6; 5 is M4's commerce journal and 6 is M5's production journal, both reserved); (3) `SUPPORT_LIMIT_*` is renamed `M8A_LIMIT_*` and the permission `hold:resolve` is renamed `reconciliation:resolve`, because "hold" also means M5's production hold (C-11, C-12); (4) SA2 is the **one** staff foundation and carries from the start the permissions M5 and M8b need, which M5 consumes through an adapter (C-01); (5) SA6 starts after M7 S10, S11 and S12, and its ledger migration is **`0011`** (G-10); (6) SA5 states the order-notice gap (G-03); (7) D14's static import rule allows M5's QA routes to import the staff module; (8) the question ids map to the reconciliation: Q1 is Q-02, and Q3 and Q9 are Q-08. **Left as written on purpose:** the SA1 and SA2 rows and briefs, which running threads work from; where they differ from this record, this record governs the numbers and names above. Nothing here is approved, and the plan has had no independent review.

> **CI names (2026-11-27, PR #42).** One `ci.yml` with jobs `changes`, `integrity`, `lint-typecheck`, `unit`, `build`, `security`, `db-integration`, `container` and `browser (chromium|firefox|webkit)`. `db-integration` is the only job that counts as database evidence; Firefox and WebKit count only from the `browser` jobs; local runs are `NOT_RUN`.

## 0. The gate: what blocks M8a today, and what the founder must provide

Doc 15 and the registry disagree about when M8a may start, and the work is useless for money until the founder supplies values that no thread may invent.

| Source | What it says about M8a | Today |
|---|---|---|
| [Doc 15](../technical/15-implementation-milestones.md), M8a and the graph | Depends on **M2 + M1b + M7 contracts**. "Blocking for any live paid image generation." Numeric maximum hold, response and remedy policies "must be approved before live M6b". M8a feeds M6b and M9 | M2 synthetic PASSED. M1b local implementation merged, flag off, **not PASSED**. M7 contracts and ledger core merged (S1 to S9) |
| [Registry](ORCHESTRATION-REGISTRY.md) wave plan, W3 row | W3 = M5, M7 top-ups, M8a, M8b; prerequisites "M4 (and M6a for M8b)"; status **blocked**. W2 (M4, M6a) is itself blocked by "M1b PASSED and M3 PASSED" | M3 is "local closure complete, not PASSED" (B4 and B5 outstanding). M4 and M6a are not started |
| [Progress ledger](MILESTONE-PROGRESS.md) | M8a NOT_STARTED, "M2+M1b+M7 contracts; before paid AI" | unchanged |
| Registry hard gates | Definer-only command path, append-only close and delivery evidence, dedicated roles, no real credit grant source: all required **before any non-synthetic ledger rollout** | Owed to M7 follow-up steps that are not merged at the base commit |

**Plain reading.** Under the registry row M8a cannot start until M4 exists, which means after launch. Under doc 15 alone it needs only M1b, M2 and the M7 contracts. M8a does not need M4 for most of its work. Only the Medusa refund leg of a remedy needs M4, and that leg stays a closed port here (section 5, D7). The plan is therefore built so that nearly every step runs on a **synthetic ledger and a synthetic staff directory**: no real identity provider, no real notification provider, no cloud, no real credits, no provider call.

**Founder decision (omor). Made on 2026-12-03: "Lift W2 for M6a mock and W3 for M8a, synthetic and closed", which is option A below for M8a.** The registry decisions-log row is the coordinator's records PR. M4, M5 and M6b stay blocked. The M7 hard gates still bind SA6. The text below is kept as the question that was asked.

| Option | Effect | Recommendation |
|---|---|---|
| **A. Lift W3 for M8a only, library, schema and closed routes only, as scoped here** | M8a steps may start in the order of section 6. M4, M5 and M6b stay blocked. Every route and screen stays closed (section 2, constraint 3). No M1b, M3 or ACC row changes. The M7 hard gates still bind: the ledger-side step SA6 cannot start until the definer-only command path and the append-only evidence record from M7 are merged | **Recommended.** The work is safe, additive and synthetic, doc 15 already allows it, and M6b cannot be considered until it exists. It also gives the founder the staff identity foundation that M3 (quarantine release) and M5 (QA) both need |
| B. Keep W3 as written | M8a waits for M4. No work | Safe, but the quarantine release path, the hold-resolution design and the staff foundation stay unbuilt until after launch |
| C. Lift for the staff foundation and the case core only (SA1 to SA5) | Staff grants, cases, policy, notifications exist. No ledger, composition or remedy change | A fair middle path if the founder wants every cross-journal step held back until the M7 hard gates merge |

What lifting does **not** do: it marks no gate passed, sets no flag, allows no provider call, no real credit and no deployment, and does not start M6b. Synthetic results can never be cited as evidence for ACC-35 or any "numeric SLA, operator, terms" gate.

**What omor must provide before M8a can count for anything** (none of it is invented here; section 12 lists each value, section 13 the questions):

1. The gate decision above.
2. The numeric operating values: maximum reconciliation-hold duration, first-response deadline, remedy decision deadline, escalation thresholds, and the other rows of section 12.
3. The named operators and the role matrix. The first staff grants are founder-executed.
4. The approved post-closure remedy terms (F-R04 Option A): eligibility, caps, consent and consumer-rights rules (doc 06, doc 22).
5. The notification channel decision and, if email, a provider (a dependency decision).
6. Per-storefront notice wording that names the seller. Only the umbrella name recorded by the founder on 2026-12-03 is known (TCM, registered as 4traders Pty Ltd, Australia). Nothing else about the entity is assumed.
7. Executing the support roles and grants on a real database, and the M7 roles and grants, when a non-synthetic rollout is wanted (founder action).

## 1. Objective, scope and outcome

**Objective (doc 15, M8a; doc 11 "Paid AI support"; doc 19 "Mandatory paid AI customer and operator notifications").** Build the operational support layer that any live paid AI needs: durable quality, billing and reconciliation **cases** with owner and staff authorization; customer-safe case status and receipts; an operator assignment inbox; customer notices with an immutable delivery log; trace correlation; audited remedy **authority and dry-run** commands with linked Medusa and Neon reconciliation design; provider billing reconciliation screens; and escalation against an approved SLA. All of it works on synthetic data and stays closed.

**In scope**

- A staff identity foundation (grants, roles, storefront scope, audit) that denies by default (D3).
- Cases: customer intake, system intake from unknown holds, persistence failures, route loss and partial bundles, a state machine, immutable evidence, assignment, customer-safe status (D4).
- A policy-version table with **no numeric values** and deadlines computed only from an approved version (D10).
- Notifications: versioned templates, an immutable, replay-safe delivery log, an in-app notice read model, and a transport port that is absent until the founder chooses a channel (D9).
- Hold resolution in the ledger through an **attested, evidence-gated command** (the "remedy milestone" work M7 deferred) and the binding of `reconciled_*` evidence to a reconciliation decision record (D5, D6).
- Billing reconciliation read model and commands (staff only) (D6).
- Remedy authorization, execution state and **dry runs** (D7). Live execution stays blocked.
- A human release path for a quarantined asset (the M3 open item) (D8).
- Closed HTTP routes and screens for customers and staff, report-only monitoring finders, runbooks, and an acceptance and drill suite (sections 6 and 7).

**Out of scope (named so nobody builds it by accident)**

- Any provider adapter or provider call, any blind or automatic retry, any timer that releases, settles or expires a hold (AGENTS rule 7; doc 22).
- Live remedy issuance, any real credit grant source, any Medusa refund, top-up or capture (M4, hard gate "no real credit grant source").
- Billable AI execution, quotes, pricing, model qualification (M6a, M6b, M7).
- Print QA, proofs, partner release, shipment projections (M5). M8a supplies the **shared staff foundation** M5 also needs (section 15).
- Gallery, analytics dashboards, newsletters (M8b; outline in section 16).
- Real SSO, real staff identity provisioning in central auth (M1b acceptance; founder).
- Any `VYNVORI_*` flag set true. M8a adds **no** feature flag (section 2, constraint 3).
- Anything that edits `docs/technical/00` to `25`, the reference contracts or the acceptance matrix.

**Outcome of the whole milestone.** Code-complete, closed, synthetic-evidenced. ACC-35 stays `BLOCKED` (numeric SLA, named operators, terms); the proposed effect is `IN_PROGRESS` with executed drill evidence (section 9). M6b stays blocked until the founder supplies the section 12 values and the real-database rollout of the roles and grants.

## 2. Hard constraints (copy into every worker brief)

1. **System of record.** Neon and Drizzle own cases, staff grants, notifications, policy versions, remedy records, reconciliation decisions, the ledger and the composition store. Never write to the Medusa database from `packages/db`. Cross-system references are text ids; no foreign key to Medusa.
2. **No invented values.** No SLA, hold duration, response or remedy deadline, escalation threshold, compensation cap, eligibility rule, retry count, rate limit, evidence size cap, step-up age, two-person threshold, price, credit amount, operator name, provider name or notice legal text. Production code holds typed config and ports with **no values**; unset closes the capability. Numeric fixtures exist only in `tests/`, are named `SYNTHETIC_*`, and are never exported from `src/`.
3. **Closed by default; no flag.** Every route, screen and command answers closed (`404`, or `503` with a coarse code) unless a deployment gate key is set. The gate key is a non-`VYNVORI_` name (as `M3_SCAN_ADAPTER` and `M6A_STUDIO_MOCK`), proposed as `M8A_SUPPORT_ROUTES`, requested as a commented key name only. M8a adds no entry to `featureDefaults`; the paid-AI flags stay false and paid AI stays blocked by the absent approved policy (D10) and the absent M6b.
4. **No uncontrolled billable retry.** No code path calls a provider. An unknown outcome stays held until a human resolves it from authoritative evidence. Replaying a **support** command with the same idempotency key is safe and expected.
5. **Identity.** Customers and staff are keyed by verified `issuer + subject` through `vynvori_identity.profiles(id)`. Never email, never a Medusa customer id, never a browser-supplied role. A central SSO identity or email domain grants no staff power (M1a, doc 03).
6. **Staff authority.** Absent port means deny. Every staff action is a command with a fresh grant check, an expected revision, an idempotency key and an immutable audit row. Staff cannot act on their own cases.
7. **Definer-only from the first migration.** Case state, remedy and reconciliation writes go through narrow `SECURITY DEFINER` functions owned by a dedicated `NOLOGIN` role with a pinned `search_path`, so the runtime role has no direct write on those state tables. This is the registry lesson of M7 S5 to S7, applied from day one (as M5 D11 does).
8. **Ledger and composition are changed only by their own journals.** M8a never writes the ledger or the composition tables from the support journal. It calls narrow attested functions that those journals expose to one dedicated caller (D5).
9. **Migrations.** Non-destructive and additive, each with a documented, **tested** rollback (up, down, up; the down script refuses while rows exist; "restore from backup" for real data, as in ADR-0021 and ADR-0022).
10. **No passed rows without evidence.** Postgres tests count only from `db-integration`. A check that did not run is reported `NOT_RUN`.
11. **Lanes.** Not granted: dependencies and `package-lock.json`, `security/**`, `scripts/security/**`, `.github/workflows/**`, protected files (including `docs/technical/20-acceptance-matrix.md`), `MILESTONE-PROGRESS.md`, the registry, `docs/technical/00` to `25`, the reference contracts, `packages/shared`, and any journal, ADR number or lock key not allocated in the registry. Granted per step only as section 14 records.
12. **Stop and escalate** (AGENTS.md): any numeric business value is needed; a dependency (an email provider SDK, a queue); a CI, workflow or security-policy change; a contract conflict with a canonical document; a step that needs the ledger or composition journal without its grant; the Medusa Admin extension mechanism differs from the docs; an M7 hard gate is not met; any question of staff identity trust.

## 3. Cloud-sandbox facts (verbatim block for every brief)

- No Docker daemon and no live databases in sessions; no GCP, Neon, R2 or Vercel access. A throwaway loopback PostgreSQL from locally installed binaries is feedback only and its results are reported `NOT_RUN`; only `db-integration` counts.
- Containers are ephemeral and isolated: only pushed work exists. One designated branch per thread. Commit and push in progress.
- `npm ci` before any check. Before reporting a PR ready: `npm run lint`, `npm run typecheck`, `npm test`, `npm run security:audit`, and the affected suites. Paste the summary lines.
- Only the skills and commands listed in `.claude/VENDORED.md` exist. There is no `/security-scan`: use `npm run smoke:security`, `npm run security:audit`, the `security-review` skill and the `security-reviewer` agent.
- Never set a `VYNVORI_*` flag true; never add credentials, real customer data, private art or a real staff identity to the repository.

## 4. Verified repository findings (read on `main` @ `b3239f8`)

| # | Finding | Consequence for the plan |
|---|---|---|
| F1 | There is **no staff code anywhere**: no staff table, port or route. Contracts mention staff only as ids in `InternalRemedyAuthorizationCommandV1` and `RemedyExecutionInternalV1` (`packages/contracts/src/internal.ts`). [M1a-bridge-integration-contract.md](M1a-bridge-integration-contract.md) defines `StaffAuthorizationV1.require({ session, permission: "qa:review" \| "qa:approve" \| "support:read", resourceId })` and says staff authorization needs a fresh VYNVORI product grant, never central customer identity or an email domain | SA2 builds the foundation. Permissions are extended additively (D3); the M1a document is not edited |
| F2 | Contracts already carry the customer side: `SupportCaseViewV1` (kinds `financial_reconciliation`, `quality_issue`, `lost_capability`, `partial_bundle`; states `open`, `under_review`, `remedy_pending`, `resolved`), `CustomerRemedyStatusV1` (strict, allow-listed, `originalPackageRemainsClosed: true`), `supportCaseId` on recovery and order views, and the internal remedy command and execution schemas with `remedyKind` in `replacement_service`, `credit_adjustment`, `monetary_refund` | Public shapes are reused unchanged. Internal case types go in a new `server-only` module (D1), as `ledger-internal.ts` did |
| F3 | The ledger already holds the hold side: reservation state `reconciliation_hold` with the held bucket, entry kinds `grant`, `reserve`, `release`, `settle`, `hold` only. M7 D2 and D6 **deferred** hold-resolution entries and any entry into or out of `operator_remedy` "to the remedy milestone". `DEFERRED_CAPABILITIES` lists `remedy_execution` with owner "remedy milestone (blocked per doc 06)". S8 ships `checkWalletInvariants` and `findOrphanedReservations` (report only, cut-off a required argument) | SA6 is that milestone's ledger migration. It must update the S8 manifests (`EXPECTED_TRIGGERS`, `EXPECTED_FUNCTION_BODIES`) in the same PR (registry rule) |
| F4 | Registry hard gates carried by M7 and not yet closed in code at the base commit: definer-only path for authorize, dispatch, release, settle and hold; append-only close and delivery evidence; dedicated owner, vendor-cost and checker roles; no real credit grant source; S4 follow-up (a): bind promo events to command kinds and bind the `reconciled_*` evidence kinds to a reconciliation actor "together with M6b/M8a" | SA6 starts only after the definer-only path and the evidence record are merged. SA7 supplies the reconciliation actor and record the S4 follow-up names |
| F5 | `vendor_cost_evidence` exists with **no FK to the ledger**, is granted to a dedicated internal role and never to the runtime role (registry decision 2026-11-28). The S9 grants proposal ([M7-Runtime-Grants-Proposal.md](M7-Runtime-Grants-Proposal.md)) is a proposal, **not applied** to any database | The billing reconciliation read model (SA7) needs its own narrow read path to vendor cost under a `finance` permission and a dedicated role. It never widens the runtime role. Roles are requested in M8a's own grants proposal (SA13) |
| F6 | M3 closure follow-up: `quarantined` is terminal in the `0002` composition trigger ("never auto-released"); a timed-out scan is quarantined and "a human reconciles before any re-check"; the registry records **no release path** as an accepted W1 open item. The composition journal is at `0002`; `0003` (storefront tag, ADR-0025) is in an open PR (#85) | SA9 needs a composition migration and a staff identity. It requests a grant from the M3 track and starts after #85 and the other composition work have fixed the next number |
| F7 | `packages/shared` `featureDefaults` has 13 flags, all false, and none for support or remedy | No new flag (constraint 3). A founder option to add one is Q11 |
| F8 | No notification, outbox, case or staff table exists. `integration_outbox` and `integration_inbox` are rows in doc 04 only; M4's open plan proposes a commerce journal with an inbox and outbox | M8a keeps its own small `support_outbox` inside its journal (D9) and does not depend on M4's tables |
| F9 | `apps/web` has no `/staff`, `/account/support` or `/api/v1/support` route. The M6a plan (open PR #84) builds **mock** case routes under `/api/v1/studio/projects/[id]/cases` behind a mock switch | M8a puts real customer routes at `/api/v1/support/cases` (doc 25 candidate for ST-09/10) to avoid editing M6a's route files. The studio-path aliases of doc 16 are added by M6b when the mock switch goes (section 15) |
| F10 | The M5 plan (open PR #83) also designs staff authorization (`StaffDirectoryPort`, role matrix of doc 11, step-up marker) in `packages/commerce` | One staff foundation, not two. SA2 owns the port and table; M5 should consume it (section 15, Q9) |
| F11 | Doc 04 lists `quality_cases` (customer, project, operation, issue class, evidence, state, assigned operator, notification audit, authorized remedy record) and `financial_receipts`; doc 16 lists `POST /api/v1/studio/projects/:id/cases` and `GET .../cases/:caseId`; doc 25 lists `POST /api/v1/support/cases` and `reconciliation_cases` | The ADR picks table names (D4) and records the path choice of F9. Both documents say "candidate"; neither is edited |
| F12 | Satellite storefronts (decisions log 2026-12-03): one identity, one wallet, one human queue, a storefront tag on everything. ADR-0025 (open PR #85) adds `storefront_id` to compositions and assets only | M8a tables carry `storefront_id` from their first migration and copy the **merged** ADR-0025 column shape. If ADR-0025 is not merged when SA1 starts, SA1 stops and asks (D12) |
| F13 | `db-integration` runs Postgres with `max_connections = 250`, 20 held back, so at most 230 combined; M7 declares about 112 for one file and about 7 per other ledger file; M3 closure 20 plus 5 per file; the registry calls the budget tight | M8a declares its peaks in D15 and records the CI-measured number at close |

## 5. Design decisions (proposed content of the M8a ADR)

The founder may override any decision at plan review. Items marked **SC** are security-critical (section 10).

**D1 Contracts.** One new `server-only` module `packages/contracts/src/support-internal.ts`, exported as `./support-internal` and **not** in the public barrel, holding: the staff permission set and role map, `StaffAssertionV1`, internal case kind, state and event types, the case state graph and its mapping to the public `SupportCaseViewV1` state, notification template keys and intent types, `SupportPolicyVersionV1`, `ReconciliationDecisionV1`, `HoldResolutionEvidenceV1`, `QuarantineReleaseDecisionV1`, and the port interfaces `StaffDirectoryPort`, `NotificationTransportPort`, `RemedyExecutorPort`, `ProviderOutcomeEvidencePort` (reused from M7). Customer shapes (`SupportCaseViewV1`, `CustomerRemedyStatusV1`) are reused unchanged. Root-owned files (`state-machines.ts` Plane graphs, `operations.ts` package state) are not edited; the case graph lives in the new module, and promoting it to Plane code is a root decision.

**D2 Three authority planes.** *Customer*: the authenticated owner may open a case, add evidence and a message, and read a customer-safe status; it can cause **no** balance, slot, package, remedy or hold change (PE6-17). *Staff*: a staff command needs a current grant with the exact permission and storefront scope (D3). *System*: a named component may open a case from an observed fact (an unknown hold, a persistence failure, a revoked route, a partial bundle) and may enqueue a notification; it cannot decide a case. A case never moves money. Money moves only through the ledger commands of D6 and D7.

**D3 Staff identity (SC).** `staff_grants` and append-only `staff_grant_events` in the support journal. A grant binds `profiles(id)` (issuer plus subject), a role in `support`, `qa_reviewer`, `fulfilment_operator`, `finance_analyst`, `administrator` (doc 11), an explicit permission set, a storefront scope list, a policy version and a validity window. Permissions for M8a, additive to the M1a `support:read` and prefixed by domain (reconciliation C-11): `case:read`, `case:read_evidence`, `case:assign`, `case:decide`, `case:escalate`, `reconciliation:resolve` (formerly `hold:resolve`; "hold" also names M5's production hold, which is `production:hold`), `billing:view_vendor_cost`, `remedy:authorize`, `remedy:execute`, `asset:release_quarantine`, `staff:admin`. **This is the shared staff foundation (reconciliation C-01, R2):** SA2 also carries from the start the permissions M5 and M8b need, namely `qa:review`, `qa:approve`, `production:release`, `production:hold`, `asset:view_private`, `shipping:edit_rate_table` and `gallery:moderate`, so that M5 S8 can be a thin adapter over SA2's `requireStaff` and `StaffAssertionV1` and no second staff table, role map, step-up or audit store exists. The step-up maximum age is one founder value whose key this foundation owns (proposed name `M8A_STAFF_STEP_UP_MAX_AGE_SECONDS`), used by M5. There is **no route** that creates a grant: grants are founder-executed through an operator procedure in the SA13 grants proposal, and the table starts empty. Effective authority is read fresh on every command (no cached claim, no browser role). Revocation takes effect on the next command. An action that the founder marks as step-up-required is denied unless the session carries a step-up marker younger than a maximum age that is a founder value (unset means deny). A staff member can never decide, resolve or authorize on a case whose owner is that same `profiles.id`. A two-person rule for high-value or hold-resolving decisions is a typed policy with no value (unset means single-person only where the founder allows it, see Q4). Every denial and every action writes an audit row. `StaffDirectoryPort` absent means deny.

**D4 Cases and the state machine (SC).** Tables: `support_cases` (case id, owner `profiles(id)`, `storefront_id`, internal kind, state, revision, operation, project and package text ids, source kind and ref, policy version, timestamps), `case_events` (append-only; each state change, actor kind and actor reference, reason code, evidence refs), `case_evidence` (append-only; kind, reference, sha256 where a hash exists, who added it), `case_assignments` (one active assignee, append-only history). Internal kinds map onto the four public kinds (`provider_unknown` and `persistence_failure` to `financial_reconciliation`, `route_revoked` to `lost_capability`, `bundle_partial` to `partial_bundle`, `quality_issue` and `quarantine_review` as named). Internal states (final list in the ADR): `open`, `triaged`, `assigned`, `under_review`, `awaiting_customer`, `reconciling`, `remedy_pending`, `resolved_upheld`, `resolved_not_upheld`, `resolved_no_action`, mapped to the public `open`, `under_review`, `remedy_pending`, `resolved`. Rules: state changes only through definer functions with an expected-revision compare-and-swap; an idempotent case id per `(user, operation, kind)` while open; a system case is idempotent on `(source_kind, source_ref)`; a closed case never reopens (a new case links to it); evidence and events are immutable; the customer view is built from an allow-list and never carries provider cost, staff ids, internal evidence, idempotency keys or the case's internal notes (PE6-25).

**D5 The attested-command pattern for other journals (SC).** The ledger and the composition store must not trust a caller's say-so, and they cannot read the support journal's staff table without creating a journal cycle. The pattern: the support journal verifies the staff grant and writes the decision and audit rows, then calls **one narrow definer function in the target journal** whose `EXECUTE` is granted to **one** dedicated support-definer role and to nobody else. The target function re-validates every domain precondition itself (owner, reservation state, frozen amounts, asset hash and status), stores the attested actor reference and the decision id as text on its own append-only record, and never accepts an amount, a state or a time from the caller. The target journal therefore proves "this effect carries a decision made by a granted staff actor" without reading support tables. The role has no members, cannot be assumed by the runtime role, and is created and attached only by the founder (SA13 proposal). This is the S2 and S5 definer lesson applied across journals; the ADR must record the executed negative tests (a runtime role calling the target function directly fails; a forged decision id fails).

**D6 Hold resolution and reconciliation (SC).** Resolution outcomes are **only** the two Plane B authoritative ones (doc 22): `reconciled_delivered` (the hold's reservation settles at its frozen `charge_units` and the remainder returns to `available`, as an ordinary settle does) and `reconciled_uncharged_failure` (the full hold releases to `available`). Anything else leaves the hold in place and escalates to a human case. A resolution decision must cite an evidence record that `ProviderOutcomeEvidencePort` returns (absent port means deny), re-validated by the ledger with `canMarkOperationDelivered` for a delivery or the verified-zero-charge shape for a release. A provider invoice, a cost message or an operator's assertion alone is never evidence (doc 22). The ledger stores the decision id, the attested staff reference, the evidence kind and reference on the entry. No timer, no sweeper, no auto-release. The new ledger entry kinds (candidates `hold_settle`, `hold_release`; whether `operator_remedy` is a distinct state step is decided in the ADR addendum) relax the D2 sign-pattern CHECK additively, and the migration updates the S8 manifests in the same PR. The same record binds the promo `claim_unknown → consumed | verified_uncharged_failure` edges (S4 follow-up (a)): the `reconciled_*` evidence kinds accept only a reference to an existing reconciliation decision. The support journal adds `reconciliation_decisions` (append-only: decision id, case id, subject reservation or promo claim, outcome, evidence ref, staff grant ref, optional second approver) and the staff read model for reconciliation screens: held and orphaned reservations (from the S8 finders), unpersisted artifacts, provider outcome evidence, and, under `billing:view_vendor_cost` and a dedicated read role, vendor cost evidence. The reconciliation screen shows customer amounts held, settled and released; vendor cost appears only to that permission (doc 19, doc 22).

**D7 Remedy authority and dry runs (SC).** Founder policy F-R04 Option A is approved and live execution is blocked until terms exist (doc 06, doc 22). M8a builds the **authority** and a **dry run** and nothing live. `remedy_decisions` (append-only) holds the `InternalRemedyAuthorizationCommandV1` payload, its canonical hash, the scoped idempotency key, `UNIQUE (case_id, remedy_decision_id)` and `UNIQUE (scope, idempotency_key)`; a replay with the same key and the same hash returns the prior effect, a changed payload conflicts, and at most one compensating effect exists per approved decision (PE6-24). The authorization needs: a case in `remedy_pending`, an `upheld` disposition, a staff grant with `remedy:authorize`, the approved remedy policy version and operational terms version (both unset today, so the command fails closed with `TERMS_NOT_APPROVED`), a customer notice plan, and customer consent where the policy requires it. The original package stays closed and unchanged (`originalPackageRemainsClosed` is a literal in the contract). `RemedyExecutorPort` has a **dry-run implementation only**: it computes the intended effect, writes a `remedy_dry_runs` row, and changes no ledger, entitlement or Medusa state. Live executors are absent, so execution is denied. The three kinds: *credit adjustment* needs a registered ledger grant source of kind `remedy_adjustment`, which the registry hard gate forbids until grant writes sit behind a definer command bound to verified evidence, so it stays closed; *replacement service* needs an entitlement record that belongs to M6b or a later ledger step; *monetary refund* needs the M4 Medusa refund adapter. The linked-idempotency design between the Medusa refund and the Neon credit or entitlement, and the reconciliation of the two, is written into the ADR and tested only against fakes. Customer projection is `CustomerRemedyStatusV1` and nothing more (PE6-25).

**D8 Quarantine release path (SC).** Closes the accepted M3-F2 open item without weakening the scan policy. A staff member with `asset:release_quarantine` and an open `quarantine_review` case records a decision on a quarantined asset. The only outcomes are `confirmed_threat` (the asset stays quarantined for good, the case resolves) and `released_for_rescan` (a new composition-journal edge allows `quarantined → pending` **only** with a reference to such a decision, and the normal scan boundary then runs again). **A human can never mark an asset `clean`**: cleanliness stays the scan's verdict, so AGENTS rule 7 and the ADR-0022 "never auto-released" rule hold, and ACC-07 stays not passed. A timed-out scan (`scan_timeout`) is the typical case: the human reconciles first, then a re-check is allowed. The composition effect uses the D5 pattern, its trigger takes the per-asset lock first (ADR-0022), and the edge exists only through the definer function. Retention (nothing deletes quarantined objects) is unchanged. Per-storefront scope applies.

**D9 Notifications.** A transactional `support_outbox` row is written in the same transaction as the case event that needs a notice, with `UNIQUE (case_id, event_seq, template_key)` so a replay never duplicates. A dispatcher reads the outbox through `NotificationTransportPort`, records every attempt in an append-only `notification_attempts` log, and marks delivery states `queued`, `sent`, `delivered`, `failed`, `not_configured`. With no transport (the default), notices are `not_configured` but the **in-app notice read model** still shows them in the customer's account, so a case is never silent. Templates are versioned code, one per doc 19 event: package authorization receipt; per-slot partial failure; provider unknown or ledger hold under reconciliation; resolved verified outcome; route qualification revoked after purchase; case created, assigned, status changed, remedied; final delivered; objective nonconformance decision; artifact persistence failure; closure pending and verified closure; remaining-slot forfeiture disclosed before final submission. Content rules, tested: customer-held, settled and released amounts only; no provider cost or invoice, no staff id, no idempotency key, no invented time promise, no ETA; wording that depends on an unapproved term shows the marked placeholder, not a guess. Each notice carries its storefront's brand name; the legal-entity line is a per-storefront founder value (unset omits the line and the ADR records the gap). A stale-notice finder reports intents older than a founder cut-off (D10).

**D10 Policy, deadlines and escalation.** `support_policy_versions` is immutable and versioned. Every numeric field (maximum hold, first response, remedy decision deadline, escalation steps, two-person threshold, step-up age, compensation caps, evidence limits, retry counts) is `NULL` in every migration. A version becomes usable only through a separate `policy_approvals` row inserted by a founder-executed procedure (never a route, never a seed). A case records the policy version in force when it opens; a deadline exists only when an approved version supplies the number. With no approved version there is **no deadline and no "on time" claim anywhere**, and the live-paid-AI gate stays closed. Escalation is a record plus a notice to a named operator (a staff grant flagged `escalation_contact`); it triggers no automatic action. `findOverdueCases(db, { asOf })` takes its clock as a required argument and is report-only, like the S8 finders.

**D11 Staff API, screens and the Medusa Admin question.** Staff routes are Vynvori BFF routes under `/api/v1/support/staff/**`: verified session, then a fresh grant check, CSRF protection, an expected revision, an idempotency key on every mutation, uniform `NOT_FOUND` for a foreign or absent id, no private asset URL in any JSON (asset viewing belongs to M5's signed access), correlation ids in logs, and typed rate limits where an unset limit closes. Reading case evidence is itself audited. The screens are Next.js pages under `/staff/support/**`, `noindex`, closed by the gate key, with no analytics scripts. Doc 11 prefers Medusa Admin routes and widgets "where supported by the pinned Medusa version". Because the extension mechanism must first be confirmed against Medusa 2.23.1 (an AGENTS stop condition), M8a builds the Vynvori routes and screens first and leaves a Medusa Admin widget as a later thin client of the same routes, reached only by a signed service call carrying the staff assertion (the M5 pattern). Medusa Admin authentication never opens Neon assets or case evidence by itself (doc 11). Q8 asks the founder to confirm.

**D12 Storefront dimension.** `storefront_id` is `NOT NULL` on `support_cases`, notification rows and the staff storefront scope, with the column type and allow-list check copied from the **merged** ADR-0025. A staff grant lists the storefronts it covers; an unlisted storefront is `NOT_FOUND`. The wallet is shared across brands (decision 2026-12-03), so a customer may read their own cases from any brand's deploy, shown with the brand label of the storefront where the operation happened. The staff inbox filters by storefront and by queue, because one human queue serves every brand (satellite verdict: capacity). Per-domain sign-in means a customer sees only what the signed-in domain's session owns; the owner predicate is the only access rule, never the host header.

**D13 Observability and drills.** Structured logs carry correlation ids (`projectId`, `packageId`, `operationId`, `medusaOrderId`, `caseId`) and are redacted: no idempotency key, no signed URL, no raw prompt, no email, no staff id outside the audit store, no provider cost outside the finance permission (doc 12, doc 13, doc 19). The doc 13 "before paid AI" monitors are **report-only finder functions** (provider submissions with no job id, unpersisted delivered artifacts, orphaned reservations, repeated quote authorization, partial 0/3 to 2/3 delivery, lost qualification after purchase, stale case notifications, escalation overdue against an approved SLA, double grant, failed remedy). Nothing schedules them in M8a; scheduling and alert routing are operations work and a founder action. Two recovery drills are tests and runbooks: an unknown provider after submission, and a successful provider with an R2 write failure (doc 13).

**D14 Not reachable from runtime.** As M7 D13: a static test asserts that no non-test module under `apps/` imports `@vynvori/db/support*` unless it is a route handler behind the gate key **or one of M5's QA routes, which may import the staff module** (reconciliation, M8a row 7), that `packages/db/src` exports no numeric SLA, price or rate constants, that `featureDefaults` are all `false`, and that nothing in M8a imports a provider client or schedules a timer.

**D15 Test databases and connection budget.** One database per test file, `vynvori_m8a_<name>_test`, loopback and user `synthetic` only. One concurrency file `support-concurrency.test.ts` (50 duplicate case intakes with one key, 50 with different keys for one operation, 20 racing decisions on one case revision, 20 racing resolutions of one hold) may use up to 60 connections; every other support test file caps its pool at 5 (at most 12 files, 60 connections). The fixture reads `SHOW max_connections` and fails under `CI_REQUIRE_PG_TESTS=1` when the budget does not fit. The CI-measured number is recorded at close. If the registry's combined budget (M7 about 112 at its peak plus existing suites plus M4, M5 and M8a) cannot fit, root serializes with `--test-concurrency=1` in a workflow PR rather than shrinking tests.

## 6. Steps, dependencies and lanes

One step is one thread, one branch from `main`, one pull request. A slot fills only with a step whose dependencies are merged and whose files, migration numbers and shared edits (`plan.json`, `package.json` `exports`) do not overlap a running step. Steps that append to the **support** journal run serially in the order SA1, SA2, SA3, SA4, SA5, SA7, SA8, SA9. SA6 and the composition part of SA9 are in other journals and can run beside them once their dependencies merge. SA0 is the coordinator's, not a worker's.

```mermaid
flowchart LR
 SA0[SA0 coordinator grants] --> SA1[SA1 ADR + support journal + contracts + harness]
 SA1 --> SA2[SA2 staff grants and authorization]
 SA2 --> SA3[SA3 cases core]
 SA3 --> SA4[SA4 policy, deadlines, escalation]
 SA3 --> SA5[SA5 notifications]
 M7G{{M7 hard gates merged}} -.blocks.-> SA6
 SA3 --> SA6[SA6 attested ledger hold resolution]
 SA2 --> SA6
 SA6 --> SA7[SA7 reconciliation decisions and read model]
 SA4 --> SA7
 SA3 --> SA8[SA8 remedy authority and dry runs]
 SA4 --> SA8
 SA7 --> SA8
 M3G{{ADR-0025 and composition numbers settled}} -.blocks.-> SA9
 SA3 --> SA9[SA9 quarantine release path]
 SA5 --> SA10[SA10 closed HTTP routes]
 SA7 --> SA10
 SA8 --> SA10
 SA9 --> SA10
 SA10 --> SA11[SA11 customer and staff screens]
 SA7 --> SA12[SA12 monitoring finders and runbooks]
 SA8 --> SA12
 SA11 --> SA13[SA13 acceptance, drills, grants proposal]
 SA12 --> SA13
```

| Step | Title | Migration | Depends on | Security-critical | Evidence source |
|---|---|---|---|---|---|
| SA0 | Root grants (section 14), registry update | none | founder gate decision | n/a | n/a |
| SA1 | ADR, support journal skeleton, contract module, harness | support `0001_support_schema` | SA0 | no (ADR review) | `db-integration`, `unit` |
| SA2 | Staff grants, role map, authorization, audit | support `0002_staff_grants` | SA1 | **yes** | `db-integration`, `unit` |
| SA3 | Cases core, evidence, assignment, customer-safe projection | support `0003_cases` | SA2 | **yes** | `db-integration`, `unit` |
| SA4 | Policy versions, approvals, deadlines, escalation finder | support `0004_policy_versions` | SA3 | medium | `db-integration`, `unit` |
| SA5 | Notifications: outbox, templates, attempts, in-app notices | support `0005_notifications` | SA3 | medium (content leak) | `db-integration`, `unit` |
| SA6 | Attested hold resolution in the ledger; promo `reconciled_*` binding | **ledger `0011`** (proposed) | SA2, SA3, **M7 S10, S11 and S12 merged** | **yes** | `db-integration` |
| SA7 | Reconciliation decisions, read model, vendor-cost read path | support `0006_reconciliation` | SA4, SA6 | **yes** | `db-integration` |
| SA8 | Remedy authority, execution state, dry runs | support `0007_remedies` | SA3, SA4, SA7 | **yes** | `db-integration`, `unit` |
| SA9 | Quarantine release path | **composition, one number requested**; support `0008_quarantine_releases` | SA3, ADR-0025 merged | **yes** | `db-integration` |
| SA10 | Closed HTTP routes, customer and staff | none | SA5, SA7, SA8, SA9 | **yes** (authorization surface) | `unit`, `db-integration` |
| SA11 | Customer and staff screens | none | SA10 | no (`react-reviewer` required) | `unit`, `browser (chromium, firefox, webkit)` |
| SA12 | Monitoring finders and runbooks | none | SA7, SA8 | no | `db-integration`, docs |
| SA13 | Acceptance, drills, evidence record, grants proposal, founder checklist | none | SA1 to SA12 | no | `db-integration`, `unit` |

Files per step (new unless noted). No step touches `.github/**`, `security/**`, `scripts/**`, `packages/shared/**`, `packages/commerce/**`, protected files, the registry, the progress ledger, M4, M5 or M6a files, or another milestone's journal except SA6 and SA9 under their grants.

| Step | Files |
|---|---|
| SA1 | `docs/implementation/ADR-<M8a>-M8a-Paid-AI-Operational-Support.md`; `packages/db/support-migrations/{plan.json,0001_support_schema.sql,rollback/0001_support_schema.down.sql}`; `packages/db/src/support-migrations.ts`; `packages/db/tests/{support-fixture.ts,support-migrations.test.ts}`; `packages/db/package.json` (`exports` only); `packages/contracts/src/support-internal.ts`; `packages/contracts/package.json` (`exports` only); `packages/contracts/tests/support-internal.test.ts` |
| SA2 | `0002_staff_grants.sql` and rollback; `packages/db/src/support-staff.ts`; `tests/support-staff.test.ts`; `plan.json`, `exports` (edit) |
| SA3 | `0003_cases.sql` and rollback; `packages/db/src/support-cases.ts`; `tests/{support-cases.test.ts,support-concurrency.test.ts}`; `plan.json`, `exports` (edit) |
| SA4 | `0004_policy_versions.sql` and rollback; `src/support-policy.ts`; `tests/support-policy.test.ts`; `plan.json`, `exports` (edit) |
| SA5 | `0005_notifications.sql` and rollback; `src/{support-notifications.ts,support-templates.ts}`; `tests/support-notifications.test.ts`; `support-concurrency.test.ts` (edit); `plan.json`, `exports` (edit) |
| SA6 | `packages/db/ledger-migrations/<next>_hold_resolution.sql` and rollback; `packages/db/ledger-migrations/plan.json` (edit); `packages/db/src/ledger-hold-resolution.ts`; `packages/db/src/ledger-invariants.ts` (edit: manifests); `packages/db/src/ledger-promo.ts` (edit: reconciled binding); `tests/{ledger-hold-resolution.test.ts,ledger-invariants.test.ts}` (edit); ADR-0021 addendum |
| SA7 | `0006_reconciliation.sql` and rollback; `src/support-reconciliation.ts`; `tests/support-reconciliation.test.ts`; `plan.json`, `exports` (edit) |
| SA8 | `0007_remedies.sql` and rollback; `src/{support-remedies.ts,remedy-dry-run.ts}`; `tests/support-remedies.test.ts`; `plan.json`, `exports` (edit) |
| SA9 | `packages/db/composition-migrations/<next>_quarantine_release.sql` and rollback; `plan.json` (edit); `packages/db/src/composition-store.ts` (edit, narrow); support `0008_quarantine_releases.sql` and rollback; `src/support-quarantine.ts`; `tests/{composition-quarantine-release.test.ts,support-quarantine.test.ts}`; ADR-0022 section |
| SA10 | `apps/web/src/support/**` (gate, handlers, rate-limit config); `apps/web/src/app/api/v1/support/**/route.ts`; `apps/web/tests/support-routes.test.ts`, `support-routes-pg.test.ts` |
| SA11 | `apps/web/src/app/account/support/**`; `apps/web/src/app/staff/support/**`; `apps/web/src/support/ui/**`; `apps/web/tests/support-ui.test.ts`; `apps/web/scripts/browser-support.mjs` (a sibling script, no workflow edit) |
| SA12 | `packages/db/src/support-monitors.ts`; `tests/support-monitors.test.ts`; `docs/runbooks/{unknown-ai-billing.md,payment-missing-credit.md,medusa-neon-reconciliation.md,support-case-handling.md,quarantine-release.md}` |
| SA13 | `packages/db/tests/support-acceptance.test.ts`; `docs/implementation/M8a-Evidence.md`; `docs/implementation/M8a-Runtime-Grants-Proposal.md` (a proposal, not applied); `docs/implementation/M8a-Closure-Checklists.md` |

## 7. Step briefs

Each brief is pasted to a worker **together with sections 2 and 3**. The worker also reads `AGENTS.md`, the registry, the M8a ADR (after SA1), ADR-0021 and ADR-0022, and doc 06, 10, 11, 12, 13, 19, 22. Common exit criteria for every step: `npm ci`; `npm run lint`; `npm run typecheck`; `npm test`; `npm run security:audit`; the new Postgres tests skip locally and are reported `NOT_RUN`; the PR body has the ADR link, the migration and its rollback, contract and API changes, security review notes, flags unchanged, and an evidence table with an explicit **NOT RUN** column citing the `db-integration` log lines for every Postgres test.

**SA1 — Foundation (no business logic).** ADR with D1 to D15 in final wording and the section 12 table; support journal on the pattern of the ledger runner (loopback-only, pinned SHA-256, advisory-lock key from the registry, journal-versus-schema drift check, `OUTCOME_UNKNOWN` handling; the `0001` down script also drops the journal schema); `0001` creates only `vynvori_support` (requires `vynvori_identity`; no grants); contract module and ports (types, no implementations, no throwing stubs; the live executors appear only as `DEFERRED_CAPABILITIES`-style names); the harness with the same skip-and-assert pattern as the ledger fixture. Reads the merged ADR-0025 and records the `storefront_id` shape; stops if it is not merged. **Tests:** plan tamper, target rejection, apply, replay, drift, down, up; additive SQL; contracts strict, no numeric defaults, leak scan clean, module absent from the public barrel.

**SA2 — Staff grants and authorization (SC).** D3. The grant, event and audit tables; definer functions to read the effective grant; `requireStaff(permission, storefront, resource)` returning the M1a-shaped `{ staffGrantId, policyVersion }` or a coarse denial; step-up check with an unset maximum age denying; self-case denial; no creation route. **Tests:** unauthorized employee cannot act; support cannot decide; customer SSO identity with a staff-looking email gets nothing; revoked grant stops the next command; storefront scope; absent port denies; audit row for every allow and deny; runtime role cannot insert a grant (executed); replayed command converges.

**SA3 — Cases core (SC).** D4. Intake (customer and system), dedupe, evidence, assignment, definer transitions with CAS, customer-safe projection, system cases from supplied facts (the observer that detects the fact belongs to M6b and the ledger; M8a takes the fact as input). **Tests:** owner-only; foreign and absent ids return the same `NOT_FOUND`; duplicate intake with one key and with many keys yields one case; 50-way races; stale revision rejected; closed never reopens; evidence immutable; the projection passes the leak scan (no provider cost, staff id, idempotency key); a quality report changes no balance, slot or package state (PE6-17).

**SA4 — Policy and deadlines.** D10. Immutable versions, founder-executed approval record, deadline computation only from an approved version, `findOverdueCases`. **Tests:** no values in any migration; an unapproved version yields no deadline; a version cannot be edited after approval; the finder needs its clock and never mutates.

**SA5 — Notifications.** D9. Outbox, templates for every doc 19 event, attempts log, in-app read model, transport port absent by default. **Gap (reconciliation G-03):** the templates cover paid-AI events only. Customer notices for order events (proof ready, approval needed, shipped, delivered) have no owner yet; SA5 either adds an `order` template family once M5's events are specified, or states the gap in the ADR. Channel is in-app only until a provider is chosen. **Tests:** one intent per `(case, event, template)` under replay and out-of-order events; `not_configured` still shows in-app; content rules per template (no provider cost, no staff id, no invented time or ETA); per-storefront brand name; poison intent logged without secrets; the log is append-only.

**SA6 — Attested hold resolution in the ledger (SC; needs the M7 gates).** D5, D6. Starts only after M7 S10 (definer-only, ledger `0008`), S11 (append-only evidence, `0009`) and S12 (promo events bound to command kinds, `0010`) are merged, and builds only the half S12 leaves open (the promo `reconciled_*` binding), so two migrations never `CREATE OR REPLACE` the same promo function (reconciliation G-10); its ledger number is `0011`, and every migration from `0008` to `0011` updates the S8 manifests in its own PR. The ledger migration adds the hold-resolution entry kinds, an append-only `ledger_hold_resolutions` (decision id, attested staff reference, evidence kind and reference), one definer function executable only by the support-definer role, the promo `reconciled_*` binding, updated S8 manifests, and an ADR-0021 addendum with the executed negative tests. **Tests:** a runtime-role call fails; a forged decision id fails; settle only at the frozen charge with the remainder released in the same entry; release only for verified zero charge; a held reservation resolves at most once and siblings are unaffected; no timer path exists; wallet invariants hold after N random resolutions; `checkWalletInvariants` clean; down refuses while rows exist; the S8 manifest test passes.

**SA7 — Reconciliation (SC).** D6 support side: decisions table, staff read model (held and orphaned reservations through the S8 finders, evidence), the vendor-cost read path under `billing:view_vendor_cost`, commands `resolve_hold_delivered`, `resolve_hold_uncharged_failure`, `escalate_to_operator_case`, optional second approver. **Tests:** no authoritative evidence means the hold stays and a case opens; a vendor invoice alone never resolves; support without `reconciliation:resolve` fails; a staff member cannot resolve a hold on their own wallet; second approver required when the policy says so; duplicate resolution converges; customer view shows held, settled and released amounts only.

**SA8 — Remedy authority and dry runs (SC).** D7. Tables, the authorization command, the dry-run executor, execution state, linked-idempotency fakes. **Tests:** PE6-18 (at most one independently audited remedy, original package stays closed); PE6-24 (same key and payload returns the same effect, changed payload conflicts, no double effect under 20-way races); unset terms fail closed; no live executor is reachable; the customer projection has no staff id, refund id, approval evidence, idempotency key or invoice (PE6-25); a dry run changes no ledger, entitlement or Medusa row (a before and after row-hash comparison).

**SA9 — Quarantine release (SC).** D8. A composition migration for the single guarded edge and its definer function; the support decision record and command. **Tests:** a quarantined asset cannot reach `clean` by any path; `released_for_rescan` moves it to `pending` only with a granted staff decision; `confirmed_threat` makes it permanent; the trigger takes the asset lock first; storefront scope; the C5 and C6 fail-closed choke points still refuse a `pending` asset; the existing composition and scan suites still pass unchanged.

**SA10 — Closed HTTP routes (SC).** `POST /api/v1/support/cases`, `GET /api/v1/support/cases` and `/:caseId` (customer), and the staff set under `/api/v1/support/staff/**` (inbox, case read, assign, decide, resolve hold, escalate, remedy authorize and dry run, quarantine decision, notification log read). Gate key closed by default (`404`), session and CSRF, typed rate limits (unset closes), idempotency keys, uniform `NOT_FOUND`. **Tests:** the route-level BOLA and IDOR set (ACC-22), forged staff assertion, customer calling a staff route, replay, closed-gate behavior, no private URL in JSON, no key or signed URL in logs.

**SA11 — Screens.** Customer: case list, case detail and notices under `/account/support`. Staff: inbox, case detail, reconciliation, remedy and quarantine screens under `/staff/support`. Loading, empty, error, persisted partial, revoked-capability and case or reconciliation states render (doc 18); 320 and 390 px, keyboard, 200 percent resize, stable live regions. `react-reviewer` required. **Tests:** fixture-driven renders; axe with `wcag21a`; three-engine browser script on fixtures only (no server, no identity); a staff screen without a grant shows the closed state.

**SA12 — Monitoring and runbooks.** D13 finders (report-only) and five runbooks with safe diagnostic queries and the escalation owner as a typed placeholder. **Tests:** each finder against a seeded synthetic fault; none mutates; redaction.

**SA13 — Acceptance, drills, grants proposal.** The acceptance suite for section 9, the two recovery drills, the evidence record, the **M8a grants proposal** (roles: support runtime, support definer owner, attested-caller role, finance reader, reconciliation reader; the founder-executed staff bootstrap; undo and break-glass, in the S9 style, never applied), and the founder checklist. **Tests:** every row of the section 9 matrix, with grant-proposal SQL tested on a disposable database.

## 8. Rollback strategy

- **Before any rollout** (nothing is deployed): revert the PR.
- **Support journal:** each migration ships a guarded down script that refuses while rows exist (append-only triggers make row deletion a superuser act); real data is restored from backup, not deleted by a script. The `0001` down script also drops the journal schema so up, down, up works.
- **Ledger and composition migrations (SA6, SA9):** additive, each with a tested down script. A ledger down script must re-own functions back before any `CREATE OR REPLACE` is reversed (S9 note). Rolling back SA6 after real resolutions exist is "restore from backup".
- **Feature rollback:** every route and screen is closed by the gate key; unsetting the key closes M8a without a migration. No data is deleted by closing.
- **Remedy and hold actions are not reversible by code.** A wrong resolution is corrected by a new, case-bound, audited decision, never by editing a row.

## 9. Test and evidence matrix, and proposed ACC effects

Proposed effects only. The matrix is protected, so no step edits it and the founder decides (precedent: PR #18).

| Row or case | Source | What M8a tests (synthetic) | Today | After M8a, with CI evidence | Still open |
|---|---|---|---|---|---|
| **ACC-35** M8a operator support, notifications, unknown hold and remedy drills before paid AI | doc 24 | Unknown provider and no-artifact incident opened, notified, tracked, reconciled and resolved under correct roles with no blind retry; staff authorization and remedy dry runs; the two recovery drills | BLOCKED: numeric SLA, operator, terms | `IN_PROGRESS` (synthetic) | The section 12 values, named operators, real-database rollout, a real notification channel |
| **ACC-36** post-purchase capability revoked: preserve assets, pause expiry, open case, remedy | doc 24 | A revoked-route fact opens a `lost_capability` case, preserves artifacts, notifies; remedy path dry run only | BLOCKED: legally approved remedy | unchanged `BLOCKED` | Approved remedy; expiry pause belongs to M6b |
| **ACC-31** per-slot partial and R2 recovery | doc 24 | The drill "provider billed, R2 write failed" holds, opens a case, never retries | NOT_RUN | contributes only | The Studio side (M6a, M6b) |
| **ACC-15** no blind billable retry; unknown state reconciled | doc 20 | No code path calls a provider (static); unknown outcomes resolve only from authoritative evidence | NOT_STARTED | contributes a note | The metering side (M6b) |
| **ACC-11** wallet invariants | doc 20 | Hold resolution keeps `checkWalletInvariants` clean after random resolutions | NOT_STARTED, proposed `IN_PROGRESS` by M7 S9 | contributes a note | M7 gates, real rollout |
| **ACC-23** cross-system events | doc 20 | Duplicate, reordered and replayed intents and decisions; linked Medusa and Neon idempotency against fakes | NOT_STARTED | contributes a note | The live Medusa leg (M4) |
| **ACC-22** BOLA, IDOR, admin | doc 20 | Case, evidence, notification and staff route ownership; forged staff assertion | NOT_STARTED | contributes a note | Live identity (M1b) |
| **ACC-07** artwork security | doc 20 | A human can reconcile a quarantined asset but can never declare it clean | IN_PROGRESS | **stays not passed** | Real scanning (stage 2), staging round trip |
| **ACC-34** public-safe receipt | doc 24 | Customer case and remedy projections carry no provider billing | NOT_RUN | contributes a note | Studio receipts (M6a) |
| **CF-28** support operator remedies attempted without RBAC or approval | fixtures | Denied, immutable case audit, ledger by command only | NOT_RUN | executed in synthetic form | Live staff identity |
| **PE6-17, 18, 24, 25** | recovery cases | Subjective report changes nothing; one audited remedy; replay safety; no staff id, refund id, evidence, key or invoice in the projection | NOT_RUN | executed in synthetic form | Live remedy terms |

Only CI-executed results count, cited by job and test lines. No local result, no screenshot and no synthetic drill counts as backend acceptance (doc 24).

## 10. Security review plan and flags

`security-reviewer` agent and `security-review` skill on the diff of every step marked **yes** or **medium**, notes copied into the PR. The overnight delegation lets a Sonnet thread implement these steps; the review is not waived and the strongest available model is recommended for SA2, SA3, SA6, SA7, SA8, SA9 and SA10. Standing checklist: parameterized SQL only; every predicate owner-scoped or grant-scoped; uniform `NOT_FOUND`; no way to create a staff grant or approve a policy with runtime-role privileges alone (executed); definer functions with a pinned `search_path`, dedicated owner, `REVOKE ... FROM PUBLIC`, and no members on the owner role; the attested caller role cannot be assumed by the runtime role (the M7 S2 `TEMP`-table trigger attack, retried against every new trigger); `DISABLE TRIGGER` and `session_replication_role` kept off every runtime role; idempotency keys, signed URLs and staff ids never logged or projected; no secret or URL in tests; no dynamic SQL from input; staff self-dealing denied; the customer projection allow-list leak scan; no timer, sweeper or provider call (static); no real credit grant source registered.

**Flags unchanged.** No `featureDefaults` entry added or changed; every `VYNVORI_*` stays unset or false; the new gate key is not a `VYNVORI_` name and ships unset.

## 11. Stop conditions and plan mutation

Workers stop and message the coordinator (then the founder) if they need: any numeric business value; a dependency or lockfile change (an email provider SDK is one); a CI, workflow or security-policy change; a contract conflict with a canonical document; the ledger or composition journal without its grant; the M7 hard gates not merged for SA6; a Medusa extension mechanism that differs from the docs; the merged ADR-0025 shape unavailable; or if a decision here proves unworkable. Plan mutations (split, insert, skip, reorder) are made by the coordinator in a new docs-only PR with a log appended below; the founder re-approves anything that changes scope, lanes or an ADR-level decision.

## 12. Values the founder must supply (single table)

No default is invented. Each row stays unset, and the dependent capability stays closed, until the founder supplies it. Test fixtures use `SYNTHETIC_*` constants that are never exported from `src/`.

| # | Value | Used by | Closed while unset |
|---|---|---|---|
| 1 | Maximum reconciliation-hold duration, and what happens at the limit (escalation only; never auto-release) | D10, SA4, SA7 | No hold deadline, no overdue claim; paid AI stays blocked |
| 2 | First-response deadline per case kind | D10 | No response deadline |
| 3 | Remedy decision deadline and remedy execution deadline | D10, D7 | Remedy authorization fails `TERMS_NOT_APPROVED` |
| 4 | Escalation steps and the named operator for each (staff grants flagged `escalation_contact`) | D10 | No escalation target |
| 5 | Compensation eligibility, caps and consent rules (F-R04 Option A terms), and the approved remedy policy and operational terms versions | D7 | No remedy can be authorized |
| 6 | Two-person threshold (value above which a second approver is needed) and whether single-person hold resolution is allowed at all | D3, D6 | Hold resolution denied |
| 7 | Step-up maximum age, and which actions require it | D3 | Step-up actions denied |
| 8 | Rate limits for case intake and staff routes (`M8A_LIMIT_*` key names) | SA10 | Routes answer closed |
| 9 | Case evidence limits (message length, attachment count) | SA3 | Intake refuses free text and attachments |
| 10 | Notification retry count, backoff and stale-notice cut-off | D9, D13 | No retry, no stale finding |
| 11 | Notification channel and provider (in-app only, or email through a named provider) | D9 | In-app notices only; transport `not_configured` |
| 12 | Per-storefront notice text naming the seller (legal-entity line), and consumer-rights wording | D9 | Line omitted and the gap recorded in the ADR |
| 13 | The operator directory: named staff, roles, storefront scope, who executes the first grants | D3 | No staff exists; every staff command denies |
| 14 | Which storefronts may use which queues, and any per-brand order cap or preorder window that protects the shared human queue | D12 | Staff scope empty |
| 15 | Executing the roles and grants on a real database (founder action) | SA13 proposal | Synthetic only |

## 13. Open questions for the founder

Defaults are what the plan assumes if the founder says nothing. Where the coordinator took a default under the overnight delegation, it is marked and omor confirms or overrides.

| # | Question | Needed by | Default taken in this plan |
|---|---|---|---|
| Q1 | **Gate (section 0; Q-02 in the reconciliation).** Option A, B or C. | before SA1 | **Decided 2026-12-03: A, lifted "synthetic and closed" (founder).** |
| Q2 | **Values (section 12).** Supply them, or confirm that M8a closes with the values unset and ACC-35 stays `BLOCKED`. | before any live M6b | Unset; closed |
| Q3 | **Staff source of truth (D3; Q-08 in the reconciliation).** Vynvori-managed grants on `issuer + subject`, founder-seeded, versus a central claim. | SA2 | Vynvori grants; a central claim never grants |
| Q4 | **Single-person hold resolution (D3, D6).** May one staff member resolve a hold, or must two always approve? | SA7 | Two approvers required until a value says otherwise (the stricter reading) |
| Q5 | **Notification channel (D9).** In-app only now, or email with a named provider (a dependency decision). | SA5 | In-app only; transport port absent |
| Q6 | **Quarantine release semantics (D8).** A human may only permit a re-scan, never declare `clean`. | SA9 | As written; consistent with ADR-0022 and AGENTS rule 7 |
| Q7 | **Customer case routes (F9).** Real routes at `/api/v1/support/cases`; the doc 16 studio-path aliases wait for M6b. | SA10 | As written |
| Q8 | **Staff UI (D11).** Vynvori `/staff/support` pages first, a Medusa Admin widget later, versus Medusa Admin first. | SA11 | Vynvori pages first (avoids the unconfirmed extension mechanism) |
| Q9 | **One staff foundation (F10; Q-08 in the reconciliation).** M5 consumes SA2 instead of building its own `StaffDirectoryPort`. The M5 plan was aligned in revision 2 (S8 is an adapter over SA2). | SA2 and M5 | One foundation; M5 aligned |
| Q10 | **Cross-brand reading (D12).** A customer reads their own cases from any brand deploy, labelled by brand. | SA3 | As written |
| Q11 | **A support or remedy feature flag.** Add `support.remedy_live` to `packages/shared`, or rely on absent executors and absent approved policy. | SA1 | No flag; absent executors and policy close it |
| Q12 | **M7 Q9 (pre-dispatch cancellation).** Still deferred; a never-dispatched reservation stays `reserved` and the orphan finder lists it. M8a opens a case for it but resolves nothing. | none | Deferred |
| Q13 | **Replacement-service entitlement owner.** Which step defines the entitlement a `replacement_service` remedy grants (M6b or a later ledger step)? | SA8 | Out of M8a; the dry run names it as a gap |

## 14. Resources requested from the coordinator (none allocated)

| Resource | Requested | Notes |
|---|---|---|
| ADR number | **ADR-0027**, allocated by the coordinator on 2026-12-03 (the storefront id tag took ADR-0025 and M6a ADR-0026), with a section per step as ADR-0021 and ADR-0022 did; SA2's staff foundation is a named section | An **ADR-0021 addendum** for SA6 and an **ADR-0022 section** for SA9, with no new ADR (the 2026-11-28 F2 rule). Recorded in the registry by the coordinator's records PR, not by this plan. SA1 needs ADR-0025 merged |
| Migration journal | **new journal `packages/db/support-migrations/`**, data schema `vynvori_support`, journal schema `vynvori_support_migrations`, `requires: ["vynvori_identity"]`; numbers `0001` to `0008` as section 6 | Ledger and composition are not touched by the support journal |
| Ledger migration number | **`0011`** (SA6), after M7 S10 (`0008`, allocated), S11 (`0009`) and S12 (`0010`); needs a **grant to append to the M7 ledger journal** | The registry says no milestone appends to another's journal without a grant |
| Composition migration number | **one** (SA9), the next free after `0003` (storefront tag) and any queued M3 follow-up (guest object GC); needs a **grant from the M3 track** | Starts only after ADR-0025's migration is merged |
| Advisory-lock key | **`(742110, 8)`** for the support journal migrations (reserved by the coordinator; 5 is M4's commerce journal, 6 is M5's production journal, 7 is the ledger, 9 is held for a later durable-studio journal) | No runtime advisory lock planned; row locks and unique constraints serialize |
| `packages/contracts` | **a grant for the new `support-internal.ts` module and its `exports` entry** (additive), nothing else | `state-machines.ts` and `operations.ts` stay root's |
| `.env.example` | commented **key names only**: `M8A_SUPPORT_ROUTES` (gate), the `M8A_LIMIT_*` names the ADR fixes at SA1, and `M8A_STAFF_STEP_UP_MAX_AGE_SECONDS` (the one step-up key, used by M5 as well) | Root grant, no values, none is a `VYNVORI_*` key |
| `packages/shared` | none | `featureDefaults` unchanged (Q11) |
| Dependencies and lockfile | none | A notification provider SDK would be a separate dependency PR and a founder risk decision (ADR-0020) |
| CI workflow | none | `db-integration` already runs `packages/db/tests/*.test.ts`; the browser script is a sibling script like M6a's. If the combined connection budget does not fit, root serializes |
| Roles and grants on a real database | none now; SA13 proposes them | Founder-executed, never in migrations |
| Worker slots | one for the support-journal chain at a time; SA6 and the composition part of SA9 may run beside it once unblocked | Within the sliding window; the coordinator decides how many run |

## 15. Interactions with other plans (for the coordinator)

| Plan or work | Interaction | Action |
|---|---|---|
| **M7 follow-ups** (definer-only command path, append-only close and delivery evidence, promo events bound to command kinds) | SA6 builds on the same definer roles and the S8 manifests, and supplies the reconciliation actor the S4 follow-up names | SA6 starts only after those merge; ledger numbers are allocated in order |
| **M3 follow-ups and ADR-0025** (storefront tag, mid-scan access loss, guest object GC) | SA9 adds a composition migration and changes the scan-status trigger | Settle composition numbers first; SA9 reads the merged ADR-0025 |
| **M4 plan** (merged #82, not approved: Medusa sandbox commerce, a commerce journal, an inbox and outbox, quotes with `storefront_id`) | The Medusa refund leg of a remedy and the order-paid facts that open cases come from M4. M8a does not depend on M4's tables | The refund executor port is closed until M4; the linked idempotency design is tested against fakes |
| **M5 plan** (merged #83, not approved: production QA, staff roles, step-up) | Overlaps on staff authorization | Resolved in the reconciliation (C-01, R2): SA2 is the one foundation, M5 S8 is an adapter over it, and the permission set M5 needs is in SA2 from the start. SA2 does not depend on M4, so it starts first. M5 needs M4 S8 and SA2 before S8 |
| **M6a plan** (merged #84, W2 lifted for the mock 2026-12-03: mock Studio with mock case routes under the studio path) | Route collision avoided by the `/api/v1/support/cases` choice. The mock's ST-09, 10, 16 case states should map onto the D4 public mapping | M6a and SA3 share the public `SupportCaseViewV1` shape only; no code import |
| **M6b** (blocked) | Supplies the observers that open system cases, the provider evidence port implementation, the manifest store the ledger comment mentions, the promoted Studio types, and the studio-path aliases | M8a takes the facts as inputs; nothing here calls a provider |
| **M8b** | Reuses the staff foundation and the finders (section 16) | M8b plan follows after M4 and M6a plans merge |
| **Satellite brands** (ADR-0025, per-domain sign-in) | `storefront_id` on every M8a table, per-storefront staff scope and notice wording; each new domain needs an ADR-0012 amendment before its staff or customer sign-in works | Recorded in D12 and section 12 |

## 16. M8b outline (not a plan; revised when the M4 and M6a plans are approved)

Doc 15: **M8b — Gallery, extended analytics and customer support** (M3 + M4 + M6a as applicable). Private-default moderated opt-in showcase, analytics, operational dashboards, newsletters, SEO and event instrumentation. No creator marketplace, no source download. Acceptance: permission and privacy tests, moderated publication and unpublish, accessibility (ACC-21, doc 20). M8b is **not** a blocker for paid AI. It needs the M8a staff foundation for moderation, so in practice **M8b follows SA2**.

| Step | Scope | Depends on | Notes |
|---|---|---|---|
| SB1 | ADR, gallery journal (or a section in an existing one), `gallery_posts`, `gallery_likes`, `rights_grants` scopes (showcase, shop, remix, export are independent, doc 04), `storefront_id` from the first migration | M3 PASSED (derivatives, rights), M4, M6a, SA2 | Needs a journal number, a lock key and an ADR number from the registry |
| SB2 | Publication request, explicit consent text and version, owner unpublish, permission events (`gallery.permission_granted` and `gallery.permission_revoked`, doc 25) | SB1 | Explain that visibility is not a resale or remix right (doc 18); owner-only; private by default |
| SB3 | Moderation queue and decisions for staff (a `gallery:moderate` permission added to the D3 role map), immutable decision log, moderated publish and unpublish | SB2, SA2 | Revoking a permission revokes cached derivatives where required (doc 25) |
| SB4 | Public gallery read API and pages, sanitized derivatives only, no original and no source download, `noindex` until a brand opens indexing | SB3 | The brand-aware `X-Robots-Tag` switch recorded in the registry (2026-12-03) applies; the IP review gate of the memeskins catalog was lifted by the founder, and the pre-print rights check still applies per order |
| SB5 | Analytics instrumentation: a typed event taxonomy from doc 19, redaction (no artwork URL, prompt, address, phone or email), identity-migration events without double counting, a vendor port with no vendor chosen | none beyond M4 events | A vendor SDK is a dependency decision for the founder; payment revenue only from Medusa records, never client events |
| SB6 | Operational dashboards reading the SA12 finders and the SA7 read model; extended customer-support views beyond cases | SA12, SB3 | The scope of "extended customer support" in doc 15 is not defined; Q14 below |
| SB7 | Newsletters and consent store, per-brand SEO and event instrumentation | SB5 | Needs a founder consent policy and a provider decision |
| SB8 | M8b acceptance suite, evidence record, accessibility sweep | SB1 to SB7 | Gallery rows only with CI evidence |

Founder questions for M8b: **Q14** what "extended customer support" means beyond M8a cases (a help centre, a contact form, live chat); **Q15** the analytics vendor and consent model; **Q16** the newsletter provider and consent policy; **Q17** whether the gallery is per brand or one shared showcase. None is answered or assumed here.

## 17. Plan review log

**Revision 1 (this document).** Written by the M8a plan thread from the repository at `b3239f8`, the canonical chapters and the registry. Not reviewed by the founder. Facts that rest on open pull requests (#82 to #85) are marked as such and may move when those merge. The default decisions in section 13 were taken under the founder's overnight delegation (decision recorded in project memory, 2026-12-03) and are listed for confirmation; none is a founder approval of this plan.

**Revision 2 (2026-12-03).** Applied the M8a row of section 6 of Plans-Reconciliation-2026-12.md and recorded the founder's gate decision (see the record at the top). Docs only; the SA1 and SA2 text was left untouched on purpose. No review was run.

_Founder review outcome: pending._


## Note from ADR-0028 (2026-12-04, flags plan)

D11's `/staff/**` pages become modules of the shared `/staff` console of ADR-0028 D7. Steps F6 to F8, blocked on staff sign-in, add the shell, a flags module and the kill action, and move the SA11 staff screens under the shared navigation (F8). SA11 itself is unchanged. The decisions above are unchanged until that step merges.
