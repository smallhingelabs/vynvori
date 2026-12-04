# M7 evidence record (step S9)

Status: **evidence record for review, not an acceptance decision.** The founder decides every ACC status. This record is filled by the
S9 pull request from executed runs only. A check that did not run says `NOT_RUN`. A local PostgreSQL run is feedback only and is
recorded as `NOT_RUN`. Database results count only from the CI `db-integration` job (PostgreSQL 17.6, `CI_REQUIRE_PG_TESTS=1`).
Firefox and WebKit are not involved in M7.

- Starting point: `main` at `3b58997` (merge of #57, S8). Branch `claude/project-thread-zuykda`. `main` at `dc33923` was merged in
  afterwards (records PR #58 and the C6 follow-up); no S9 file changed in that merge except the ADR-0021 addendum.
- CI evidence: CI run [46071716263](https://github.com/smallhingelabs/vynvori/actions/runs/46071716263), job `db-integration` [140750028693](https://github.com/smallhingelabs/vynvori/actions/runs/46071716263/job/140750028693), on PR #60 head `58a021a` (the merge of `main` at `dc33923`). PostgreSQL 17.6 (`starting PostgreSQL 17.6 (Debian 17.6-2.pgdg12+1)` in the job log),
  `CI_REQUIRE_PG_TESTS: 1`. `npm run test:m2` node totals: `# tests 690`, `# pass 688`, `# fail 0`, `# skipped 2`. The two skips are
  the M1b identity tests (`ok 355`, `ok 363`, `# SKIP`), not S9 tests. No line in the job log reads `not ok`.
- Suite: `packages/db/tests/ledger-acceptance.test.ts`. Test names carry the row ids below. The 100-way cases stay in
  `ledger-concurrency.test.ts`. The unit test `S9-TRACE` fails if a row below is missing here or names a test that does not exist.
- Grants proposal: [M7-Runtime-Grants-Proposal.md](M7-Runtime-Grants-Proposal.md) (**proposal, not applied**). The suite executes its
  SQL blocks verbatim, as a non-superuser executor, on a disposable database, and runs every database row below as the proposed roles.
- All units, prices and identities are synthetic. No role password is stored: the one real `LOGIN` role used to test `SET ROLE` gets a
  random password generated inside the test process and is dropped at the end.

## How each check runs

| Where | Command | Counts as evidence |
|---|---|---|
| CI `db-integration` job | `npm run test:m2` (runs `packages/db/tests/*.test.ts` with `CI_REQUIRE_PG_TESTS=1`, so Postgres tests cannot skip) | **yes**, from the job log |
| CI `unit` job | `npm test` (Postgres-backed tests skip there; `S9-DOC` and `S9-TRACE` run) | yes, for the two unit tests |
| Local sandbox, PostgreSQL 16 (all `ledger-*.test.ts`: 278 pass, 0 fail, feedback only) | `M7_TEST_POSTGRES_URL=postgres://synthetic@127.0.0.1:5432/postgres node --conditions=react-server --import tsx --test packages/db/tests/ledger-acceptance.test.ts` | **no** (feedback only, `NOT_RUN`) |

The CI log line for a row is the `node:test` line `ok N - <row id>: ...` (or `not ok`) printed under the top-level test
`S9 grants proposal: applied verbatim by a non-superuser executor; ...` or `S9-B3: migration rollback after the re-own: ...`.

## Rows

Columns: **W1** = in scope for wave 1. **Local** = local PostgreSQL 16 feedback (`feedback: pass` means it ran locally and passed; it is still `NOT_RUN` as evidence). **CI** = the `db-integration` result
and log line from the CI run named above. `ok N` is the subtest number under the main S9 top-level test (`ok 366`) unless the row says
otherwise.

### Doc 15 acceptance targets

| ID | Check | W1 | Tests | Local (feedback only) | CI `db-integration` |
|---|---|---|---|---|---|
| D15-T1 | 100-way concurrent balance operations | yes | `ledger-concurrency.test.ts` (100 grants, S5 100 authorizations, S6 100 mixed commands); `D15-T1` here, small scale under the proposed roles | feedback: pass | pass (`ok 7`) |
| D15-T2 | Duplicate and out-of-order events | yes | `ledger-concurrency.test.ts` (100 identical grants, 100 identical settles); `D15-T2` | feedback: pass | pass (`ok 8`) |
| D15-T3 | Isolation of unknown provider cost | yes | `ledger-settlement.test.ts` vendor-cost isolation; `S9-G4 / D15-T3` as the reconciliation role | feedback: pass | pass (`ok 6`) |
| D15-T4 | Stale-quote renewal | yes | `ledger-concurrency.test.ts` A3(a), S5 renew/authorize race; `D15-T4` | feedback: pass | pass (`ok 9`) |
| D15-T5 | No negative balance, double charge or double grant | yes | `ledger-concurrency.test.ts` same-source_ref grants, S6 mixed on one reservation; `D15-T5` | feedback: pass | pass (`ok 10`) |

### Doc 06 test-matrix rows

| ID | Check | W1 | Tests | Local (feedback only) | CI `db-integration` |
|---|---|---|---|---|---|
| D06-R01 | Simultaneous requests against a wallet that covers exactly one | yes | `D06-R01` | feedback: pass | pass (`ok 11`) |
| D06-R02 | Duplicated payment capture | **no** (M4) | `D06-R02` checks only that no runtime path can register a capture source; the capture flow is **NOT_IN_W1** | feedback: pass | pass, structural part only (`ok 12`) |
| D06-R03 | Provider timeout after billing | yes (ledger side) | `ledger-settlement.test.ts` hold; `D06-R03` | feedback: pass | pass (`ok 13`) |
| D06-R04 | Provider returns artifact but DB write fails | yes (ledger side) | `D06-R04` (`persistence_failed_under_review` hold, unverified settle refused) | feedback: pass | pass (`ok 14`) |
| D06-R05 | Webhook replay / out-of-order | yes (ledger commands; no webhook or inbox in W1) | `ledger-settlement.test.ts` out of order; `D06-R05` | feedback: pass | pass (`ok 15`) |
| D06-R06 | Refund after partial credit consumption | **no** | none; typed `RefundReversalPort` only | NOT_RUN | **NOT_IN_W1** |
| D06-R07 | Unauthorized redemption; ownership on every ID | partly (ownership only) | `D06-R07` | feedback: pass | pass (`ok 16`) |
| D06-R08 | Concurrent carts reuse entitlement | **no** | none; redemption out of scope | NOT_RUN | **NOT_IN_W1** |
| D06-R09 | Digital export paid then failed render | **no** | none; typed port only | NOT_RUN | **NOT_IN_W1** |
| D06-R10 | Guest attempts credit purchase | yes (structurally) | `D06-R10` | feedback: pass | pass (`ok 17`) |
| D06-R11 | Rounding of fractional USD costs | partly | `D06-R11` (units, allocations and USD micros must be whole; USD to credit conversion needs a rate card and is out) | feedback: pass | pass (`ok 18`) |
| D06-R12 | Package fee scenario | partly (synthetic allocations) | `D06-R12` | feedback: pass | pass (`ok 19`) |

### Binding S9 content (ADR-0021 S2 review) and the grants proposal

| ID | Check | W1 | Tests | Local (feedback only) | CI `db-integration` |
|---|---|---|---|---|---|
| S9-B1 | No definer has members; no role can `SET ROLE` to one, checked in the catalog and with a real `LOGIN`, also while it holds `pg_write_all_data` | yes | `S9-B1` | feedback: pass | pass (`ok 3`) |
| S9-B2 | The owner change runs as a non-superuser executor; the transient membership and `CREATE` are gone; the end state is exact | yes | `S9-B2` | feedback: pass | pass (`ok 1`) |
| S9-B3 | Rollback after the re-own: up, re-own, down (DROP succeeds as schema owner; `0006.down` is refused and fails closed), up, steps 3 to 6, re-own back, full down, up, whole proposal, undo | yes | `S9-B3` (separate top-level test, fresh database) | feedback: pass | pass (`ok 367`, subtests `ok 1` to `ok 4`) |
| S9-B4 | Every ledger trigger function refuses a wrong table or schema, `TG_OP`, `TG_WHEN` and `TG_LEVEL`, each alone (29 functions, 116 probes) | yes | `S9-B4` | feedback: pass | pass (`ok 22`) |
| S9-B5 | Break-glass: no superuser or definer owner can update a bucket or state directly; the table owner can only by disabling the named guard | yes | `S9-B5` | feedback: pass | pass (`ok 23`) |
| S9-B6 | HARD GATE on grant sources: steps 1 and 6 refuse a registered source; the runtime role has no privilege on the registry | yes | `S9-B6` | feedback: pass | pass (`ok 4`) |
| S9-G1 | The proposal's end state is exact (step 6 returns zero rows) | yes | `S9-G1`, `S9-B2` | feedback: pass | pass (`ok 2`) |
| S9-G2 | Every runtime and definer privilege is necessary: each unit revoked alone makes the real path fail with `42501` | yes | `S9-G2` | feedback: pass | pass (`ok 5, 20`) |
| S9-G3 | The checker role runs the S8 checks clean, each of its privileges is necessary, and it cannot write | yes | `S9-G3` | feedback: pass | pass (`ok 21`) |
| S9-G4 | The reconciliation role records vendor cost, each of its privileges is necessary; the runtime has no vendor-cost access | yes | `S9-G4 / D15-T3` | feedback: pass | pass (`ok 6`) |
| S9-G5 | Step 6 reports each kind of deviation | yes | `S9-G5` | feedback: pass | pass (`ok 24`) |
| S9-G6 | Undo returns every privilege and owner to the pre-proposal snapshot | yes | `S9-G6` | feedback: pass | pass (`ok 25`) |

### Unit tests (no database)

| Check | Tests | Local | CI `unit` |
|---|---|---|---|
| The proposal parses, renders like psql, grants nothing forbidden, and pins exactly the migrations in `plan.json` | `S9-DOC` | pass | pass: `unit` job succeeded; the same test printed `ok 364` in the `db-integration` log |
| Every row above names tests that exist, and this record lists every row | `S9-TRACE` | pass | pass: `unit` job succeeded; the same test printed `ok 365` in the `db-integration` log |

### S10 rows (definer-only command path, migration 0008)

Local = local PostgreSQL 16 feedback only. CI = the `db-integration` job on PR #94 at head `6146efa` (run 47118358513, job 144295498039, PostgreSQL 17.6): `# tests 720`, `# pass 718`, `# fail 0`, `# skipped 2` (both skips are the M1b identity tests, `# SKIP`); `ok 390 - S10 command path: the customer role can only authorize, ...`, `ok 388 - S9 grants proposal: applied verbatim ...`, `ok 447 - ledger migration journal: ...`. Updated by S12 from the job log; the other CI jobs on that commit (`lint-typecheck`, `unit`, `security`, `build`, `container`, `integrity`, `changes`, browsers) also succeeded.

| Check | Tests | Local | CI |
|---|---|---|---|
| 0008 is additive: nine functions and two triggers, exactly five `SECURITY DEFINER`, every function revoked from `PUBLIC`, no grant, owner change, ALTER, DROP or dynamic SQL | `ledger-migrations.test.ts` "0008 is additive" | feedback: pass | pass (job 144295498039) |
| 0008 rollback refuses while a command row of the five kinds exists, while a later migration is journaled, and on schema drift; it removes exactly its objects | `ledger-migrations.test.ts` "0008 rollback refuses", "0008 down removes" | feedback: pass | pass (job 144295498039) |
| The customer role can only authorize; the system role can only dispatch, release, settle and hold; neither can write the tables by hand | `ledger-commands.test.ts` "role split" | feedback: pass | pass (job 144295498039) |
| Table-level `INSERT`/`UPDATE` or `pg_write_all_data` cannot record a command row of the five kinds or a dispatch marker | `ledger-commands.test.ts` "forgery" | feedback: pass | pass (job 144295498039) |
| Raw calls with bad input leave nothing behind and map to the stable SQLSTATEs VY001 to VY005 | `ledger-commands.test.ts` "raw calls with bad input" | feedback: pass | pass (job 144295498039) |
| Every command takes the wallet lock first, through `ledger_command_begin` | `ledger-isolation.test.ts` "A4(1) for S10" | feedback: pass | pass (job 144295498039) |
| The S9 proposal (nine roles) still applies verbatim, each grant unit is necessary, and the end state is exact | `ledger-acceptance.test.ts` `S9-B2`, `S9-G1`, `S9-G2` | feedback: pass | pass (job 144295498039) |

### S11 rows (append-only close and delivery evidence, migration 0009)

Local = local PostgreSQL 16 feedback only (every `ledger-*.test.ts` file passed, 0 fail). CI = the `db-integration` job on PR #98 at head `56d236b` (run 47125708731, job 144321526252, PostgreSQL 17.6): `# tests 733`, `# pass 731`, `# fail 0`, `# skipped 2` (both the M1b identity tests, `# SKIP`); `ok 390 - S11 evidence: idempotent, owner-scoped, unforgeable by any role, split by path`, `ok 391 - S10 command path: ...`, `ok 388 - S9 grants proposal: applied verbatim ...`, `ok 449 - ledger migration journal: ...`. Updated by S12 from the job log; at the time of reading the browser (firefox) job of that run was still in progress, which is not M7 evidence. The S10 row above that names nine roles is superseded by the ten-role row below.

| Check | Tests | Local | CI |
|---|---|---|---|
| 0009 is additive: one table, one nullable column with its constraints (one `NOT VALID`, validated when no older row violates it), five functions of which exactly two are `SECURITY DEFINER`, every function revoked from `PUBLIC`, no grant, owner change, DROP or dynamic SQL | `ledger-migrations.test.ts` "0009 is additive" | feedback: pass | pass (job 144321526252) |
| 0009 rollback refuses while any evidence row, any package event citing one, or any command of the two evidence kinds exists, while a later migration is journaled, and on schema drift; it drops exactly its objects | `ledger-migrations.test.ts` "0009 rollback refuses", "0009 down removes" | feedback: pass | pass (job 144321526252) |
| A delivery count is the number of distinct recorded delivery events, derived inside the transaction; the record carries the system actor, the source event id and the database time | `ledger-closure-evidence.test.ts` "delivery events: a count is the number" | feedback: pass | pass (job 144321526252) |
| Replay under the same key, the same source event under another key, a changed fact, one artifact counted once, at most three events, a persisted rejection that writes no evidence | `ledger-closure-evidence.test.ts` "delivery events: replay under the same key" | feedback: pass | pass (job 144321526252) |
| Ownership on every id: a foreign package or user is `NOT_FOUND`, another user's evidence list is empty | `ledger-closure-evidence.test.ts` "ownership" | feedback: pass | pass (job 144321526252) |
| A close request's actor is the verified issuer and subject that owns the user (another user's identity, a wrong issuer and an email are `EVIDENCE_INVALID`); replay, conflict, package-state rejection | `ledger-closure-evidence.test.ts` "close request" | feedback: pass | pass (job 144321526252) |
| An explicit closure cites its evidence row: a foreign, delivery, unknown or reused id is refused; an explicit close needs its request | `ledger-closure-evidence.test.ts` "explicit closure cites the evidence row" | feedback: pass | pass (job 144321526252) |
| A close request recorded before the package last reopened is stale: the library and the bind trigger refuse it; a new request after the reopen starts the closure; a delivery replay by another component is a conflict | `ledger-closure-evidence.test.ts` "a close request made before the package last reopened is stale", "delivery events: replay" | feedback: pass | pass (job 144321526252) |
| Raw package events cannot carry a count or a close request the evidence does not hold | `ledger-closure-evidence.test.ts` "raw package events cannot carry" | feedback: pass | pass (job 144321526252) |
| With table-level `INSERT`, `UPDATE`, `DELETE`, `TRUNCATE` or `pg_write_all_data` no role can write, change or remove evidence or record an evidence command kind; the table is immutable for the owner and the superuser too | `ledger-closure-evidence.test.ts` "forgery" | feedback: pass | pass (job 144321526252) |
| Role split: the owner of the customer-path function cannot write delivery evidence; the owner of the system-path function cannot write a close request | `ledger-closure-evidence.test.ts` "role split" | feedback: pass | pass (job 144321526252) |
| The S9 proposal (ten roles) still applies verbatim, each grant unit is necessary (including the two new definers and the helper `EXECUTE` grants), the end state is exact, and the full down 0009 to 0001 / up cycle works after the re-own | `ledger-acceptance.test.ts` `S9-DOC`, `S9-B1`, `S9-B2`, `S9-B3`, `S9-G1`, `S9-G2`, `S9-G5`, `S9-G6` | feedback: pass | pass (job 144321526252) |
| The S8 checker reports drift in any 0009 trigger, definer or function body, and no longer reports the shape check as unvalidated on a clean database | `ledger-invariants.test.ts` | feedback: pass | pass (job 144321526252) |
| The reviewed API of `ledger-entitlements` exposes exactly the evidence functions | `ledger-isolation.test.ts` "ledger-entitlements exposes exactly the reviewed API" | feedback: pass | pass (job 144321526252) |

### S12 rows (promo events bound to command kinds, migration 0010)

Local = local PostgreSQL 16 feedback only (every `ledger-*.test.ts` file passed, 0 fail). CI = the `db-integration` job on PR #100 at head `eea8e3f` (job 144337483750, PostgreSQL 17.6): `# tests 757`, `# pass 755`, `# fail 0`, `# skipped 2` (both the M1b identity tests, `# SKIP`); `ok 450 - 0010 is additive: ...`, `ok 462 - ledger migration journal: ...` (with sub-tests `0010 rollback refuses ...` and `0010 down removes ...`), `ok 466 - promo claims: DDL + store behaviour ...` (with sub-tests `0010 binds every event to its command KIND` and `0010 does not change the library paths`), `ok 424 - ledger invariants and orphan detection ...`, `ok 400 - S9 grants proposal: applied verbatim ...`. Every other CI job on that head also succeeded (`lint-typecheck`, `unit`, `security`, `build`, `container`, `integrity`, `changes`, `brand-memeskins`, and the three browsers). The mutation-check row stays `NOT_RUN` in CI: it was a local experiment.

| Check | Tests | Local | CI |
|---|---|---|---|
| 0010 is additive: exactly one function (invoker rights, no `SECURITY DEFINER`) and one `BEFORE INSERT` trigger on `promo_claim_events`, revoked from `PUBLIC`; no table, column, constraint, grant, owner change, seed row, delete or dynamic SQL; the rollback drops only those two objects and the journal row | `ledger-migrations.test.ts` "0010 is additive" | feedback: pass | pass (job 144337483750) |
| 0010 rollback refuses on a later journaled migration and on schema drift, is NOT refused by existing promo rows and leaves every claim, event and command row unchanged (non-destructive); down removes exactly one function and one trigger; up again re-applies exactly it; the full down 0010 to 0001 / up cycle works | `ledger-migrations.test.ts` "0010 rollback refuses", "0010 down removes" and every later up/down step | feedback: pass | pass (job 144337483750) |
| The first promo event (seq 1) needs an applied `promo_claim` command of the same user; every later event, the two `reconciled_*` kinds included, needs an applied `promo_outcome` command; a command of any other kind (made-up, an unrelated ledger command, the other promo kind) is refused with SQLSTATE 23000 and moves nothing | `ledger-promo.test.ts` "0010 binds every event to its command KIND" | feedback: pass | pass (job 144337483750) |
| `claimPromo` and `markPromoOutcome` are unchanged: every legal edge completes, and the stored command kinds are `promo_claim`, `promo_outcome`, `promo_outcome` | `ledger-promo.test.ts` "0010 does not change the library paths" and the existing promo tests | feedback: pass | pass (job 144337483750) |
| The S8 checker reports `PROMO_EVENT_COMMAND_KIND_MISMATCH` for an event whose command has the wrong kind (a row written before 0010, or while the guard was off), and the 0010 trigger and function body are in the manifest | `ledger-invariants.test.ts` "S12: a promo event backed by a command of the wrong kind" and the clean-state test | feedback: pass | pass (job 144337483750) |
| The S9 proposal applies verbatim with the journal pinned to 0001 to 0010; no grant, role or owner changed; every grant unit is still necessary; the full down/up cycle works after the re-own | `ledger-acceptance.test.ts` `S9-DOC`, `S9-B2`, `S9-G1`, `S9-G2`, `S9-B3` | feedback: pass | pass (job 144337483750) |
| Mutation checks (local only): removing the kind comparison fails the binding test; swapping the two expected kinds, or demanding `promo_outcome` for seq 1, fails the library claim tests | `ledger-promo.test.ts` run against three edited copies of 0010 | feedback: detected 3 of 3 | NOT_RUN (a local experiment, never committed) |

### S13 rows (definer-only promo commands, migration 0011)

Local = local PostgreSQL 16 feedback only (every `packages/db/tests/*.test.ts` file passed locally: `# tests 306`, `# pass 299`, `# fail 0`, `# skipped 7`; the skips are tests that need a database this sandbox does not have). CI = the `db-integration` job on PR #109 at head `345f7d6` (job 144478312456, PostgreSQL 17.6): `# tests 760`, `# pass 758`, `# fail 0`, `# skipped 2` (the M1b identity tests); `ok 451 - 0011 is additive: ...`, `ok 463 - ledger migration journal: ...` (with sub-tests `0011 rollback refuses ...` and `0011 down removes ...`), `ok 467 - promo claims: ...`, `ok 424 - ledger invariants ...`, `ok 400 - S9 grants proposal: applied verbatim ...`. Every other CI job on that head also succeeded (`lint-typecheck`, `unit`, `security`, `build`, `container`, `integrity`, `changes`, `brand-memeskins`, and the three browsers).

| Check | Tests | Local | CI |
|---|---|---|---|
| 0011 is additive: exactly two `SECURITY DEFINER` promo commands and three invoker-rights guard functions with three `BEFORE INSERT` triggers; every function revoked from `PUBLIC` and `search_path`-pinned; no table, column, grant, owner change, seed row, delete or dynamic SQL; the rollback drops only those objects and the journal row | `ledger-migrations.test.ts` "0011 is additive" | feedback: pass | pass (job 144478312456) |
| 0011 rollback refuses on a later journaled migration and on schema drift (each of five missing objects), is NOT refused by existing promo rows and leaves every claim, event and command row unchanged (non-destructive); down removes exactly five functions and three triggers; up again re-applies exactly it | `ledger-migrations.test.ts` "0011 rollback refuses", "0011 down removes" | feedback: pass | pass (job 144478312456) |
| Goldens: `plan.json` and the 0011 SQL are pinned by sha256 independently of the loader | `ledger-migrations.test.ts` golden digests | feedback: pass | pass (job 144478312456) |
| The library writes no promo table and no command row itself: exactly the two `runDefinerCommand` calls and two `SELECT`s; input shapes are `INVALID_INPUT` before any database call | `ledger-promo.test.ts` "ledger-promo source (S13)", "input shapes are rejected" | feedback: pass | pass (job 144478312456) |
| Every earlier promo behaviour holds through the definer path: five-way races, replay, conflict, persisted `PROMO_ALREADY_USED`, `INVALID_TRANSITION` and `EVIDENCE_INVALID`, ownership and `NOT_FOUND`, guest, no wallet effect, `DUPLICATE_CAUSE`, graph and evidence matrix, trail continuation, 0010 kind binding | `ledger-promo.test.ts` (the existing sub-tests) | feedback: pass | pass (job 144478312456) |
| Lock order: `ledger_command_begin` precedes the first promo and profile read in the function source, and a held wallet lock makes the command fail transient with nothing recorded | `ledger-promo.test.ts` "every promo command takes the wallet row lock FOR UPDATE first" | feedback: pass | pass (job 144478312456) |
| Raw writers cannot forge a promo trail: with every raw privilege, a non-owner role is refused (23000) for a `promo_claim` or `promo_outcome` command row, a claim row and an event; `EXECUTE` on one command alone is enough to run it, and the customer-path role cannot run the system command | `ledger-promo.test.ts` "S13: raw writers cannot forge a promo trail" | feedback: pass | pass (job 144478312456) |
| The thirteen-definer set is exact; the revised proposal (ten roles) applies verbatim; each grant unit is necessary; the end state is exact; the promo scenario runs the claim as the runtime login and the outcome as the system login; every trigger function refuses a wrong context; the down 0011 to 0001 and up cycle works after the re-own | `ledger-acceptance.test.ts` `S9-DOC`, `S9-B1`, `S9-B2`, `S9-B3`, `S9-B4`, `S9-G1`, `S9-G2`, `S9-G5`, `S9-G6`; `ledger-privileges.test.ts` | feedback: pass | pass (job 144478312456) |
| The S8 checker reports drift in any 0011 trigger, definer or function body (the five fingerprints are in the manifest) | `ledger-invariants.test.ts` | feedback: pass | pass (job 144478312456) |

## NOT RUN

- **Who may ask for a promo claim (S13).** `p_user_id` of `ledger_command_promo_claim` is caller-chosen and the `reconciled_*` evidence kinds are caller-asserted from the system path (the `SEAM` in `ledger_command_promo_outcome`). `NOT_RUN` as any session or reconciliation-actor proof; M6b/M8a own that. See the ADR-0021 S13 addendum.
- **Concurrent promo commands at scale (S13).** The five-way race tests run through the definer path; no 100-way test exists for the two commands.
- **Who ran a promo command (S12).** `ledger_commands` has no actor column and the `promo_claim` / `promo_outcome` kinds are not definer-only, so a raw `INSERT` by a role that holds it can still write a command row of either kind. 0010 ties an event to the right KIND only. The reconciliation actor for the `reconciled_*` kinds stays with M6b/M8a. `NOT_RUN` as any actor proof; see the ADR-0021 S12 addendum.
- **Concurrent promo claims with the new trigger.** The two-device race tests (5-way) run unchanged and pass locally; no new 100-way test exists. The trigger takes no lock of its own: it runs after the 0004 check, which already holds the claim row `FOR UPDATE`.
- **Concurrent evidence commands.** No 100-way test of `bundle_delivery_event` or `bundle_close_request` exists. The wallet-then-package lock order serializes the commands of one user and the unique constraints are the backstop. `NOT_RUN` as a concurrency proof; see the ADR-0021 S11 addendum, limit 6.
- **Every Postgres-backed row above, locally.** The local PostgreSQL 16 results stay feedback only. The evidence is the CI
  `db-integration` column.
- **D06-R02, D06-R06, D06-R08, D06-R09: NOT_IN_W1.** No Medusa capture, refund, redemption or export path exists in wave 1.
- **The proposal applied to any real database.** It is a proposal. No role, grant or re-own was applied outside a disposable test
  database. No cloud or Neon resource was touched.
- **PostgreSQL 17.6 membership options** (`WITH INHERIT`, `SET`, the creator's `ADMIN`-only row) are now covered by the CI run on
  17.6 (`S9-B1`, `S9-B2`, `S9-G5`, `S9-G6`, `S9-B3` pass). They are not run on any other major version.
- **Connection peak of this file under CI.** Declared peak 7 (runtime pool 2, funder 1, one short-lived checker or reconciliation
  pool, the fixture client, one short-lived real login connection). Not measured: the `db-integration` log reports no per-file peak,
  so it stays declared only (`NOT_RUN`). The job's shared-ceiling test passed (`M3 connection budget: declared peaks fit the shared
  40-connection ceiling`).

## ACC rows proposed to the coordinator (not edited here)

Per M7-Plan §9. The founder decides; `20-acceptance-matrix.md` is not edited by this step.

- **ACC-11 → IN_PROGRESS**, core ledger evidence only. Double grant through Medusa is out of W1.
- **ACC-15 → IN_PROGRESS**, ledger side only.
- **ACC-23 → IN_PROGRESS**, ledger-command replay only. No inbox, outbox or Medusa events.
- No row is proposed as PASSED.

## Repository checks for this PR

Local results are from the merged commit `58a021a` unless the row says otherwise. CI results are from run 46071716263 on the same commit.

| Command | Local result | CI job |
|---|---|---|
| `npm ci` | exit 0 on `9101188`; the merge changed no `package.json` or lockfile | every job: success |
| `npm run lint` | exit 0, `Checked 272 files in 514ms. No fixes applied.` | `lint-typecheck`: success |
| `npm run typecheck` | exit 0, 0 `error TS` | `lint-typecheck`: success |
| `npm test` | exit 0, every runner `# fail 0` (Postgres-backed tests skip without a database) | `unit`: success |
| `npm run security:audit` | exit 0, `npm audit exit=0; findings=0; effective security gate=ACCEPTED_WITH_DATED_WAIVER` (the existing dev-only waiver, unchanged) | `security`: success |
| `npm run test:m2` | not run locally against CI's database | `db-integration`: success (690 tests, 688 pass, 0 fail, 2 M1b skips) |

The other CI jobs on this commit also succeeded: `build`, `container`, `integrity`, `changes`, and `browser` for chromium, firefox and webkit. S9 involves no browser, so the browser jobs are not M7 evidence.
