# ADR-0026 — M6a mock Studio boundary

Status: **proposed in PR for M6a step SM0, awaiting the founder's merge.** Implemented stepwise; **NOT deployed, and never to be deployed** (the mock is local and CI only until the founder decides a durable adapter, Q4 of the plan). Each later M6a step appends its own section below and does not rewrite this document. Source plan: `docs/implementation/M6a-Plan.md` (merged in PR #84) and the reconciliation in PR #93. **ADR-0026** was allocated to M6a SM0 by the coordinator and is recorded in the registry (the reconciliation had proposed ADR-0027 for M6a and ADR-0026 for M4; the registry allocation replaces that proposal).

## Context

M6a builds the Studio workflow and its screens as a **mock**: typed, runtime-validated fixtures and a deterministic simulation that prove the UX contract of doc 21, the state machines of doc 22 and the projection contracts already in `packages/contracts`, before any billable provider exists. The registry wave row W2 (M4 + M6a) is gated on M1b PASSED and M3 PASSED, and M3 PASSED waits for the stage-2 scanner. Doc 15 lets safe mocks start without those gates.

**Founder decision (relayed 2026-12-03, the coordinator's note on this step).** W2 is lifted **for the M6a mock only, synthetic and closed.** M4 stays blocked. M1b and M3 acceptance rows do not move. Mock results are never evidence for ACC-03, ACC-14, ACC-22 or any M1b row. The mock uses no identity provider, database, ledger, Medusa, provider, storage or cloud, shows a simulated identity as a simulation, and is absent from every deployment.

SM0 is the foundation: this ADR, the closure switch, the storefront scope, the `mock-studio.*` types, golden fixtures for ST-00 to ST-17, the scenario catalogue, the simulation frame, four typed screen-group stubs, a closed fixture gallery and the static isolation tests. It contains no engine, no route with state and no real screen.

## Decisions

**D0 — Closure switch (implemented in SM0).** `studioMockSettings(env, brand)` (`apps/web/src/studio/settings.ts`) returns open only when **all** of these hold: `M6A_STUDIO_MOCK` is exactly the string `true`; the host is not a deployment (`VERCEL_ENV` is unset or `development`); the active brand's search state is not launch-approved (`seo.launchApproved` is exactly `false`); and the brand id is a valid storefront id. Anything else, including an environment object that throws when read, is closed with a reason code. A closed deploy behaves exactly as `main` does today: mock pages call `notFound()` and mock routes (SM3a) answer the same uniform `404`. The switch is not a `VYNVORI_*` flag, because `packages/shared` rejects unknown `VYNVORI_*` keys and requires the real flags to equal `false`; no feature flag was added and `featureDefaults` is unchanged. `.env.example` holds one commented key name and no value (root grant for SM0).

*Deliberate tightening of the plan.* The plan closes the switch for `VERCEL_ENV=production`. SM0 closes it for every hosted value (`production`, `preview`, `staging`, any other string, the empty string), so the switch cannot open on any hosted deploy even if someone sets it by mistake. Local runs, CI browser jobs and `vercel dev` (`development`) are unaffected. This narrows the plan's wording and is called out here for the coordinator to confirm.

**D1 — Port and adapters (decided here, built in SM1).** The Studio is a `StudioPort` (typed command in, `StudioScreenV1` out) with one adapter in M6a, the mock engine. UI and routes depend only on the port, so M6b adds a real adapter without touching a screen. The mock routes use the doc-16 endpoint paths, so the client code is the client code of the real thing.

**D2 — State, store and scope (types and scope built in SM0).** `StudioStorePort` with an in-memory adapter: compare-and-swap on a project `revision`, per-scope idempotency records, no clock reads. Every record is keyed by `StudioScope = { storefrontId, ownerKey }` (`apps/web/src/studio/scope.ts`). The public contracts carry **no** storefront field; the scope is a server-side envelope. `storefrontId` comes from `activeBrand().id`, `ownerKey` from the opaque mock session capability (SM3a); neither is ever read from a request. Both are strictly validated and separator-free so a scoped key cannot be forged by concatenation. `quoteIdFor` derives the quote id from storefront, project, plan hash and price-policy version, so a quote from one brand does not validate under another and a changed plan or price version changes the id. A second adapter (Neon) is out of scope and gated; its tables would carry `storefront_id` from their first migration.

**D3 — Idempotency, revision and replay (types in SM0, behaviour in SM1).** Every mutating command carries an `Idempotency-Key` and, where doc 16 requires it, `expectedRevision`. Scope is `{storefrontId}:{ownerKey}:{commandKind}`. Same key and same canonical request hash returns the stored result; same key and a different hash is `IDEMPOTENCY_CONFLICT` and changes nothing; a stale revision is `STALE_REVISION` with the current screen. A business rejection is stored under its key (a later top-up never makes an old press authorize; a new press needs a new key, doc 06).

**D4 — The simulation is a script, not a clock (data in SM0, behaviour in SM1 to SM2b).** A scenario names the capability snapshot, the sample wallet and a per-operation provider script of five outcomes: `delivered`, `verified_zero_charge_failure`, `outcome_unknown`, `persistence_failed`, `route_unavailable`. `ADVANCE_PATH` (`fixtures/scenarios.ts`) fixes the Plane B public states each outcome walks. An operation moves one step only on an explicit `advance` command (the "Advance simulation" control in the frame, or a test). Refresh, reconnect, back and forward never advance or start anything. An unknown outcome ends under review and is never retried, released or settled; a persistence failure ends under review and is never shown as delivered.

**D5 — Synthetic amounts.** The few whole-unit numbers the quote screens need live in **one** module, `fixtures/amounts.ts`, as `SYNTHETIC_*` constants. They are not prices, not a rate card and not a hold limit; they have no currency and no rate; they are shown with the "Sample amount" label from `spec-copy.ts` (`STUDIO_MOCK_FRAME.amount`); no non-mock code may import them (a test enforces this, including through re-exports). Terms the founder has not approved appear as "Simulation, terms not approved" placeholders with the fixed fixture version `mock-terms-not-approved`. **No numeric expiry exists anywhere.** The two instants a quote must carry for its schema (`issuedAt`, `expiresAt`) are fixed marker values in the year 2000, not policy.

**D6 — Projection safety.** Every fixture is a `StudioScreenV1` parsed with the existing strict schema; the leak test walks every golden screen and scenario variant with `findLeakedInternalFields` and a deny list of provider words (vendor, invoice, provider id, cost). Receipts show customer units only. Artwork is house art from `/assets/*.svg`, captioned as a sample, never as generated output. No currency symbol, code or amount appears in any fixture or in the frame (tested).

**D7 — Satellite handling.** One deploy serves one brand (`BRAND`). The Studio reads `activeBrand()` for look and non-spec copy and for the storefront id. The state machine, every disclosure, quote and consent terms, the forfeiture and cancellation wording slots and the **frame text** come from code (`spec-copy.ts`, `STUDIO_MOCK_FRAME`), identical for every brand; a brand may set headings, Guide Me niche labels, sample direction titles and house art only through the content seam (later steps). Screens use role variables only; a brand-specific tweak is a `memeskins.css` rule (SM8). The mock wallet is a fixture and says nothing about credits working across brands (Q6). No publisher, game or trademark name appears in a fixture. All mock pages are noindex and private paths; `/studio/guide`, `/studio/free` and `/studio/fixtures/` were added to `PRIVATE_PREFIXES` in SM0 (`/studio/brief/` and `/studio/projects/` were already there).

## The `mock-studio.*` types

All in `apps/web/src/studio/types.ts`, strict, app-local, **proposals, not contracts**. The public contracts in `packages/contracts` are not edited. A later root PR (M6b) decides whether any is promoted.

| Type | What it stands in for |
|---|---|
| `BriefInput` (`GuidedBriefInput`, `FreeBriefInput`) and `NormalizedBrief` | `CreativeBrief.v1`: Guide Me and Create Freely normalize to one brief (R05-A02, R05-A03) |
| `DirectorJob` | `DirectorPlanJob.v1`: bounded, non-billable (`billable: false` is a literal) |
| `PlanApproval` | the `plan-approval` request: exactly three distinct directions, the brief revision, a 64-hex content hash |
| `RefinementIntent` | `RefinementIntent.v1`: change, keep, exact typography, constraints |
| `FinalAvailability` | `FinalAvailability.v1`: what may be offered, never a grant; print qualification is the literal "separate and not decided here" |
| `MockStudioCommand` (18 kinds) | one command per doc-16 endpoint plus Save, Request quoted revision, and the mock-only `advance`; each carries an `Idempotency-Key`, and an `expectedRevision` where doc 16 requires one |

No command carries a storefront, owner, price, eligibility, stage, capability or `canAuthorize` field (strictness is tested). There is no refund or credit command.

## Case-to-scenario table

Every in-scope case of plan section 9 has at least one named scenario in `apps/web/src/studio/fixtures/scenarios.ts`. A scenario with `0` variants is catalogued so it is not dropped and is proven by the later step named in the last column. "Variants" counts golden screen variants SM0 already ships. SM9 turns this table into status rows with CI evidence. No row is `PASSED`.

| Case | Scenario | Screens | Variants | Proven by |
|---|---|---|---|---|
| CF-01 | `standard-final-unqualified` | ST-00 ST-06 ST-08 | 1 | SM1, SM8 |
| CF-02 | `apparel-route-unverified` | ST-00 ST-06 ST-08 | 1 | SM1, SM8 |
| CF-03 | `standard-revoked-before-authorize` | ST-06 ST-08 | 1 | SM1, SM8 |
| CF-04 | `director-ok-concept-unavailable` | ST-04 ST-05 ST-08 | 2 | SM1, SM8 |
| CF-05 | `insufficient-credits` | ST-08 | 1 | SM1, SM8 |
| CF-06 | `topup-returns-to-changed-quote` | ST-08 | 1 | SM1, SM8 |
| CF-07 | `sso-interrupted-before-consent` | ST-03 ST-08 | 1 | SM1, SM8 |
| CF-08 | `promo-two-devices` | ST-06 ST-07 | 2 | SM1, SM8 |
| CF-09 | `promo-then-bundle` | ST-06 ST-07 ST-08 ST-11 | 1 | SM1, SM2a, SM8 |
| CF-10 | `promo-unknown-then-zero-charge` | ST-07 | 1 | SM1, SM8 |
| CF-11 | `promo-persistence-fails` | ST-07 | 1 | SM1, SM8 |
| CF-12 | `batch-0-1-2-3` | ST-09 ST-10 ST-11 | 4 | SM2a, SM8 |
| CF-13 | `two-persisted-third-zero-charge` | ST-10 | 1 | SM2a, SM8 |
| CF-14 | `two-persisted-third-unknown` | ST-10 | 1 | SM2a, SM8 |
| CF-15 | `three-stored-settlement-pending` | ST-11 | 1 | SM2a, SM8 |
| CF-16 | `skip-1-use-2` | ST-12 ST-13 | 2 | SM2b, SM8 |
| CF-17 | `skip-both-reopen` | ST-12 ST-14 | 2 | SM2b, SM8 |
| CF-18 | `refinement-disliked` | ST-12 ST-13 ST-16 | 1 | SM2b, SM8 |
| CF-19 | `switch-concept-after-branch` | ST-11 ST-12 ST-17 | 1 | SM2a, SM2b, SM8 |
| CF-20 | `edit-brief-after-approval` | ST-05 ST-08 ST-11 ST-12 | 2 | SM1, SM2a, SM2b, SM8 |
| CF-21 | `final-quote-viewed-only` | ST-14 ST-16 | 1 | SM2b, SM8 |
| CF-22 | `final-unknown` | ST-14 ST-16 | 1 | SM2b, SM8 |
| CF-23 | `final-uncharged-failure` | ST-16 | 1 | SM2b, SM8 |
| CF-24 | `final-delivered-saved` | ST-16 ST-17 | 2 | SM2b, SM8 |
| CF-25 | `final-objective-defect` | ST-16 | 1 | SM2b, SM8 |
| CF-26 | `final-aesthetic-complaint` | ST-16 | 1 | SM2b, SM8 |
| CF-27 | `billed-no-persisted-deliverable` | ST-16 | 1 | SM2b, SM8 |
| CF-29 | `reconnect-two-devices` | ST-09 ST-10 ST-16 | 0 | SM1, SM2a, SM3b, SM8 |
| CF-30 | `narrow-widths` | ST-05 ST-08 ST-10 ST-16 | 0 | SM4, SM5, SM6, SM7, SM8 |
| CF-32 | `no-final-expiry-not-configured`, `final-forfeiture-notice` | ST-13 ST-14 | 2 | SM2b, SM8 |
| D-01 | `no-qualified-downstream-use` | ST-08 | 1 | SM1, SM8 |
| D-02 | `route-revoked-after-bundle-paid` | ST-09 ST-10 | 1 | SM2a, SM8 |
| D-03 | `billed-but-storage-failed` | ST-10 | 1 | SM2a, SM8 |
| D-04 | `compare-partial-no-final` | ST-10 ST-11 | 1 | SM2a, SM8 |
| D-05 | `rights-unavailable-planning-works` | ST-05 ST-08 | 1 | SM1, SM8 |
| D-06 | `final-forfeiture-notice` | ST-14 | 1 | SM2b, SM8 |
| PE6-01 | `edit-brief-after-approval` | ST-05 ST-08 ST-11 ST-12 | 2 | SM1, SM2a, SM2b, SM8 |
| PE6-02 | `edit-brief-after-approval` | ST-05 ST-08 ST-11 ST-12 | 2 | SM1, SM2a, SM2b, SM8 |
| PE6-08 | `final-uncharged-failure` | ST-16 | 1 | SM2b, SM8 |
| PE6-09 | `final-unknown` | ST-14 ST-16 | 1 | SM2b, SM8 |
| PE6-10 | `promo-persistence-fails` | ST-07 | 1 | SM1, SM8 |
| PE6-11 | `director-quota-reached` | ST-04 | 1 | SM1, SM8 |
| PE6-12 | `director-ok-concept-unavailable` | ST-04 ST-05 ST-08 | 2 | SM1, SM8 |
| PE6-13 | `route-revoked-after-bundle-paid` | ST-09 ST-10 | 1 | SM2a, SM8 |
| PE6-17 | `refinement-disliked` | ST-12 ST-13 ST-16 | 1 | SM2b, SM8 |
| PE6-19 | `switch-concept-after-branch` | ST-11 ST-12 ST-17 | 1 | SM2a, SM2b, SM8 |
| PE6-21 | `strict-public-boundaries` | ST-08 ST-16 | 0 | SM0, SM3a, SM3b |
| PE6-23 | `revised-final-uncharged-failure` | ST-16 | 1 | SM2b, SM8 |
| PE6-25 | `strict-public-boundaries` | ST-08 ST-16 | 0 | SM0, SM3a, SM3b |

Out of scope here and left `NOT_RUN`:

| Case | Reason |
|---|---|
| CF-28 | Staff RBAC and remedies belong to M8a. |
| CF-31 | A documentation statement that visual approval is separate from backend acceptance; repeated in the SM9 evidence record. |
| PE6-18 | Audited remedy execution belongs to M8a. |
| PE6-25:staff | The staff half of PE6-25 (the staff projection) belongs to M8a; only the customer half is in scope here. |
| PE6-24 | Remedy replay belongs to M8a and stays NOT_RUN. |

`PE6-25` is in scope for its customer half (no staff, refund, evidence, idempotency or invoice field in a customer projection), proven by the leak scan over every fixture.

## Test hooks for later steps

- **JSX in unit tests.** Tests run under `node --conditions=react-server --import tsx` with no root tsconfig, so `react-dom/server` refuses to load and JSX defaults to the classic runtime. Screen files that tests render carry `/** @jsxRuntime automatic */` and `/** @jsxImportSource react */` as their first lines, and `tests/studio-settings.test.ts` walks the element tree with a small renderer. SM4 to SM7 copy both. Tests are `.ts`, so they use `createElement`.
- **Stylesheets.** A screen component must not import a stylesheet (Node cannot load `.css`). Each UI step imports its stylesheet from the route or page that mounts it, with `st-` selectors only.
- **Actions.** The production CSP has `form-action 'none'`, so a `<form>` post cannot be the action mechanism the plan's UI rules describe. Buttons call the same-origin `/api/v1/studio/*` routes with `fetch`. The smoke check refuses the global fetch function in any `apps/web` source file that is not on its short allowlist, so **SM4 to SM8 cannot call the routes until the coordinator adds the reviewed mock client files to that allowlist (a root request, C-13 of the reconciliation)**. Each such client keeps every call a literal same-origin `/api/v1/studio/` path.

## Rollout

None. The mock is local and CI only. No deployment is given `M6A_STUDIO_MOCK`; setting it on a hosted environment has no effect (D0). Nothing is applied to staging or production by this milestone, and no step may ask for it.

## Rollback

Revert the PR. Nothing is deployed, stored or migrated; the switch is closed everywhere, so even a merged step leaves every deployment unchanged. Whole milestone: delete `apps/web/src/studio`, `apps/web/src/app/studio/fixtures`, the tests and this ADR, remove the `STUDIO_MOCK_FRAME` block from `spec-copy.ts`, the three added private prefixes and the one `.env.example` entry. The closed preview at `/studio` is what `main` shows today.

## Security notes (SM0 skill pass)

- Closed by default for every unset, malformed, hosted and launch-approved input; each reason has a test. The page gate runs before `params` is read and answers the standard `notFound()`; a test asserts the order in every mock page.
- The static isolation test follows the **import closure** (relative and `@/` imports, re-exports, dynamic `import()` and `require`), not only each file's own imports, and bans `@vynvori/db`, `@vynvori/commerce`, `@vynvori/shared/server`, Medusa and storage SDKs, provider SDKs, Node network and filesystem modules, and the identity, Medusa and composition runtimes. Its own scanner is tested against a synthetic tree with a chain of re-exports, so a bypass fails the suite.
- No network call: `scripts/security-smoke.mjs` (root lane) already refuses the global `fetch` function, `dangerouslySetInnerHTML` and `eval` in every `apps/web` source file, mock files included, so SM0 needs and adds none; the isolation test adds `XMLHttpRequest`, `WebSocket`, `EventSource`, `sendBeacon` and `innerHTML`, and bans the Node network modules and the SDK packages listed above.
- Fixtures and engine files are deterministic by test: no `Math.random`, `Date.now`, `new Date()`, timers or random ids (the session id of SM3a lives in `studio/server/`, the only exemption).
- No secret, key or credential is introduced; the session capability of SM3a is opaque and unsigned by design. No cookie, header or body field can set `storefrontId` or `ownerKey` (the command schemas reject them).
- The pages are noindex, private paths and out of the sitemap for every brand (tested in `seo.test.ts`).
- Residual: in-memory state is per process (F10 of the plan), so no hosted demo is possible until a durable adapter is decided. SM3a and SM3b are the security-critical steps and need the `security-reviewer` pass before the founder looks.

## API and event changes

None public. No route with state was added. `/studio/fixtures/[screenId]` is a server page that is closed unless the switch is open. No contract, schema, event, migration, dependency, workflow, protected file or flag changed. `packages/contracts` is byte-intact.

## Resources used

ADR-0026 (allocated in the registry for this step). No migration journal number, no advisory-lock key, no contracts grant. One commented `.env.example` key name (root grant). `apps/web/src/lib/spec-copy.ts` gained the `STUDIO_MOCK_FRAME` block (task 3 of the SM0 brief says the step adds the key; the file list in plan section 6 omitted it) and `apps/web/src/lib/seo/routes.ts` gained three private prefixes (in the plan's list).

## Open points for the coordinator

1. **ADR number.** Settled: the registry records ADR-0026 for M6a SM0 (ADR-0027 for M8a, M4 takes a later number). No action.
2. **Switch tightening** (D0): confirm that closing every hosted `VERCEL_ENV` value, not only `production`, is acceptable.
3. **Plan wording on forms.** The plan's UI rule "actions are real `<form>` posts" cannot hold under `form-action 'none'`; SM4 to SM7 should read the "Actions" note above.
4. **Smoke allowlist.** `scripts/security-smoke.mjs` is a root-lane file. SM4 to SM8 need allowlist entries for the mock client files before they can call the mock routes; the coordinator should plan that root PR before SM4 starts.

## SM1 (engine part 1: brief, Director, plan approval, offers, promo, bundle quote)

*Recorded by the records step of 2026-12-04 from the body of [#108](https://github.com/smallhingelabs/vynvori/pull/108) (merged 2026-12-04 06:15Z, `62b97fe`). Not a new decision: it records what the step built and the deviations the coordinator accepted.*

**Built (`apps/web/src/studio/engine/`).** `StudioStorePort` and the in-memory adapter with one atomic `commit` (project change, idempotency entry and promo claim, all or none), compare-and-swap on a project revision, every record keyed by `StudioScope` so a record is `NOT_FOUND` under another brand or owner. Canonical JSON and a SHA-256 request hash that excludes the key, with deterministic ids (no random, no clock). Guide Me and Create Freely normalize to one `NormalizedBrief`; a real edit restarts planning. One Director job per brief revision (the D2 bound), moved only by an explicit `advance`; the draft has no hash or version; approval freezes exactly three distinct directions against the brief revision, is idempotent and allocates no concept slot. One identity-bound promo claim per owner (Plane C promo guard) with a Plane B guard on every operation step; unknown outcome and persistence failure end under review, hold the claim and are never re-offered; a verified zero-charge failure kills that claim. The bundle quote goes through the contracts' guards and exists only with a qualified Standard final, rights, the concept route and one downstream use. Screens ST-00 to ST-08, always parsed with `StudioScreenV1Schema`; `createStudioEngine` with `StudioPort` (`execute`, `screen`, `entry`, `promoQuote`) and a mock-only `simulate` control.

**Deviations accepted by the coordinator.** (1) `fixtures/sample-quotes.ts` is new and not on the step's list, because the SM0 isolation test lets only `studio/fixtures/` read the synthetic amounts. (2) A scenario overlay in `quote.ts` supplies the cause for `no-qualified-downstream-use` (D-01) and `rights-unavailable-planning-works` (D-05), and applies the `standard-revoked-before-authorize` (CF-03) capability only on `simulate({ applyScenarioRevocation: true })`. (3) Engine-level failure codes with no `CustomerErrorCode` (`WRONG_STAGE`, `STALE_REVISION`, `IDEMPOTENCY_CONFLICT`, `RIGHTS_ACK_REQUIRED`, `DIRECTOR_UNAVAILABLE`, `PROMO_UNAVAILABLE`, `NOT_FOUND`, `INVALID_COMMAND`); SM3a maps them to HTTP. (4) The offer disclosure wording lives in `offers.ts`, with the same text as the SM0 fixtures. (5) Quote expiry is not modelled (no clock, no numeric expiry); staleness comes from plan, capability snapshot and price policy, so `QUOTE_EXPIRED` is not produced. (6) "Two devices" in the promo race is two concurrent presses by one owner: exactly one wins, the other gets `PROMO_ALREADY_USED` or `STALE_REVISION`.

**Cases touched (engine level, none PASSED):** CF-01 to CF-11, CF-20, D-01, D-05, PE6-01, PE6-02, PE6-10 to PE6-12. **Rollback:** revert the PR; nothing is deployed, stored or migrated.

## SM2a (engine part 2: authorize, three slots, scripted outcomes, partial states, select)

*Recorded from the body of [#113](https://github.com/smallhingelabs/vynvori/pull/113) (merged 2026-12-04 07:08Z, `0e1db5c`; it replaces #111, which GitHub closed when #108's branch was deleted).*

**Built (`engine/post/`).** `authorize_bundle` re-checks on the server (one package per project, stage, quote identity and storefront, sign-in, capability snapshot, price policy, sample wallet, three distinct approved directions, a qualified Standard final and a permitted downstream use) and allocates exactly three slots in one atomic commit; every refusal is a stored rejection that changes no state, and a later top-up never makes an old press authorize. `slots.ts` holds the package (Plane C bundle graph) and the Plane A stage, and every hop goes through the contracts' graphs. `outcomes.ts`: `advance` takes one scripted step per press; unknown and storage-failed slots end under review (hold kept, case opened, same operation id, never delivered, settled, released or retried); a verified zero-charge slot releases its hold and is terminal; a lost concept route opens one `lost_capability` case. `select.ts`: `select_version` opens only at 3/3 stored and moves no money.

**Deviations.** `store.ts` and `commands.ts` are edited though not on the list (SM1's comments say SM2a appends to them); `tests/studio-engine-pre.test.ts` changed by five lines (the "later steps are refused" test now uses `quote_final` and `skip_refinement`, assertions not weakened). Settlement pending (CF-15) is modelled by `three-stored-settlement-pending`. Same-slot retry after a zero-charge failure (CF-13) has no command: the engine never retries, and a second `authorize_bundle` with a new key is refused. A brief edit after authorization (CF-20) is refused with `WRONG_STAGE` because Plane A has no edge for a new plan with old slots kept.

**Open for the founder:** CF-13 (a same-slot retry command with fresh consent, a new key and a new operation id, or the support-case path) and CF-20 (a post-purchase new-plan branch, or refusal). **Cases touched:** CF-01 to CF-07, CF-09, CF-12 to CF-15, CF-20 (refusal half), CF-29 (engine half), D-01 to D-05, PE6-12, PE6-13.

## SM2b (engine part 3: refine, final, close, cases, history, revocation)

*Recorded from the body of [#122](https://github.com/smallhingelabs/vynvori/pull/122) (merged 2026-12-04 07:56Z, `b90cf6a`).*

**Built (D5 items 9 to 12).** Refinements: authorize, skip and restore the two included slots; a refinement has no quote, hold or receipt; a slot is `used` only on a verified persisted delivery and is bound to the version it started from; an unknown or storage-failed outcome locks the slot and opens one case; a verified uncharged failure gives the slot back under a new operation id. Final: `quote_final` and `authorize_final`; the quote carries `refinementClosureNoticeVersion` and is bound to a digest of the slots, so a quote the customer read goes stale if a slot changes (disclosure before consent). Delivered closes the package and forfeits unused slots; a verified uncharged failure releases the hold and the package reopens through the guarded C-02 edge; unknown or storage failure goes to `closure_pending` with a `financial_reconciliation` case and no retry; route loss goes to `remedy_pending`. History, Use and Save: a read-only timeline; only an explicit `use_version` changes the active version. Cases: `open_case` stores a fixed public message only, never the customer's text. Revocation after purchase opens one `lost_capability` case and forfeits nothing. Screens ST-12 to ST-17 are built and parsed with the strict schema.

**Notes.** `fixtures/sample-quotes.ts` has an additive edit (`buildFinalQuote`, `buildFinalOperation`, `sampleWalletCoversFinal`); the history handler was renamed `chooseVersion`. **Follow-ups for SM8:** `quote_final` has no UI trigger (ST-11 `availableActions` keeps its SM2a list), the ST-11 controls are `aria-disabled` stubs, Plane A has no edge from `final_unavailable` to `quote_final`, and per-attempt provider scripting does not exist.

## SM3a (mock session boundary and pre-purchase routes; security-critical)

*Recorded from the body of [#121](https://github.com/smallhingelabs/vynvori/pull/121) (merged 2026-12-04 07:56Z, `b530961`), which asked the coordinator to append this section.*

- **Routes.** `GET config` (entry screen, session state, scenario ids, CSRF token); `POST config/session` (`start` with an optional catalogue scenario, `sign_in`, `sign_out`); `POST drafts`; `PATCH projects/:id/brief`; `GET projects/:id/status` (optional `?view=brief_review|director_review`, read-only); `POST director-plans`; `POST plan-approval`; `GET offers`; `POST promo/quote`; `POST promo/authorize`; `POST bundles/quote`. The route decides the command kind, the header the key, the body the rest; `kind` or `idempotencyKey` in a body is refused.
- **Session.** Cookie `__Host-vynvori_studio_mock`, CSRF pair `__Host-vynvori_studio_mock_csrf` and header `x-vynvori-studio-mock-csrf`; `Path=/; HttpOnly; Secure; SameSite=Strict`, no `Max-Age` (no lifetime invented). Only server-minted capabilities resolve, and a session is bound to the deploy's storefront. Sign in keeps the owner and rotates the capability; `start` makes a new owner.
- **Scope.** `{ storefrontId: activeBrand().id, ownerKey: session }`; neither is read from a header, body, query or path.
- **Errors.** 404 is identical for closed, absent, foreign, malformed id and no session. Engine rejections map to 400, 401, 402, 409, 422 and 503 with fixed messages chosen by code and the caller's own current screen for re-sync.
- **Order.** guard (every check independent of project existence), then session, then project id, then engine. Nothing logs. No rate limit (it would be an invented limit; local and CI only).
- **Guard.** An app-local copy of the M1b guard pattern (plan F7): same-origin `Origin`, `Sec-Fetch-Site`, double-submit CSRF, exact JSON content type, 32 KiB body cap, `Idempotency-Key` format, strict query. Importing the real guard would pull commerce and identity into the mock, which the isolation test forbids.
- **Security review** (fresh-context `security-reviewer` plus the checklist): no critical or high finding. Fixed: the cookie reader matched a valueless part (exact-name parsing now), and a malformed first draft no longer mints a session. Recorded, not changed: (2) on a closed deploy the route paths are observable (405 for unexported verbs, a JSON 404 instead of `main`'s HTML 404); (4) only `VERCEL_ENV` closes the switch on a hosted deploy, so a non-Vercel host with the switch set would be open (`settings.ts` is SM0's file, and the CI browser job runs `next start` with `NODE_ENV=production`, so `NODE_ENV` cannot be the extra gate); (3) no cap on sessions or projects while open (a cap is an invented limit); (5) and (6) info items (Origin derived from the Host-based request URL, and the isolation scanner not following computed `import(expr)`).
- **Open for the founder:** accept that a closed deploy shows the route paths exist, or require exact parity with `main`; add a second gate in `settings.ts` for non-Vercel hosts (for example a deploy marker the CI browser job does not set). **For SM8:** `__Host-` and `Secure` cookies on `http://localhost` work in Chromium and Firefox and WebKit may refuse them.

## SM3b (post-authorization routes; security-critical)

*Recorded from the body of [#126](https://github.com/smallhingelabs/vynvori/pull/126) (merged 2026-12-04 08:49Z, `03050b9`), which asked the coordinator to append this section. The edit to `studio-mock-runtime.ts` (SM3a's file) was an additive grant by the coordinator on 2026-12-04 under the founder's delegation.*

- **Routes (12 files under `projects/[id]/`).** `POST bundles/authorize`; `POST refinements/:slot/{authorize,skip,restore}` (slot `1` or `2` from the path; anything else is the uniform 404); `POST versions/:version/{select,use}`; `POST finals/quote` and `finals/authorize`; `POST cases` (no `expectedRevision`, per the engine schema); `GET cases/:caseId` returns `{ projectId, revision, case }`; `GET operations/:opId` returns `{ projectId, revision, operation | null, refinement | null }` with exactly one set; `POST advance` takes `{ operationId }`, is mock-only, moves one named operation of the caller's own project one scripted step and accepts no revision. `GET status` also accepts `?view=concepts|refinement_1|refinement_2|final|history`, all read-only.
- **Path fields.** The slot and the version are the path's alone. A body that names `slot`, `versionId` or `kind` is a 400, before any session or engine call.
- **Reads.** `cases/:caseId` and `operations/:opId` build the current screen through the engine's read path and return only that screen's customer projection, never the stored record. An unknown or malformed id is the uniform 404, and so is a Director job id.
- **Order, errors, headers.** As SM3a: guard, session, path ids, engine; the uniform 404; fixed messages per code; `no-store` and `noindex`; nothing logs.
- **Tests (`studio-routes-post.test.ts`, 12) and mutation checks.** The full journey over HTTP, replay and conflict through HTTP, funds, `advance` isolation, non-financial actions leaving receipts byte-identical, reads with zero commits (CF-29), no client authority on any mutating route, uniform 404 on all 12 routes, guard-first ordering, one import per route file. Each of four mutations (dropping the body-path refusal, disabling `guardMutation` in `pathCommand`, answering reads with no session, returning `case: null` instead of the 404) failed a named test.
- **Security review:** no critical, high or medium finding. Low: `advance.operationId` is `z.string().min(1)` with no length cap or pattern (suggested `.max(96).regex(/^[A-Za-z0-9_-]+$/)`; the schema is in `studio/types.ts`, outside this step); `advance` has no `expectedRevision` by design (an explicit user action per press).
- **Open for the founder or SM8:** `save_version` and `request_quoted_revision` have engine support and no route, and ST-15 to ST-17 offer both (for example `versions/:version/save` and `versions/:version/revision`); the operation read follows the plan (`projects/:id/operations/:opId`) while doc 25 and doc 21 say `/api/v1/studio/operations/:id` (keep it, or move it at M6b); the SM3a questions carry over unchanged.

## Founder decisions of 2026-12-04 (recorded by the records step)

*Source: the founder approved the recommendations in section 6 of the progress audit report on 2026-12-04 at 13:49Z (registry decisions log). They settle the open points of the SM sections above; none changes a contract, a flag or a gate by itself.*

- **Q3 (SM8).** The browser CI job may run a server with `M6A_STUDIO_MOCK=true`. The switch is set only on the server process that `scripts/browser-studio-scenarios.mjs` (called from `browser-web.mjs`) starts, never in the job-wide environment. SM8 first checks that WebKit accepts the `__Host-` cookies on `http://localhost`.
- **CF-13 and CF-20 (SM2a).** No same-slot retry command: a verified zero-charge failure follows the support-case path. A brief edit after purchase stays refused with `WRONG_STAGE`. Both are revisited at M6b with real provider evidence and a doc 22 decision.
- **SM3a.** The visibility of the closed deploy's route paths is accepted as is. A small follow-up lands **before SM8**: a second explicit off-switch marker for hosts that are not Vercel (Root allocates the commented `.env.example` key name and grants the `settings.ts` edit), and a format bound on `advance.operationId` (a length limit and a character pattern in `studio/types.ts`; a format check on a mock id, not a business limit).
- **SM3b.** `save_version` and `request_quoted_revision` get mock-only routes inside SM8, in the SM3b pattern (for example `versions/:version/save` and `versions/:version/revision`), with a grant on `studio-mock-runtime.ts`; they stay mock-only until M6b decides real endpoints. The operation read stays project-scoped (`projects/:id/operations/:opId`) in the mock and is aligned with doc 25 when the real adapter arrives.


## Note from ADR-0028 (2026-12-04, flags plan)

Step F4 of [Flags-Plan.md](Flags-Plan.md) folds the D0 closure switch into the typed flag registry as `studio.mock` (kind `dev`). `M6A_STUDIO_MOCK` stays its environment opener on non-hosted runs only, and `studioMockSettings` keeps its signature, reason codes and tests. The decisions above are unchanged until that step merges.

## SM0 follow-up (second off-switch marker and `advance.operationId` bound)

*Source: the founder's 2026-12-04 decision under "SM3a" above; granted by Root for the overnight run. Edited: `apps/web/src/studio/settings.ts`, `apps/web/src/studio/types.ts` (the `advance` command only), `apps/web/tests/studio-settings.test.ts`, `apps/web/tests/studio-routes-post.test.ts`. No contract, flag, migration, lock key or dependency changed.*

- **D0 gains a fifth condition.** `studioMockSettings` is closed when the key `M6A_STUDIO_MOCK_DEPLOYED` is **present with any value** (the empty string, `"false"` and `"0"` included): it is a presence test, not a boolean, so a deploy cannot disable it by mistake. It is meant to be set on every host that is not Vercel, where `VERCEL_ENV` says nothing (a container, a VM, any other platform). Local runs and the CI browser job never set it. It can only close: it never opens the mock, and the opener stays `M6A_STUDIO_MOCK` alone. It is not a `VYNVORI_*` key (`packages/shared` rejects unknown `VYNVORI_*` keys). The new reason code is `deploy_marker_set`; the order of reasons is switch, kill list, hosting, marker, brand. The check sits in both the evaluator-open and the evaluator-closed path, so a live activation row cannot open the mock past the marker. `.env.example` does not yet carry the key name; Root adds the commented name (the PR body proposes the text). Setting the marker on a real host is a deployment step and stays with the founder; this change sets nothing anywhere.
- **`advance.operationId` is bounded.** `z.string().min(1).max(96).regex(/^[A-Za-z0-9_-]+$/)` (`MOCK_OPERATION_ID_MAX_LENGTH`, `MOCK_OPERATION_ID_PATTERN` in `studio/types.ts`). Every operation id the mock mints (`op-` plus hex, `mock-op-concept-n`) fits. This is a format check on a mock id, not a business limit and not an invented value. A malformed id is refused on the route with `400 INVALID_COMMAND` before the store is read; a well-formed unknown id is still the uniform `404`.
- **Not changed.** The closed deploy's visible route paths (accepted as is by the founder), `advance` having no `expectedRevision`, and the SM8 cookie question.
