# M7 ledger roles and grants: proposal (S9, revised by S10, S11, S12 and S13)

> **PROPOSAL, NOT APPLIED.** Nothing in this document has been run against staging, production or any Neon database. No migration
> grants anything. A future apply needs, in this order: the founder's separate remote-database approval, a native backup (the M2
> procedure), a pinned target in `packages/db/ledger-migrations/plan.json`, and then the founder (or someone the founder names) running
> the blocks below by hand. No thread runs them. No role password is in this document or anywhere in the repository.
>
> "Tested" below means exercised by the S9 suite. A local PostgreSQL 16 run is feedback only; the evidence is CI's `db-integration`
> run on PostgreSQL 17.6, recorded in [M7-Evidence.md](M7-Evidence.md).

**SA6 revision (M8a SA6, migration 0012, ADR-0021 SA6 addendum, ADR-0027 D5/D6).** Two attested `SECURITY DEFINER` commands,
`ledger_command_resolve_hold` and `ledger_command_record_promo_decision`, are owned by the **system definer** (so the definer set is
fifteen, still ten roles). **No proposal role is granted `EXECUTE` on either**: the caller is one dedicated support-definer role that the
founder-executed support rollout creates (ADR-0027 D5), not a role this document invents; until it exists nothing can call them, so a
held operation simply stays held. The system definer gets `SELECT, INSERT` on the new insert-only `ledger_hold_resolutions` (the commands
write it; the promo event trigger and the duplicate checks read it) and the checker gets `SELECT` on it (the S8 reconciliation check
compares entries, resolutions and promo events). The journal pin, the reviewed `SECURITY DEFINER` set (thirteen to fifteen) and the
re-own blocks advanced. **Operational caveat:** 0012 restates the 0006 reservation apply function with `CREATE OR REPLACE`, which needs
the function's owner, and so does 0012's rollback. On a database where steps 3 to 5 are already applied, run `reown_back` first, apply
or roll back 0012 as the executor, then run steps 3 to 6 again (the S9 test proves both directions). Nothing here has been applied to any
database.

**S13 revision (M7 S13, migration 0011, ADR-0021 S13 addendum).** The two promo commands (claim, outcome) now run as `SECURITY DEFINER`
command functions, and the database refuses to record a promo command row, a promo claim row or a promo event from any role that does not
own the matching function. The runtime role loses `INSERT` on `promo_claims` and `promo_claim_events`, `UPDATE (state, event_seq)` on
`promo_claims` and everything on `vynvori_identity` (it keeps `SELECT` on the two promo tables for the read paths), and gets `EXECUTE` on
`ledger_command_promo_claim`. The system role gets `EXECUTE` on `ledger_command_promo_outcome` and `SELECT` on the two promo tables. The
customer definer owns the claim command and writes both tables, the system definer owns the outcome command and writes events; both
hold `UPDATE (state, event_seq)` on `promo_claims` because the invoker-rights apply trigger moves it under the caller's rights. The
journal pin, the reviewed set of `SECURITY DEFINER` functions (eleven to thirteen) and the re-own blocks advanced. Still ten roles; nothing here has been applied to
any database.

**S12 revision (M7 S12, migration 0010, ADR-0021 S12 addendum): no grant, role or owner changes.** Migration 0010 adds one invoker-rights
trigger function and one trigger on `promo_claim_events` (the first event must cite an applied `promo_claim` command, every later event an
applied `promo_outcome` command, both of the same user). The guard reads `ledger_commands` as the invoker, which the runtime role already
holds (the 0004 check function reads it too), so no privilege is added, removed or re-owned. Only the journal pin in step 1 and the "tied to
migrations" limit below advanced from 0009 to 0010; the S9 test applies the proposal verbatim and derives every grant as before.

**S11 revision (M7 S11, migration 0009, ADR-0021 S11 addendum).** Ten `NOLOGIN` roles instead of nine. The S10 command definer is split in
two so that a database guard can tell the customer path from the system path: `ledger_customer_definer` owns `ledger_command_authorize`
and the new `ledger_command_record_close_request`; `ledger_system_definer` (the old `ledger_command_definer`, renamed) owns dispatch,
release, settle, hold, the new `ledger_command_record_delivery` and the two invoker helpers. The runtime role gets `EXECUTE` on
`ledger_command_record_close_request` and `SELECT` on the new insert-only `ledger_evidence_records`; the system role gets `EXECUTE` on
`ledger_command_record_delivery` and `SELECT` on it. The customer definer gets `EXECUTE` on the two helpers it does not own, and the
profiles columns it needs to bind a close request to the verified issuer and subject. Nothing here has been applied to any database.

**S10 revision (M7 S10, migration 0008, ADR-0021 S10 addendum).** The five reservation commands (authorize, dispatch, release, settle,
hold) now run as `SECURITY DEFINER` command functions, and the database refuses to record those command kinds or a dispatch marker from
any role that does not own the matching function. This proposal changes accordingly: the runtime role loses `INSERT` on ledger entries, authorizations,
packages and reservations and `UPDATE (workflow_ref)`, and gets `EXECUTE` on `ledger_command_authorize` only; a new system role gets
`EXECUTE` on dispatch, release, settle and hold only; a new command definer role owns the seven command and helper functions (S11 splits it in two, above). Nothing
here has been applied to any database.

Plan step: [M7-Plan.md](M7-Plan.md) §7 S9. Design record: [ADR-0021](ADR-0021-M7-Core-Ledger-Foundation.md) (privilege model B, and the
grants each addendum S2 to S8 says it needs). Evidence: [M7-Evidence.md](M7-Evidence.md). The SQL here is **executed verbatim** by
`packages/db/tests/ledger-acceptance.test.ts` on a disposable PostgreSQL database, as a non-superuser executor; see §9.

## 1. What this sets up

Ten `NOLOGIN` privilege roles. None can log in, none is a superuser, none has `CREATEDB`, `CREATEROLE`, `REPLICATION` or
`BYPASSRLS`, and none is a member of any other role. People and services log in with their own login roles, which are only ever
granted the runtime, system, checker or reconciliation role (§4 step 7). The six definer roles never get a member.

| Role (psql variable) | Suggested name | Purpose | Privileges, exactly |
|---|---|---|---|
| `ledger_runtime` | `vynvori_ledger_runtime` | The customer path: the commands built on `runLedgerCommand` (quotes, S7 package and slot commands), the definer commands for authorize, close request and the promo claim, and `authorizeQuote` | `USAGE` on `vynvori_ledger`; `SELECT, INSERT` on `wallets`, `ledger_commands`, `ledger_quote_lineages`, `ledger_quotes`, `ledger_quote_allocations`, `ledger_package_events`; `SELECT` only on `promo_claims`, `promo_claim_events` (S13), `ledger_entries`, `ledger_authorizations`, `ledger_packages`, `credit_reservations`; `INSERT` only on `refinement_slot_events`; `SELECT` on `refinement_slots` and on `ledger_evidence_records` (S11); column `UPDATE` on `wallets (user_id)`, `credit_reservations (reservation_id)`, `ledger_packages (package_id)`, `refinement_slots (slot_id)`; `EXECUTE` on `ledger_command_authorize`, `ledger_command_record_close_request` and `ledger_command_promo_claim` only. Nothing on `vynvori_identity` (S13), nothing on `ledger_grant_sources` or `vendor_cost_evidence`. No `INSERT` on authorizations, packages or reservations and no `UPDATE (workflow_ref)` (S10), and no `INSERT` on the two promo tables or `UPDATE (state, event_seq)` on `promo_claims` (S13). No `DELETE`, `TRUNCATE`, `REFERENCES`, `TRIGGER`, no other `EXECUTE` on any ledger function (it keeps PostgreSQL's default `PUBLIC` `EXECUTE` on the three pure `*_edge_allowed(text, text)` helpers, which step 6 expects; every trigger function and command function has `EXECUTE` revoked from `PUBLIC`), no `TEMP`. |
| `ledger_system` | `vynvori_ledger_system` | The system path (S10, S11, S13): dispatch, release, settle, hold, the delivery-event record and the promo outcome, called by the workflow, delivery and reconciliation side, never by the customer path | `USAGE` on `vynvori_ledger`; `SELECT` on `credit_reservations`, `ledger_evidence_records`, `promo_claims` and `promo_claim_events` (S13); `EXECUTE` on `ledger_command_dispatch`, `ledger_command_release`, `ledger_command_settle`, `ledger_command_hold`, `ledger_command_record_delivery`, `ledger_command_promo_outcome` and on nothing else. No `INSERT`, `UPDATE` or `DELETE`, nothing on `wallets`, `ledger_entries` or `ledger_commands`. |
| `ledger_wallet_definer` | `vynvori_ledger_wallet_definer` | Owns `ledger_entries_apply_to_wallet()` (S2) | `USAGE` on `vynvori_ledger`; `SELECT, UPDATE` on `wallets` |
| `ledger_reservation_definer` | `vynvori_ledger_reservation_definer` | Owns `ledger_entries_apply_to_reservation()` (S5, also S6's settle and hold) | `USAGE`; `SELECT` and `UPDATE (state)` on `credit_reservations` |
| `ledger_customer_definer` | `vynvori_ledger_customer_definer` | Owns the three customer-path command functions (S10, S11, S13): `ledger_command_authorize`, `ledger_command_record_close_request`, `ledger_command_promo_claim` | `USAGE`; `SELECT, INSERT` on `ledger_commands`, `ledger_authorizations`, `ledger_packages`, `credit_reservations`, `ledger_evidence_records`; `SELECT, INSERT` on `promo_claims` and `promo_claim_events`, column `UPDATE (state, event_seq)` on `promo_claims` (S13); `INSERT` only on `ledger_entries`; `SELECT` on `wallets`, `ledger_quotes`, `ledger_quote_allocations`; column `UPDATE` on `wallets (user_id)`, `ledger_packages (package_id)` and `credit_reservations (reservation_id)` (the wallet, package and reservation locks); `USAGE` on `vynvori_identity` and column `SELECT (id, issuer, subject)` on `vynvori_identity.profiles` (it binds a close request and a promo claim to the verified identity); `EXECUTE` on the helpers `ledger_command_begin` and `ledger_command_record`, which the system definer owns |
| `ledger_system_definer` | `vynvori_ledger_system_definer` | Owns the system-path command functions (S10, S11, S13) and the two invoker helpers of 0008: `ledger_command_dispatch`, `_release`, `_settle`, `_hold`, `ledger_command_record_delivery`, `ledger_command_promo_outcome`, `ledger_command_begin`, `ledger_command_record` | `USAGE`; `SELECT, INSERT` on `ledger_commands`, `ledger_evidence_records`, `promo_claim_events`; `SELECT` on `wallets`, `credit_reservations`, `ledger_packages`, `promo_claims`; `INSERT` only on `ledger_entries`; column `UPDATE (state, event_seq)` on `promo_claims` (S13); column `UPDATE` on `wallets (user_id)`, `ledger_packages (package_id)` (locks) and `credit_reservations (workflow_ref)` (the dispatch marker and the reservation lock) |
| `ledger_package_definer` | `vynvori_ledger_package_definer` | Owns `ledger_package_events_apply()` (S7) | `USAGE`; `SELECT` and `UPDATE (state)` on `ledger_packages`; `INSERT` on `refinement_slots` |
| `ledger_slot_definer` | `vynvori_ledger_slot_definer` | Owns `refinement_slot_events_apply()` (S7) | `USAGE`; `SELECT` and `UPDATE (state, source_version_id, operation_id, delivered_version_id, closure_cause, closure_notice_version)` on `refinement_slots` |
| `ledger_checker` | `vynvori_ledger_checker` | Runs `checkWalletInvariants` and `findOrphanedReservations` (S8) | `USAGE`; `SELECT` on `wallets`, `ledger_commands`, `ledger_entries`, `credit_reservations`, `ledger_quotes`, `ledger_quote_allocations`, `ledger_authorizations`, `ledger_packages`, `ledger_grant_sources`, `promo_claims`, `promo_claim_events`. Nothing on `vendor_cost_evidence`. No write of any kind. |
| `ledger_reconciliation` | `vynvori_ledger_reconciliation` | Internal reconciliation worker: `recordVendorCostEvidence` (S6) | `USAGE`; `SELECT, INSERT` on `vendor_cost_evidence` and nothing else |

Every list above is **derived by test, not from memory** (§9): the test applies exactly these blocks, shows the real library path works
under them, then removes each privilege one at a time and shows the path fails with `42501`. So each list is necessary and not padded.

Three deliberate differences from what the earlier addenda wrote, all found by that test:

1. **The checker also needs `SELECT` on `ledger_commands`.** The S8 addendum lists ten tables. `checkWalletInvariants` re-derives the
   `ledger_commands (scope, idempotency_key)` idempotency guard (`UNIQUE_KEY_VIOLATED`), so it reads that table; without it the check
   fails with `42501`. It still reads no idempotency key value (counts only).
2. **The runtime role gets nothing on `ledger_grant_sources`.** Earlier test grants gave it `SELECT` so the test fixture could grant
   synthetic credits as the runtime role. Funding is not a runtime operation: no grant source exists in W1 and the HARD GATE (§7)
   forbids registering one before a definer-only grant command exists. Without `SELECT`, the library's grant path
   (`appendGrantEntry`) fails with `42501` for the runtime role, and a raw grant entry is still rejected because no source exists.
3. **The runtime role gets only `INSERT` on `refinement_slot_events`, not `SELECT`.** The S7 addendum lists `SELECT, INSERT`. Nothing
   in the library or in any trigger reads that table (the library inserts without `RETURNING`, and every replay or precondition reads
   `refinement_slots` or `ledger_package_events` instead), so with `SELECT` revoked the whole runtime path still works; the test
   would fail on an unneeded privilege. `SELECT` on `ledger_package_events` stays: `reopenBundleAfterUnchargedFinal` reads it.

## 2. Founder decisions this follows

- **Separate definer roles for S5 and S7** (founder, 2026-11-28): one role per `SECURITY DEFINER` function, four in total, as the S7
  addendum recommended. The wallet definer is separate too.
- **Vendor-cost evidence goes to a dedicated internal role, not the runtime role** (founder decision delegated to the coordinator,
  2026-11-28): `ledger_reconciliation`. The runtime role has no privilege on `vendor_cost_evidence` at all.
- **Checker role** with read-only access and nothing on vendor cost (ADR-0021 S8 addendum).
- **Hard gates that this proposal does not close** (§7): the append-only close and delivery evidence record and the grant-source gate.
  The definer-only command path for authorize, dispatch, release, settle and hold is met by S10 (§7 gate 2), with the limits listed there. Applying these grants does not authorise a
  non-synthetic rollout on its own.

## 3. Who runs it, and what must be true first

**Executor.** The role that applied the ledger migrations and therefore owns the `vynvori_ledger` schema, every ledger table and
function, and the `vynvori_ledger_migrations` journal. On a managed database this is not a superuser, so the blocks are written to work
without one. It needs:

- `CREATEROLE` (to create the ten roles; PostgreSQL 16 and later then give it `ADMIN OPTION` on them, with `INHERIT FALSE` and
  `SET FALSE`, which is what lets it grant and revoke the transient memberships in step 5);
- ownership of the database, or `TEMPORARY ... WITH GRANT OPTION` on it (to revoke `TEMPORARY` from `PUBLIC` in step 2);
- `USAGE ... WITH GRANT OPTION` on schema `vynvori_identity` and `SELECT (id, issuer, subject) ... WITH GRANT OPTION` on
  `vynvori_identity.profiles`, or ownership of them (step 3). These are M1b objects; this proposal grants only those three columns.

The executor must be a separate role from every login that gets the runtime, checker or reconciliation role: the table owner can
`DISABLE TRIGGER` and is the break-glass identity (§6).

**PostgreSQL 16 or later.** The blocks use `GRANT ... WITH INHERIT ..., SET ...` and `pg_has_role(..., 'SET')`. CI runs 17.6.

**How to run.** With `psql` and `ON_ERROR_STOP`, setting every variable, for example:

```text
psql "<connection string of the executor, from your secret manager>" -v ON_ERROR_STOP=1 \
  -v ledger_database=<database name> \
  -v ledger_runtime=vynvori_ledger_runtime -v ledger_wallet_definer=vynvori_ledger_wallet_definer \
  -v ledger_reservation_definer=vynvori_ledger_reservation_definer -v ledger_package_definer=vynvori_ledger_package_definer \
  -v ledger_slot_definer=vynvori_ledger_slot_definer -v ledger_checker=vynvori_ledger_checker \
  -v ledger_reconciliation=vynvori_ledger_reconciliation
```

then paste the blocks in order. The two check blocks (steps 1 and 6) must print **zero rows**; any row is a reason to stop. The blocks
contain no dollar-quoted text, so psql substitutes every `:"name"` (identifier) and `:'name'` (literal). The test performs the same
substitution and refuses a block that contains `$$` or an unset variable. Steps 2 to 5 are each one transaction (`BEGIN` ... `COMMIT`),
so a failure part-way leaves nothing behind and the step can be re-run after the cause is fixed. Step 1 pins the journal by file
**and** sha256, so a database whose applied migrations differ from `plan.json` in content is refused, not only one with other files.

## 4. Steps

### Step 1: preconditions (must return zero rows)

<!-- s9-sql:preconditions -->
```sql
SELECT check_name, detail FROM (
  SELECT 'server version is older than 16' AS check_name, current_setting('server_version_num') AS detail
    WHERE current_setting('server_version_num')::int < 160000
  UNION ALL SELECT 'schema vynvori_ledger is missing', '' WHERE to_regnamespace('vynvori_ledger') IS NULL
  UNION ALL SELECT 'executor does not own schema', n.nspname || ' owned by ' || pg_get_userbyid(n.nspowner)
    FROM pg_namespace n WHERE n.nspname IN ('vynvori_ledger', 'vynvori_ledger_migrations') AND pg_get_userbyid(n.nspowner) <> current_user
  UNION ALL SELECT 'journal is not exactly migrations 0001 to 0013 (file and sha256)', coalesce(string_agg(a.file, ',' ORDER BY a.file), 'empty')
    FROM vynvori_ledger_migrations.applied a
    HAVING coalesce(string_agg(a.file || ':' || a.sha256, ',' ORDER BY a.file), '') <> '0001_ledger_schema.sql:a8273f3fac59de2d0c2f1a661a852d22b9a360c9d9c83e672bd7f0d25d74ef4e,0002_wallet_ledger.sql:28a6d0e3727bf8c8cd20d98586d2f2564cb57df31412cd655c150e720ea2ea82,0003_quotes.sql:f32217a8a099728e5956a2166cf6ecc163cb2ea12af4511879fd0e282ba46159,0004_promo_claims.sql:0ceee68eb748af0ed0ddb86558bb652900c15f64fe6a8185a6de358e31dba397,0005_reservations.sql:07948d4f934cdee709da3b7cded3d36919185075991594f6f3e112f2eb8e1ddf,0006_vendor_cost_evidence.sql:2eb40569cc4a5cf3d226dca3a8bf63c393999b4ffd087e9411900cba59c8267a,0007_refinement_slots.sql:f0ca7b72f280b507e68accab25eaa3b712fe0bfca389ace965b01d1d9df06cfb,0008_definer_commands.sql:c92f5f439267aafad451daf4221233289c41d0b9292eb2f17b9b0c72ee21d4c5,0009_close_delivery_evidence.sql:ea59fccf89dfe1abf4e54aa37b098ea776375ed0ff656f098133ab91f057c1dd,0010_promo_event_command_kinds.sql:1dd0658e1894db4504835ef8cbc8b24696ae7a793831a01f7bf4158532674df0,0011_definer_promo_commands.sql:2f783f7f9ea06ef50350ead34e0933c993fdd3d945f4a9957df3737e164fe58d,0012_hold_resolution.sql:9ee09a89c2cc9f3a43d37dadb1d43f763d9844583a24c680265c854a5f09621f,0013_reopen_and_enable_always.sql:cef4239b0c66de9e2ea3789623abd92c40356ad0cd88d4e708b49a8a3c20be60'
  UNION ALL SELECT 'executor does not own relation', c.relname || ' owned by ' || pg_get_userbyid(c.relowner)
    FROM pg_class c WHERE c.relnamespace = 'vynvori_ledger'::regnamespace AND pg_get_userbyid(c.relowner) <> current_user
  UNION ALL SELECT 'executor does not own function', p.proname || ' owned by ' || pg_get_userbyid(p.proowner)
    FROM pg_proc p WHERE p.pronamespace = 'vynvori_ledger'::regnamespace AND pg_get_userbyid(p.proowner) <> current_user
  UNION ALL SELECT 'SECURITY DEFINER set is not the reviewed fifteen', coalesce(string_agg(p.proname, ',' ORDER BY p.proname), 'none')
    FROM pg_proc p WHERE p.pronamespace = 'vynvori_ledger'::regnamespace AND p.prosecdef
    HAVING coalesce(string_agg(p.proname, ',' ORDER BY p.proname), '') <> 'ledger_command_authorize,ledger_command_dispatch,ledger_command_hold,ledger_command_promo_claim,ledger_command_promo_outcome,ledger_command_record_close_request,ledger_command_record_delivery,ledger_command_record_promo_decision,ledger_command_release,ledger_command_resolve_hold,ledger_command_settle,ledger_entries_apply_to_reservation,ledger_entries_apply_to_wallet,ledger_package_events_apply,refinement_slot_events_apply'
  UNION ALL SELECT 'HARD GATE: a grant source is registered', count(*)::text FROM vynvori_ledger.ledger_grant_sources HAVING count(*) > 0
  UNION ALL SELECT 'a privilege on a ledger relation already exists', pg_get_userbyid(a.grantee) || ' ' || a.privilege_type || ' on ' || c.relname
    FROM pg_class c, aclexplode(c.relacl) a WHERE c.relnamespace = 'vynvori_ledger'::regnamespace AND a.grantee <> c.relowner
  UNION ALL SELECT 'a column privilege on a ledger relation already exists', c.relname || '.' || t.attname
    FROM pg_attribute t JOIN pg_class c ON c.oid = t.attrelid WHERE c.relnamespace = 'vynvori_ledger'::regnamespace AND t.attacl IS NOT NULL
  UNION ALL SELECT 'a privilege on a ledger schema already exists', n.nspname || ': ' || CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END || ' ' || a.privilege_type
    FROM pg_namespace n, aclexplode(n.nspacl) a WHERE n.nspname IN ('vynvori_ledger', 'vynvori_ledger_migrations') AND a.grantee <> n.nspowner
  UNION ALL SELECT 'a trigger function is executable by someone other than its owner', p.proname
    FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
    WHERE p.pronamespace = 'vynvori_ledger'::regnamespace AND p.prorettype = 'trigger'::regtype AND a.grantee <> p.proowner
  UNION ALL SELECT 'default privileges exist for the ledger schema', pg_get_userbyid(d.defaclrole)
    FROM pg_default_acl d WHERE d.defaclnamespace = 'vynvori_ledger'::regnamespace
  UNION ALL SELECT 'a role to be created already exists', r.rolname FROM pg_roles r
    WHERE r.rolname IN (:'ledger_runtime', :'ledger_system', :'ledger_wallet_definer', :'ledger_reservation_definer', :'ledger_package_definer', :'ledger_slot_definer', :'ledger_customer_definer', :'ledger_system_definer', :'ledger_checker', :'ledger_reconciliation')
  UNION ALL SELECT 'executor cannot create roles', current_user FROM pg_roles r WHERE r.rolname = current_user AND NOT (r.rolcreaterole OR r.rolsuper)
  UNION ALL SELECT 'executor cannot revoke TEMPORARY from PUBLIC', current_database()
    WHERE NOT has_database_privilege(current_user, current_database(), 'TEMPORARY WITH GRANT OPTION')
  UNION ALL SELECT 'executor cannot grant on vynvori_identity', 'schema USAGE'
    WHERE NOT has_schema_privilege(current_user, 'vynvori_identity', 'USAGE WITH GRANT OPTION')
  UNION ALL SELECT 'executor cannot grant on vynvori_identity.profiles', col
    FROM unnest(ARRAY['id', 'issuer', 'subject']) col WHERE NOT has_column_privilege(current_user, 'vynvori_identity.profiles', col, 'SELECT WITH GRANT OPTION')
  UNION ALL SELECT 'database is not the one named in ledger_database', current_database() WHERE current_database() <> :'ledger_database'
) violations ORDER BY 1, 2;
```

### Step 2: roles and the database-wide TEMP revoke

<!-- s9-sql:roles -->
```sql
BEGIN;
CREATE ROLE :"ledger_runtime" NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
CREATE ROLE :"ledger_wallet_definer" NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
CREATE ROLE :"ledger_reservation_definer" NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
CREATE ROLE :"ledger_package_definer" NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
CREATE ROLE :"ledger_slot_definer" NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
CREATE ROLE :"ledger_customer_definer" NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
CREATE ROLE :"ledger_system_definer" NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
CREATE ROLE :"ledger_system" NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
CREATE ROLE :"ledger_checker" NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
CREATE ROLE :"ledger_reconciliation" NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
REVOKE TEMPORARY ON DATABASE :"ledger_database" FROM PUBLIC;
COMMIT;
```

`REVOKE TEMPORARY` is database-wide: revoking it from a role alone does nothing while `PUBLIC` holds it (tested in S2). It closes the
first step of every executed `TEMP`-table trigger exploit. If another component in the same database needs temporary tables, grant
`TEMPORARY` to that component's own role, never back to `PUBLIC` and never to a ledger role or a login that holds one.

### Step 3: runtime grants

<!-- s9-sql:runtime -->
```sql
BEGIN;
GRANT USAGE ON SCHEMA vynvori_ledger TO :"ledger_runtime";
GRANT SELECT, INSERT ON vynvori_ledger.wallets, vynvori_ledger.ledger_commands TO :"ledger_runtime";
GRANT SELECT ON vynvori_ledger.ledger_entries TO :"ledger_runtime";
GRANT UPDATE (user_id) ON vynvori_ledger.wallets TO :"ledger_runtime";
GRANT SELECT, INSERT ON vynvori_ledger.ledger_quote_lineages, vynvori_ledger.ledger_quotes, vynvori_ledger.ledger_quote_allocations TO :"ledger_runtime";
GRANT SELECT ON vynvori_ledger.promo_claims, vynvori_ledger.promo_claim_events TO :"ledger_runtime";
GRANT SELECT ON vynvori_ledger.ledger_authorizations, vynvori_ledger.ledger_packages, vynvori_ledger.credit_reservations TO :"ledger_runtime";
GRANT SELECT, INSERT ON vynvori_ledger.ledger_package_events TO :"ledger_runtime";
GRANT INSERT ON vynvori_ledger.refinement_slot_events TO :"ledger_runtime";
GRANT SELECT ON vynvori_ledger.refinement_slots, vynvori_ledger.ledger_evidence_records TO :"ledger_runtime";
GRANT UPDATE (package_id) ON vynvori_ledger.ledger_packages TO :"ledger_runtime";
GRANT UPDATE (reservation_id) ON vynvori_ledger.credit_reservations TO :"ledger_runtime";
GRANT UPDATE (slot_id) ON vynvori_ledger.refinement_slots TO :"ledger_runtime";
COMMIT;
```

Why each column `UPDATE` exists: `SELECT ... FOR UPDATE` needs an `UPDATE` privilege on at least one column. `wallets (user_id)`,
`ledger_packages (package_id)`, `credit_reservations (reservation_id)` and `refinement_slots (slot_id)` are lock-only identity columns that
the update guards never let change (an attempt is `23000`; the S7 package and slot commands lock the final reservation FOR UPDATE under
the caller's rights, which `UPDATE (workflow_ref)` used to cover). The runtime role has no `INSERT` on authorizations, packages or reservations and no `UPDATE (workflow_ref)`
since S10: those rows and the dispatch marker are written by the command functions (step 4), and the database refuses them from anyone
else even if a role is mis-granted (`ledger_commands_definer_kinds_guard`, `credit_reservations_workflow_ref_guard`).
Since S13 the runtime role only **reads** the promo tables (`getPromoClaim`, and the read-back of `claimPromo`); it holds no `INSERT` on
`promo_claims` or `promo_claim_events`, no `UPDATE (state, event_seq)` and no access to `vynvori_identity`. The claim, its events, the
claim state and the profile read that binds a claim to the verified issuer and subject now belong to the two definers of step 4.

### Step 4: definer, checker and reconciliation grants

<!-- s9-sql:privileges -->
```sql
BEGIN;
GRANT USAGE ON SCHEMA vynvori_ledger TO :"ledger_wallet_definer", :"ledger_reservation_definer", :"ledger_package_definer", :"ledger_slot_definer", :"ledger_customer_definer", :"ledger_system_definer", :"ledger_system", :"ledger_checker", :"ledger_reconciliation";
GRANT SELECT, UPDATE ON vynvori_ledger.wallets TO :"ledger_wallet_definer";
GRANT SELECT ON vynvori_ledger.credit_reservations TO :"ledger_reservation_definer";
GRANT UPDATE (state) ON vynvori_ledger.credit_reservations TO :"ledger_reservation_definer";
GRANT SELECT ON vynvori_ledger.ledger_packages TO :"ledger_package_definer";
GRANT UPDATE (state) ON vynvori_ledger.ledger_packages TO :"ledger_package_definer";
GRANT INSERT ON vynvori_ledger.refinement_slots TO :"ledger_package_definer";
GRANT SELECT ON vynvori_ledger.refinement_slots TO :"ledger_slot_definer";
GRANT UPDATE (state, source_version_id, operation_id, delivered_version_id, closure_cause, closure_notice_version) ON vynvori_ledger.refinement_slots TO :"ledger_slot_definer";
GRANT SELECT ON vynvori_ledger.wallets, vynvori_ledger.ledger_quotes, vynvori_ledger.ledger_quote_allocations TO :"ledger_customer_definer";
GRANT UPDATE (user_id) ON vynvori_ledger.wallets TO :"ledger_customer_definer";
GRANT UPDATE (package_id) ON vynvori_ledger.ledger_packages TO :"ledger_customer_definer";
GRANT UPDATE (reservation_id) ON vynvori_ledger.credit_reservations TO :"ledger_customer_definer";
GRANT SELECT, INSERT ON vynvori_ledger.ledger_commands, vynvori_ledger.ledger_authorizations, vynvori_ledger.ledger_packages, vynvori_ledger.credit_reservations, vynvori_ledger.ledger_evidence_records TO :"ledger_customer_definer";
GRANT SELECT, INSERT ON vynvori_ledger.promo_claims, vynvori_ledger.promo_claim_events TO :"ledger_customer_definer";
GRANT UPDATE (state, event_seq) ON vynvori_ledger.promo_claims TO :"ledger_customer_definer";
GRANT INSERT ON vynvori_ledger.ledger_entries TO :"ledger_customer_definer";
GRANT USAGE ON SCHEMA vynvori_identity TO :"ledger_customer_definer";
GRANT SELECT (id, issuer, subject) ON vynvori_identity.profiles TO :"ledger_customer_definer";
GRANT SELECT ON vynvori_ledger.wallets, vynvori_ledger.ledger_packages, vynvori_ledger.credit_reservations TO :"ledger_system_definer";
GRANT UPDATE (user_id) ON vynvori_ledger.wallets TO :"ledger_system_definer";
GRANT UPDATE (package_id) ON vynvori_ledger.ledger_packages TO :"ledger_system_definer";
GRANT UPDATE (workflow_ref) ON vynvori_ledger.credit_reservations TO :"ledger_system_definer";
GRANT SELECT, INSERT ON vynvori_ledger.ledger_commands, vynvori_ledger.ledger_evidence_records TO :"ledger_system_definer";
GRANT SELECT ON vynvori_ledger.promo_claims TO :"ledger_system_definer";
GRANT SELECT, INSERT ON vynvori_ledger.promo_claim_events TO :"ledger_system_definer";
GRANT SELECT, INSERT ON vynvori_ledger.ledger_hold_resolutions TO :"ledger_system_definer";
GRANT UPDATE (state, event_seq) ON vynvori_ledger.promo_claims TO :"ledger_system_definer";
GRANT INSERT ON vynvori_ledger.ledger_entries TO :"ledger_system_definer";
GRANT SELECT ON vynvori_ledger.credit_reservations, vynvori_ledger.ledger_evidence_records, vynvori_ledger.promo_claims, vynvori_ledger.promo_claim_events TO :"ledger_system";
GRANT EXECUTE ON FUNCTION vynvori_ledger.ledger_command_authorize(uuid, text, text, boolean, text, uuid, timestamptz, text) TO :"ledger_runtime";
GRANT EXECUTE ON FUNCTION vynvori_ledger.ledger_command_record_close_request(uuid, text, uuid, text, text, text) TO :"ledger_runtime";
GRANT EXECUTE ON FUNCTION vynvori_ledger.ledger_command_promo_claim(uuid, text, text) TO :"ledger_runtime";
GRANT EXECUTE ON FUNCTION vynvori_ledger.ledger_command_begin(uuid, text, text, text) TO :"ledger_customer_definer";
GRANT EXECUTE ON FUNCTION vynvori_ledger.ledger_command_record(uuid, uuid, text, text, text, text, text) TO :"ledger_customer_definer";
GRANT EXECUTE ON FUNCTION vynvori_ledger.ledger_command_dispatch(uuid, text, uuid, text) TO :"ledger_system";
GRANT EXECUTE ON FUNCTION vynvori_ledger.ledger_command_release(uuid, text, uuid, text, text, text) TO :"ledger_system";
GRANT EXECUTE ON FUNCTION vynvori_ledger.ledger_command_settle(uuid, text, uuid, text, text, text, boolean, boolean) TO :"ledger_system";
GRANT EXECUTE ON FUNCTION vynvori_ledger.ledger_command_hold(uuid, text, uuid, text, text, text, text) TO :"ledger_system";
GRANT EXECUTE ON FUNCTION vynvori_ledger.ledger_command_record_delivery(uuid, text, uuid, text, text, text) TO :"ledger_system";
GRANT EXECUTE ON FUNCTION vynvori_ledger.ledger_command_promo_outcome(uuid, text, uuid, text, text, text, text, boolean, boolean) TO :"ledger_system";
GRANT SELECT ON vynvori_ledger.wallets, vynvori_ledger.ledger_commands, vynvori_ledger.ledger_entries, vynvori_ledger.credit_reservations, vynvori_ledger.ledger_quotes, vynvori_ledger.ledger_quote_allocations, vynvori_ledger.ledger_authorizations, vynvori_ledger.ledger_packages, vynvori_ledger.ledger_grant_sources, vynvori_ledger.promo_claims, vynvori_ledger.promo_claim_events, vynvori_ledger.ledger_hold_resolutions TO :"ledger_checker";
GRANT SELECT, INSERT ON vynvori_ledger.vendor_cost_evidence TO :"ledger_reconciliation";
COMMIT;
```

The two command definers' lists are derived by test like every other (S11 split them; each unit is removed alone and the path fails with
`42501`). The **customer definer** writes what authorization, a close request and (S13) a promo claim write: `SELECT, INSERT` on `ledger_commands`,
`ledger_authorizations`, `ledger_packages`, `credit_reservations` and the evidence table, `INSERT` on `ledger_entries`, and `SELECT` on the
quote tables it re-derives units from and on `wallets`. It holds column `UPDATE` on `wallets (user_id)`, `ledger_packages (package_id)` and
`credit_reservations (reservation_id)` only because `SELECT ... FOR UPDATE` needs one (the wallet, package and reservation locks, the last
taken by the entry-bind trigger running as the invoker). It also reads three columns of `vynvori_identity.profiles`, because a close request
is bound to the verified issuer and subject of the user, and it holds `EXECUTE` on the two helpers it calls but does not own. The
**system definer** has `SELECT, INSERT` on `ledger_commands` and the evidence table, `INSERT` on `ledger_entries`, `SELECT` on `wallets`,
`credit_reservations` and `ledger_packages`, and the lock columns, plus `UPDATE (workflow_ref)`, the dispatch marker written by
`ledger_command_dispatch`; it has nothing on identity and nothing on authorizations or quotes. Neither definer holds `UPDATE (state)`:
reservation state still moves only through the reservation definer's trigger. The `EXECUTE` grants are the point of S10 and S11: one
caller role per command, and the system role has `SELECT` on `credit_reservations` and on the evidence table only so that its library
read-back works.

The wallet definer keeps table-level `UPDATE` on `wallets`, exactly as the S2 addendum wrote it. Column-level `UPDATE` on the five
bucket columns would also suffice; the guard rejects every writer that is not the function owner, so the difference is not a hole, and
this proposal does not change a reviewed list without a review.

### Step 5: re-own the definer, command and helper functions (one transaction)

<!-- s9-sql:reown -->
```sql
BEGIN;
GRANT :"ledger_wallet_definer", :"ledger_reservation_definer", :"ledger_package_definer", :"ledger_slot_definer", :"ledger_customer_definer", :"ledger_system_definer" TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;
GRANT CREATE ON SCHEMA vynvori_ledger TO :"ledger_wallet_definer", :"ledger_reservation_definer", :"ledger_package_definer", :"ledger_slot_definer", :"ledger_customer_definer", :"ledger_system_definer";
ALTER FUNCTION vynvori_ledger.ledger_entries_apply_to_wallet() OWNER TO :"ledger_wallet_definer";
ALTER FUNCTION vynvori_ledger.ledger_entries_apply_to_reservation() OWNER TO :"ledger_reservation_definer";
ALTER FUNCTION vynvori_ledger.ledger_package_events_apply() OWNER TO :"ledger_package_definer";
ALTER FUNCTION vynvori_ledger.refinement_slot_events_apply() OWNER TO :"ledger_slot_definer";
ALTER FUNCTION vynvori_ledger.ledger_command_begin(uuid, text, text, text) OWNER TO :"ledger_system_definer";
ALTER FUNCTION vynvori_ledger.ledger_command_record(uuid, uuid, text, text, text, text, text) OWNER TO :"ledger_system_definer";
ALTER FUNCTION vynvori_ledger.ledger_command_authorize(uuid, text, text, boolean, text, uuid, timestamptz, text) OWNER TO :"ledger_customer_definer";
ALTER FUNCTION vynvori_ledger.ledger_command_dispatch(uuid, text, uuid, text) OWNER TO :"ledger_system_definer";
ALTER FUNCTION vynvori_ledger.ledger_command_release(uuid, text, uuid, text, text, text) OWNER TO :"ledger_system_definer";
ALTER FUNCTION vynvori_ledger.ledger_command_settle(uuid, text, uuid, text, text, text, boolean, boolean) OWNER TO :"ledger_system_definer";
ALTER FUNCTION vynvori_ledger.ledger_command_hold(uuid, text, uuid, text, text, text, text) OWNER TO :"ledger_system_definer";
ALTER FUNCTION vynvori_ledger.ledger_command_record_close_request(uuid, text, uuid, text, text, text) OWNER TO :"ledger_customer_definer";
ALTER FUNCTION vynvori_ledger.ledger_command_record_delivery(uuid, text, uuid, text, text, text) OWNER TO :"ledger_system_definer";
ALTER FUNCTION vynvori_ledger.ledger_command_promo_claim(uuid, text, text) OWNER TO :"ledger_customer_definer";
ALTER FUNCTION vynvori_ledger.ledger_command_promo_outcome(uuid, text, uuid, text, text, text, text, boolean, boolean) OWNER TO :"ledger_system_definer";
ALTER FUNCTION vynvori_ledger.ledger_command_resolve_hold(uuid, text, uuid, text, uuid, text, text, text, boolean, boolean) OWNER TO :"ledger_system_definer";
ALTER FUNCTION vynvori_ledger.ledger_command_record_promo_decision(uuid, text, uuid, text, uuid, text, text, text, boolean, boolean) OWNER TO :"ledger_system_definer";
REVOKE CREATE ON SCHEMA vynvori_ledger FROM :"ledger_wallet_definer", :"ledger_reservation_definer", :"ledger_package_definer", :"ledger_slot_definer", :"ledger_customer_definer", :"ledger_system_definer";
REVOKE :"ledger_wallet_definer", :"ledger_reservation_definer", :"ledger_package_definer", :"ledger_slot_definer", :"ledger_customer_definer", :"ledger_system_definer" FROM CURRENT_USER;
COMMIT;
```

This is the ADR-0021 S2 owner-change procedure, made precise and executable by a non-superuser:

- `ALTER FUNCTION ... OWNER TO` needs the executor to own the function, to be able to `SET ROLE` to the new owner, and the new owner
  to hold `CREATE` on the schema. So the executor takes `SET` membership (`INHERIT FALSE`: it never inherits a definer's privileges)
  and the definers take `CREATE`, both only inside this transaction. Nobody else ever sees them committed.
- The `REVOKE ... FROM CURRENT_USER` removes only the grant the executor just made. The `ADMIN OPTION` row that `CREATE ROLE` gave the
  executor stays (it has `INHERIT FALSE` and `SET FALSE`, so it is not usable membership; §8 limit 2).
- The guards compare `current_user` to the **owner of their own apply function**, by name. After this step each guard's only legitimate
  writer is its definer role, which has no members. The S10 guards work the same way: `ledger_commands_definer_kinds_guard` admits a
  command row of one of the five kinds only when `current_user` owns the matching command function, and
  `credit_reservations_workflow_ref_guard` admits a dispatch marker only when `current_user` owns `ledger_command_dispatch`. The S11
  guards (`ledger_commands_evidence_kinds_guard`, `ledger_evidence_records_guard`) do the same for the two evidence command kinds and for
  every row of the evidence table. After this step the owner is the customer definer (authorize, close request) or the system definer
  (dispatch, release, settle, hold, delivery event), neither of which has members; before it, it is the migration owner (the old model),
  so the S10 separation of the customer path from the system path is a database fact only after this step.
- The two helpers `ledger_command_begin` and `ledger_command_record` are invoker-rights and are called only from inside the command
  functions, so they run as whichever definer called them. They are re-owned to the system definer, and the customer definer, which
  calls them from `ledger_command_authorize` and `ledger_command_record_close_request` without owning them, holds `EXECUTE` on both
  (step 4). Nobody else can execute them (`REVOKE ... FROM PUBLIC` in 0008).

### Step 6: end state (must return zero rows)

<!-- s9-sql:end_state -->
```sql
WITH ledger_roles(r) AS (VALUES (:'ledger_runtime'), (:'ledger_system'), (:'ledger_wallet_definer'), (:'ledger_reservation_definer'), (:'ledger_package_definer'), (:'ledger_slot_definer'), (:'ledger_customer_definer'), (:'ledger_system_definer'), (:'ledger_checker'), (:'ledger_reconciliation')),
definer_roles(r, fn) AS (VALUES (:'ledger_wallet_definer', 'ledger_entries_apply_to_wallet'), (:'ledger_reservation_definer', 'ledger_entries_apply_to_reservation'), (:'ledger_package_definer', 'ledger_package_events_apply'), (:'ledger_slot_definer', 'refinement_slot_events_apply'),
  (:'ledger_customer_definer', 'ledger_command_authorize'), (:'ledger_customer_definer', 'ledger_command_record_close_request'), (:'ledger_customer_definer', 'ledger_command_promo_claim'),
  (:'ledger_system_definer', 'ledger_command_dispatch'), (:'ledger_system_definer', 'ledger_command_release'), (:'ledger_system_definer', 'ledger_command_settle'), (:'ledger_system_definer', 'ledger_command_hold'), (:'ledger_system_definer', 'ledger_command_record_delivery'), (:'ledger_system_definer', 'ledger_command_promo_outcome'),
  (:'ledger_system_definer', 'ledger_command_resolve_hold'), (:'ledger_system_definer', 'ledger_command_record_promo_decision')),
helper_fns(r, fn) AS (VALUES (:'ledger_system_definer', 'ledger_command_begin'), (:'ledger_system_definer', 'ledger_command_record')),
expected(grantee, object, col, privilege) AS (VALUES
  (:'ledger_runtime', 'schema vynvori_ledger', '', 'USAGE'),
  (:'ledger_runtime', 'table vynvori_ledger.wallets', '', 'SELECT'), (:'ledger_runtime', 'table vynvori_ledger.wallets', '', 'INSERT'),
  (:'ledger_runtime', 'table vynvori_ledger.wallets', 'user_id', 'UPDATE'),
  (:'ledger_runtime', 'table vynvori_ledger.ledger_commands', '', 'SELECT'), (:'ledger_runtime', 'table vynvori_ledger.ledger_commands', '', 'INSERT'),
  (:'ledger_runtime', 'table vynvori_ledger.ledger_entries', '', 'SELECT'),
  (:'ledger_runtime', 'table vynvori_ledger.ledger_quote_lineages', '', 'SELECT'), (:'ledger_runtime', 'table vynvori_ledger.ledger_quote_lineages', '', 'INSERT'),
  (:'ledger_runtime', 'table vynvori_ledger.ledger_quotes', '', 'SELECT'), (:'ledger_runtime', 'table vynvori_ledger.ledger_quotes', '', 'INSERT'),
  (:'ledger_runtime', 'table vynvori_ledger.ledger_quote_allocations', '', 'SELECT'), (:'ledger_runtime', 'table vynvori_ledger.ledger_quote_allocations', '', 'INSERT'),
  (:'ledger_runtime', 'table vynvori_ledger.promo_claims', '', 'SELECT'), (:'ledger_runtime', 'table vynvori_ledger.promo_claim_events', '', 'SELECT'),
  (:'ledger_runtime', 'table vynvori_ledger.ledger_authorizations', '', 'SELECT'), (:'ledger_runtime', 'table vynvori_ledger.ledger_packages', '', 'SELECT'),
  (:'ledger_runtime', 'table vynvori_ledger.ledger_packages', 'package_id', 'UPDATE'), (:'ledger_runtime', 'table vynvori_ledger.credit_reservations', '', 'SELECT'),
  (:'ledger_runtime', 'table vynvori_ledger.credit_reservations', 'reservation_id', 'UPDATE'),
  (:'ledger_runtime', 'function vynvori_ledger.ledger_command_authorize', '', 'EXECUTE'), (:'ledger_runtime', 'function vynvori_ledger.ledger_command_record_close_request', '', 'EXECUTE'), (:'ledger_runtime', 'function vynvori_ledger.ledger_command_promo_claim', '', 'EXECUTE'),
  (:'ledger_runtime', 'table vynvori_ledger.ledger_evidence_records', '', 'SELECT'),
  (:'ledger_runtime', 'table vynvori_ledger.ledger_package_events', '', 'SELECT'), (:'ledger_runtime', 'table vynvori_ledger.ledger_package_events', '', 'INSERT'),
  (:'ledger_runtime', 'table vynvori_ledger.refinement_slot_events', '', 'INSERT'),
  (:'ledger_runtime', 'table vynvori_ledger.refinement_slots', '', 'SELECT'), (:'ledger_runtime', 'table vynvori_ledger.refinement_slots', 'slot_id', 'UPDATE'),
  (:'ledger_wallet_definer', 'schema vynvori_ledger', '', 'USAGE'),
  (:'ledger_wallet_definer', 'table vynvori_ledger.wallets', '', 'SELECT'), (:'ledger_wallet_definer', 'table vynvori_ledger.wallets', '', 'UPDATE'),
  (:'ledger_reservation_definer', 'schema vynvori_ledger', '', 'USAGE'),
  (:'ledger_reservation_definer', 'table vynvori_ledger.credit_reservations', '', 'SELECT'), (:'ledger_reservation_definer', 'table vynvori_ledger.credit_reservations', 'state', 'UPDATE'),
  (:'ledger_package_definer', 'schema vynvori_ledger', '', 'USAGE'),
  (:'ledger_package_definer', 'table vynvori_ledger.ledger_packages', '', 'SELECT'), (:'ledger_package_definer', 'table vynvori_ledger.ledger_packages', 'state', 'UPDATE'),
  (:'ledger_package_definer', 'table vynvori_ledger.refinement_slots', '', 'INSERT'),
  (:'ledger_slot_definer', 'schema vynvori_ledger', '', 'USAGE'),
  (:'ledger_slot_definer', 'table vynvori_ledger.refinement_slots', '', 'SELECT'),
  (:'ledger_slot_definer', 'table vynvori_ledger.refinement_slots', 'state', 'UPDATE'), (:'ledger_slot_definer', 'table vynvori_ledger.refinement_slots', 'source_version_id', 'UPDATE'),
  (:'ledger_slot_definer', 'table vynvori_ledger.refinement_slots', 'operation_id', 'UPDATE'), (:'ledger_slot_definer', 'table vynvori_ledger.refinement_slots', 'delivered_version_id', 'UPDATE'),
  (:'ledger_slot_definer', 'table vynvori_ledger.refinement_slots', 'closure_cause', 'UPDATE'), (:'ledger_slot_definer', 'table vynvori_ledger.refinement_slots', 'closure_notice_version', 'UPDATE'),
  (:'ledger_customer_definer', 'schema vynvori_ledger', '', 'USAGE'), (:'ledger_customer_definer', 'table vynvori_ledger.wallets', '', 'SELECT'), (:'ledger_customer_definer', 'table vynvori_ledger.wallets', 'user_id', 'UPDATE'),
  (:'ledger_customer_definer', 'table vynvori_ledger.ledger_quotes', '', 'SELECT'), (:'ledger_customer_definer', 'table vynvori_ledger.ledger_quote_allocations', '', 'SELECT'),
  (:'ledger_customer_definer', 'table vynvori_ledger.ledger_commands', '', 'SELECT'), (:'ledger_customer_definer', 'table vynvori_ledger.ledger_commands', '', 'INSERT'), (:'ledger_customer_definer', 'table vynvori_ledger.ledger_entries', '', 'INSERT'),
  (:'ledger_customer_definer', 'table vynvori_ledger.ledger_authorizations', '', 'SELECT'), (:'ledger_customer_definer', 'table vynvori_ledger.ledger_authorizations', '', 'INSERT'),
  (:'ledger_customer_definer', 'table vynvori_ledger.ledger_packages', '', 'SELECT'), (:'ledger_customer_definer', 'table vynvori_ledger.ledger_packages', '', 'INSERT'), (:'ledger_customer_definer', 'table vynvori_ledger.ledger_packages', 'package_id', 'UPDATE'),
  (:'ledger_customer_definer', 'table vynvori_ledger.credit_reservations', '', 'SELECT'), (:'ledger_customer_definer', 'table vynvori_ledger.credit_reservations', '', 'INSERT'), (:'ledger_customer_definer', 'table vynvori_ledger.credit_reservations', 'reservation_id', 'UPDATE'),
  (:'ledger_customer_definer', 'table vynvori_ledger.ledger_evidence_records', '', 'SELECT'), (:'ledger_customer_definer', 'table vynvori_ledger.ledger_evidence_records', '', 'INSERT'),
  (:'ledger_customer_definer', 'table vynvori_ledger.promo_claims', '', 'SELECT'), (:'ledger_customer_definer', 'table vynvori_ledger.promo_claims', '', 'INSERT'),
  (:'ledger_customer_definer', 'table vynvori_ledger.promo_claims', 'state', 'UPDATE'), (:'ledger_customer_definer', 'table vynvori_ledger.promo_claims', 'event_seq', 'UPDATE'),
  (:'ledger_customer_definer', 'table vynvori_ledger.promo_claim_events', '', 'SELECT'), (:'ledger_customer_definer', 'table vynvori_ledger.promo_claim_events', '', 'INSERT'),
  (:'ledger_customer_definer', 'schema vynvori_identity', '', 'USAGE'), (:'ledger_customer_definer', 'table vynvori_identity.profiles', 'id', 'SELECT'), (:'ledger_customer_definer', 'table vynvori_identity.profiles', 'issuer', 'SELECT'), (:'ledger_customer_definer', 'table vynvori_identity.profiles', 'subject', 'SELECT'),
  (:'ledger_customer_definer', 'function vynvori_ledger.ledger_command_begin', '', 'EXECUTE'), (:'ledger_customer_definer', 'function vynvori_ledger.ledger_command_record', '', 'EXECUTE'),
  (:'ledger_system_definer', 'schema vynvori_ledger', '', 'USAGE'), (:'ledger_system_definer', 'table vynvori_ledger.wallets', '', 'SELECT'), (:'ledger_system_definer', 'table vynvori_ledger.wallets', 'user_id', 'UPDATE'),
  (:'ledger_system_definer', 'table vynvori_ledger.ledger_commands', '', 'SELECT'), (:'ledger_system_definer', 'table vynvori_ledger.ledger_commands', '', 'INSERT'), (:'ledger_system_definer', 'table vynvori_ledger.ledger_entries', '', 'INSERT'),
  (:'ledger_system_definer', 'table vynvori_ledger.ledger_packages', '', 'SELECT'), (:'ledger_system_definer', 'table vynvori_ledger.ledger_packages', 'package_id', 'UPDATE'),
  (:'ledger_system_definer', 'table vynvori_ledger.credit_reservations', '', 'SELECT'), (:'ledger_system_definer', 'table vynvori_ledger.credit_reservations', 'workflow_ref', 'UPDATE'),
  (:'ledger_system_definer', 'table vynvori_ledger.ledger_evidence_records', '', 'SELECT'), (:'ledger_system_definer', 'table vynvori_ledger.ledger_evidence_records', '', 'INSERT'),
  (:'ledger_system_definer', 'table vynvori_ledger.promo_claims', '', 'SELECT'), (:'ledger_system_definer', 'table vynvori_ledger.promo_claims', 'state', 'UPDATE'), (:'ledger_system_definer', 'table vynvori_ledger.promo_claims', 'event_seq', 'UPDATE'),
  (:'ledger_system_definer', 'table vynvori_ledger.promo_claim_events', '', 'SELECT'), (:'ledger_system_definer', 'table vynvori_ledger.promo_claim_events', '', 'INSERT'),
  (:'ledger_system_definer', 'table vynvori_ledger.ledger_hold_resolutions', '', 'SELECT'), (:'ledger_system_definer', 'table vynvori_ledger.ledger_hold_resolutions', '', 'INSERT'),
  (:'ledger_system', 'schema vynvori_ledger', '', 'USAGE'), (:'ledger_system', 'table vynvori_ledger.credit_reservations', '', 'SELECT'),
  (:'ledger_system', 'function vynvori_ledger.ledger_command_dispatch', '', 'EXECUTE'), (:'ledger_system', 'function vynvori_ledger.ledger_command_release', '', 'EXECUTE'),
  (:'ledger_system', 'function vynvori_ledger.ledger_command_settle', '', 'EXECUTE'), (:'ledger_system', 'function vynvori_ledger.ledger_command_hold', '', 'EXECUTE'),
  (:'ledger_system', 'function vynvori_ledger.ledger_command_record_delivery', '', 'EXECUTE'), (:'ledger_system', 'table vynvori_ledger.ledger_evidence_records', '', 'SELECT'),
  (:'ledger_system', 'function vynvori_ledger.ledger_command_promo_outcome', '', 'EXECUTE'),
  (:'ledger_system', 'table vynvori_ledger.promo_claims', '', 'SELECT'), (:'ledger_system', 'table vynvori_ledger.promo_claim_events', '', 'SELECT'),
  (:'ledger_checker', 'schema vynvori_ledger', '', 'USAGE'),
  (:'ledger_checker', 'table vynvori_ledger.wallets', '', 'SELECT'), (:'ledger_checker', 'table vynvori_ledger.ledger_commands', '', 'SELECT'),
  (:'ledger_checker', 'table vynvori_ledger.ledger_entries', '', 'SELECT'), (:'ledger_checker', 'table vynvori_ledger.credit_reservations', '', 'SELECT'),
  (:'ledger_checker', 'table vynvori_ledger.ledger_quotes', '', 'SELECT'), (:'ledger_checker', 'table vynvori_ledger.ledger_quote_allocations', '', 'SELECT'),
  (:'ledger_checker', 'table vynvori_ledger.ledger_authorizations', '', 'SELECT'), (:'ledger_checker', 'table vynvori_ledger.ledger_packages', '', 'SELECT'),
  (:'ledger_checker', 'table vynvori_ledger.ledger_grant_sources', '', 'SELECT'), (:'ledger_checker', 'table vynvori_ledger.promo_claims', '', 'SELECT'),
  (:'ledger_checker', 'table vynvori_ledger.promo_claim_events', '', 'SELECT'), (:'ledger_checker', 'table vynvori_ledger.ledger_hold_resolutions', '', 'SELECT'),
  (:'ledger_reconciliation', 'schema vynvori_ledger', '', 'USAGE'),
  (:'ledger_reconciliation', 'table vynvori_ledger.vendor_cost_evidence', '', 'SELECT'), (:'ledger_reconciliation', 'table vynvori_ledger.vendor_cost_evidence', '', 'INSERT'),
  ('PUBLIC', 'function vynvori_ledger.promo_claim_edge_allowed', '', 'EXECUTE'),
  ('PUBLIC', 'function vynvori_ledger.ledger_package_edge_allowed', '', 'EXECUTE'),
  ('PUBLIC', 'function vynvori_ledger.refinement_slot_edge_allowed', '', 'EXECUTE')
),
ledger_logins(oid, rolname, ledger_role) AS (
  -- every non-superuser role, other than the ten and the executor, that can act as the runtime, system, checker or reconciliation role,
  -- directly or through any chain, with INHERIT or SET
  SELECT m.oid, m.rolname::text, g.r FROM pg_roles m, (VALUES (:'ledger_runtime'), (:'ledger_system'), (:'ledger_checker'), (:'ledger_reconciliation')) g(r)
  WHERE m.rolname NOT IN (SELECT r FROM ledger_roles) AND m.rolname <> current_user AND NOT m.rolsuper
    AND (pg_has_role(m.oid, g.r, 'USAGE') OR pg_has_role(m.oid, g.r, 'SET'))
),
actual(grantee, object, col, privilege) AS (
  SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee)::text END, 'schema ' || n.nspname, '', a.privilege_type || CASE WHEN a.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END
    FROM pg_namespace n, aclexplode(n.nspacl) a WHERE n.nspname IN ('vynvori_ledger', 'vynvori_ledger_migrations') AND a.grantee <> n.nspowner
  UNION ALL SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee)::text END, 'table ' || n.nspname || '.' || c.relname, '', a.privilege_type || CASE WHEN a.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace, aclexplode(c.relacl) a WHERE n.nspname IN ('vynvori_ledger', 'vynvori_ledger_migrations') AND a.grantee <> c.relowner
  UNION ALL SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee)::text END, 'table ' || n.nspname || '.' || c.relname, t.attname::text, a.privilege_type || CASE WHEN a.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END
    FROM pg_attribute t JOIN pg_class c ON c.oid = t.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace, aclexplode(t.attacl) a
    WHERE n.nspname IN ('vynvori_ledger', 'vynvori_ledger_migrations') AND a.grantee <> c.relowner
  UNION ALL SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee)::text END, 'function vynvori_ledger.' || p.proname, '', a.privilege_type || CASE WHEN a.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END
    FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a WHERE p.pronamespace = 'vynvori_ledger'::regnamespace AND a.grantee <> p.proowner
  UNION ALL SELECT pg_get_userbyid(a.grantee)::text, 'schema vynvori_identity', '', a.privilege_type || CASE WHEN a.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END
    FROM pg_namespace n, aclexplode(n.nspacl) a WHERE n.nspname = 'vynvori_identity' AND (pg_get_userbyid(a.grantee) IN (SELECT r FROM ledger_roles) OR a.grantee IN (SELECT oid FROM ledger_logins))
  UNION ALL SELECT pg_get_userbyid(a.grantee)::text, 'table vynvori_identity.' || c.relname, '', a.privilege_type || CASE WHEN a.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END
    FROM pg_class c, aclexplode(c.relacl) a WHERE c.relnamespace = 'vynvori_identity'::regnamespace AND (pg_get_userbyid(a.grantee) IN (SELECT r FROM ledger_roles) OR a.grantee IN (SELECT oid FROM ledger_logins))
  UNION ALL SELECT pg_get_userbyid(a.grantee)::text, 'table vynvori_identity.' || c.relname, t.attname::text, a.privilege_type || CASE WHEN a.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END
    FROM pg_attribute t JOIN pg_class c ON c.oid = t.attrelid, aclexplode(t.attacl) a WHERE c.relnamespace = 'vynvori_identity'::regnamespace AND (pg_get_userbyid(a.grantee) IN (SELECT r FROM ledger_roles) OR a.grantee IN (SELECT oid FROM ledger_logins))
)
SELECT check_name, detail FROM (
  SELECT 'unexpected privilege' AS check_name, x.grantee || ' ' || x.privilege || ' on ' || x.object || CASE WHEN x.col <> '' THEN ' (' || x.col || ')' ELSE '' END AS detail
    FROM (SELECT * FROM actual EXCEPT SELECT * FROM expected) x
  UNION ALL SELECT 'missing privilege', y.grantee || ' ' || y.privilege || ' on ' || y.object || CASE WHEN y.col <> '' THEN ' (' || y.col || ')' ELSE '' END
    FROM (SELECT * FROM expected EXCEPT SELECT * FROM actual) y
  UNION ALL SELECT 'PUBLIC still holds TEMPORARY on the database', current_database()
    FROM pg_database d, aclexplode(coalesce(d.datacl, acldefault('d', d.datdba))) a WHERE d.datname = current_database() AND a.grantee = 0 AND a.privilege_type = 'TEMPORARY'
  UNION ALL SELECT 'a ledger role holds a database privilege of its own', pg_get_userbyid(a.grantee) || ' ' || a.privilege_type
    FROM pg_database d, aclexplode(coalesce(d.datacl, acldefault('d', d.datdba))) a WHERE d.datname = current_database() AND pg_get_userbyid(a.grantee) IN (SELECT r FROM ledger_roles)
  UNION ALL SELECT 'a ledger role has a dangerous attribute', r.rolname
    FROM pg_roles r WHERE r.rolname IN (SELECT r FROM ledger_roles) AND (r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication OR r.rolbypassrls OR r.rolcanlogin)
  UNION ALL SELECT 'a ledger role is missing', l.r FROM ledger_roles l WHERE NOT EXISTS (SELECT 1 FROM pg_roles r WHERE r.rolname = l.r)
  UNION ALL SELECT 'a ledger role is a member of another role', m.rolname || ' in ' || g.rolname
    FROM pg_auth_members a JOIN pg_roles m ON m.oid = a.member JOIN pg_roles g ON g.oid = a.roleid WHERE m.rolname IN (SELECT r FROM ledger_roles)
  UNION ALL SELECT 'a ledger role has a role or database setting', pg_get_userbyid(s.setrole) || ': ' || array_to_string(s.setconfig, ', ')
    FROM pg_db_role_setting s WHERE pg_get_userbyid(s.setrole) IN (SELECT r FROM ledger_roles)
  UNION ALL SELECT 'a definer role has a member', g.rolname || ' has member ' || m.rolname
    FROM pg_auth_members a JOIN pg_roles m ON m.oid = a.member JOIN pg_roles g ON g.oid = a.roleid
    WHERE g.rolname IN (SELECT r FROM definer_roles) AND (a.inherit_option OR a.set_option OR m.rolname <> current_user)
  UNION ALL SELECT 'a role other than the definer can act as it', r.rolname || ' -> ' || d.r
    FROM pg_roles r, definer_roles d WHERE NOT r.rolsuper AND r.rolname <> d.r AND (pg_has_role(r.oid, d.r, 'USAGE') OR pg_has_role(r.oid, d.r, 'SET'))
  UNION ALL SELECT 'a definer function has the wrong owner', d.fn || ' owned by ' || coalesce(pg_get_userbyid(p.proowner)::text, 'missing')
    FROM definer_roles d LEFT JOIN pg_proc p ON p.pronamespace = 'vynvori_ledger'::regnamespace AND p.proname = d.fn AND p.prosecdef WHERE p.oid IS NULL OR pg_get_userbyid(p.proowner) <> d.r
  UNION ALL SELECT 'a command helper function has the wrong owner or is SECURITY DEFINER', h.fn || ' owned by ' || coalesce(pg_get_userbyid(p.proowner)::text, 'missing')
    FROM helper_fns h LEFT JOIN pg_proc p ON p.pronamespace = 'vynvori_ledger'::regnamespace AND p.proname = h.fn WHERE p.oid IS NULL OR pg_get_userbyid(p.proowner) <> h.r OR p.prosecdef
  UNION ALL SELECT 'a ledger function other than the fifteen definers and two helpers is not owned by the executor', p.proname
    FROM pg_proc p WHERE p.pronamespace = 'vynvori_ledger'::regnamespace AND p.proname NOT IN (SELECT fn FROM definer_roles) AND p.proname NOT IN (SELECT fn FROM helper_fns) AND pg_get_userbyid(p.proowner) <> current_user
  UNION ALL SELECT 'a SECURITY DEFINER function is not one of the fifteen', p.proname
    FROM pg_proc p WHERE p.pronamespace = 'vynvori_ledger'::regnamespace AND p.prosecdef AND p.proname NOT IN (SELECT fn FROM definer_roles)
  UNION ALL SELECT 'a ledger relation is not owned by the executor', c.relname
    FROM pg_class c WHERE c.relnamespace IN ('vynvori_ledger'::regnamespace, 'vynvori_ledger_migrations'::regnamespace) AND pg_get_userbyid(c.relowner) <> current_user
  UNION ALL SELECT 'a definer role holds CREATE on the ledger schema', d.r FROM definer_roles d WHERE has_schema_privilege(d.r, 'vynvori_ledger', 'CREATE')
  UNION ALL SELECT 'a login holding a ledger role is too powerful', l.rolname || ' in ' || l.ledger_role
    FROM ledger_logins l JOIN pg_roles m ON m.oid = l.oid
    WHERE m.rolcreaterole OR m.rolcreatedb OR m.rolreplication OR m.rolbypassrls
       OR EXISTS (SELECT 1 FROM pg_roles x WHERE x.oid <> l.oid AND x.rolname <> l.ledger_role AND (pg_has_role(l.oid, x.oid, 'USAGE') OR pg_has_role(l.oid, x.oid, 'SET')))
  UNION ALL SELECT 'a login holds two ledger roles', l.rolname FROM ledger_logins l GROUP BY l.rolname HAVING count(*) > 1
  UNION ALL SELECT 'a superuser is a member of a ledger role', m.rolname || ' in ' || g.rolname
    FROM pg_auth_members a JOIN pg_roles m ON m.oid = a.member JOIN pg_roles g ON g.oid = a.roleid WHERE g.rolname IN (SELECT r FROM ledger_roles) AND m.rolsuper
  UNION ALL SELECT 'a role other than the executor holds ADMIN on a ledger role', m.rolname || ' on ' || g.rolname
    FROM pg_auth_members a JOIN pg_roles m ON m.oid = a.member JOIN pg_roles g ON g.oid = a.roleid WHERE g.rolname IN (SELECT r FROM ledger_roles) AND a.admin_option AND m.rolname <> current_user
  UNION ALL SELECT 'the executor can act as a ledger role', l.r FROM ledger_roles l WHERE pg_has_role(current_user, l.r, 'USAGE') OR pg_has_role(current_user, l.r, 'SET')
  UNION ALL SELECT 'a ledger role or its login can create temporary tables', r.rolname
    FROM pg_roles r WHERE (r.rolname IN (SELECT r FROM ledger_roles) OR r.oid IN (SELECT oid FROM ledger_logins))
      AND NOT r.rolsuper AND has_database_privilege(r.oid, current_database(), 'TEMPORARY')
  UNION ALL SELECT 'a parameter privilege could bypass the ledger guards', p.parname || ': ' || CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee)::text END || ' ' || a.privilege_type
    FROM pg_parameter_acl p, aclexplode(p.paracl) a
    WHERE p.parname IN ('session_replication_role', 'row_security') OR pg_get_userbyid(a.grantee) IN (SELECT r FROM ledger_roles) OR a.grantee IN (SELECT oid FROM ledger_logins)
  UNION ALL SELECT 'a login or database setting touches the ledger', CASE WHEN s.setrole = 0 THEN 'every role' ELSE pg_get_userbyid(s.setrole)::text END || ': ' || array_to_string(s.setconfig, ', ')
    FROM pg_db_role_setting s
    WHERE s.setrole IN (SELECT oid FROM ledger_logins)
       OR (s.setrole = 0 AND s.setdatabase IN (0, (SELECT oid FROM pg_database WHERE datname = current_database())) AND array_to_string(s.setconfig, ',') ~ '(session_replication_role|row_security)=')
  UNION ALL SELECT 'a ledger trigger is not ENABLE ALWAYS (migration 0013)', c.relname || '.' || g.tgname || ' = ' || g.tgenabled::text
    FROM pg_trigger g JOIN pg_class c ON c.oid = g.tgrelid WHERE c.relnamespace = 'vynvori_ledger'::regnamespace AND NOT g.tgisinternal AND g.tgenabled <> 'A'
  UNION ALL SELECT 'a rule, policy or row security exists on a ledger table', c.relname || coalesce(': rule ' || r.rulename, '') || coalesce(': policy ' || po.polname, '')
    FROM pg_class c LEFT JOIN pg_rewrite r ON r.ev_class = c.oid LEFT JOIN pg_policy po ON po.polrelid = c.oid
    WHERE c.relnamespace = 'vynvori_ledger'::regnamespace AND c.relkind = 'r' AND (r.oid IS NOT NULL OR po.oid IS NOT NULL OR c.relrowsecurity)
  UNION ALL SELECT 'HARD GATE: a grant source is registered', count(*)::text FROM vynvori_ledger.ledger_grant_sources HAVING count(*) > 0
) violations ORDER BY 1, 2;
```

Run it again after step 7 and after any later change to roles.

### Step 7: attach logins (outside the repository)

Create each login in the provider's console or with `CREATE ROLE ... LOGIN PASSWORD ...` typed directly into psql, with a password
from your secret manager. Never put a password in a file, a variable on a shared machine, or this repository. Then, with the extra
variables `ledger_runtime_login`, `ledger_system_login`, `ledger_checker_login` and `ledger_reconciliation_login`:

<!-- s9-sql:attach_logins -->
```sql
GRANT :"ledger_runtime" TO :"ledger_runtime_login";
GRANT :"ledger_system" TO :"ledger_system_login";
GRANT :"ledger_checker" TO :"ledger_checker_login";
GRANT :"ledger_reconciliation" TO :"ledger_reconciliation_login";
```

Each login holds exactly one ledger role (the end-state check reports a login with two), is not the executor, is not a superuser, and
holds no `CREATEROLE`, `CREATEDB`, `REPLICATION`, `BYPASSRLS`, `pg_write_all_data` or `pg_read_all_data`. The system login and the runtime login
must be different logins (a service that holds both can authorize and settle: the split is the point). Never grant a definer role
to anyone. Then run step 6 again, and run `checkWalletInvariants` as the checker login: the only acceptable report on a W1 database
is `ok: true`.

## 5. Undo, and the migration rollback after the re-own

**Undo the proposal** (returns the database to its post-migration state; tested). Re-owning back needs `INHERIT` membership, not
`SET`: `ALTER FUNCTION` requires the executor to have the privileges of the current owner (PostgreSQL treats only inherited
membership as ownership), whereas the forward step needed `SET`. Both are transient and inside one transaction.

<!-- s9-sql:reown_back -->
```sql
BEGIN;
GRANT :"ledger_wallet_definer", :"ledger_reservation_definer", :"ledger_package_definer", :"ledger_slot_definer", :"ledger_customer_definer", :"ledger_system_definer" TO CURRENT_USER WITH INHERIT TRUE, SET FALSE;
ALTER FUNCTION vynvori_ledger.ledger_entries_apply_to_wallet() OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_ledger.ledger_entries_apply_to_reservation() OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_ledger.ledger_package_events_apply() OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_ledger.refinement_slot_events_apply() OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_ledger.ledger_command_begin(uuid, text, text, text) OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_ledger.ledger_command_record(uuid, uuid, text, text, text, text, text) OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_ledger.ledger_command_authorize(uuid, text, text, boolean, text, uuid, timestamptz, text) OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_ledger.ledger_command_dispatch(uuid, text, uuid, text) OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_ledger.ledger_command_release(uuid, text, uuid, text, text, text) OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_ledger.ledger_command_settle(uuid, text, uuid, text, text, text, boolean, boolean) OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_ledger.ledger_command_hold(uuid, text, uuid, text, text, text, text) OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_ledger.ledger_command_record_close_request(uuid, text, uuid, text, text, text) OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_ledger.ledger_command_record_delivery(uuid, text, uuid, text, text, text) OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_ledger.ledger_command_promo_claim(uuid, text, text) OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_ledger.ledger_command_promo_outcome(uuid, text, uuid, text, text, text, text, boolean, boolean) OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_ledger.ledger_command_resolve_hold(uuid, text, uuid, text, uuid, text, text, text, boolean, boolean) OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_ledger.ledger_command_record_promo_decision(uuid, text, uuid, text, uuid, text, text, text, boolean, boolean) OWNER TO CURRENT_USER;
REVOKE :"ledger_wallet_definer", :"ledger_reservation_definer", :"ledger_package_definer", :"ledger_slot_definer", :"ledger_customer_definer", :"ledger_system_definer" FROM CURRENT_USER;
COMMIT;
```

<!-- s9-sql:drop_roles -->
```sql
BEGIN;
REVOKE ALL ON ALL TABLES IN SCHEMA vynvori_ledger FROM :"ledger_runtime", :"ledger_system", :"ledger_wallet_definer", :"ledger_reservation_definer", :"ledger_package_definer", :"ledger_slot_definer", :"ledger_customer_definer", :"ledger_system_definer", :"ledger_checker", :"ledger_reconciliation";
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA vynvori_ledger FROM :"ledger_runtime", :"ledger_system", :"ledger_customer_definer";
REVOKE ALL ON SCHEMA vynvori_ledger FROM :"ledger_runtime", :"ledger_system", :"ledger_wallet_definer", :"ledger_reservation_definer", :"ledger_package_definer", :"ledger_slot_definer", :"ledger_customer_definer", :"ledger_system_definer", :"ledger_checker", :"ledger_reconciliation";
REVOKE ALL ON vynvori_identity.profiles FROM :"ledger_customer_definer";
REVOKE ALL ON SCHEMA vynvori_identity FROM :"ledger_customer_definer";
DROP ROLE :"ledger_runtime", :"ledger_system", :"ledger_wallet_definer", :"ledger_reservation_definer", :"ledger_package_definer", :"ledger_slot_definer", :"ledger_customer_definer", :"ledger_system_definer", :"ledger_checker", :"ledger_reconciliation";
GRANT TEMPORARY ON DATABASE :"ledger_database" TO PUBLIC;
COMMIT;
```

Revoke each login's membership first (`REVOKE <ledger role> FROM <login>`). `DROP ROLE` would not refuse: it silently removes the
memberships, so a login would lose its role without an error; revoking first makes that an explicit, reviewed step. `DROP ROLE` refuses
only while the role still owns an object or holds a privilege, which the `REVOKE ALL` lines remove. `REVOKE` at table level also removes
the column privileges. The last line restores `TEMPORARY` to `PUBLIC`, which is the pre-proposal state only if `PUBLIC` held it before
step 2 (PostgreSQL's default). If it did not, or if anything in the database now relies on its absence, delete that line.

**Migration rollback after the re-own** (corrected by test). The `rollback/000N_*.down.sql` scripts run as the executor. What they
need differs by statement:

- `DROP FUNCTION` needs ownership of the function **or of its schema**. The executor owns `vynvori_ledger`, so `0007.down`, `0005.down`
  and `0002.down` succeed even while their definer functions are re-owned. `0007.down` then drops `ledger_package_events_apply()` and
  `refinement_slot_events_apply()` with everything else of 0007; the package and slot definer roles are left owning nothing.
- `CREATE OR REPLACE FUNCTION` needs the function owner. `0006.down` restores the S5 body of `ledger_entries_apply_to_reservation()`,
  so while that function is re-owned it fails with `must be owner of function ...` and, because each script is one `DO` block, changes
  nothing (fails closed). **`0012` (SA6) is the same in both directions:** its up restates that function (and 0012's rollback restores
  the 0006 body), so both need `reown_back` first; step 1 pins the journal to 0012, so on a database that already ran steps 3 to 5 the
  order is `reown_back`, `0012.down` or `0012` up as the executor, then steps 3 to 6 again (tested).
- Re-applying a migration after a down (for example `0007` up again) creates its tables with no grants and its definer functions owned
  by the executor, i.e. back on the old "definer = table owner" model. Step 6 reports both. Re-running steps 3, 4 and 5 restores the
  exact end state: `GRANT` of a privilege already held is a no-op, and `ALTER FUNCTION ... OWNER TO` the role that already owns it is a
  no-op.

The documented order is therefore: run `reown_back` above, then the down scripts in reverse order (0008 to 0001); to remove the roles
as well, run `drop_roles` **before** the downs (it needs the schema to exist). After any up, run step 6 and, if it reports rows, steps 3
to 5 again (partial) or the whole proposal from step 1 (after `drop_roles`). Tested as up → re-own → `0008.down` and `0007.down` (succeed) →
`0006.down` (refused, nothing changed) → `0007` and `0008` up → steps 3 to 6 → `reown_back` → `drop_roles` → down 0008 to 0001 → up → the whole
proposal again → undo. The same applies to any later migration that replaces a definer function: it must re-own back first and
re-own afterwards (ADR-0021 S6 caveat), and must update this proposal in the same PR. A migration that only drops one does not need
the re-own back; step 6 then reports the missing function.

## 6. Break-glass (corrected note)

There is no code bypass and none is added. After step 5:

- A **superuser that is not the function owner** is blocked by the guards: it cannot `UPDATE` a wallet bucket, a reservation state,
  a package state or a slot state, directly or from a trigger (tested). A superuser can still bypass every trigger at once with
  `SET session_replication_role = replica`, which leaves no catalog trace. That is a superuser power, not a ledger path: keep superuser
  credentials out of every application and operator login, and run the S8 check afterwards. Step 6 reports a `SET ON PARAMETER`
  grant of `session_replication_role` or `row_security` to anyone, and a database-wide setting of either.
- **Re-owning a function back does not by itself permit a correcting `UPDATE`.** Each guard also requires `pg_trigger_depth() > 1`,
  so even the function owner cannot update the row directly.
- The audited options are (a) **restore from backup**, or (b) the **table owner** (the executor) or a superuser runs
  `ALTER TABLE vynvori_ledger.<table> DISABLE TRIGGER <guard>` in a reviewed, time-boxed step, makes the correction, re-enables the
  trigger, and then runs the S8 invariant check as the checker. Never a silent `UPDATE`.
- Because the executor can do (b) at will, it must stay distinct from every login that holds a ledger role, and its credentials are
  handled like a superuser's.

## 7. Hard gates (not closed by this proposal)

1. **Grant sources.** "No real grant source may be registered by any means (migration, seed, runtime, operator script) before grant
   writes sit behind a definer command function bound to verified external evidence. Gate for M4 and W3; precondition in the S9 grants
   proposal." Since S10 the runtime role has no `INSERT` on `ledger_entries`, but it still holds `INSERT` on `ledger_commands` (for the
   quote and S7 kinds; S13 moved the promo kinds behind definer commands), and no definer command exists yet for grants; the rest moves later. So the gate stays open: a
   registered source must still not exist. It has no privilege on `ledger_grant_sources` (not even `SELECT`), and steps 1 and 6
   refuse a database where any source is registered.
2. **Definer-only command path for settle, hold, authorize, dispatch and release** (founder, 2026-11-28, HARD GATE before any
   non-synthetic rollout). **Met by S10 (migration 0008), with limits.** The runtime role has no `INSERT` on `ledger_entries`,
   `ledger_authorizations`, `ledger_packages` or `credit_reservations` and no `UPDATE (workflow_ref)`; it can execute only
   `ledger_command_authorize`. The `ledger_system` role can execute only dispatch, release, settle and hold. Two database triggers
   (`ledger_commands_definer_kinds_guard`, `credit_reservations_workflow_ref_guard`) refuse a raw write of those five command kinds
   or a `workflow_ref` change from any role that does not own the matching command function. Limits that remain, recorded in the
   ADR-0021 S10 addendum: eligibility, price policy, the injected clock and Plane B evidence are still asserted by the caller of
   the function until M6b and M8a; the runtime role still writes the quote and S7 command kinds with `INSERT` on `ledger_commands`
   (S12 and S13 moved promo). S11 adds the customer/system split of the definer owners, so the database tells the two paths apart.
3. **Append-only close and delivery evidence record** (founder, 2026-11-28, HARD GATE before non-synthetic rollout): explicit close and
   delivery counts need an append-only evidence record (actor issuer + subject, time, source event id), with delivery counts from
   system delivery events, never caller-asserted. **Built by S11 (migration 0009), with limits; not yet met for non-synthetic rollout.** The evidence is a row of the insert-only
   `ledger_evidence_records` (actor kind, verified issuer and subject for a customer or a named component for the system, source event id,
   database time). Only `ledger_command_record_close_request` (customer path) and `ledger_command_record_delivery` (system path) can
   write it, and the database refuses a raw insert, update, delete or truncate by any role. A delivery count on a package event must equal
   the number of recorded delivery events, and an explicit close request must cite a recorded close request of the same user and package
   (`ledger_package_events_evidence_bind`), so the runtime role's `INSERT` on `ledger_package_events` can no longer carry a forged count or
   a forged request. Limits that remain, recorded in the ADR-0021 S11 addendum: the ledger records who and when, not whether the delivery
   or the customer's click was real (the delivery side and the application session own that, M6b/M8a); the customer path asserts which
   verified identity is acting; and the runtime role that holds `EXECUTE` on the close-request command can record one for any user whose
   verified issuer and subject it supplies, so the gate stays open until the caller is bound to a verified session.
4. **Dedicated definer owner roles** (ADR-0021 S2): met by step 5 once applied, and checked by step 6.

## 8. Honest limits

1. **These grants bound the shape of every write, not the business decision behind it.** The runtime role can still do, through raw
   SQL, everything ADR-0021 S5 limit 1 and S7 limit 1 list (authorize against a user's own quote without consent, set a dispatch
   marker, release, settle or hold with caller-asserted evidence, record a delivery or close event). It cannot move a wallet bucket,
   reservation state, package state or slot state outside the definer path, mint credits while no source exists, delete or rewrite
   history, or disable a trigger. The authorize, dispatch, release, settle and hold writes now go through the command functions (S10),
   but the functions take eligibility, price policy, the clock and evidence from their caller; closing that is M6b, M8a and hard gate 3.
2. **The executor keeps `ADMIN OPTION` on the ten roles** (PostgreSQL 16 gives it to the creating role, with `INHERIT FALSE` and
   `SET FALSE`). It is not usable membership, but the executor could grant itself a definer role again. That is the same trust as the
   table owner's `DISABLE TRIGGER` (§6), so the executor is the break-glass identity, not an application login. Step 6 allows exactly
   this one administrative row on each of the ten roles and nothing else: it reports any other `ADMIN` holder, any membership the
   executor can use (`INHERIT` or `SET`), and every login whose full membership closure (direct or chained, `INHERIT` or `SET`) reaches
   any role other than its one ledger role, including every predefined `pg_*` role. If the provider sets `createrole_self_grant`, the
   executor gets usable membership in the roles it creates; step 6 then reports "the executor can act as a ledger role". Stop there and
   ask; do not continue.
3. **`pg_has_role` and the end-state query see one database's grants.** Roles are cluster-wide; a grant of a ledger role in another
   database on the same cluster is invisible here. Run step 6 in the ledger database and keep the ledger roles out of other databases.
4. **Logins are outside this proposal.** Step 6 checks their attributes and memberships when they hold a ledger role. It cannot check how
   their passwords are stored or rotated, or `pg_hba`/network rules. Direct privileges of a login are checked on the ledger and identity
   schemas only.
5. **The proposal is tied to migrations 0001 to 0013.** Step 1 refuses any other journal, and the test fails if `plan.json` changes
   without this document. A migration that adds a table, a column the runtime writes, a trigger that reads another table, or a definer
   function must update this proposal and its test in the same PR (the S8 maintenance rule, extended).
6. **Database-wide `TEMPORARY` revoke** affects every role in the database (§4 step 2).
7. **Test fidelity.** The test runs the blocks as a non-superuser executor (`current_user`) reached from the superuser fixture login,
   the same technique as `ledger-privileges.test.ts`. `ALTER FUNCTION ... OWNER TO` and `GRANT` check `current_user`, so the
   procedure is faithfully exercised; `SET ROLE` checks the *session* user, so the "a login cannot `SET ROLE` to a definer" assertion
   is made with a real `LOGIN` role (random password generated in the test process, never stored, dropped at the end) connecting on
   its own. Only CI's `db-integration` job on PostgreSQL 17.6 counts as evidence; local PostgreSQL 16 runs are feedback only.
9. **S13 limits of the promo commands.** `p_user_id` of `ledger_command_promo_claim` is caller-chosen: a holder of `EXECUTE` (the runtime
   role) can claim for any user id, can lock that user's wallet row `FOR UPDATE` for the length of its own transaction, and can append
   persisted `PROMO_ALREADY_USED` rejections to that user's command history under fresh keys, so rate limits and body caps belong to the
   caller until the session is bound to the call (M6b/M8a). The `reconciled_*` evidence kinds are caller-asserted from the system path.
   The runtime and system roles hold table-level `SELECT` on `promo_claims`, which includes the claimant's issuer and subject (the
   library reads five other columns): a known over-grant, to be narrowed to column grants in a later step with the S9 test extended. See
   the ADR-0021 S13 addendum.
8. **Step 1 does not compare every catalog object.** It pins the journal by sha256 and checks owners, privileges and `SECURITY DEFINER`
   functions. Step 6 adds disabled triggers, rules, policies and row security. A changed trigger body, a dropped `CHECK` or an extra
   trigger is the S8 check's job: run `checkWalletInvariants` as the checker before step 2 and after step 6.

## 9. How this document is tested

`packages/db/tests/ledger-acceptance.test.ts`:

- a unit test (runs everywhere) parses the nine `s9-sql:*` blocks, refuses `$$` and unknown variables, and checks that step 1's
  journal list equals `plan.json` and that every definer function and table named here exists in the migrations;
- the `S9-B*` and `S9-G*` database subtests apply the blocks verbatim as the non-superuser executor on a fresh database, then: step 6 returns zero
  rows; the real library runs every runtime command kind as the runtime role and the six system commands as the system role, the checker report is clean as the checker role, and
  vendor-cost evidence is recorded as the reconciliation role; each privilege removed one at a time makes its path fail with `42501`;
  no role can act as a definer (catalog and a real `LOGIN` that tries `SET ROLE`, also with `pg_write_all_data`); the re-own was done
  without a superuser; a down that replaces a re-owned definer is refused and changes nothing, a down that only drops succeeds, step 6 reports what an up leaves ungranted, and the full down/up/proposal cycle works after `reown_back`; and `drop_roles` returns the
  database to its pre-proposal privileges.
