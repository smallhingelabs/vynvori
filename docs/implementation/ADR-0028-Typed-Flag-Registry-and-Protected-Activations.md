# ADR-0028: Typed flag registry, protected activations and the staff console

Status: **accepted by the founder's decisions of 2026-12-04 and proposed in the docs-only plan PR. Nothing is implemented.** The steps are in [Flags-Plan.md](Flags-Plan.md). Every flag stays off. No step in this ADR turns on any flag, and no step authorises a cloud, Vercel or deployment action.

ADR-0028 was allocated by the coordinator (Root) on 2026-12-04. It is the next free number in the registry. M4 and M5 receive later numbers.

## Context

Flags live in environment variables today:

- `packages/shared` has 13 typed booleans (`featureDefaults`). `parseServerConfig` maps each one to `VYNVORI_<NAME>`, throws at startup for any value other than `false` or unset, and throws for an unknown `VYNVORI_*` key. Only `identity.central_sso` can be true, and only behind a pinned staging-canary predicate. `scripts/security/audit-policy.mjs` fails CI on any `VYNVORI_*` value other than `false`.
- Each later milestone added its own switch with its own parser: `M6A_STUDIO_MOCK` (ADR-0026 D0), `M3_COMPOSITION_ENABLED` and `M3_COMPOSITION_UPLOADS`, `M3_SCAN_ADAPTER` and `M3_GC_GUEST_OBJECT_GRACE_SECONDS` (ADR-0022). There are also about 40 numeric limit keys (`M3_LIMIT_*`, `M8A_*`) with no defaults, where unset means closed.
- One codebase is deployed per brand (`BRAND`: `vynvori`, `memeskins`, more satellites planned).

Many more flags are coming. Environment-only flags scale badly in three ways:
- State is spread across Vercel projects that threads cannot read.
- Nothing links an activation to its evidence.
- CI tests only that every flag is false.

Canonical doc 17 asks for "versioned feature flags with rollbacks; validated environment schemas", and doc 00 asks for typed flags with dangerous ones off by default.

A four-voice council (2026-12-04) compared seven approaches:
- environment variables
- flags as code
- a Neon flag table
- Vercel Flags with the Flags SDK
- LaunchDarkly
- GrowthBook, Flagsmith and Unleash
- PostHog

All four voices chose flags as code. The free tiers of the hosted services lack approvals or audit logs, or keep them for enterprise plans. A dashboard toggle also bypasses the founder's merge and the evidence gate, and hosted flag state is a cloud setting that threads may not touch. The comparison is in the project artifact "VYNVORI flag architecture" (project file `flags-architecture/index.html`).

## Founder decisions (2026-12-04, project thread, 14:03Z to 14:14Z)

1. **Agents may activate and deactivate flags on the founder's command.** An agent adds or removes an activation row only when the founder's own message names the flag, the brand and the deployment. Nothing changes until the founder merges.
2. **A kill time of seconds to minutes is acceptable before launch.** Shutting a flag takes seconds with a Vercel rollback, and minutes with a kill-list redeploy or a revert PR.
3. **The ad-hoc switches are folded into the registry**, with behaviour proven identical.
4. **No experiments and no vendor.** No percentage or per-user targeting is built.

Grilling round, all answered "yes":

5. The canonical chapters are not edited. Stale canonical wording is listed as a divergence in the plan.
6. One staff console in the app under `/staff`, flags as its first module, with room for future modules. It is served only by the main VYNVORI deploy and stays closed until staff sign-in is live.
7. Option C for the console: at first it is read-only, plus a runtime "off" switch. Turning a flag on stays a PR. A console that can turn flags on at runtime is a separate decision after launch.
8. Targeting is brand × deployment only.
9. Numeric limits stay typed environment configuration, not flags. The registry declares them as prerequisites.
10. One Sonnet thread implements the steps in order, one PR per step, each from `main`, never stacked.
11. The console's runtime "off" switch is backed by a kill table that can only close flags. It is built with the console phase, not before.
12. The app holds no GitHub token. The console shows the activation row and a link to GitHub's web editor.
13. The console steps are blocked until staff sign-in is live (M1b PASSED for staff and the M8a SA2 grants applied).
14. Two new staff permissions, "view flags" and "kill flag". A kill also needs a recent step-up sign-in and a typed reason. Migration numbers are allocated when the console phase starts.

## Decision

### D1: One typed registry is the only definition of a flag

The registry lives at `packages/shared/src/flags/registry.ts`. Each entry declares:
- `kind`: `launch-gate`, `release`, `ops`, or `dev` (a local and CI simulation switch such as the M6a mock)
- `risk`: `financial`, `legal`, `rights`, `provider`, `identity` or `ux`
- `owner`: the milestone
- `description`
- `brands`: the list of brands it may open on, or "all"
- `deployments`: the classes it may open on (`local`, `ci`, `preview`, `production`)
- `requires`: other flags, plus named configuration keys that must be present and valid
- `evidence`: the acceptance-matrix rows that must be cited when it is activated
- `reviewBy`: a date

The existing flag keys and doc 00 names are kept. `featureDefaults` becomes a derived view of the registry, with every value `false`. A typo in a flag key is a type error.

### D2: One protected activation file is the only way a flag turns on

The file is `packages/shared/src/flags/activations.ts`, and it is listed in `M0-protected-files.json`. It is a typed list of rows. Each row has:
- `flag`, `brand` and `deployment`
- `decision`: the founder's message id or a registry decisions-log row
- `evidence`: the matrix rows and CI run URLs
- `expires`: a date, required for `release` and `dev` kinds, and optional for launch gates
- `note`

It starts empty. Git history is the audit trail and the founder's merge is the approval. This meets doc 17's "versioned with rollbacks".

### D3: One server-only evaluator that fails closed

`isOpen(flag, context)` imports `server-only` and returns `{ open: true }` or `{ open: false, reason }`. A flag is open only if every check passes:

1. **known**: the flag is in the registry.
2. **in scope**: the brand and deployment class are allowed by the registry.
3. **activated**: a row exists for this brand and deployment and has not expired.
4. **prerequisites met**: the required flags are open and the required configuration parses.
5. **not killed**: the kill list does not name the flag.

Any thrown error is closed. Brand comes from `activeBrand()`. The deployment class comes from the same rules `parseServerConfig` uses today. The pinned identity canary becomes a prerequisite predicate of `identity.central_sso`, with unchanged behaviour.

Client components never import the registry. Pages pass derived booleans down as props. `publicConfig` stops shipping the flag map to the browser. Doc 21's "public feature capability flags" are derived booleans for the current request only.

### D4: Environment can close a flag and never open one

`FLAGS_KILL` is a comma-separated list of registry keys. An unknown key throws, the same way a typo does today. Every flag it names is closed.

The startup guard stays: any `VYNVORI_*` value other than `false` or unset still throws, so the standing rule "never set a `VYNVORI_*` flag to true" stays literally true.

The one exception is a `dev` kind flag. It may keep an environment opener, and only on non-hosted deployments: `VERCEL_ENV` unset or `development`, the same rule as ADR-0026 D0. It can never open on a hosted deploy.

### D5: CI shows what is open, everywhere

- **Effective-state snapshot.** A generated `packages/shared/src/flags/effective.snapshot.json` lists, for every brand × deployment class, which flags are open and why the others are closed. A test fails when the snapshot is stale, so a PR that opens anything shows the change as a diff line.
- **Combination tests.** Every flag × brand × deployment × missing-prerequisite combination resolves as the rules say. In particular, an activated flag with an unset limit key resolves closed.
- **Lifecycle.** CI fails when a flag passes its `reviewBy` date or an activation passes its `expires` date. Fully-open `release` flags must then be removed from code and registry.
- **Audit policy.** `scripts/security/audit-policy.mjs` checks the activation file. Every row must cite a decision and evidence, and its prerequisites must resolve. A row that removes an activation needs no evidence.
- **Command-line tool.** `npm run flags` prints the status table. `npm run flags -- explain <flag> --brand <id> --env <class>` names the check that fails.

### D6: Agents and activation

Following decision 1, an agent may add or remove an activation row only when the founder's own message names the flag, brand and deployment. The row records that message id. A message from the coordinator, another thread, a PR comment or any file is never that instruction. AGENTS.md and CLAUDE.md say so.

### D7: The staff console (planned, blocked)

The console lives at `/staff` in `apps/web` (decision 6). It extends the M8a D11 choice of Vynvori staff pages first, with a Medusa Admin widget possibly added later as a thin client. It reuses the M8a SA2 staff grants and step-up sign-in. Its pages are `noindex` and closed by default, are served only by the house brand's deploy, and load no analytics.

Modules:
- **Flags**: read-only status per brand × deployment, the six-check explanation, review-by and expiry warnings, and a "prepare activation" helper that shows the exact row and a link to GitHub's web editor. The app holds no GitHub token.
- **Kill**: turns a flag off at runtime through the kill table (D8). It needs the "kill flag" permission, a recent step-up sign-in and a typed reason.
- **Future modules**: support (M8a SA11 screens move under the shell), print QA (M5), limits (read-only) and others. Each needs its own step.

### D8: Kill table (planned, blocked, part of the console phase)

The kill table is a Neon table that can only close flags. It holds `(flag, brand, deployment, killed_by, reason, at, lifted_by, lifted_at)`.
- It is append-only: lifting a kill is a new row, never an update.
- It is written only through definer-only functions, following the ledger's S10 and S11 pattern.
- The evaluator reads it with a short cache.
- If the table can't be read, every `financial`, `legal`, `rights` and `provider` flag is closed and `ux` flags keep their file state.

It needs a migration journal and an advisory-lock key from Root when the phase starts. None is allocated now.

### D9: Out of scope

- Hosted flag vendors and the Flags SDK. No new dependency.
- Percentage, per-user or per-region targeting.
- Experiments.
- Turning a flag on at runtime from the console. That needs a future ADR and the founder's decision after launch.
- Any change to numeric limits beyond declaring them as prerequisites.

## Consequences

- Turning a flag on needs a merge and a deploy. Before launch that is accepted (decision 2).
- The flag state is visible in the repository and reviewable in PRs. Threads can test it without touching cloud settings.
- More files enter shared lanes: the protected manifest, `scripts/security`, and `.env.example` (comments only). The plan lists the grants each step needs.
- The rule wording changes in AGENTS.md and CLAUDE.md (this PR). The founder's own project instructions on claude.ai may be updated to match. That is the founder's action.

## Divergences from the canonical chapters (not edited; for the founder)

| Chapter | Wording | Position under this ADR |
|---|---|---|
| 11, 18 | Staff operations are Medusa Admin extension routes | The console is Vynvori `/staff` pages first, as M8a D11 already decided. A Medusa Admin widget may follow as a thin client |
| 13 | `apps/web` on Vercel with "environment secrets/flags" | Flags move out of environment variables. Environment keeps secrets, limits, `BRAND` and the off-only `FLAGS_KILL` |
| 17 | "Versioned feature flags with rollbacks" | Met by the activation file's git history and revert. Not a conflict |
| 00 | Typed flag names; dangerous flags default to OFF | Kept. The registry carries the doc 00 names plus the existing extra keys |
| 21 | "Public feature capability flags" | Only derived booleans for the current request reach clients. Never the registry or activation map |

## Rollback

F1 to F5 are code and test changes with no migration. Revert the PR. With the activation file empty, every flag is off before and after.

F7 (the kill table) adds an additive migration with a tested non-destructive rollback, and its own section is appended here when it is built.

## Sections appended by steps

Each step of [Flags-Plan.md](Flags-Plan.md) appends its own section below and does not rewrite the decisions above.

### F1: Registry v2 (implemented; no behaviour change)

Files: `packages/shared/src/flags/types.ts` and `registry.ts` (new), `packages/shared/src/public.ts`, `packages/shared/tests/flags-registry.test.ts` (new). Starting commit `9cb552d`.

- The registry defines the 13 existing flags with every D1 field. `featureDefaults` is now a frozen view derived from `FLAG_KEYS`, with the same keys, order and `false` values. A snapshot test compares its JSON with the text it produced on `main` before this step.
- `STOREFRONT_IDS` is repeated in `packages/shared` because shared must not import `apps/web`. A test fails if it differs from the keys of `apps/web/src/brands`.
- **Scope is left empty on purpose.** `brands` and `deployments` are `[]` for every flag except `identity.central_sso`. An empty scope means "not approved yet", so such a flag cannot open anywhere, and the founder scopes a flag in a PR of its own. `identity.central_sso` is `["vynvori"]` on `["preview"]` because the pinned staging canary in `server.ts` already fixes that scope (preview deployment, origin `https://staging.vynvori.com`). F2 turns the canary into its prerequisite.
- **`requires` is empty everywhere**, meaning "none declared yet". No prerequisite was invented. F2 adds the canary predicate, and F4 adds the composition prerequisites.
- **`evidence` is a proposal.** It cites only acceptance rows that exist in doc 20 (a test checks this), and the founder reviews the mapping at the first activation. Citing a row passes nothing.
- `reviewBy` is `2027-06-30` for every flag, the review prompt proposed in the registry decisions log. It is not a business value.
- `owner`, `kind` (all `launch-gate`) and `risk` follow the milestone that owns each flag in doc 15.
- Nothing reads the registry yet. `parseServerConfig` and `publicConfig` behave as before, and the `VYNVORI_*` startup guard is untouched. Rollback: revert the PR.
- The root `package.json` `scripts` field changed once: `test:m0` also runs `packages/shared/tests/flags-*.test.ts`, so this and later flag tests run in `npm test`. No dependency field changed.

### F2: Activation file, evaluator, kill list and effective-state snapshot (implemented)

Files: `packages/shared/src/flags/activations.ts`, `evaluate.ts` and `effective.snapshot.json` (new), `packages/shared/src/server.ts`, `packages/shared/src/public.ts`, `packages/shared/tests/flags-evaluate.test.ts` and `flags-snapshot.test.ts` (new), `docs/implementation/M0-protected-files.json` (one entry, founder grant of 2026-12-04).

- **Evaluator.** `isOpen(flag, context, deps?)` applies the D3 checks in this order and returns a reason code for the first that fails: `unknown_flag`, `out_of_scope`, `not_activated` or `expired`, `prerequisite_missing`, `killed`. A thrown error returns `error`. Reasons and errors never carry an environment value. The decision object is frozen.
- **Context.** Brand comes from `BRAND` (unset means `vynvori`; any other value must be a known brand, else the flag is closed). The deployment class comes from the keys `parseServerConfig` already reads: `VERCEL_ENV` `preview` or `production`; `development` or unset is `local`; and `ci` only when `CI` is exactly `true` on a non-hosted run. An unknown class is closed.
- **Activation rows.** A row opens a flag only for its own brand and deployment, only inside the registry scope, and only until the end of its `expires` day in UTC. `release` and `dev` kinds need an `expires`. A malformed or missing required date counts as `expired`. The real file is empty and is now in the protected manifest.
- **Prerequisites.** Required flags must be open for the same brand and deployment (a cycle never opens). Required configuration keys must be present and non-blank (validity rules arrive with F4). The pinned staging identity canary is the prerequisite predicate of `identity.central_sso`, moved without change from `server.ts` into `evaluate.ts` as `pinnedIdentityCanary`.
- **Legacy identity opener, kept as it is.** `VYNVORI_IDENTITY_CENTRAL_SSO=true` still enrolls identity, only under the pinned canary, because the plan keeps that behaviour identical and the existing tests assert it. It is the only environment opener. **Open question for the founder:** retire it in a later step so that identity too opens only through an activation row. One stricter detail: the evaluator now also applies the registry scope (brand `vynvori`, class `preview`) to it, which the old code did not. The canary already pins a `preview` deployment on `staging.vynvori.com`, so only a deploy that sets `BRAND` to another brand is affected.
- **Kill list.** `FLAGS_KILL` is a comma-separated list of registry keys. Whitespace and empty entries are allowed. An unknown key throws at startup from `parseServerConfig`, with a message that does not echo the value. A killed flag is closed. Environment never opens a flag.
- **`parseServerConfig`** keeps the `VYNVORI_*` startup guard and the unknown-key and `NEXT_PUBLIC_*` checks unchanged, and now builds `features` from the evaluator for every flag. With the empty file the result is all `false`, as before. `FeatureFlags` widens from "only identity may be true" to `Record<Feature, boolean>`, because any flag may now open through a row.
- **`publicConfig`** no longer carries `features`. No client module imports the flags modules, `@vynvori/shared/public` or `@vynvori/shared/server` (a static test scans every `"use client"` file). The three web files that read `features` (`identity-settings.ts`, `account/page.tsx`, `instrumentation.ts`) are unchanged: they already read derived booleans from `getServerConfig()`, which now comes from the evaluator.
- **Snapshot.** `effective.snapshot.json` lists `open` or the closed reason for every brand x deployment class x flag, computed in an empty environment. A test fails when it is stale. To regenerate: `UPDATE_FLAGS_SNAPSHOT=1 npm run test:m0`; the switch is ignored when `CI=true`. Today no entry is `open`.
- **Tests.** Combination tests run all 13 flag keys x 2 brands x 4 deployment classes x {no row, other brand or deployment, expired, killed, missing or blank prerequisite, present}, using a widened copy of the registry and synthetic rows. Further tests cover scope, expiry boundaries, prerequisite flags and cycles, unknown and inherited keys, thrown errors, the environment-opener rules, the identity canary, `FLAGS_KILL`, context mapping and the client-isolation scan.
- **Test files outside the F2 list.** `packages/shared/tests/config.test.ts` and `apps/web/tests/composition-config.test.ts` read `publicConfig.features`. They now read `featureDefaults` with the same assertions, and the `publicConfig` key-list assertion drops `features`. `studio-settings.test.ts` changes the same way.
- Rollback: revert the PR. With the empty file every flag was closed before and stays closed.

F2 known limits recorded after security review:
- **Deployment class on a non-hosted production server.** A server that is not on Vercel (no `VERCEL_ENV`) is class `local`, or `ci` when `CI` is exactly `true`, whatever `NODE_ENV` says. This is the ADR-0028 D4 rule and it is required for the F4 mock switch, which runs on a production-mode server in browser scripts. It is harmless while no flag is scoped to `local` or `ci`. A later step that scopes a flag to `local` must remember that a self-hosted production server counts as `local`.
- **Kill-list typo.** A mistyped `FLAGS_KILL` key stops the app at startup (fail closed). A kill is therefore a two-step action, edit then redeploy, which matches decision 2 (a kill time of seconds to minutes).
- **Isolation scan.** The client-isolation test checks direct imports from `"use client"` files, not chains of imports. `public.ts` imports only the pure registry data.

### F3: Security gate, lifecycle checks and the `flags` command (implemented)

Files: `scripts/security/audit-policy.mjs` and `scripts/tests/security-policy.test.mjs` (founder grant of 2026-12-04), `scripts/flags.mjs` and `scripts/tests/flags-cli.test.mjs` (new), root `package.json` (`scripts` field only: `flags`, and `flags-cli.test.mjs` added to `test:security-policy`). Starting commit `865ca7d`.

- **Policy functions.** `audit-policy.mjs` gains two pure functions and no change to anything that was there. The existing `VYNVORI_*` false-only check is untouched and has a new regression test.
  - `validateActivations({ rows, registry, storefronts, deployments, now })` returns violations, each with a code and a flag key and never row text: `ACTIVATION_ROW_MALFORMED`, `_UNKNOWN_FLAG`, `_UNKNOWN_BRAND`, `_UNKNOWN_DEPLOYMENT`, `_OUT_OF_SCOPE`, `_DECISION_MISSING`, `_EVIDENCE_MISSING`, `_EVIDENCE_INCOMPLETE`, `_NOTE_MISSING`, `_EXPIRES_REQUIRED`, `_EXPIRES_INVALID`, `_EXPIRED`, `_DUPLICATE`, `_PREREQUISITE_UNRESOLVED` and `_PREREQUISITE_UNKNOWN`. Bad inputs throw `FLAG_POLICY_INPUT` instead of passing.
  - `validateFlagLifecycle({ registry, now })` fails a flag past its `reviewBy` with "review or remove this flag", and a malformed date with `FLAG_REVIEW_DATE_INVALID`.
- **What counts as a decision.** `decision` must be exactly a founder message id (`cmsg_` plus 40 to 64 letters or digits, case-sensitive) or exactly `registry decisions log YYYY-MM-DD` with a real date. Free text, a short placeholder id or extra words fail. The check cannot prove that the message exists or that the founder wrote it; the founder's merge of the protected file is the real gate (D6).
- **Evidence.** A row must list evidence, and its entries must together mention every acceptance row the registry requires for that flag. Mentioning a row passes nothing; the founder reads the evidence at merge.
- **Prerequisites.** Every flag a row requires must have its own live row for the same brand and deployment. An expired row is not a live prerequisite.
- **`npm run flags`** prints the status table from the committed snapshot. `explain <flag> --brand <id> --env <class>` lists the checks in D3 order, stops at the first failure and ends with the evaluator's own verdict. A test compares the explanation with the evaluator for every flag, brand and deployment, on the real registry and on synthetic registries with activations. `check` runs the activation rules, the lifecycle rule and a snapshot freshness test, and exits 1 on any violation. `snapshot` regenerates the snapshot and refuses when `CI=true`. The command reads no environment value and prints none. `status` warns and exits 1 when the committed snapshot is stale. The command compares real paths on startup, so a symlinked checkout path cannot make it exit 0 without running.
- **Where the rules run.** `npm test` runs the synthetic-list tests in `security-policy.test.mjs` and runs `flags check` against the real files in `flags-cli.test.mjs`, so a bad activation row or an overdue flag fails CI. **`npm run security:audit` does not run them**, because wiring them into `scripts/security/run-audit.mjs` is outside this step's grant. Asking for that wiring is an open question for the founder.
- **Not bounded.** `expires` has no upper limit, because a limit would be an invented value. The founder reads each date at merge.
- **Date-based failure.** `reviewBy` is `2027-06-30` for every flag, so `npm test` starts failing on 2027-07-01 until each flag is reviewed or removed. That is the intended lifecycle rule (D5).
- Rollback: revert the PR. No fingerprint, waiver or existing policy rule changed, and `security:audit` is unchanged.

### F4: Fold the ad-hoc switches into the registry (implemented)

Files: `packages/shared/src/flags/registry.ts`, `evaluate.ts`, `effective.snapshot.json`, `packages/shared/src/server.ts`, `packages/shared/package.json` (one `exports` entry, `./flags`), `apps/web/src/studio/settings.ts`, `apps/web/src/server/composition-runtime.ts`, and the tests for each. Branch from `main`, not stacked on F3.

- **Three flags added**, appended after the original 13 keys so those keep their text and order: `studio.mock` (kind `dev`, owner M6a, brands `all`, deployments `local` and `ci`), `composition.enabled` (launch-gate, M3, brand `vynvori`, deployment `preview`, requires `identity.central_sso`) and `composition.uploads` (launch-gate, M3, same scope, requires `composition.enabled` and the scan adapter and every upload and scan limit key). Each scope is the scope that already existed in code. No activation row was added: every new flag is closed in the effective snapshot.
- **`studio.mock`.** `studioMockSettings` keeps its signature, reason codes and answer order, and now asks the evaluator. The one environment opener is still `M6A_STUDIO_MOCK` exactly `"true"` on a non-hosted run, plus the brand checks that stay in the switch (valid id, not launch-approved). `FLAGS_KILL=studio.mock` closes it with a new reason `killed`.
- **`composition.*`.** `M3_COMPOSITION_ENABLED` and `M3_COMPOSITION_UPLOADS` no longer open anything. They are retired environment openers: if either is set, startup throws and names the replacement (an activation row), without echoing the value. The founder confirmed on 2026-12-04 15:09Z that no Vercel project sets them, so no deployed environment is affected. The composition API and uploads open only through a founder-approved row, and the required configuration is part of the flag's prerequisites.
- **Behaviour differences, all toward closed.** (1) Uploads now also need the scan adapter and every upload and scan limit to be present before the flag opens; before, the env switch alone was read and the limits were validated later. (2) `VERCEL=1` with no `VERCEL_ENV` is an unknown host and closes the mock. (3) A brand id that is not in the brand registry closes the mock as `invalid_brand`. (4) A retired key being set is a startup error rather than being ignored.
- **Why `composition.*` cannot yet open anywhere.** Opening needs a row, and a row needs the founder's own message naming the flag, brand and deployment (D5). F4 adds none.
- **Mock isolation.** `studio/settings.ts` still imports no identity, database, commerce or provider code. It imports the flag evaluator, which reads the clock only for activation expiry, and the brand registry for the registered ids. The existing isolation test still passes unchanged.
- **Test changes outside the F4 list.** `composition-config.test.ts` is rewritten around synthetic activation rows, `studio-settings.test.ts` replaces its "no flag exists for the mock" assertion with "the mock is a registry dev flag with one opener", and `flags-registry.test.ts` and `flags-evaluate.test.ts` now expect 16 keys.
- Rollback: revert the PR. The three retired environment switches work again as before, and the registry returns to 13 flags.

F4 known limits recorded after security review:
- **Expiry governs rows only.** The `studio.mock` environment opener (`M6A_STUDIO_MOCK=true`) is not subject to a row's `expires`. It is limited to non-hosted runs (`local` and `ci`) and to brands that are not launch-approved, so it cannot open on any deployment.
- **A leftover retired key stops the app.** If `M3_COMPOSITION_ENABLED` or `M3_COMPOSITION_UPLOADS` is defined in any environment, `parseServerConfig` throws at startup. That fails closed but takes the whole app down, not only composition. The founder confirmed on 2026-12-04 that no Vercel project sets them.
- **Stale comment in `.env.example`.** The scan adapter line still names the two retired switches. F5 corrects it under the founder's grant (comments only).

### F5: Environment template, runbook and README pointer (implemented)

Files: `.env.example` (founder grant of 2026-12-04, comments only), `docs/implementation/Flags-Runbook.md` (new), `README.md` (one pointer line), this ADR. No code, test, dependency, workflow, `security/**` or `scripts/security/**` change. Starting commit `69c62f0`.

- **`.env.example`.** The thirteen `VYNVORI_*=false` assignments become commented key names (`# VYNVORI_...=`) with a header that says they accept only `false` or unset and that a flag opens only through the activation file. `# FLAGS_KILL=` is added with a one-line explanation. The scan adapter comment no longer names `M3_COMPOSITION_ENABLED` and `M3_COMPOSITION_UPLOADS`; it points to the `composition.*` flags and says the old switches stop startup if set. The file holds no value.
- **Effect of commenting the lines.** `parseServerConfig` treats an unset `VYNVORI_*` key the same as `false`, so copying the file no longer sets anything. The startup guard is unchanged.
- **Runbook.** `Flags-Runbook.md` covers reading `npm run flags`, asking for an activation, the contents of an activation pull request, the three ways to shut a flag with their speed and owner, and retiring a flag.
- **Pinned `.env.example` hashes.** `security/*.json` still lists historical hashes of `.env.example` from earlier baselines. Nothing enforces them against the current file (`security:audit` and `smoke:security` pass), and no policy file was edited.
- **Not in this step.** `npm run security:audit` does not yet run the activation and lifecycle checks; they run in `npm test` (see F3). The `/staff` console and kill table (F6 to F8) stay blocked.

### Summary of F1 to F5

| Step | PR | What it delivered |
|---|---|---|
| F1 | #130 | Typed registry for the 13 flags, derived `featureDefaults` |
| F2 | #131 | Protected activation file (empty), evaluator, `FLAGS_KILL`, effective-state snapshot |
| F3 | #132 | Activation and lifecycle rules in the audit policy, `npm run flags` |
| F4 | #133 | `studio.mock`, `composition.enabled`, `composition.uploads` folded in; retired env openers |
| F5 | this PR | Environment template, runbook, README pointer |

Every flag is closed and the activation file is empty at the end of F5. The open questions for the founder are listed in the PR reports: retiring the legacy identity opener, and wiring the flag checks into `security:audit`.
