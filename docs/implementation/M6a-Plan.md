# M6a plan — mock Studio workflow and UX contracts (W2, gated)

Status: **PROPOSED, revision 2 (reconciled, see the record below). Not approved. A plan is not permission to implement.** The founder lifted the W2 gate for the M6a mock on 2026-12-03 (section 0); the lift does not approve this plan or any step, and no M1b, M3 or ACC row changes (registry authority rule 2). Author: M6a plan thread (docs only), started by the coordinator. Base: `main` @ `b3239f8` (after #80). Date: 2026-12-03.

Authority: none granted yet. ADR-0026, the `.env.example` key and every file named below are **requested, not allocated** (section 12). This document changes no code, schema, flag, workflow, dependency, contract or protected file. It is a new file and nothing else.

> **Reconciliation record (2026-12-03).** Revision 2 applies the M6a row of section 6 of [Plans-Reconciliation-2026-12.md](Plans-Reconciliation-2026-12.md) (merged in #93) and records the founder's gate decision. It changes: (1) the ADR number is **ADR-0026** (ADR-0025 is the storefront id tag; ADR-0027 is M8a), as allocated by the coordinator on 2026-12-03; the registry row is the coordinator's records PR, not this one; (2) the claim in section 12 that ledger `0008` is unallocated is removed: `0008` is M7 S10, `0009` S11, `0010` S12 and `0011` M8a SA6, and a storefront tag on ledger quotes and reservations is a later migration after `0011` (G-07); (3) advisory-lock key 9 is held for a later durable-studio journal, with 5 for M4, 6 for M5 and 8 for M8a; (4) SM4 to SM7 confirm at step start whether a UI needs a `fetch(` allowlist entry in `scripts/security-smoke.mjs`, and `scripts/browser-web.mjs` has one owner per wave, SM8 first (C-13); (5) the question ids map to the reconciliation: Q1 is Q-01 and Q3 is Q-13. **Left as written on purpose:** the SM0 table row, the SM0 file list and the SM0 brief still say "ADR-0025", because the SM0 thread works from them; read every "ADR-0025" in those three places as ADR-0026. Nothing here is approved, and the plan has had no independent review.

> **CI names (2026-11-27, PR #42).** One `ci.yml` with jobs `changes`, `integrity`, `lint-typecheck`, `unit`, `build`, `security`, `db-integration`, `container` and `browser (chromium|firefox|webkit)`. M6a needs no database, so **`db-integration` is not an evidence source for this milestone**. Web tests under `apps/web/tests/*.test.ts` run in `unit` (root `test:m0` globs that folder, not recursively), contract tests in `unit`, and Firefox and WebKit results count only from the `browser` jobs.

## 0. The gate: what blocks M6a today, and what the founder can decide

Three documents say three different things. They are listed from loosest to strictest.

| Source | What it says about M6a | Today |
|---|---|---|
| [Doc 15](../technical/15-implementation-milestones.md) (milestone M6a and the dependency graph) | Depends on **M2 + M1b**, "may parallelize with M3"; "unmet external gates do not prevent implementing safe mocks or non-billable drafts"; mock provider outcomes only | M2 synthetic infrastructure PASSED. M1b local implementation merged, auth flag off, **not PASSED** |
| [MILESTONE-PROGRESS.md](MILESTONE-PROGRESS.md), founder decision of 2026-11-02 | "M4 and M6a wait for M1b PASSED" | M1b not PASSED (central trust remedy, live migration and grants, live negatives and sign-off still owed) |
| [Registry](ORCHESTRATION-REGISTRY.md) wave plan, W2 row | W2 = M4 + M6a, prerequisites **M1b PASSED and M3 PASSED**, status **blocked** | M3 is "local closure complete, not PASSED"; PASSED needs B4 (founder screen-reader pass) and B5 (real scanning, which is stage 2 and comes only after launch with real customers) |

**Plain reading.** Under the registry row, M6a cannot start until after launch, because M3 PASSED waits for stage-2 scanning. Under doc 15 alone it could start now. The plan below is built so that it does not need either prerequisite to be true: the mock Studio uses no identity provider, no database, no ledger, no Medusa, no provider, no storage and no cloud. It stands in a simulated identity and shows it as a simulation.

**Founder decision (omor). Made on 2026-12-03: "Lift W2 for M6a mock and W3 for M8a, synthetic and closed", which is option A below, for M6a only.** The registry decisions-log row is the coordinator's records PR. The text below is kept as the question that was asked.

| Option | Effect | Recommendation |
|---|---|---|
| **A. Lift W2 for M6a only, mock only, as scoped here** | M6a steps may start. M4 stays blocked. M6b stays blocked. No M1b or M3 acceptance row changes. The mock switch stays closed in every deployment (section 2, constraint 1) | **Recommended.** It removes no safety gate that the mock touches, and doc 15 already allows it. It gives the founder a walkable Studio and a validated fixture suite while the launch-critical work (M3 stage 2, M1b acceptance) goes on elsewhere |
| B. Keep W2 as written | M6a waits for M1b PASSED and M3 PASSED. No work | Safe, but the Studio UX contracts stay unexercised until after launch |
| C. Lift for the fixture and UI steps only (SM0, SM4 to SM7) | Screens render from fixtures; no engine, no routes | A fair middle path if the founder wants the engine and routes held back |

If A or C is chosen, the coordinator records the decision in the registry decisions log and the wave table in its own PR. **Recorded: option A, 2026-12-03.** The lift covers the mock only; M4 stays blocked, M6b stays blocked, and the mock switch stays closed in every deployment. What lifting does **not** do: it does not mark M1b, M3 or any ACC row passed, and it does not allow a real provider call, a real credit, a real identity claim or a deployment. Mock results can never be cited as evidence for ACC-03, ACC-22, ACC-14 or any M1b row.

## 1. Objective, scope and outcome

**Objective (doc 15, M6a).** Build the Studio workflow and its screens as a **mock**, driven by typed, runtime-validated fixtures and a deterministic simulation. It proves the UX contract of [doc 21](../technical/21-studio-ux-screen-contract.md), the state machines of [doc 22](../technical/22-canonical-state-machines.md) and the projection contracts already in `packages/contracts`, before any billable provider exists.

**In scope.**
- Unified briefs (Guide Me and Create Freely normalized to one brief), the bounded non-billable Director, an immutable three-direction approval, the two offer cards (optional promo preview and the paid 3+2 package), the promo race, the quote and consent screen, allocation of exactly three concept slots on authorization, 0/3 to 3/3 persisted partial states, the two optional refinement slots (skip, restore, use), final availability and quote, the unavailable and under-review states, Use, Save, Request quoted revision, Report a quality problem, the customer-safe support case view, and rights-aware version history. That is screens ST-00 to ST-17.
- The same journey for every brand: a satellite storefront (memeskins, and VYNVORI itself later) runs the same state machine with its own look (section 5).
- Mock provider outcomes only, chosen by a named scenario, never by chance or time.

**Out of scope (named so nobody builds it by accident).** Any provider adapter or call; any ledger write or import of `@vynvori/db`; Medusa, checkout, cart and top-ups (M4); real SSO, claim and sessions (M1b); real quotes, prices, credit amounts and rate cards; real model qualification and rights; staff case handling and remedies (M8a: CF-28, PE6-18, PE6-24); the editor, account, order and gallery screens (ED, CO, AC, GA, AD families, owned by M3, M4, M8a and M8b); R2 or any storage; any migration. The standalone screens `AC-01` and the staff screens are not built here; ST-10 and ST-16 only show the customer-safe case reference and status.

**Outcome.** Like M3, the terminal state of this plan is **"local mock closure complete, not PASSED"**. PASSED is the founder's call after the evidence record (SM9) and his own walkthrough checklist. M6a PASSED would still mean "the typed mock acceptance of doc 15 passed", never "Studio works".

## 2. Hard constraints (copy into every worker brief)

1. **Closed by default.** One server switch, `M6A_STUDIO_MOCK`, in the style of `M3_COMPOSITION_ENABLED` (not a `VYNVORI_*` flag, because `packages/shared` rejects unknown `VYNVORI_*` keys and requires the real flags to equal `false`). The mock is open only when it equals exactly `true` **and** `VERCEL_ENV` is not `production` **and** the active brand's search state is not launch-approved (`seo.launchApproved` is false). Anything else (unset, another value, a parse error) closes every mock page with `notFound()` and every mock route with the same uniform `404`. A closed deployment behaves exactly as `main` does today.
2. **No flags, no money.** No `VYNVORI_*` flag changes; `featureDefaults` stay all `false`; this milestone adds no flag. Nothing here enables `studio.ai_generation_paid`, `studio.free_promo`, `credits.purchasing` or any financial flag.
3. **No outbound anything.** Mock code (`apps/web/src/studio/**`, `apps/web/src/server/studio-mock-*`, `apps/web/src/app/api/v1/studio/**`) imports none of `@vynvori/db`, `@vynvori/commerce`, the identity runtime (`auth-runtime`, `identity-settings`), `medusa-*`, a provider SDK or storage code, and makes no network call except the UI's own same-origin relative requests to `/api/v1/studio/*`. A static test enforces this (the M7 D13 pattern).
4. **Mock labelling (the "disguise" rule of doc 15).** Every mock page renders a non-dismissible frame, before the first heading, that says the Studio is a simulation and that nothing is generated, charged, saved to an account or sent to a provider. Artwork is **house art only** and is captioned as a sample, never as generated output (the existing `/studio` page already does this). No currency symbol, no currency code and no money amounts appear anywhere. A test renders every screen and fails if a screen lacks the frame or contains such a string.
5. **No invented values.** Credit amounts, prices, hold limits, expiry periods, response times and model names are not invented. The few whole-unit numbers a quote screen needs for the insufficient-funds and top-up cases come from **one** module of `SYNTHETIC_*` constants (SM0), are shown with a visible "Sample amount" label, have no currency and no rate, and are not read by any non-mock code. Terms that are not approved (forfeiture of unused refinements, post-purchase route-loss remedy, hold response time) appear as marked "simulation, terms not approved" placeholders with a fixture notice version, and **no numeric expiry exists anywhere** (doc 05, doc 22).
6. **Deterministic and honest about time.** No `Math.random`, no `Date.now()` or `new Date()` in engine code (an injected clock), no timers and no hidden progress. Provider outcomes follow a scenario script and advance **only** when the user presses an explicit "Advance simulation" control in the frame or a test sends the command. Refresh, reconnect, back and forward never advance anything and never start anything (doc 21: no hidden reruns, no fake progress percentage).
7. **Public contracts stay byte-intact.** `packages/contracts/**` is not edited (a root PR may promote types later). Every outward projection is parsed with the existing strict schema (`StudioScreenV1Schema` and its members) and scanned with `findLeakedInternalFields`. No public field is added for the mock or for the brand. Types the canonical docs call "proposed contracts" and the package does not yet hold (a brief, a Director job, a refinement intent, final availability) are **app-local, versioned `mock-studio.*`** types in SM0 and SM1, marked as mock-only proposals.
8. **Identity is simulated and kept apart.** The mock session is an opaque, random, HttpOnly capability id, with its own cookie name and value space. It is never accepted by any other route, and no other cookie is accepted here. It is not signed, so no secret or key is introduced. A visible "Sign in (simulation)" control inside the frame sets it. Real issuer-plus-subject identity, the central SSO round trip and per-domain redirects are M1b and are not touched. The mock never reads a verified session and never writes a profile.
9. **Satellite scope on everything.** Every mock record, idempotency scope and quote id is keyed by `storefrontId` (section 5). A project made under one brand is `NOT_FOUND` under another.
10. **Lanes.** Not granted: dependencies and `package-lock.json`, `packages/contracts/**`, `packages/shared/**`, `packages/db/**`, `packages/commerce/**`, `security/**`, `scripts/security/**`, `.github/workflows/**`, protected files (including `docs/technical/20-acceptance-matrix.md`), `MILESTONE-PROGRESS.md`, the registry, `docs/technical/00`–`25` and the reference contracts, and any migration journal or advisory-lock key. Granted on request (section 12): ADR-0026 and the commented key name `M6A_STUDIO_MOCK` in `.env.example` (SM0 only). Everything else lives under the paths each step lists inside `apps/web`, `scripts/browser-*.mjs` (SM8) and `docs/implementation`.
11. **Stop and escalate** (AGENTS.md): any need for a numeric business value; a new dependency; a contract change; a workflow or security-policy change; anything that would make a mock screen look like a live paid service; a rights, region, payment or print gate that the mock appears to decide; a conflict with a canonical chapter; a file outside the step's list.

## 3. Cloud-sandbox facts (verbatim block for every brief)

- No Docker daemon and no live database in threads; no GCP, Neon, R2, Vercel or Medusa access. M6a needs none of them, so **every check here can run in the sandbox and on CI**. Chromium, Firefox and WebKit results still count only from the CI `browser` jobs; a local Chromium run is feedback.
- Containers are ephemeral and isolated: only pushed work exists. Commit and push work in progress. One branch from `main` per thread; GitHub through `gh api` only; never force-push, never merge.
- Before reporting a PR ready: `npm ci`, `npm run lint`, `npm run typecheck`, `npm test`, `npm run build:web` (for steps that add routes) and `npm run security:audit`, and paste the summary lines. A check that did not run is `NOT_RUN`, never passed.
- Only the skills and agents in `.claude/VENDORED.md` exist. Use `npm run smoke:security`, `npm run security:audit`, the `security-review` skill and the `security-reviewer` agent; there is no `/security-scan`.

## 4. Verified repository findings (read on `main` @ `b3239f8`)

| # | Finding | Consequence |
|---|---|---|
| F1 | `packages/contracts/src/screens.ts` already holds `StudioScreenV1Schema` for **ST-00 to ST-17** (a discriminated union, with `SCREEN_STAGE_MAP` and a runtime check that screen id and stage agree), `StudioStatusV3`, `ConceptCardV1` (exactly three), `StudioVersionHistoryItemV1`, `PromoEligibilityViewV1`, `SupportCaseViewV1`. `studio-plan.ts`, `quote.ts` (`QuoteViewV3` and its four offer kinds, `CreditWalletSummaryV1`), `operations.ts` (`PublicOperationV3`, `CustomerBundleFinancialSummaryV1`, `RefinementSlotV1`, `PackageStateV1`), `recovery.ts` and `remedy-public.ts` hold the rest of the projections | The mock **produces** these exact types; it invents no public shape. The golden fixtures are valid members of these schemas |
| F2 | `StudioCommandV1Schema` has only five actions: `inspect_quote`, `authorize_bundle`, `use_version`, `report_quality`, `resume`. [Doc 16](../technical/16-api-contracts.md) and [doc 25](../technical/25-route-api-event-domain-matrix.md) list far more commands (plan approval, promo quote and authorize, refinement authorize, skip and restore, concept select, final quote and authorize, cases, director plans) with no typed request body in the package | The mock needs its own request schemas. They are **app-local strict Zod types** (`mock-studio.*`), one per doc-16 endpoint, and are a candidate for a later root PR into `packages/contracts` at M6b. This is a finding for the coordinator, not a contract change here |
| F3 | There is no `CreativeBrief`, `DirectorPlanJob`, `RefinementIntent`, `FinalAvailability`, `DesignVersion` or `AssetManifest` runtime schema in the package (only the display variant `CreativeBriefDisplayV1`). Doc 21 calls them proposed contracts needing review | Same answer as F2: app-local `mock-studio.*` schemas, never presented as the contract |
| F4 | `packages/contracts/src/state-machines.ts` and `invariants.ts` hold the Plane A, B and C guards (`canMarkReceiptSettled`, `canMarkOperationDelivered`, `quoteGrantsEligibleBundleAuthorization`, `promoNeverOffsetsBundle`, `planHasValidConceptSlotMapping`, the bundle graph with the guarded C-02 reopen edge and `toCustomerPackageState`). Plane C uses the internal name `open_for_refinements`; the customer projection uses `refinements_open` | The engine **calls these guards**; it does not reimplement them. Both vocabularies are canonical and are mapped only at the projection boundary (M7 plan finding F11) |
| F5 | `apps/web/src/app/studio/page.tsx` is ST-00 as a closed preview with disabled buttons and house art. There is no `/studio/guide`, `/studio/free`, `/studio/brief/[draftId]`, `/studio/projects/[projectId]` or `/studio/projects/[projectId]/history`. `apps/web/src/lib/seo/routes.ts` already lists `/studio/brief/` and `/studio/projects/` as private paths; `/studio/guide` and `/studio/free` are not listed | SM0 adds the new prefixes to the private and noindex list and extends `seo.test.ts`. Indexing stays closed (`SITE_ORIGIN` null, `INDEXING_APPROVED` false, brand `seo.launchApproved` false) |
| F6 | `apps/web/src/brands/` holds `schema.ts`, `index.ts`, `vynvori.ts`, `memeskins.ts`. `PAGE_KEYS` already has `studio`; `getContent(brand, page)` is the only way components read marketing copy; spec-bound promises, state notices, rights wording and quote and checkout terms live in `src/lib/spec-copy.ts` and the renderers and "content can never reword them" ([README](../../apps/web/src/brands/README.md)). Shared screens read role variables (`--surface`, `--foreground`, `--accent`); `memeskins.css` is scoped to `html[data-brand="memeskins"]` or `ms-` classes and a test enforces it | Studio **content** may be brand-set through the seam; the state machine, disclosures, quote terms and the mock frame text may not. Brand looks apply through role variables, so a brand-specific Studio rule is a `memeskins.css` edit only |
| F7 | The composition API pattern is `app/api/v1/compositions/**` routes calling `invokeCompositionRoute` in `apps/web/src/server/composition-runtime.ts`, closed unless the identity canary and `M3_COMPOSITION_ENABLED` are on and never in Production. The request guard pattern (origin, `sec-fetch-site`, double-submit `x-vynvori-csrf`) is in `packages/commerce/src/auth-http.ts` | SM3a copies the **pattern**, not an import of the identity runtime. If the guard cannot be reused without importing it, SM3a writes a small app-local guard and says so in its PR |
| F8 | `scripts/browser-web.mjs` starts one production server with the flags off and calls `runEditorScenarios` and `runVisualScenarios` from sibling scripts; the browser CI job needs no workflow change to run a new sibling script. The 2026-11-03 ruling QA allowed flags-OFF scenarios only and did not approve a server-backed fixture (C1b) | M6a needs a server with the mock switch **on**. That is a founder question (Q3) and only blocks SM8 |
| F9 | The fixture sources exist: 32 mock cases `CF-01` to `CF-32` ([32-mock-fixtures-source.csv](../technical/reference-contracts/v1.1/review/32-mock-fixtures-source.csv)) plus six derived cases in [doc 24](../technical/24-traceability-acceptance-v1.1.md), the 25 recovery cases `PE6-01` to `PE6-25` ([csv](../technical/review-fixtures/NEGATIVE-RECOVERY-ACCEPTANCE-CASES.csv)), and `packages/contracts/tests/fixtures.ts` (synthetic numbers, a naming pattern to follow) | SM0 writes the table from each case to a scenario id and a step (section 9). Cases that belong to other milestones are listed as out of scope there, not silently dropped |
| F10 | Serverless instances do not share memory. A store held in memory gives reconnect and idempotency inside one process only | M6a's evidence runs in one process (`unit` and `browser` jobs), which is enough for doc 15's "idempotent reconnect" at mock level. It is **not enough for a hosted demo**. The mock therefore stays off every deployment until a durable adapter exists (Q4) |
| F11 | Existing styles: global `globals.css` and `missing-piece.css` hold `.studio-surface` and `.st-page`; a brand look is scoped by `data-brand` | Each UI step ships its own stylesheet and does not edit `globals.css` (section 6, file ownership) |

## 5. Design decisions (proposed content of ADR-0026)

**D1 Port and adapters.** The Studio is a `StudioPort` (typed commands in, `StudioScreenV1` out) with one adapter in this milestone, the mock engine. The UI and the routes depend only on the port, so M6b adds a real adapter without touching a screen. The doc-16 endpoint paths are used for the mock routes, so the client code is the client code of the real thing.

**D2 State, store and scope.** `StudioStorePort` with an in-memory adapter: compare-and-swap on a project `revision`, per-scope idempotency records, no clock reads. Every record is keyed by `StudioScope = { storefrontId, ownerKey }`, an app-local type. The public contracts carry **no** storefront field (they stay canonical); the scope is a server-side envelope, and `storefrontId` comes from `activeBrand().id` and is never read from a request. A second adapter (Neon) is out of scope, deferred and gated (Q4); its tables would carry `storefront_id` from their first migration instead of an `ALTER` later.

**D3 Idempotency, revision and replay.** Every mutating command carries an `Idempotency-Key` and, where doc 16 requires it, `expectedRevision`. Scope is `{storefrontId}:{ownerKey}:{commandKind}`. Same key and same canonical request hash returns the stored result; same key and a different hash is `IDEMPOTENCY_CONFLICT` and changes nothing; a stale revision is `STALE_REVISION` with the current screen. A business rejection is stored under its key (a later top-up never makes an old press authorize; a new press needs a new key, doc 06).

**D4 The simulation is a script, not a clock.** A scenario (SM0) names the capability snapshot, the sample wallet, and a per-operation provider script: `delivered`, `verified_zero_charge_failure`, `outcome_unknown`, `persistence_failed`, `route_unavailable`. The engine moves an operation one step along its script only on an explicit `advance` command (constraint 6). Doc 22 Plane B states are used as written; an unknown outcome stays `under_review`, never retried, never released and never settled; a persistence failure is never shown as delivered.

**D5 Plane A to C behaviour the mock must model (each is a test):**
1. Guide Me and Create Freely normalize to one brief; the same input gives the same brief (R05-A02/A03).
2. The Director is bounded and non-billable; quota exhaustion leaves a saved brief, no approved plan and no invented retry time (PE6-11).
3. The draft plan has no hash or version and cannot authorize anything; approval freezes exactly three distinct directions against the expected brief revision and is idempotent; concept slots are empty before and right after approval (PE6-01, PE6-02).
4. Editing the brief after approval makes a new plan and invalidates old quotes; purchased slots stay on their original directions (CF-20).
5. The promo is one identity-bound claim, separate from the paid package; two devices (two mock sessions of the same simulated identity) give one claim; an unknown claim is `under_review` and not re-offered; a persistence failure is not delivered (CF-08 to CF-11, PE6-10).
6. The quote is browsable with an insufficient wallet; authorization is disabled with a reason for an unqualified Standard final, no downstream use, an expired or stale quote, a revoked route or a changed price; a top-up in the simulation never authorizes by itself (CF-01 to CF-07).
7. Authorization allocates exactly three slots, one per approved direction, atomically, with the mock hold shown as held and never settled until delivery (ST-08, ST-09). A concept route that fails after authorization keeps the operation ids and opens a case with no blind retry (PE6-12, PE6-13).
8. The package shows 0/3, 1/3, 2/3 and 3/3 persisted cards with per-slot and aggregate customer-safe receipts and no provider fields; normal selection and the final path stay blocked until 3/3 or an approved remedy (CF-12 to CF-15).
9. Refinement slots: skip and restore only while the package is open; `pending` and `unknown` are locked; a slot is used only on a verified delivered output; a subjectively disliked result changes nothing (CF-16 to CF-19).
10. The final is a separate quote with the unused-slot disclosure **before** consent; submission puts the package in `closure_pending`; closure only on persisted delivery; unknown keeps it pending; a verified-uncharged first final on an open package reopens it only through the guarded edge, and a later revision on a closed package never restores slots (CF-21 to CF-24, CF-32, PE6-08, PE6-09, PE6-23).
11. Use, Save, Request quoted revision and Report a quality problem are separate, non-financial actions; a quality report never refunds, credits or reopens anything (CF-25 to CF-27, PE6-17). History shows each version with its rights and quality and cannot change the active version (PE6-19).
12. Capability revoked after purchase: assets and entitlements stay, expiry pauses, a case opens, nothing is silently forfeited (CF-03, doc 22).

**D6 Projection safety.** The engine returns only parsed `StudioScreenV1`. A leak test walks every screen of every scenario with `findLeakedInternalFields` and a deny list of provider words (vendor, invoice, cost, provider id). Receipts show customer units only.

**D7 Satellite handling (the founder decisions of 2026-12-03, applied to this milestone).**
- **Brand and scope.** One deploy serves one brand (`BRAND`). The Studio reads `activeBrand()` for look and non-spec copy and for `storefrontId`. Cross-brand tests: a record created under `vynvori` is `NOT_FOUND` under `memeskins` for the same owner key, and a quote id from one brand does not validate under the other (the quote id is derived from `storefrontId`, project, plan hash and price version).
- **Unskinnable.** The state machine, every disclosure, quote and consent terms, the forfeiture and cancellation wording slots and the mock frame text are the same for every brand and come from code (`spec-copy.ts`), not from `getContent`. A brand may set headings, the Guide Me niche labels, sample direction titles and its house art through the content seam.
- **Look.** Screens use role variables only; a brand-specific tweak is a `memeskins.css` rule scoped to the brand (SM8). No Studio rule goes into `globals.css`.
- **Shared wallet.** The founder chose visibly linked brands and one wallet. The real wallet is M7 plus M4. The mock wallet is a fixture and the mock says nothing about credits working across brands (Q6).
- **Storefront tag.** The mock carries `storefrontId` from day one so the later tag does not force a redesign. The real tag on projects, quotes, orders and QA items needs an ADR and migration numbers from the registry (the satellite verdict's step 5). That belongs to the persistence and satellite steps, **not** to M6a (section 12).
- **Sales channel and publishable key.** Medusa channels are M4. Nothing here.
- **Sign-in per domain.** Each new domain needs a central redirect registration and an ADR-0012 amendment when it is deployed. M6a has only the simulated sign-in and needs neither.
- **Rights and IP.** Fixtures use house art and neutral sample titles; no publisher, game or trademark names ship in a fixture. The founder lifted the lawyer gate for the memeskins catalogue on 2026-12-03 and accepts that risk; it does not reach this mock, which decides no rights. Rights wording on a screen is the doc 21 "rights warning" slot with generic fixture text.
- **Indexing.** All mock pages are noindex and private paths; the brand-aware `X-Robots-Tag` change stays with the PR that opens indexing for the first brand.

## 6. Steps, dependencies and lanes

One step = one thread = one branch from `main` = one pull request. Model tier: **SM3a and SM3b are security-critical** (they define the mock session, ownership and request boundary and are the only way the mock could become reachable): strongest model plus a `security-reviewer` pass before the founder looks at them. If a run is on the default model under an overnight window, the security review is still mandatory. SM0 is security-relevant (it owns the closure switch and the isolation test) and gets the `security-review` skill pass on the default model. All other steps use the default model.

```mermaid
flowchart LR
 SM0[SM0 ADR, switch, scope, fixtures, gallery, stubs] --> SM1[SM1 engine: brief to quote]
 SM0 --> SM4[SM4 UI ST-00..03]
 SM0 --> SM5[SM5 UI ST-04..08]
 SM0 --> SM6[SM6 UI ST-09..11]
 SM0 --> SM7[SM7 UI ST-12..17]
 SM1 --> SM2a[SM2a engine: authorize to concepts]
 SM2a --> SM2b[SM2b engine: refine, final, cases, history]
 SM1 --> SM3a[SM3a session boundary + pre-purchase routes]
 SM2b --> SM3b[SM3b post-authorization routes]
 SM3a --> SM3b
 SM3b --> SM8[SM8 wire pages, browser and brand sweep]
 SM4 --> SM8
 SM5 --> SM8
 SM6 --> SM8
 SM7 --> SM8
 SM8 --> SM9[SM9 acceptance suite, evidence, checklists]
 Q1{{founder: lift W2}} -.blocks all.-> SM0
 Q3{{founder: mock server in browser job}} -.blocks.-> SM8
```

| Step | Title | Depends on | Migration | Evidence source |
|---|---|---|---|---|
| SM0 | ADR-0025, closure switch, scope, golden fixtures, fixture gallery, screen stubs, isolation test | Q1 | none | `unit`, `lint-typecheck`, `build`, `security` |
| SM1 | Engine part 1: brief, Director, plan approval, offers, promo, quote | SM0 | none | `unit` |
| SM2a | Engine part 2: authorize, three slots, scripted outcomes, partial states, select | SM1 | none | `unit` |
| SM2b | Engine part 3: refinements, final, closure, use and case, revocation, history | SM2a | none | `unit` |
| SM3a | Mock session, request guard, idempotency and revision at the edge, config, drafts, director, plan, offers, promo, bundle quote routes | SM1 | none | `unit`, `build` |
| SM3b | Remaining routes: authorize, refinements, select, finals, use, cases, status | SM2b, SM3a | none | `unit`, `build` |
| SM4 | UI group A: ST-00 to ST-03 (entry, Guide Me, Create Freely, brief review and sign-in boundary) | SM0 | none | `unit`, `lint-typecheck` |
| SM5 | UI group B: ST-04 to ST-08 (Director, plan approval, offers, promo, quote and consent) | SM0 | none | `unit`, `lint-typecheck` |
| SM6 | UI group C: ST-09 to ST-11 (progress, partial, compare and select) | SM0 | none | `unit`, `lint-typecheck` |
| SM7 | UI group D: ST-12 to ST-17 (refinements, final quote, unavailable, final review, history) | SM0 | none | `unit`, `lint-typecheck` |
| SM8 | Wire the project routes to the engine, browser scenarios on three engines, both-brand sweep, mobile and accessibility sweep | SM3b, SM4 to SM7, Q3 | none | `browser (chromium|firefox|webkit)`, `unit` |
| SM9 | Acceptance suite, evidence record, founder checklists, proposed ACC effects (docs and tests) | SM8 | none | `unit`, `browser`; docs link check |

After SM0 merges, **five steps can run at once** (SM1, SM4, SM5, SM6, SM7); SM2a, SM3a, SM2b and SM3b follow the engine chain. Steps run in the registry's sliding window; a slot is filled only with a step whose dependencies are merged and whose files do not overlap a running step.

### File ownership (every path is new unless marked edit)

| Step | Files |
|---|---|
| SM0 | `docs/implementation/ADR-0025-M6a-Mock-Studio-Boundary.md`; `apps/web/src/studio/{settings.ts,scope.ts,frame.tsx,types.ts}`; `apps/web/src/studio/fixtures/{index.ts,screens.ts,scenarios.ts,amounts.ts}`; `apps/web/src/studio/screens/{registry.ts,entry.tsx,planning.tsx,concepts.tsx,finish.tsx}` (the four group files are typed stubs that render a visible "not built yet" panel; **each UI step replaces exactly one**); `apps/web/src/app/studio/fixtures/[screenId]/page.tsx` (closed unless the switch is open; noindex); `apps/web/src/lib/seo/routes.ts` (edit: private paths `/studio/guide`, `/studio/free`, `/studio/fixtures/`); `apps/web/tests/{studio-settings,studio-fixtures,studio-isolation}.test.ts`; `apps/web/tests/seo.test.ts` (edit); `.env.example` (**root grant**, one commented key name) |
| SM1 | `apps/web/src/studio/engine/{store.ts,memory-store.ts,idempotency.ts,commands.ts,brief.ts,director.ts,plan.ts,offers.ts,promo.ts,quote.ts,projection.ts}`; `apps/web/tests/studio-engine-pre.test.ts` |
| SM2a | `apps/web/src/studio/engine/post/{authorize.ts,slots.ts,outcomes.ts,select.ts}`; `engine/projection.ts` (edit: one dispatch for ST-09 to ST-11); `apps/web/tests/studio-engine-concepts.test.ts` |
| SM2b | `apps/web/src/studio/engine/post/{refinements.ts,final.ts,closure.ts,cases.ts,history.ts,revocation.ts}`; `engine/projection.ts` (edit: ST-12 to ST-17); `apps/web/tests/studio-engine-finish.test.ts` |
| SM3a | `apps/web/src/server/studio-mock-runtime.ts`; `apps/web/src/studio/server/{session.ts,guard.ts,respond.ts}`; `apps/web/src/app/api/v1/studio/{config,projects,drafts}/**` and `.../projects/[id]/{status,director-plans,plan-approval,offers,promo,bundles/quote}/route.ts`; `apps/web/tests/studio-routes-pre.test.ts`, `studio-session.test.ts` |
| SM3b | `.../projects/[id]/{bundles/authorize,refinements/[slot]/{authorize,skip,restore},versions/[version]/{select,use},finals/{quote,authorize},cases,cases/[caseId],operations/[opId],advance}/route.ts`; `apps/web/tests/studio-routes-post.test.ts` |
| SM4 | `apps/web/src/studio/screens/entry.tsx` (replaces the stub); `apps/web/src/studio/screens/entry.css`; `apps/web/src/app/studio/page.tsx` (edit: keep the closed preview when the switch is closed, render the mock entry when open); `apps/web/src/app/studio/{guide,free}/page.tsx`; `apps/web/src/app/studio/brief/[draftId]/page.tsx`; `apps/web/tests/studio-screens-entry.test.ts` |
| SM5 | `screens/planning.tsx`, `screens/planning.css`, `apps/web/tests/studio-screens-planning.test.ts` |
| SM6 | `screens/concepts.tsx`, `screens/concepts.css`, `apps/web/tests/studio-screens-concepts.test.ts` |
| SM7 | `screens/finish.tsx`, `screens/finish.css`, `apps/web/tests/studio-screens-finish.test.ts` |
| SM8 | `apps/web/src/app/studio/projects/[projectId]/page.tsx`; `.../history/page.tsx`; `apps/web/src/studio/screens/{registry.ts (edit),sim-controls.tsx}`; `apps/web/src/app/memeskins.css` (edit, scoped); `scripts/browser-studio-scenarios.mjs`; `scripts/browser-web.mjs` (edit: start the mock server and call the new scenarios); `apps/web/tests/studio-brand.test.ts` |
| SM9 | `apps/web/tests/studio-acceptance.test.ts`; `docs/implementation/M6a-Evidence.md`; `docs/implementation/M6a-Closure-Checklists.md`; the mock-fixture case table in `M6a-Evidence.md` |

No step touches `packages/**`, `.github/**`, `security/**`, `scripts/security/**`, protected files, `globals.css`, `missing-piece.css`, the registry or the progress ledger. `apps/web/src/studio/types.ts` (SM0) is the only place the `mock-studio.*` schemas live; later steps add to it only through SM1 (the briefs and commands) and SM2a/SM2b (their own commands), appending, not rewriting.

## 7. Step briefs

Each brief is pasted to a worker **together with sections 2 and 3**. The worker reads `AGENTS.md`, the registry, [doc 21](../technical/21-studio-ux-screen-contract.md), [22](../technical/22-canonical-state-machines.md), [18](../technical/18-ui-routes-and-state.md), the relevant rows of [16](../technical/16-api-contracts.md) and [25](../technical/25-route-api-event-domain-matrix.md), the contract files named in F1, `apps/web/src/brands/README.md`, and ADR-0026 once SM0 has merged.

**Common exit criteria.** `npm ci`; `npm run lint`; `npm run typecheck`; `npm test`; `npm run security:audit`; `npm run smoke:security`; `npm run build:web` for any step that adds a route or page. The PR body: the ADR-0026 section, the file list against section 6, security notes, API examples for new routes (request, response, rejection), screenshots at 390 and 1440 for UI steps, flags unchanged, and an evidence table with an explicit **NOT RUN** column citing the CI job and test lines for what only CI shows. No test is skipped, filtered or loosened.

### SM0 — Foundation
**Goal.** Make the mock safe to build on: the decision record, the closure switch, the scope type, the golden fixtures and the isolation test.

**Tasks.**
1. ADR-0025: context; the gate (section 0) and the founder's decision; D1 to D7 in final wording; the app-local type list and the promotion path; the case-to-scenario table (section 9); rollout (the mock is never deployed: local and CI only until Q4); rollback (revert the PR; nothing is deployed or stored); security notes; API and event changes (none public); flags (none).
2. `settings.ts`: `studioMockSettings(env, brand)` returning closed or open per constraint 1, with tests for each closing reason (unset, `"TRUE"`, Production, launch-approved brand).
3. `scope.ts`: `StudioScope`, brand-keyed key builders, the quote-id derivation. `frame.tsx`: the non-dismissible simulation frame, with the fixed wording from `spec-copy.ts` (the step adds the key) and an "Advance simulation" slot that SM8 fills.
4. `types.ts`: strict `mock-studio.*` schemas for the brief (Guide Me and free fields), Director job, plan approval, refinement intent, final availability and one command per doc-16 endpoint, each with `idempotencyKey` and `expectedRevision` where doc 16 requires them. They are marked proposals and are not exported anywhere outside the app.
5. Fixtures: one golden `StudioScreenV1` for every `ST-00` to `ST-17`, a named scenario catalogue covering `CF-01` to `CF-32` (those in scope) and the six derived cases, the `SYNTHETIC_*` amounts module, and `scenarios.ts` with the provider scripts. Fixtures use house art and neutral titles.
6. The gallery route `/studio/fixtures/[screenId]`: closed unless the switch is open, noindex, renders the registry's screen inside the frame, lists scenario variants. The four screen group files are typed stubs.
7. Tests: every fixture parses with the existing strict schema and `findLeakedInternalFields` is clean; screen and stage agree; the static isolation test (constraint 3); a text scan for currency strings; a test that the amounts module is imported only by fixtures; `seo.test.ts` covers the new private paths in both brands.

**Out of scope.** Engine logic, routes with state, real screens.

### SM1 — Engine part 1
**Goal.** D2, D3, D4 and D5 items 1 to 6 as a pure, deterministic engine behind `StudioPort`.

**Tasks.** `StudioStorePort` and the in-memory adapter (CAS revision, scoped idempotency records, injected clock); brief normalization; the Director with its bounded quota and the `director_quota_reached` scenario; the draft and approved plan projections with the content hash (canonical JSON, SHA-256); plan approval; brief edit after approval; the promo claim with the two-session race; the bundle quote through `QuoteViewV3` using the guards from F4 and the sample amounts; the closed-capability and expired-quote reasons; `projection.ts` for `ST-00` to `ST-08`.

**Tests.** One test per D5 item 1 to 6 and per matching `CF` and `PE6` case; replay of every command returns the same screen; same key with a different body conflicts; a stale revision returns the current screen; 100 interleaved commands in one process leave the store consistent (a unit-level concurrency check, not a database one); no `Math.random`, `Date` or timer in the engine files (static); outward screens parse and carry no leaked field; cross-brand `NOT_FOUND`.

### SM2a — Engine part 2: authorize to concepts
**Goal.** D5 items 7 and 8.

**Tasks.** `authorize_bundle` (re-checks owner, quote validity, three distinct directions, qualified Standard and a downstream use through the F4 guards; allocates three slots; atomic; the mock hold); the scripted outcomes and the explicit `advance`; partial states, aggregate and per-slot customer receipts; the bundle-level gate that blocks selection until 3/3; `select` with a revision guard; projections for `ST-09` to `ST-11`.

**Tests.** 0/3 to 3/3 as separate cards; one unknown outcome among three leaves the other two deliverable and keeps the unknown on its operation id with no second paid attempt; a verified zero-charge slot offers a same-slot retry only after a fresh consent and a new key; a persistence failure is `under_review` and not delivered; the concept route failing after authorization (PE6-13); authorize with insufficient funds, a stale quote and a revoked route are rejected with no state change; replay safety; no vendor field anywhere.

### SM2b — Engine part 3: refine, final, close, cases, history
**Goal.** D5 items 9 to 12.

**Tasks.** Refinement authorize, skip and restore with the F4 guards and the dual-vocabulary mapping; the final quote with the unused-slot disclosure and its notice version fixture; final authorize, `closure_pending`, persisted-delivery closure, the unknown and uncharged paths, the C-02 reopen rule and its refusal for a later revision; `use`, `save`, `quote_new_revision`, `report_quality`; customer-safe case creation and view; history; capability revocation after purchase; projections for `ST-12` to `ST-17`.

**Tests.** The rows listed in D5 items 9 to 12, with the first-final reopen and the closed-package refusal (PE6-08, PE6-09, PE6-23), the forfeiture disclosure shown **before** consent, no clock-based expiry anywhere (static), a quality report that changes no balance, slot or package state (PE6-17), history that changes nothing (PE6-19), a case replay with the same key (the case id only; remedy replay PE6-24 is M8a and stays `NOT_RUN`), and the customer projection leak scan (the customer half of PE6-25).

### SM3a — Mock session boundary and pre-purchase routes (security-critical)
**Goal.** The only door to the engine, closed by default, owner-scoped, idempotent.

**Tasks.** `studio-mock-runtime.ts` in the style of `composition-runtime.ts` (`server-only`, closed unless the switch is open); the opaque session capability (random id, `__Host-` style cookie with the same attributes as the existing guest capability, its own name, never accepted elsewhere); the request guard (origin, `sec-fetch-site`, CSRF double submit, content type and body size caps, `Idempotency-Key` format, `expectedRevision` parsing); uniform `404` when closed or when the project is absent or foreign; uniform error mapping to `CustomerErrorCode`; the pre-purchase routes of section 6; `Cache-Control: no-store`; no logging of keys, briefs or capability ids.

**Tests.** Closed means a `404` on every route and no cookie set; foreign and absent project give the same body and status; a cookie from one brand deploy is not accepted by the other; cross-site, wrong content type, oversize, a missing or malformed `Idempotency-Key` and a missing CSRF token are rejected before any engine call; GET never mutates; the session cookie is refused by every non-mock route and a verified-session cookie is refused here; a header or body field can never change `storefrontId` or `ownerKey`; error bodies and logs carry no capability id, key or brief text.

**Security review required** (checklist in section 10).

### SM3b — Post-authorization routes (security-critical)
Same boundary rules as SM3a for the remaining routes. Extra tests: authorize replays and conflicts through HTTP; `advance` is mock-only, needs the session and the owner's project, and cannot advance another owner's operation; `use` and `cases` are non-financial at the HTTP layer too (a response never changes a receipt); the status route is read-only and starts nothing (CF-29); no route accepts a client-sent eligibility, price, quote body or stage as authority. **Security review required.**

### SM4 to SM7 — UI groups
**Goal.** Presentational screens that take a parsed `StudioScreenV1` and render it, per doc 21 screen by screen: visible content, primary and secondary actions, back and resume rules, required states (skeleton, empty, data, validation error, access error, revision conflict, retry-safe, uncertain provider or financial state), credits wording, and the mobile and accessibility lines. Server components where possible; the smallest client script that keyboard, live-region and focus rules need.

**Rules for all four.** Each step replaces **one** stub file and adds one stylesheet. No `globals.css` edit. Role variables only, no brand-specific rule. Spec-bound wording from `spec-copy.ts`, brand-set wording only through `getContent`. A screen shows no money and no fake percentage. Actions are real `<form>` posts or buttons that call the SM3 routes, disabled with the server's reason when the screen says so. Sticky bars never cover the price, the consent or the primary action (320 wide). A live region announces only material transitions and focus never moves without the user's action.

**Tests per step (unit).** Every golden fixture and scenario variant for the step's screens renders without throwing; the frame is present; no currency string; every `allowedActions` entry maps to a control and nothing else does; the three-card screens render exactly three; an unknown or under-review state never shows a delivered label; headings, landmarks, names, error association and the reading order are asserted on the rendered markup; the stylesheet contains only selectors under the step's `st-` prefix (a static test like the memeskins scoping test).

### SM8 — Wire the pages, browser and brand sweep
**Goal.** The journey runs in a real browser on all three engines under both brands.

**Tasks.** `/studio/projects/[projectId]` and `/history` load the screen from the port and render it through the registry; the simulation controls in the frame; `scripts/browser-studio-scenarios.mjs` called from `browser-web.mjs` against a server started with the switch open (Q3); scenarios: Guide Me and Create Freely to one brief, plan approval, promo then bundle, insufficient funds then an authorize refused, 0/3 to 3/3 via `advance`, an unknown slot, skip and restore, final quote with the disclosure before consent, an unknown final, use and report, reload during every running stage with the same operation ids and no new request, the 320×480, 390×568 and 390×844 widths, 200% text, keyboard-only, reduced motion, and `axe` with the same `AXE_TAGS` the editor scenarios use (`wcag2a`, `wcag2aa`, `wcag21a`, `wcag21aa`, `wcag22aa`). A run under `BRAND=memeskins` covers the journey's main path. Report the added CI time as measured.

**Rules.** No filter, skip or loosened check; a WebKit prefetch failure is re-run once and cited against the registry row, never weakened; no console error is ignored.

### SM9 — Acceptance suite, evidence, checklists
**Goal.** One traceable suite and an honest record, like M7 S9 and M3 C8.

**Tasks.** `studio-acceptance.test.ts` with test names carrying the case ids; `M6a-Evidence.md` (per check: command, result, CI job and log line, an explicit NOT RUN list, the case table of section 9 with the status of each case); `M6a-Closure-Checklists.md` (founder walkthrough with exact commands to start the mock locally, a screen-reader pass on the Studio like B4, a copy-placeholder review, the durable-adapter decision). It proposes ACC effects (section 10); it edits no protected file.

## 8. Rollback

- **Code.** Revert the PR. Nothing is deployed, stored or migrated; the switch is closed everywhere, so even a merged step leaves every deployment unchanged.
- **Data.** None. The in-memory store lives and dies with the process.
- **Whole milestone.** Delete `apps/web/src/studio`, the mock routes, pages and tests, and the ADR section; remove the one `.env.example` line; the closed preview at `/studio` is what `main` shows today.
- **Nothing is applied to staging or production by this milestone**, and no step may ask for it.

## 9. Test and evidence matrix

**Doc 15 acceptance for M6a, mapped.**

| Doc 15 line | Where it is shown | Job |
|---|---|---|
| Strict typed and runtime-validated fixture suite | SM0 golden parse; SM1, SM2a and SM2b projection parse; leak scan | `unit` |
| Idempotent reconnect | D3 replay tests in the engine and over HTTP (SM3a, SM3b); reload tests in the browser (SM8) | `unit`, `browser` |
| No simulated paid operation disguised as production | frame on every screen; no currency; no "generated" wording on house art; closure switch tests; static isolation; noindex | `unit`, `browser` |
| Mobile and screen-level coverage | SM4 to SM7 render tests per screen; SM8 widths, text zoom, keyboard, reduced motion, axe | `unit`, `browser` |

**Case coverage.** In scope: `CF-01` to `CF-27`, `CF-29`, `CF-30`, `CF-32` and the six derived cases of doc 24. Out of scope here and left `NOT_RUN`: `CF-28` (staff RBAC, M8a) and `CF-31` (visual approval versus backend acceptance, a documentation statement SM9 repeats in the evidence record). From the recovery inventory: `PE6-01`, `02`, `08` to `13`, `17`, `19`, `21` and `23` are in scope; the customer half of `PE6-25` (no staff, refund or evidence fields in a customer projection) is in scope; `PE6-18`, `PE6-24` and the staff half of `PE6-25` need M8a; `PE6-03` to `07`, `14` to `16`, `20` and `22` belong to the editor, account and commerce milestones. SM0 writes the full table into ADR-0026 and SM9 turns it into status rows with CI evidence.

**Cannot run in the sandbox.** Firefox and WebKit (CI only). Everything else runs locally and on CI; only the CI result counts as evidence for the record.

## 10. Security review plan and proposed ACC effects

**Review.** `security-reviewer` agent and the `security-review` skill on SM3a and SM3b, and a skill pass on SM0. Standing checklist: closed-by-default holds for every unset, malformed and Production input; no route, cookie or header makes the mock reachable on a deployment that did not opt in; uniform `404` for closed, absent and foreign; the mock cookie and the real session cookie never cross; no secret is introduced; no client value is trusted as authority (eligibility, price, quote, stage, brand, owner); idempotency keys, capability ids and brief text never reach a log, a URL or an error; CSRF and origin checks run before the engine; responses are `no-store`; the static isolation test cannot be bypassed by a re-export; no `dangerouslySetInnerHTML`; user brief text is rendered as text and never echoed into markup unescaped; nothing is reachable from a crawler.

**Proposed ACC effects.** The coordinator writes the matrix after executed evidence; the founder decides. `docs/technical/20-acceptance-matrix.md` is protected and no step edits it. Mock evidence is **typed mock acceptance of Design Release 1.1** and is not production or backend acceptance (doc 24).

| Row | Today | After SM9 with CI evidence | Still open |
|---|---|---|---|
| ACC-UXC-01 to ACC-UXC-06 | NOT_RUN | mock evidence executed per row (screens, snapshots, negative fixtures, responsive and keyboard runs, route and deep-link fixtures) | the human keyboard and screen-reader runs (founder checklist) |
| ACC-37 | NOT_RUN | Studio half (ST-00 to ST-17) at mock level; ED, CO, AC, GA and AD families not covered | the non-Studio screens |
| ACC-13 | NOT_STARTED | IN_PROGRESS, mock only (one brief from both entries, 3 concepts, 2 refinements, version history) | real generation, M6b |
| ACC-28, ACC-30, ACC-31, ACC-34 | NOT_RUN | mock-level contribution recorded; not passed | real identity race (M1b with the M7 S4 claim table), real R2 failure recovery, real receipts |
| ACC-29, ACC-32, ACC-33, ACC-35, ACC-36 | BLOCKED | unchanged | model and rights evidence, expiry and forfeiture policy, final terms, M8a, an approved remedy |
| ACC-39 | NOT_RUN | unchanged: founder visual approval is separate from backend acceptance (CF-31) | |

No row is claimed PASSED. The M1b and M3 rows do not move.

## 11. Risks, assumptions and known gaps

- **The mock can be mistaken for a product.** Mitigation: the frame, house-art captions, no money, noindex, closed by default and absent from every deployment (Q4). A reviewer must read the first lines of any screenshot that leaves the team.
- **Drift between fixtures and contracts.** Mitigation: golden fixtures parse with the strict schemas on every run; any contract change fails the suite instead of silently diverging.
- **App-local `mock-studio.*` types may differ from what M6b needs.** Mitigation: one file, marked as proposals, with a later root PR to promote them (F2, F3, Q5).
- **State is per process (F10).** A hosted walkthrough would behave inconsistently across instances. Mitigation: no deployment gets the switch; Q4 decides the durable adapter.
- **The `unit` job grows.** The engine and screen tests are many but pure. Each PR reports the added time as measured.
- **Browser job cost and the ruling on server-backed fixtures (F8).** SM8 waits for Q3.
- **Doc 21 asks for `?stage`, `Idempotency-Key` and `expectedRevision` semantics the typed command union does not carry (F2).** The mock follows the docs, and the difference is reported to the coordinator rather than patched in the contracts.
- **Assumption:** brand `studio` content keys in `schema.ts` are enough for headings and sample titles. If a new section type is needed, that is a brand-lane edit and the step stops and asks.
- **Known gap by design:** no real quote, price, hold, SLA, expiry, remedy or rights text exists; the mock shows marked placeholders for them.

## 12. Resources requested from the coordinator (none allocated)

| Resource | Requested | Notes |
|---|---|---|
| ADR number | **ADR-0026**, allocated by the coordinator on 2026-12-03 for "M6a mock Studio boundary" (the storefront id tag took ADR-0025 and M8a ADR-0027) | One ADR, with a section per step (founder rule of 2026-11-28 for F2). Recorded in the registry by the coordinator's records PR, not by this plan |
| Migration journal | **none** | No migration in M6a |
| Advisory-lock key | **none** | Key 9 is held, not requested, for a later durable-studio journal (deferred item a); 5 is M4's commerce journal, 6 M5's production journal and 8 M8a's support journal |
| `.env.example` | one **commented key name**, `M6A_STUDIO_MOCK`, no value (SM0, root grant) | Not a `VYNVORI_*` key |
| `packages/contracts` | none | The promotion of mock types is a later root PR (M6b) |
| `packages/shared` | none | `featureDefaults` unchanged |
| Dependencies and lockfile | none | Uses `next`, `react`, `zod` and `node:test` already in the workspace |
| CI workflow | none | `browser-web.mjs` calls sibling scripts; the server switch is set in the script's child environment, not in the workflow (pending Q3). The file has one owner per wave and SM8 is first (reconciliation C-13) |
| Smoke-script allowlist | none expected | `scripts/security-smoke.mjs` limits `fetch(` in `.ts` and `.tsx` to listed files. SM4 to SM7 each confirm at step start whether the screen needs an entry; if so it is a root RESOURCE REQUEST (C-13) |
| Worker slots | up to five at once after SM0; the engine chain and route chain are serial | Within the sliding window; the coordinator decides how many run |

**Deferred and not requested now (so they are not lost).** (a) A durable Studio store for hosted walkthroughs: a new `packages/db/studio-migrations/` journal, `0001`, its advisory-lock key (key 9 is held for it; 5, 6 and 8 belong to M4, M5 and M8a), an ADR, the identity canary, and `storefront_id` on projects, quotes, orders and QA items from the first migration. It needs the founder's go and the M1b gate. (b) A ledger migration if quotes and reservations must carry `storefront_id` (the satellite verdict's storefront-tag step): ledger `0008` is allocated to M7 S10, `0009` to S11, `0010` to S12 and `0011` to M8a SA6, so this one comes after `0011` (proposed `0012`, reconciliation G-07), as its own step. (c) The contracts PR for the app-local types. (d) The ADR-0012 amendment per new domain, at deployment of a second domain.

## 13. Open questions for the founder

Defaults are what the plan assumes if the founder says nothing. Q1 blocks everything; Q3 blocks only SM8.

- **Q1 (section 0; Q-01 in the reconciliation). Lift W2 for M6a, mock only?** Options A, B, C above. **Decided 2026-12-03: A, lifted (founder).**
- **Q2. Sample numbers in quote screens.** The insufficient-funds, top-up and held-versus-settled cases need whole-unit numbers. **Default:** labelled "Sample amount", no currency, no rate, in one `SYNTHETIC_*` module. Alternative: placeholder slots only, as the catalogue does for prices, which weakens ACC-UXC-03 and ACC-UXC-02.
- **Q3 (Q-13 in the reconciliation). Browser job with the mock switch on.** The 2026-11-03 ruling approved flags-OFF scenarios only. The mock needs no database or cloud, only a second server started by the script with a non-`VYNVORI_` switch. **Default:** allowed (no workflow change). If not, SM8 shrinks to render checks on fixtures and the journey runs only in `unit`.
- **Q4. Durable state and hosted walkthroughs.** **Default:** none; the mock stays local and CI only, and no deployment gets `M6A_STUDIO_MOCK`. A hosted walkthrough needs a durable adapter (deferred item a) or a founder-run local demo.
- **Q5. Where do the new types live?** **Default:** app-local `mock-studio.*`; the coordinator promotes them to `packages/contracts` in a root PR when M6b starts.
- **Q6. Shared-wallet wording.** The founder chose visibly linked brands and one wallet. **Default:** the mock wallet is a fixture and the Studio says nothing about cross-brand credits until the real wallet exists; the "powered by" credit stays as in `main`.
- **Q7. Unapproved terms.** Forfeiture of unused refinements, cancellation wording and post-purchase remedy are shown as marked "simulation, terms not approved" placeholders with a fixture notice version. **Default:** yes. Approving real wording is a separate founder item (ACC-32, ACC-36).
- **Q8. Simulated sign-in.** **Default:** a labelled "Sign in (simulation)" control inside the frame, separate from the real sign-in, never touching the identity runtime.
- **Q9. Sample prompts for memeskins.** **Default:** neutral sample titles and house art only; game or publisher names in a Guide Me example would be a content decision with an IP flavour and waits for the founder.
- **Q10. Matrix edits.** ACC-11, 15 and 23 are already owed. Add the rows above to the same authorization request when the founder is ready; none is edited by a step.

## 14. Plan review log

**Revision 1 (this document).** First draft, docs only, written from `main` @ `b3239f8` by reading `AGENTS.md`, the registry, the progress ledger, docs 05, 15, 16, 17, 18, 21, 22, 24 and 25, the contracts package, the existing web code the mock touches (`app/studio`, `brands`, `lib/seo`, `server/composition-runtime.ts`), the M3 and M7 plans, and the project's satellite verdict and CMS decision. **No adversarial review, coordinator review or founder review has happened yet.** The coordinator should run an independent plan review (the M7 plan's revisions 2 and 4 are the model) before the founder is asked to approve. Findings from it are appended here as a later revision.

**Revision 2 (2026-12-03).** Applied the M6a row of section 6 of Plans-Reconciliation-2026-12.md and recorded the founder's gate decision (see the record at the top). Docs only; the SM0 text was left untouched on purpose. No review was run.

_Founder review outcome: pending._
