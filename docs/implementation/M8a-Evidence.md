# M8a evidence record (SA13)

> **Written for the SA13 pull request.** SA10a (#188), SA10b (#195) and SA10c (#198) have merged into `main`; the SA13 files have not run in CI until this pull request's
> `db-integration` job does. Every "ran" cell below says **local** (feedback only, PostgreSQL 16 on a throwaway cluster) or **CI** (the `db-integration` job, to be cited by
> run and line when the pull request exists). Doc 24 counts only CI results. The acceptance matrix is protected: this file proposes effects, the founder decides.

Plan: [M8a-Plan.md](M8a-Plan.md) §9. Design record: [ADR-0027](ADR-0027-M8a-Paid-AI-Operational-Support.md). Grants proposal: [M8a-Runtime-Grants-Proposal.md](M8a-Runtime-Grants-Proposal.md).
Founder checklist: [M8a-Closure-Checklists.md](M8a-Closure-Checklists.md). The executable half of this record is `packages/db/tests/support-acceptance.test.ts`, whose
traceability test fails when a row below names a test that does not exist.

## 1. Matrix of the plan's section 9, as built

| Row | What M8a tests (all synthetic) | Tests | Ran | NOT RUN | Proposed effect |
| --- | --- | --- | --- | --- | --- |
| **ACC-35** operator support, notifications, unknown hold and remedy drills | Case lifecycle and the state graph; the case writes its notice in the same statement; a provider_unknown case closed without a decision is found by a monitor; the support-side drill of an unknown hold | `support-cases` (the state graph through the library), `support-notifications` (a case writes its notice), `support-monitors` (provider_unknown found), `support-acceptance` S13-A35 | local: all pass. CI: pending | The ledger half of the unknown-hold drill (no ledger composition, decision D13); the numeric SLAs, operator directory and terms (founder values 1 to 5, 13) | `IN_PROGRESS` (synthetic) at most; not `PASSED` |
| **ACC-36** post-purchase capability revoked | Nothing executable in M8a: the remedy path is a dry run and needs a legally approved remedy | none | none | everything: approved remedy and the M6b expiry pause | unchanged `BLOCKED` |
| **ACC-31** per-slot partial and R2 recovery | The support-side half: an unknown hold opens a case and never retries. The "provider billed, R2 write failed" drill itself needs the Studio side | `support-acceptance` S13-A31 (explicitly NOT_RUN for the Studio leg), S13-A35 | local: support half only | The Studio and R2 leg (M6a, M6b) | contributes only |
| **ACC-15** no blind billable retry; unknown state reconciled | No support module calls a provider, sets a timer or loops (static); a transport with an unknown outcome is recorded and never retried; the reconciliation library has no timer, retry or provider call | `support-acceptance` S13-A15, `support-reconciliation` (no timer, retry or provider call), `support-notifications` (unknown transport outcome) | local: pass. CI: pending | The metering side (M6b) | contributes a note |
| **ACC-11** wallet invariants | A hold resolution (uncharged failure) returns the whole hold in one entry; wallet invariants stay clean | `support-reconciliation` (reconciled_uncharged_failure) | local: pass. Counts from the CI `db-integration` job only (it needs the ledger journal) | The route-level resolution (inert: no step-up source, no evidence port) | contributes a note |
| **ACC-23** cross-system events | Duplicate, reordered and replayed intents; 100-way intake; staff idempotency; 12 concurrent identical remedy authorisations | `support-concurrency`, `support-cases` (staff idempotency), `support-remedies` (PE6-24) | local: pass. CI: pending for the final head | The live Medusa leg (M4) | contributes a note |
| **ACC-22** BOLA, IDOR, admin | Case and evidence ownership; staff authority checked fresh in the database; self-resource denial; forged staff assertion; the routes' own refusals (cross-site, prefetch, unknown fields) | `support-cases` (customer reads, staff authority), `support-staff` (self-resource, signed assertion), `apps/web/tests/support-routes.test.ts`, `support-staff-routes.test.ts` | local: pass. CI: pending for the SA13 head | Live identity (M1b) | contributes a note |
| **ACC-07** artwork security | A human can reconcile a quarantined asset but can never declare it clean; a confirmed threat stays quarantined | `support-quarantine` (confirmed_threat) | local: pass. Counts from the CI `db-integration` job only (it needs composition 0005) | Real scanning (stage 2), a staging round trip | **stays not passed** |
| **ACC-34** public-safe receipt | The customer case and remedy projections carry no provider billing, staff id, refund id, evidence or key | `support-cases` (customer wording), `support-remedies` (PE6-25), `support-acceptance` S13-A35 | local: pass | Studio receipts (M6a); the customer hold view (SA10d) | contributes a note |
| **CF-28** remedies attempted without RBAC or approval | Denied with one code, audited, immutable case audit; duties separated | `support-staff` (duty separation), `support-cases` (staff authority), `support-remedies` | local: pass | Live staff identity; step-up has no source | executed in synthetic form |
| **PE6-17** subjective report changes nothing; denials leave no remedy | One denial code, no remedy row | `support-remedies` (denials are one code) | local: pass | Live remedy terms | executed in synthetic form |
| **PE6-18** one audited remedy | Authorised step-up actor, terms in force, the case's own package | `support-remedies` (PE6-18) | local: pass | Step-up source (M1b), approved terms | executed in synthetic form |
| **PE6-24** replay safety | 12 concurrent identical authorisations write one decision | `support-remedies` (PE6-24) | local: pass | none | executed in synthetic form |
| **PE6-25** no staff id, refund id, evidence, key or invoice in the projection | The customer projection is fixed | `support-remedies` (PE6-25) | local: pass | none | executed in synthetic form |

## 2. The grants proposal (SA13), as built

| Row | What it proves | Test | Ran | NOT RUN |
| --- | --- | --- | --- | --- |
| **S13-G1** | Preconditions return zero rows; they refuse a superuser executor, an existing role, an object owned by someone else and a drifted journal digest | `support-acceptance` | local: pass. CI: pending | a real managed database |
| **S13-G2** | The end state is exact in both directions; the re-own list equals the catalog's non-pure set; nobody (not the executor) can act as the definer | `support-acceptance` | local: pass. CI: pending | |
| **S13-G3** | The five logins are exactly the five members; a login with `pg_write_all_data` cannot act as the definer and is reported; a second proposal role is reported | `support-acceptance` | local: pass. CI: pending | |
| **S13-G4** | The runtime login runs the customer and staff case flow through the real library, and the notice is written through the definer | `support-acceptance` | local: pass. CI: pending | |
| **S13-G5** | Every runtime command is executable (called; never a permission error) | `support-acceptance` | local: pass. CI: pending | the table grants of remedy, reconciliation and quarantine are not proven necessary here (proposal §8 limit 3) |
| **S13-G6** | The runtime has no table access, no operator, worker, prune or system command, no helper or guard, no `SET ROLE`, no DDL, no temporary table | `support-acceptance` | local: pass. CI: pending | |
| **S13-G7** | Worker, pruner and monitor each do their one job and nothing else; the monitor is read-only | `support-acceptance` | local: pass. CI: pending | the notice dispatcher end to end with a transport (none configured) |
| **S13-G7b** | The operator login issues and revokes a staff grant and can do nothing else | `support-acceptance` | local: pass. CI: pending | the founder's real directory (value 13) |
| **S13-G8** | The end-state check detects ten deliberate deviations, each restored | `support-acceptance` | local: pass. CI: pending | |
| **S13-G9** | A function replace is refused after the re-own and works after `reown_back`; undo equals the pre-proposal snapshot; the 0010 rollback then runs | `support-acceptance` | local: pass. CI: pending | the rollbacks of 0007 and 0009 after the re-own (same mechanism, not run) |

## 3. Not run, and why (the explicit NOT RUN column, consolidated)

| Item | Why | Needs |
| --- | --- | --- |
| Everything above marked "CI: pending" | No pull request has run these files yet | The SA13 pull request and its `db-integration` and `unit` jobs |
| Staff screens (SA11) | Not built | SA11 |
| Ledger read roles for overview, vendor cost and the customer hold view (SA10d routes, merged #202) | Proposal and tested SQL blocks written (`M8a-Ledger-Read-Roles-Proposal.md`, `ledger-read-roles.test.ts`); never applied to a real database; CI db-integration result: pending | Founder rehearsal on a real database; the three connection strings |
| Reconciliation propose and approve through the routes | Step-up has no source; no provider-evidence port; no ledger composition | M1b step-up marker, Plane B evidence port, founder decision D13 |
| Remedy authorise, quarantine decide through the routes | Step-up has no source | M1b step-up marker; value 7 (`M8A_STAFF_STEP_UP_MAX_AGE_SECONDS`) |
| `support_rate_prune` on a schedule | Deployment work, not repository work | Launch blocker (proposal §7) |
| Real-database rehearsal of the grants proposal | Staging was deleted; no thread touches Neon | The founder (a Neon branch) |
| The "provider billed, R2 write failed" drill | Studio side not built | M6a, M6b |
| Screen-reader review, real notice transport, legal-entity lines | Founder values 11 and 12; B4 | Founder |
| Firefox and WebKit for any of the route work | Counts only from CI | CI `browser` jobs |

## 4. Verification record (local, feedback only)

| Command | Result | CI |
| --- | --- | --- |
| `node --conditions=react-server --import tsx --test packages/db/tests/support-*.test.ts` against a throwaway PostgreSQL 16 | all pass, including the SA13 tests (see section 2) | pending (no PR) |
| `npm run lint`, `npm run typecheck`, `npm test`, `npm run security:audit`, `node scripts/security-smoke.mjs` | see the pull request body when it is opened | pending |

Inherited: the CI `security` job was red on `main` from the #184 issue (a banned storage-API word in a commerce test, not in M8a files); #184 has merged, and this pull request's `security` job result is cited in its body.
