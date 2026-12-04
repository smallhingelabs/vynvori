# Flags plan: typed registry, protected activations and the staff console

Status: **plan, docs-only. A plan is not permission to implement.** The founder's go for steps F1 to F5 was given in the project thread on 2026-12-04 ("after the plan is written ... ask the coordinator to open a sonnet high thread to implement"). The coordinator confirms that go before F1 starts. Steps F6 to F8 are **blocked** (see section 4).

- Architecture: [ADR-0028](ADR-0028-Typed-Flag-Registry-and-Protected-Activations.md), allocated by Root on 2026-12-04.
- Starting commit: `main` at `f5f5220`.
- Decision record: the project artifact "VYNVORI flag architecture" (project file `flags-architecture/index.html`) and the decisions log row of 2026-12-04 in the [registry](ORCHESTRATION-REGISTRY.md).

## 1. Goal

Replace environment-variable flags with three pieces:
- one typed registry that defines every flag
- one protected activation file, which is the only way a flag turns on, per brand and per deployment
- one server-only evaluator that fails closed

CI shows the effective state of every brand and deployment. Environment may close a flag and never open one. Later, a `/staff` console gives the founder a status view and a runtime "off" switch, and grows into the home for other staff tools.

## 2. Invariants that every step keeps

1. **Every flag stays off.** The activation file is empty at the end of every step. No step adds an activation row. A row is added later only when the founder's own message names the flag, the brand and the deployment (ADR-0028 D6).
2. **The startup guard stays.** Any `VYNVORI_*` value other than `false` or unset still throws, so "never set a `VYNVORI_*` flag to true" stays literally true.
3. **Behaviour is identical.** F1 to F5 change no runtime behaviour on any existing deployment. The one intended exception is that F4 turns a now-unsupported environment opener into a startup error (section 3, F4). Each step proves this with tests that run against `main`'s behaviour.
4. **Fail closed.** Any error, unknown key, unreadable input or missing prerequisite resolves to closed, with a reason code. No value appears in errors or logs.
5. **Nothing reaches the browser.** No client component imports the registry, the activation file or the evaluator (`server-only`). Pages receive derived booleans only.
6. **No new dependency, no workflow edit, no cloud action.** Checks run inside the existing `npm test` and `npm run security:audit`.
7. **One step is one PR from `main`.** Steps are never stacked. Each step appends its own section to ADR-0028.
8. **Before calling a step done**, run `npm ci`, `npm run lint`, `npm run typecheck`, `npm test` and `npm run security:audit`, and paste the summary lines. The PR has an evidence table with a NOT RUN column.

## 3. Steps F1 to F5 (implementation thread, in order)

### F1: Registry v2 (no behaviour change)

**Files:**
- `packages/shared/src/flags/registry.ts` and `packages/shared/src/flags/types.ts` (new)
- `packages/shared/src/public.ts` (`featureDefaults` becomes a frozen derived view, all `false`)
- `packages/shared/tests/flags-registry.test.ts` (new)
- `packages/shared/package.json` (exports field only, if a subpath export is needed. This is not a dependency field)

**Work:**
- Define `FlagDefinition` and the 13 existing flags with the fields of ADR-0028 D1: kind, risk, owner, description, brands, deployments, requires, evidence and reviewBy.
- Brand ids are typed from the brand registry's id list, without importing `apps/web` into `packages/shared`. Use a `StorefrontId` string-literal list in shared that a test compares with `apps/web/src/brands`.
- Values the founder has not supplied stay empty:
  - `evidence` lists only rows that exist in doc 20, and an empty list when none applies.
  - `reviewBy` is required on every flag. F1 uses the review date recorded in the registry decisions log for this plan (proposed 2027-06-30, for the coordinator to confirm). It is a review prompt, not a business value.
- `featureDefaults` keeps its exact keys and values (snapshot test).

**Tests:** registry keys equal `featureDefaults` keys. Every flag has every field. Brand ids match `apps/web`. `featureDefaults` is unchanged byte for byte (snapshot).

**Lanes:** none.

### F2: Activation file, evaluator, kill list and effective-state snapshot

**Files:**
- `packages/shared/src/flags/activations.ts` (new, empty list, protected)
- `packages/shared/src/flags/evaluate.ts` (new, `server-only`)
- `packages/shared/src/flags/effective.snapshot.json` (generated)
- `packages/shared/src/server.ts` (route `features` through the evaluator)
- `packages/shared/src/public.ts` (`publicConfig` stops carrying `features`)
- `packages/shared/tests/flags-evaluate.test.ts` and `packages/shared/tests/flags-snapshot.test.ts`
- `apps/web/src/server/identity-settings.ts`, `apps/web/src/app/account/page.tsx`, `apps/web/src/instrumentation.ts` (read through the evaluator)
- `apps/web/tests/studio-settings.test.ts`, lines that read `publicConfig.features` (rewritten to assert against the registry; same intent)
- `docs/implementation/M0-protected-files.json` (add `activations.ts`)

**Work:**
- `isOpen(flag, ctx)` with the checks of ADR-0028 D3 and reason codes `unknown_flag`, `out_of_scope`, `not_activated`, `expired`, `prerequisite_missing`, `killed` and `error`.
- The deployment class comes from the same parsing as `parseServerConfig`: `local`, `ci`, `preview` or `production`. `ci` means the `CI` environment key is exactly `true` on a non-hosted run.
- The pinned identity canary becomes the prerequisite predicate of `identity.central_sso`, with identical behaviour. Its existing tests stay and pass unchanged.
- `FLAGS_KILL`: comma-separated registry keys. Whitespace and an empty list are allowed. An unknown key throws at startup.
- The snapshot generator lists, for each brand × deployment class, every flag with `open` or the closed reason. `npm test` fails if the committed snapshot differs from a fresh generation.

**Tests:**
- Combination tests over every flag × brand × deployment × {no row, expired row, killed, missing prerequisite, prerequisite present}, using a synthetic in-test activation list. The real file stays empty.
- An activated flag with a missing required config key is closed.
- A thrown error inside a check is closed.
- `FLAGS_KILL` with an unknown key throws.
- No client module imports `packages/shared/src/flags/**`. A static import test follows the existing isolation-test pattern.

**Grant needed:** the protected-files manifest entry (root lane). **Security review:** required (security-reviewer agent).

### F3: Security gate, lifecycle checks and the `flags` command

**Files:**
- `scripts/security/audit-policy.mjs` and its test `scripts/tests/security-policy.test.mjs`
- `scripts/flags.mjs` (new)
- `scripts/tests/flags-cli.test.mjs` (new)
- root `package.json` (`scripts` field only: `flags`, and adding the new tests to an existing test script)

**Work:**
- The audit policy keeps the `VYNVORI_*` false-only check and adds activation-file rules:
  - each row names a registry flag allowed for that brand and deployment
  - each row cites `decision` and `evidence` and has a valid `expires` where its kind requires one
  - its prerequisites resolve
  - a row past `expires` fails
  - a flag past `reviewBy` fails, with the message "review or remove this flag"
- `npm run flags` prints the status table from the snapshot. `npm run flags -- explain <flag> --brand <id> --env <class>` prints each check and the first one that fails.

**Tests:**
- A synthetic activation list with a missing decision, missing evidence, an out-of-scope brand, an expired row and an unknown flag: each one fails the policy.
- The empty real file passes.
- CLI output for a known closed flag names `not_activated`.

**Grant needed:** `scripts/security/**` (root lane). **Security review:** required. Never weaken an existing audit check to pass.

### F4: Fold the ad-hoc switches into the registry

**Files:**
- `apps/web/src/studio/settings.ts` and `apps/web/tests/studio-settings.test.ts` (M6a-owned)
- `apps/web/src/server/composition-runtime.ts` and `apps/web/tests/composition-config.test.ts` (M3-owned)
- `packages/shared/src/flags/registry.ts`
- the snapshot

**Work:**
- `studio.mock`, kind `dev`, risk `ux`, deployments `local` and `ci`, brands "not launch-approved". It keeps `M6A_STUDIO_MOCK` as its environment opener, limited to non-hosted runs (ADR-0028 D4). `studioMockSettings` keeps its signature and reason codes and delegates to the evaluator. Every existing test passes unchanged.
- `composition.enabled` and `composition.uploads`, kind `launch-gate`, risk `rights` (uploads) and `identity` (enabled), never `production` (as today). Their prerequisites are the staging identity canary, and for uploads every `M3_LIMIT_*` key.
  - The environment openers `M3_COMPOSITION_ENABLED` and `M3_COMPOSITION_UPLOADS` are retired. If either is set to anything, startup throws an error naming the replacement ("use an activation row, ADR-0028"). A deploy therefore cannot silently change from open to closed.
  - **Founder check before F4 merges:** confirm that no Vercel project currently sets these keys, or plan the matching activation row together with removing the key. This is the founder's action, because threads do not touch Vercel.
- `M3_SCAN_ADAPTER` and `M3_GC_GUEST_OBJECT_GRACE_SECONDS` stay typed configuration, not flags. The registry lists `M3_SCAN_ADAPTER` as a prerequisite of `composition.uploads`, and the status table shows when it is unset.

**Tests:** the existing studio-settings, studio-session, route and composition-config suites pass unchanged, except for the deliberate new startup error, which gets its own test. Snapshot updated.

**Coordination:** M6a SM8 and SM9 also edit around `settings.ts`, and the M3 track owns `composition-runtime.ts`. The coordinator sequences F4 so that it does not run alongside those steps. **Security review:** required.

### F5: Environment template, runbook and rule cleanup

**Files:**
- `.env.example`
- `docs/implementation/Flags-Runbook.md` (new)
- `README.md` (one pointer line)
- ADR-0028 (closing section for F1 to F5)

**Work:**
- In `.env.example`:
  - The `VYNVORI_*` lines become comments explaining that they accept only `false` or unset and that flags turn on only through the activation file. **The current header and lines assign `=false`. The founder rule says commented key names only, so they become `# VYNVORI_...=` comments.**
  - Add `# FLAGS_KILL=` with a one-line explanation.
  - Remove the `M3_COMPOSITION_*` key names with a pointer to ADR-0028.
- The runbook covers, for the founder and for agents:
  - how to ask for an activation, naming the flag, brand and deployment
  - what the PR must contain
  - how to read `npm run flags -- explain`
  - how to shut a flag: a Vercel rollback (seconds, founder), `FLAGS_KILL` and a redeploy (minutes, founder), or a revert PR (minutes)
  - how to retire a flag

**Grant needed:** `.env.example` (root lane).

## 4. Console phase F6 to F8 (planned, blocked)

**Blocked until both hold:**
- (a) staff sign-in works on a deployment: M1b PASSED for staff identity, and the M8a SA2 grants applied to a real database
- (b) the founder gives a separate go

Each step needs resources that Root allocates when the phase starts. None is allocated now.

| Step | What it builds | Needs |
|---|---|---|
| F6 | `/staff` console shell in `apps/web`: a layout, navigation and a closed gate (uniform 404 when closed). Served only on the house brand's deploy, `noindex`, no analytics, a verified staff session plus a fresh grant check. **Flags module, read-only:** the status table per brand × deployment, the explain view, review-by and expiry warnings, and "prepare activation", which shows the exact row text and a link to GitHub's web editor on `activations.ts`. No GitHub token in the app | Two staff permissions, "view flags" and "kill flag", added to the M8a SA2 grant model (support journal migration number from Root). `react-reviewer` and security review |
| F7 | **Kill table and kill action** (ADR-0028 D8): an append-only table, a definer-only `kill` / `lift` function, a short-cache read in the evaluator, and closed for risky flags when unreadable. The console "Turn off" action needs the "kill flag" permission, a step-up sign-in within the M8a maximum age, a typed reason, an idempotency key and CSRF protection. "Lift kill" needs the same and records who lifted it | A new migration journal (or a named section of an existing one) and an advisory-lock key from Root. A non-destructive rollback tested in CI `db-integration`. Security review |
| F8 | **More modules under the shell:** move the M8a SA11 staff screens (`/staff/support/**`) under the shared navigation, then a read-only limits view. Print QA (M5) and others are added by their own milestones | Coordination with the M8a and M5 owners |

**Not planned, needs a future ADR:** turning a flag *on* from the console at runtime (option B of the grilling round). This is decided by the founder after launch.

## 5. Resources and grants

| Resource | Step | Status |
|---|---|---|
| ADR-0028 | all | allocated 2026-12-04 by Root, recorded in the registry by this PR |
| `M0-protected-files.json` entry for `activations.ts` | F2 | requested; the coordinator confirms when F2 starts |
| `scripts/security/**` edit | F3 | requested; confirmed at F3 |
| `.env.example` edit | F5 | requested; confirmed at F5 |
| Edits to M6a-owned and M3-owned files | F2 (one test), F4 | requested; the coordinator sequences them with those tracks |
| Support journal number for the two staff permissions | F6 | not requested until the console phase is unblocked |
| Kill-table journal number and advisory-lock key | F7 | not requested until the console phase is unblocked |
| Dependencies, `packages/contracts`, `.github/workflows/**` | none | not needed |

## 6. Evidence each PR attaches

- The local summary lines of `npm ci`, `npm run lint`, `npm run typecheck`, `npm test` and `npm run security:audit`.
- The snapshot diff, which must be empty of `open` entries.
- An evidence table with a NOT RUN column. Database tests count only from CI `db-integration`; F1 to F5 add none.
- Security review notes for F2, F3 and F4.
- The CI job names and conclusions on the PR head.

## 7. Divergences from canonical chapters (not edited)

These are listed in ADR-0028 for the founder:
- docs 11 and 18 (staff operations as Medusa Admin routes)
- doc 13 (flags as Vercel environment)
- doc 17 (versioned flags with rollbacks, which this plan meets)
- doc 00 (typed flag names, kept)
- doc 21 (public capability flags, which become derived booleans only)

## 8. Open items for the founder

1. Before F4 merges: confirm that no Vercel project sets `M3_COMPOSITION_ENABLED` or `M3_COMPOSITION_UPLOADS` (section 3, F4).
2. Optional: update the claude.ai project instructions to mention activation rows, to match the AGENTS.md wording changed in this PR.
3. Later, after launch: whether the console may turn flags on at runtime (a future ADR).
