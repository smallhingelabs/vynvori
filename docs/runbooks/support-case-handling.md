# Runbook: handling a support case (M8a)

Status: draft for founder review. Nothing here is executable in production until the SA13 grants are founder-executed and the escalation owner below is named. The deadlines in this runbook come only from a founder-approved policy version; none is written here.

Escalation owner: [escalation owner: UNSET - the founder names one person and one channel]

## When to use it

Every customer or system case. Use the monitors `stalled_open_cases`, `overdue_cases`, `stale_notices`, `invariant_violations` and `remedy_not_executed` to find the ones that need a person.

## Roles

| Permission | Who holds it | What it allows |
|---|---|---|
| `case:read`, `case:read_evidence` | support, QA, finance | Read a case and its evidence (audited) |
| `case:assign`, `case:escalate` | support | Take or hand over a case, escalate it |
| `case:decide` | QA, finance | Close a case (never a `provider_unknown` case: that closes only through reconciliation) |
| `reconciliation:resolve`, `remedy:authorize` | finance | Resolve a hold, authorize a remedy (fresh step-up) |

A staff member cannot act on a case that is theirs as a customer.

## Steps

1. **Triage.** Read the case. A `provider_unknown` case goes to `unknown-ai-billing.md`; a `quarantine_review` case goes to `quarantine-release.md`; a payment or credit question goes to `payment-missing-credit.md`; a Medusa and Neon disagreement goes to `medusa-neon-reconciliation.md`.
2. **Assign.** Take the case with `case:assign`. The state moves to `assigned`.
3. **Respond.** The customer notice for each state comes from a fixed template. Do not promise a time, an amount or an outcome that the template does not state.
4. **Act.** Use only the command that fits: transition, evidence, reconciliation, remedy authorization, or quarantine decision. Each is audited. A quality report never changes a balance, a slot or a package by itself.
5. **Close.** A closed case never reopens. If the customer disagrees later, open a new case that cites the old one.

## When a monitor fires

- `overdue_cases`: the case is past a deadline of the approved policy version. Act on it now, then tell the escalation owner if it was not acted on in time. If it reports `not_configured`, no policy is approved: there is no deadline to be late against.
- `stale_notices`: a notice is queued, failed or unconfigured past the founder's cut-off. Check the notice outbox (query below). Do not resend by hand.
- `invariant_violations`: a case's recorded state, revision or event chain disagrees. Do not edit it. Stop work on that case and escalate: it is a data integrity incident.
- `stalled_open_cases`: the case is still open after the age cut-off the operator chose. Triage it now.

## Safe diagnostic queries (read-only, run as the monitor role)

Run these with `psql` as the monitor role inside `BEGIN READ ONLY;` ... `ROLLBACK;`. Pass values as psql variables (`-v case_id=... -v row_limit=...`), never by pasting them into the SQL text; `row_limit` is your own page size. They select ids, kinds, states and instants only.

```sql
SELECT case_id, storefront_id, kind, state, created_at, updated_at
FROM vynvori_support.support_cases
WHERE NOT (state = ANY (vynvori_support.support_case_terminal_states()))
ORDER BY created_at, case_id
LIMIT :row_limit;
```

```sql
SELECT e.seq, e.event_kind, e.from_state, e.to_state, e.actor_kind, e.reason_code, e.created_at
FROM vynvori_support.case_events e
WHERE e.case_id = :'case_id'::uuid
ORDER BY e.seq
LIMIT :row_limit;
```

```sql
SELECT v_case_id, v_invariant
FROM vynvori_support.support_case_invariant_violations()
LIMIT :row_limit;
```

```sql
SELECT o.notice_id, o.case_id, o.template_key, o.created_at,
       (SELECT a.state FROM vynvori_support.notification_attempts a WHERE a.notice_id = o.notice_id ORDER BY a.attempt_no DESC LIMIT 1) AS latest_state
FROM vynvori_support.support_outbox o
ORDER BY o.created_at, o.notice_id
LIMIT :row_limit;
```

## What this runbook cannot do yet

- The customer and staff screens (SA11) and routes (SA10) are separate steps; until they ship, a case is read through the library by the founder-named operator.
- No notification transport is configured (founder decision pending): notices are recorded and shown in-app as `not_configured`.
