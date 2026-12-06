# M8a closure checklists (SA13)

> **Founder-only, and a draft.** Nothing here is done, approved or applied. A thread never ticks a box, sets a value, runs a block or opens a flag. Each item says what it needs from
> you and what stays closed until you provide it. Plan: [M8a-Plan.md](M8a-Plan.md) §12 and §13. Evidence: [M8a-Evidence.md](M8a-Evidence.md). Grants: [M8a-Runtime-Grants-Proposal.md](M8a-Runtime-Grants-Proposal.md).

## 1. Values only the founder can supply (plan section 12)

No default exists in the repository for any of them. Unset means the capability stays closed (the third column). Keys are named in `.env.example` as comments; you set the real value per deployment.

| # | Value | Where it lives | Closed while unset | Set |
| --- | --- | --- | --- | --- |
| 1 | Maximum reconciliation-hold duration and what happens at the limit | an approved support policy version (operator command) | no hold deadline, no overdue claim; paid AI stays blocked | ☐ |
| 2 | First-response deadline per case kind | policy version | no response deadline | ☐ |
| 3 | Remedy decision and execution deadlines | policy version | `TERMS_NOT_APPROVED` for every remedy | ☐ |
| 4 | Escalation steps and the named operator for each | staff grants with `escalation_contact`; runbook placeholders | no escalation target; runbooks keep their placeholder | ☐ |
| 5 | Compensation eligibility, caps, consent rules; approved remedy policy and terms versions | remedy terms version (operator command) | no remedy can be authorised | ☐ |
| 6 | Two-person threshold; whether single-person hold resolution is allowed at all | reconciliation policy | hold resolution denied | ☐ |
| 7 | Step-up maximum age and which actions need it (`M8A_STAFF_STEP_UP_MAX_AGE_SECONDS`) | deployment configuration | step-up actions denied. **Also needs the M1b step-up marker source, which does not exist yet** | ☐ |
| 8 | Rate limits per operation (`M8A_LIMIT_RATE_<CASE_OPEN, CASE_READ, STAFF_READ, STAFF_WRITE>_WINDOW_SECONDS` and `_MAX`) | deployment configuration | the route answers 503 `SUPPORT_NOT_CONFIGURED` | ☐ |
| 9 | Case evidence limits (`M8A_CASE_MESSAGE_MAX_CHARS`, `M8A_CASE_ATTACHMENT_MAX`) | deployment configuration | intake refuses free text and attachments (`LIMITS_UNSET`) | ☐ |
| 10 | Notification retry count, backoff, stale-notice cut-off | deployment configuration | no retry, no stale finding | ☐ |
| 11 | Notification channel and provider | deployment configuration | in-app notices only; transport `not_configured` | ☐ |
| 12 | Per-storefront seller (legal-entity) line and consumer-rights wording | brand notice map | line omitted, gap recorded | ☐ |
| 13 | Operator directory: named staff, roles, storefront scope, who runs the first grants | staff grants (operator command, through `support_operator`) | no staff exists; every staff command denies | ☐ |
| 14 | Which storefronts use which queues; per-brand order caps | staff scope | staff scope empty | ☐ |
| 15 | Run the roles and grants on a real database | the proposal | synthetic only | ☐ |

Also owed by you, not in the table: the largest JSON body (`M8A_LIMIT_JSON_MAX_BYTES`) and the largest list page (`M8A_LIMIT_PAGE_SIZE`) of the support routes; unset closes the routes that need them.

## 2. Decisions that block features (not values)

| Decision | What it blocks | What I would need from you |
| --- | --- | --- |
| **D13: may the web runtime compose the ledger and the provider-evidence port?** (ledger isolation) | Reconciliation propose and approve; the overview, vendor cost and the customer hold view (SA10d). Today those commands are wired but inert | A yes or no with the boundary you accept (for example a ledger adapter module under `apps/`, or a separate internal service) |
| **Step-up source** (M1b follow-up) | Remedy authorise, quarantine decide, reconciliation propose and approve | The M1b work to produce a fresh step-up marker in the verified session profile |
| **Schedule `support_rate_prune`** | A launch blocker: the rate table grows without it | Deployment work (a scheduled job under the `support_pruner` login) |
| **Retire or keep** the dedicated `support_operator` role after the first bootstrap | Whether the operator login exists between bootstraps | Your preference; the proposal attaches it only while you run the commands |

## 3. Rollout checklist for the grants proposal (founder-executed, never a thread)

Do these only when you decide to run them. Each is yours.

1. ☐ Approve a remote-database step in your own words, naming the database. (Rule: no thread touches Neon.)
2. ☐ Take a native backup (the M2 procedure) and confirm `SELECT current_database()`.
3. ☐ Confirm the support journal matches `packages/db/support-migrations/plan.json` (step 1 of the proposal refuses anything else).
4. ☐ Choose role names that are unique on the cluster, and an executor that is **not** any application login.
5. ☐ Run steps 1 to 6 of the proposal with `ON_ERROR_STOP`, in order. Steps 1 and 6 must print zero rows.
6. ☐ Create the five logins with passwords from the secret manager (never in a repository), then run step 7 and its check (zero rows).
7. ☐ Smoke as the logins, with the routes still **closed**: the runtime login can call a case command; the operator login can issue one staff grant; nothing else works.
8. ☐ Detach the operator login after the bootstrap (`detach_logins` for it).
9. ☐ Schedule the prune job under `support_pruner`; wire the monitors under `support_monitor`.
10. ☐ Record the date, the database name and the executor identity somewhere outside the repository.
11. ☐ Opening any route is a **separate** act: only your own message naming the flag, the brand and the deployment (ADR-0028) adds an activation row.

Undo, at any point: `detach_logins`, `reown_back`, `drop_roles` (the proposal §5). Break-glass note: proposal §6.

## 4. Acceptance rows (your decision, not mine)

The acceptance matrix is protected. The evidence record proposes, per row, what M8a can honestly contribute. Nothing becomes `PASSED` on synthetic results, and ACC-36 stays `BLOCKED`, ACC-07 stays not passed. A thread does not edit the matrix.

- ☐ Review [M8a-Evidence.md](M8a-Evidence.md) section 1 and decide each proposed effect.
- ☐ Decide whether the CI `db-integration` evidence for the final heads is enough for `IN_PROGRESS` on ACC-35.
