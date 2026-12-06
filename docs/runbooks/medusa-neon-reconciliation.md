# Runbook: Medusa and Neon disagree (M8a)

Status: draft for founder review. Nothing here is executable in production until the SA13 grants are founder-executed and the escalation owner below is named.

Escalation owner: [escalation owner: UNSET - the founder names one person and one channel]

## When to use it

Medusa and the Neon records disagree about the same thing: an order that Medusa shows paid with no matching entitlement or package state in Neon, a Neon package that points at an order Medusa does not know, a refund in Medusa with no remedy decision, or a remedy decision with no refund.

## Rules that never bend

1. **Medusa wins for catalog, cart, payment, order, refund and fulfillment. Neon wins for projects, compositions, the credit ledger, assets, rights and print QA.** A disagreement is resolved by making the non-authoritative side catch up through its own audited path, never by editing the authoritative side.
2. **Nothing writes into the Medusa database from Vynvori code**, and no support tool writes into Medusa at all in M8a. Refund and order changes are made in Medusa by the person with that authority.
3. **A remedy decision authorizes; it does not execute.** In M8a no live executor exists: an authorized remedy stays `authorized` until a later journal adds an executor, and the monitor `remedy_not_executed` lists it by design.
4. **Never invent a figure.** A refund amount, a currency or a credit quantity is copied from the approved terms and the case decision, never estimated.

## Steps

1. Write down both sides' ids only: the Medusa order id and line id, and the Neon case id or package id. Do not copy customer names, addresses or emails into the case.
2. Decide which system is authoritative for the disputed fact (rule 1).
3. If Medusa is right and Neon is behind, ask the owner above to replay the system path that creates the Neon record from the Medusa event (the outbox and reconciliation invariants of M4 apply). A replay is idempotent; a hand insert is forbidden.
4. If Neon is right and Medusa is behind (for example a remedy decided but no refund), the person with Medusa refund authority performs it in Medusa, citing the case id. Record the Medusa refund id on the case as a reference only after it exists.
5. If neither can be proven, stop. Leave both sides as they are, escalate to the owner above, and tell the customer only what the case notice template says.
6. Close the case when both sides agree and the decision row (remedy or reconciliation) matches.

## Safe diagnostic queries (read-only, run as the monitor role)

Run these with `psql` as the monitor role inside `BEGIN READ ONLY;` ... `ROLLBACK;`. Pass values as psql variables (`-v case_id=... -v row_limit=...`), never by pasting them into the SQL text; `row_limit` is your own page size. They select ids, kinds, states and instants only.

```sql
SELECT r.case_id, r.storefront_id, r.remedy_kind, r.created_at,
       (SELECT s.status FROM vynvori_support.remedy_execution_states s WHERE s.remedy_decision_id = r.remedy_decision_id ORDER BY s.seq DESC LIMIT 1) AS latest_status
FROM vynvori_support.remedy_decisions r
ORDER BY r.created_at, r.case_id
LIMIT :row_limit;
```

```sql
SELECT c.case_id, c.storefront_id, c.kind, c.state, c.created_at
FROM vynvori_support.support_cases c
WHERE c.package_id = :'package_id'
ORDER BY c.created_at, c.case_id
LIMIT :row_limit;
```

## What this runbook cannot do yet

- The Medusa side of every check is a human action in Medusa; no monitor reads Medusa in M8a.
- The commerce reconciler of M4 owns the order-to-Neon invariants; this runbook points at it and does not replace it.
