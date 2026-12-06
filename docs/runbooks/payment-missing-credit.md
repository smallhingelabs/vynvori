# Runbook: a customer paid and a credit or package is missing (M8a)

Status: draft for founder review. Nothing here is executable in production until the SA13 grants are founder-executed and the escalation owner below is named.

Escalation owner: [escalation owner: UNSET - the founder names one person and one channel]

## When to use it

A customer reports that a payment succeeded (Medusa shows the order paid) but credits, a package or a promo grant did not appear, or the monitors report `double_grant` or `repeated_quote_authorization`.

## Who owns what

- **Medusa** is the system of record for the order, payment and refund. Never edit it from a support tool, and never write to the Medusa database from Vynvori code.
- **The credit ledger (Neon)** is the system of record for credits, reservations and entitlements. It is append-only: a wrong entry is corrected by a new, case-bound, audited entry, never by editing or deleting.
- **A paid order is not permission to print.** Missing credit never changes the print QA hold in either direction.

## Steps

1. Open (or find) a support case for the customer. Record the Medusa order id as the case subject. Do not copy a card number, a payment intent secret or an email into the case.
2. Confirm the payment in Medusa by order id (payment captured, one tender per order). If Medusa does not show it captured, this is not a missing credit: stop and route to the payments owner.
3. Look for the grant on the ledger side with the wallet invariant checker and the owner's wallet summary, run by the founder-named operator through the ledger lane. The grant is idempotent on its command key: a replay that reuses the ORIGINAL command key returns the same entry and never doubles it, but a fresh key would grant twice. So the grant path is replayed only with the original key and only by the owner named below; hand-writing a ledger entry is never done.
4. If the grant exists, the customer's view is stale or the notice was not sent: check the notice outbox (queries below) and the stale-notice monitor.
5. If the grant does not exist and Medusa shows a captured payment, escalate to the owner above with the order id and case id. The fix is a replay of the system grant path, performed by that owner, not a staff edit.
6. If the customer received two grants for one payment (`double_grant`), do not reverse one by hand. Escalate: a correction is a new audited ledger entry decided by a human with the finance permission.
7. Close the case only when the customer's balance matches the ledger and the notice was queued.

## Safe diagnostic queries (read-only, run as the monitor role)

Run these with `psql` as the monitor role inside `BEGIN READ ONLY;` ... `ROLLBACK;`. Pass values as psql variables (`-v case_id=... -v row_limit=...`), never by pasting them into the SQL text; `row_limit` is your own page size. They select ids, kinds, states and instants only.

```sql
SELECT case_id, storefront_id, kind, state, created_at
FROM vynvori_support.support_cases
WHERE subject_ref = :'order_id'
ORDER BY created_at, case_id
LIMIT :row_limit;
```

```sql
SELECT o.notice_id, o.case_id, o.template_key, o.storefront_id, o.created_at,
       (SELECT a.state FROM vynvori_support.notification_attempts a WHERE a.notice_id = o.notice_id ORDER BY a.attempt_no DESC LIMIT 1) AS latest_state
FROM vynvori_support.support_outbox o
WHERE o.case_id = :'case_id'::uuid
ORDER BY o.created_at, o.notice_id
LIMIT :row_limit;
```

## What this runbook cannot do yet

- The adapters for `double_grant` and `repeated_quote_authorization` are not built; those monitors report `not_configured` (unchecked) until the ledger lane supplies them.
- Step 3 needs a ledger read role that the SA13 grants proposal defines; no such role exists in any environment today.
