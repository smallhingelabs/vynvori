# Runbook: unknown AI billing and persistence failure (M8a, drills 1 and 2)

Status: draft for founder review. Nothing in this file is executable in production until the SA13 grants are founder-executed and the escalation owner below is named. No step here schedules, sends, retries a provider call, resolves a hold or edits a row by itself.

Escalation owner: [escalation owner: UNSET - the founder names one person and one channel]

## When to use it

- Monitor `unknown_hold_closed_without_decision`, `stalled_open_cases` (detail `provider_unknown`, `persistence_failure`), `orphaned_reservations` (class `hold_present`), `provider_submission_missing_job_id` or `unpersisted_delivered_artifact` reports a finding.
- A customer reports a charge, a hold or a missing result on an AI request.

## Rules that never bend

1. **Never retry a billable provider call to "see what happens".** An unknown outcome is reconciled, not repeated (AGENTS rule 7). If the provider's execution state is unknown, a human decides.
2. **A vendor invoice, a cost line or an operator's word is never evidence.** Only two kinds exist: `persisted_delivered` (the artifact is persisted and its manifest hash verified) and `verified_zero_charge_failure`.
3. **Two different people resolve a hold**: one proposes, a second approves, both hold `reconciliation:resolve` with a fresh step-up. A staff member cannot resolve a hold on their own wallet.
4. **The customer sees held, settled and released amounts only.** Never paste a provider cost, an idempotency key or a signed URL into a case note, a chat or a ticket.
5. **No row is edited by hand.** A wrong resolution is corrected by a new, case-bound, audited decision.

## Drill 1: the provider went unknown after submission

1. Find the case: kind `provider_unknown`, state not closed. Its `subjectRef` is the operation id.
2. Read the case as staff (`case:read_evidence`, audited). Read the reconciliation view for held and orphaned amounts.
3. Ask the evidence port whether the artifact was persisted. If yes, propose `reconciled_delivered`; if the provider proves a zero-charge failure, propose `reconciled_uncharged_failure`. If neither can be shown, **escalate to an operator case and leave the hold in place** (`escalateReconciliation`). Do not release a hold on a hunch.
4. A second person reviews the same evidence independently and approves. The approval resolves the hold and closes the case in one statement.
5. Confirm: the case is closed, a decision row exists, the customer notice was queued, and the orphan finder no longer lists the operation.

## Drill 2: the provider succeeded but the R2 write failed

1. The fact opens a `persistence_failure` case. The delivered artifact is not persisted, so there is no `persisted_delivered` evidence yet.
2. Do not re-run the generation. Ask the owner of the storage path (escalation owner above) whether the provider result can be re-fetched by its job id, without a new billable request.
3. If it can and is persisted with a verified hash, the evidence now exists: continue as drill 1 step 3. If it cannot, the outcome is a human case, and a remedy goes through the remedy authority (`remedy:authorize`, dry run first; there is no live executor in M8a).

## Safe diagnostic queries (read-only, run as the monitor role)

Run these with `psql` as the monitor role inside `BEGIN READ ONLY;` ... `ROLLBACK;`. Pass values as psql variables (`-v case_id=... -v row_limit=...`), never by pasting them into the SQL text; `row_limit` is your own page size. They select ids, kinds, states and instants only.


```sql
SELECT case_id, storefront_id, state, created_at, updated_at
FROM vynvori_support.support_cases
WHERE kind = 'provider_unknown' AND NOT (state = ANY (vynvori_support.support_case_terminal_states()))
ORDER BY created_at, case_id
LIMIT :row_limit;
```

```sql
SELECT c.case_id, c.storefront_id, c.state, c.updated_at
FROM vynvori_support.support_cases c
WHERE c.kind = 'provider_unknown' AND c.state = ANY (vynvori_support.support_case_terminal_states())
  AND NOT EXISTS (SELECT 1 FROM vynvori_support.reconciliation_decisions d WHERE d.case_id = c.case_id)
ORDER BY c.created_at, c.case_id
LIMIT :row_limit;
```

```sql
SELECT d.case_id, d.subject_kind, d.outcome, d.evidence_kind, d.operation_id, d.created_at
FROM vynvori_support.reconciliation_decisions d
ORDER BY d.created_at DESC, d.decision_id
LIMIT :row_limit;
```

```sql
SELECT e.case_id, e.escalation_id, e.reason_code, e.created_at
FROM vynvori_support.reconciliation_escalations e
ORDER BY e.created_at DESC, e.escalation_id
LIMIT :row_limit;
```

## What this runbook cannot do yet

- The ledger-side finders (orphaned reservations, provider submissions without a job id, delivered artifacts not persisted) need the read adapters wired to the monitor suite; until they are, those monitors report `not_configured`, which means unchecked.
- The evidence port that answers "is the artifact persisted" belongs to M6b and the ledger lane; M8a takes it as an input.
