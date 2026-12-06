# Runbook: a quarantined upload (M8a)

Status: draft for founder review. Nothing here is executable in production until the SA13 grants are founder-executed and the escalation owner below is named.

Escalation owner: [escalation owner: UNSET - the founder names one person and one channel]

## When to use it

An uploaded asset sits in quarantine and a `quarantine_review` case is open (monitor `stalled_open_cases`, detail `quarantine_review`), or a customer asks why their upload is blocked.

## Rules that never bend

1. **There is no path to `clean` for a human.** A decision can only confirm the threat, or permit a re-scan. A released asset goes back to `pending` and every download and render gate keeps refusing it until a new scan says `clean`.
2. **Only a quarantine whose reason is a scan timeout can be released for a re-scan.** If the scanner gave a verdict, the decision can only confirm it.
3. **`confirmed_threat` is permanent.** No later decision releases that asset.
4. **The decision needs `asset:release_quarantine` with a fresh step-up**, held by a QA reviewer who is not the asset's owner. The caller names neither an owner nor an asset: both come from the case row.
5. **Scanner stage 1 is a structural inspection, not an antivirus.** Say so to anyone who asks. Never describe an asset as "virus free".
6. **A paid order is not permission to print.** Releasing an asset for re-scan never releases a print job; human pre-print QA is unchanged.

## Steps

1. Open the `quarantine_review` case. Read its asset reference and the quarantine reason (staff read, audited).
2. If the reason is a scan timeout and the owner reports the file is expected, decide `released_for_rescan`. The case closes `resolved_not_upheld` and the asset goes to `pending` in the same statement.
3. If the scanner decided, or anything about the file is doubtful, decide `confirmed_threat`. The case closes `resolved_upheld` and the asset stays quarantined for good.
4. Check the customer notice was queued. The notice does not name a scan result beyond its template.
5. If the re-scan times out again, a new case opens for the new occurrence. Repeat only as the founder's policy allows; the policy for repeat releases is an open founder question.

## Safe diagnostic queries (read-only, run as the monitor role)

Run these with `psql` as the monitor role inside `BEGIN READ ONLY;` ... `ROLLBACK;`. Pass values as psql variables (`-v case_id=... -v row_limit=...`), never by pasting them into the SQL text; `row_limit` is your own page size. They select ids, kinds, states and instants only.

```sql
SELECT case_id, storefront_id, state, created_at
FROM vynvori_support.support_cases
WHERE kind = 'quarantine_review' AND NOT (state = ANY (vynvori_support.support_case_terminal_states()))
ORDER BY created_at, case_id
LIMIT :row_limit;
```

```sql
SELECT q.case_id, q.storefront_id, q.outcome, q.reason_code, q.created_at
FROM vynvori_support.quarantine_decisions q
ORDER BY q.created_at DESC, q.decision_id
LIMIT :row_limit;
```

## What this runbook cannot do yet

- The staff route and screen for the decision (SA10, SA11) are separate steps.
- Untagged and guest-owned assets cannot be decided through this path; they need a founder decision first.
