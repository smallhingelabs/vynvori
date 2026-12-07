# M8a support roles and grants: proposal (SA13)

> **PROPOSAL, NOT APPLIED.** Nothing in this document has been run against staging, production or any Neon database. No migration
> grants anything. A future apply needs, in this order: the founder's separate remote-database approval, a native backup (the M2
> procedure), a support journal that matches `packages/db/support-migrations/plan.json` (step 1 refuses anything else), and then the
> founder (or someone the founder names) running the blocks below by hand. No thread runs them. No role password is in this document or
> anywhere in the repository. Applying this changes who can touch support data; it does **not** open any route: the routes stay closed
> by the `support.routes` flag, which only the founder's own message can open (ADR-0028).
>
> "Tested" below means exercised by `packages/db/tests/support-acceptance.test.ts`. A local PostgreSQL run is feedback only; the
> evidence is CI's `db-integration` run, recorded in [M8a-Evidence.md](M8a-Evidence.md).

Plan step: [M8a-Plan.md](M8a-Plan.md) §7 SA13. Design record: [ADR-0027](ADR-0027-M8a-Paid-AI-Operational-Support.md) (privilege model B, D5, D13 and the
rollout notes of SA3 to SA10). Style and method follow [M7-Runtime-Grants-Proposal.md](M7-Runtime-Grants-Proposal.md). Founder checklist:
[M8a-Closure-Checklists.md](M8a-Closure-Checklists.md). The SQL here is **executed verbatim** by the acceptance test on a disposable PostgreSQL
database, as a non-superuser executor; see §9.

## 1. What this sets up

Six `NOLOGIN` privilege roles. None can log in, none is a superuser, none has `CREATEDB`, `CREATEROLE`, `REPLICATION` or `BYPASSRLS`.

| Role | Purpose | Holds |
| --- | --- | --- |
| `support_definer` | Owns every non-pure function of schema `vynvori_support` (64 of them, listed in step 5). Has **no members**: nobody can `SET ROLE` to it. | `SELECT, INSERT` on the append-only tables, `UPDATE` on `support_cases`, `SELECT, INSERT, UPDATE, DELETE` on `rate_limit_buckets`. |
| `support_runtime` | The web runtime's login joins this role (`apps/web/src/server/support-runtime.ts`). | `USAGE` on the schema and `EXECUTE` on 22 commands: `support_case_open_customer`, `support_case_add_evidence_customer`, `support_case_customer_get`, `support_case_customer_list`, `support_case_transition`, `support_case_assign`, `support_case_add_evidence_staff`, `support_case_staff_get`, `support_case_staff_list`, `support_notice_customer_list`, `support_notice_staff_log`, `support_remedy_authorize`, `support_remedy_dry_run`, `support_remedy_staff_get`, `support_remedy_customer_get`, `support_reconciliation_propose`, `support_reconciliation_approve`, `support_reconciliation_escalate`, `support_reconciliation_staff_read`, `support_reconciliation_customer_get`, `support_quarantine_decide`, `support_rate_consume`. **No table privilege at all.** |
| `support_worker` | The notice dispatcher (SA5), when it is scheduled. | `EXECUTE` on `support_notice_enqueue`, `support_notice_attempt_record`, `support_notice_pending`, `support_notice_find_stale`. |
| `support_pruner` | The rate-bucket prune job. **Unscheduled today: launch blocker (§7).** | `EXECUTE` on `support_rate_prune`. |
| `support_monitor` | The SA12 monitors and runbook queries. | `SELECT` on 12 tables and `EXECUTE` on `support_case_invariant_violations`, `support_case_deadlines`, `support_policy_in_force`, `support_notice_find_stale`. |
| `support_operator` | The founder-run bootstrap: staff grants, policy versions and remedy terms. **Attached to a login only while the founder runs them, then detached.** | `EXECUTE` on `staff_grant_issue`, `staff_grant_revoke`, `support_policy_version_create`, `support_policy_decide`, `support_remedy_terms_create`, `support_remedy_terms_decide` and nothing else. |

The **operator commands** (`staff_grant_issue`, `staff_grant_revoke`, `support_policy_version_create`, `support_policy_decide`, `support_remedy_terms_create`, `support_remedy_terms_decide`) belong to `support_operator`, which the founder (or the person the founder names) attaches to one login for the bootstrap and detaches afterwards (ADR-0027 D5); no application login ever holds it, and the end-state check proves that no other proposal role can run them.
`staff_authorize` and `support_case_open_system` have no proposal role: the first is called only inside the case commands, the second has no caller yet (the reconciliation and monitor wiring that opens system cases is SA10d / SA11).

## 2. Founder decisions this follows

- **Privilege model B** (ADR-0027 D5): commands are `SECURITY DEFINER` functions owned by one `NOLOGIN` role; the runtime holds `EXECUTE` and nothing on the tables. The table guards compare `current_user` with the owner of their own apply function, so a superuser-owned database is **refused** by its own guards until step 5 has run (the migrations are applied, and the tests prove this, with the owner still the migrating role).
- **No real value** is in this proposal: no limit, window, page size, message length, step-up age or legal text. Those are per-deployment configuration (M8A_* keys) the founder sets.
- **Held, not proposed here** (founder decision D13, ledger isolation). The plan's attested-caller, finance-reader and reconciliation-reader roles are all ledger-side and are held with these links: the cross-schema links for the hold-reconciliation commands (`vynvori_ledger.ledger_command_resolve_hold`, `ledger_command_record_promo_decision`) and for the quarantine decision (`vynvori_composition` read and record commands). They are exercised by their own step tests (`support-reconciliation.test.ts`, `support-quarantine.test.ts`) with the same definer, and need the ledger and composition rollouts first. Until they are granted, those commands answer `UNAVAILABLE` at the database, which the routes map to a closed error. The three read-only ledger roles for the SA10d routes (finder, cost, amounts) are the exception: they are proposed, with tested SQL blocks, in [M8a-Ledger-Read-Roles-Proposal.md](M8a-Ledger-Read-Roles-Proposal.md). See §7.

## 3. Who runs it, and what must be true first

**Executor.** The role that applied the support migrations and therefore owns schema `vynvori_support`, every table, function and the journal. On a managed database it is not a superuser, so the blocks work without one. It needs `CREATEROLE` (PostgreSQL 16 or later then gives it `ADMIN OPTION` on the roles it creates, with `INHERIT FALSE` and `SET FALSE`, which lets it grant and revoke the transient membership in step 5) and ownership of the database or `TEMPORARY ... WITH GRANT OPTION` on it (step 2). It must be a **separate role from every login** that gets a proposal role: the table owner can `DISABLE TRIGGER` and is the break-glass identity (§6).

**PostgreSQL 16 or later** (the blocks use `GRANT ... WITH INHERIT ..., SET ...`). CI runs 17.6.

**How to run.** With `psql` and `ON_ERROR_STOP`, setting every variable, for example:

```text
psql "<connection string of the executor, from your secret manager>" -v ON_ERROR_STOP=1 \
  -v support_database=<database name> \
  -v support_definer=vynvori_support_definer -v support_runtime=vynvori_support_runtime \
  -v support_worker=vynvori_support_worker -v support_pruner=vynvori_support_pruner -v support_monitor=vynvori_support_monitor \
  -v support_operator=vynvori_support_operator \
  -v support_runtime_login=<login> -v support_worker_login=<login> -v support_pruner_login=<login> -v support_monitor_login=<login> -v support_operator_login=<login>
```

then paste the blocks in order. The three check blocks (steps 1 and 6, and the logins check in step 7) must print **zero rows**; any row is a reason to stop. The blocks contain no dollar-quoted text, so psql substitutes every `:"name"` (identifier) and `:'name'` (literal); the test performs the same substitution and refuses a block with `$$`, an unset variable or an unknown block name. Steps 2 to 5 are each one transaction. Step 1 pins the journal by file **and** sha256.

## 4. Steps

### Step 1: preconditions (must return zero rows)

<!-- s13-sql:preconditions -->
```sql
SELECT problem FROM (
  SELECT 'journal row missing or with another digest: ' || e.file AS problem FROM (VALUES
  ('0001_support_schema.sql','0dcdd51094fd10e01e587a3cd68db311e9a723a68c8d91a3748bedc8c08edf8d'),
  ('0002_staff_grants.sql','9d968ea7baac1a98955c86d46dc9a6d63e35b73cbc87fc091baaf6e44e255333'),
  ('0003_cases.sql','e7dccdaac7fbfd440d34e89f65163fe2fc5df025fef138f4b6d6617f97124a88'),
  ('0004_policy_versions.sql','00b9e7a9490d172c0424b44b5e8902bdabc5c735dd34ac8f09d7aacd2519250e'),
  ('0005_notifications.sql','4f15dd9871b3519b1320e57f7b3ed17d0f0d0687efe5b384b70947e0fcaa5565'),
  ('0006_reconciliation.sql','d4a06bf9de59aa732f75e2b346efa5530191a74ed5afb318b4fa420896072f12'),
  ('0007_remedies.sql','3f260a40ace63e4c470ef30a31fa5c62da03f6557cef8a691430566e4a7c3a45'),
  ('0008_quarantine_releases.sql','5f724526aa90752cb3dc2af1c231f10c8ec2558c40b6b878617ae0dbba4dd7fc'),
  ('0009_remedies_hardening.sql','ad1e1b8dcfb56613df6e60122610c14f16f75dcb8381a0b4089d088a035fa2f9'),
  ('0010_rate_limits.sql','192a36afe92b6333eb3d9da23d26378719b2aa7efcc16420e9d45fb26cd6d1cb')) AS e(file, sha256)
    WHERE NOT EXISTS (SELECT 1 FROM vynvori_support_migrations.applied a WHERE a.file = e.file AND a.sha256 = e.sha256)
  UNION ALL SELECT 'journal row not in this proposal: ' || a.file FROM vynvori_support_migrations.applied a WHERE a.file NOT IN ('0001_support_schema.sql', '0002_staff_grants.sql', '0003_cases.sql', '0004_policy_versions.sql', '0005_notifications.sql', '0006_reconciliation.sql', '0007_remedies.sql', '0008_quarantine_releases.sql', '0009_remedies_hardening.sql', '0010_rate_limits.sql')
  UNION ALL SELECT 'role exists already: ' || rolname FROM pg_roles WHERE rolname IN (:'support_definer', :'support_runtime', :'support_worker', :'support_pruner', :'support_monitor', :'support_operator')
  UNION ALL SELECT 'executor is a superuser' FROM pg_roles WHERE rolname = current_user AND rolsuper
  UNION ALL SELECT 'executor lacks CREATEROLE' FROM pg_roles WHERE rolname = current_user AND NOT rolcreaterole
  UNION ALL SELECT 'support function not owned by the executor: ' || p.oid::regprocedure::text FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'vynvori_support' AND pg_get_userbyid(p.proowner) <> current_user
  UNION ALL SELECT 'support table not owned by the executor: ' || c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'vynvori_support' AND c.relkind = 'r' AND pg_get_userbyid(c.relowner) <> current_user
  UNION ALL SELECT 'support schema not owned by the executor' FROM pg_namespace WHERE nspname = 'vynvori_support' AND pg_get_userbyid(nspowner) <> current_user
  UNION ALL SELECT 'a role other than the owner already holds a privilege on support table ' || c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace CROSS JOIN LATERAL aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a WHERE n.nspname = 'vynvori_support' AND c.relkind = 'r' AND a.grantee <> c.relowner
) problems ORDER BY problem;
```

### Step 2: roles and the database-wide TEMP revoke

<!-- s13-sql:roles -->
```sql
BEGIN;
CREATE ROLE :"support_definer" NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
CREATE ROLE :"support_runtime" NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
CREATE ROLE :"support_worker" NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
CREATE ROLE :"support_pruner" NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
CREATE ROLE :"support_monitor" NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
CREATE ROLE :"support_operator" NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
REVOKE TEMPORARY ON DATABASE :"support_database" FROM PUBLIC;
COMMIT;
```

`REVOKE TEMPORARY` is database-wide: revoking it from a role alone does nothing while `PUBLIC` holds it. It closes the first step of every `TEMP`-table trigger exploit. It is the same statement as the ledger proposal's step 2, so running both is harmless. If another component in the same database needs temporary tables, grant `TEMPORARY` to that component's own role, never back to `PUBLIC` and never to a proposal role or a login that holds one.

### Step 3: schema, table and command privileges

<!-- s13-sql:privileges -->
```sql
BEGIN;
GRANT USAGE ON SCHEMA vynvori_support TO :"support_definer", :"support_runtime", :"support_worker", :"support_pruner", :"support_monitor", :"support_operator";
GRANT SELECT, INSERT ON vynvori_support.case_assignments,
  vynvori_support.case_events,
  vynvori_support.case_evidence,
  vynvori_support.case_intake_keys,
  vynvori_support.notification_attempts,
  vynvori_support.policy_approvals,
  vynvori_support.quarantine_decisions,
  vynvori_support.reconciliation_decisions,
  vynvori_support.reconciliation_escalations,
  vynvori_support.reconciliation_proposals,
  vynvori_support.remedy_decisions,
  vynvori_support.remedy_dry_runs,
  vynvori_support.remedy_execution_states,
  vynvori_support.remedy_terms_approvals,
  vynvori_support.remedy_terms_versions,
  vynvori_support.staff_audit,
  vynvori_support.staff_grant_events,
  vynvori_support.staff_grants,
  vynvori_support.support_outbox,
  vynvori_support.support_policy_versions
  TO :"support_definer";
GRANT SELECT, INSERT, UPDATE ON vynvori_support.support_cases TO :"support_definer";
GRANT SELECT, INSERT, UPDATE, DELETE ON vynvori_support.rate_limit_buckets TO :"support_definer";
GRANT SELECT ON vynvori_support.support_cases,
  vynvori_support.case_events,
  vynvori_support.case_assignments,
  vynvori_support.staff_audit,
  vynvori_support.reconciliation_decisions,
  vynvori_support.reconciliation_escalations,
  vynvori_support.remedy_decisions,
  vynvori_support.remedy_execution_states,
  vynvori_support.support_policy_versions,
  vynvori_support.policy_approvals,
  vynvori_support.support_outbox,
  vynvori_support.notification_attempts
  TO :"support_monitor";
GRANT EXECUTE ON FUNCTION vynvori_support.support_case_open_customer(uuid,text,text,text,text,text,text) TO :"support_runtime";
GRANT EXECUTE ON FUNCTION vynvori_support.support_case_add_evidence_customer(uuid,uuid,text,text,text,text,text,integer,integer) TO :"support_runtime";
GRANT EXECUTE ON FUNCTION vynvori_support.support_case_customer_get(uuid,uuid) TO :"support_runtime";
GRANT EXECUTE ON FUNCTION vynvori_support.support_case_customer_list(uuid,text,uuid,integer) TO :"support_runtime";
GRANT EXECUTE ON FUNCTION vynvori_support.support_case_transition(uuid,uuid,text,text,integer,text,text,text) TO :"support_runtime";
GRANT EXECUTE ON FUNCTION vynvori_support.support_case_assign(uuid,uuid,text,uuid,integer,text,text) TO :"support_runtime";
GRANT EXECUTE ON FUNCTION vynvori_support.support_case_add_evidence_staff(uuid,uuid,text,text,text,text,text,text,integer,text) TO :"support_runtime";
GRANT EXECUTE ON FUNCTION vynvori_support.support_case_staff_get(uuid,uuid,text,boolean,text) TO :"support_runtime";
GRANT EXECUTE ON FUNCTION vynvori_support.support_case_staff_list(uuid,text,text,uuid,text,uuid,integer,text) TO :"support_runtime";
GRANT EXECUTE ON FUNCTION vynvori_support.support_notice_customer_list(uuid,uuid,text,uuid,integer) TO :"support_runtime";
GRANT EXECUTE ON FUNCTION vynvori_support.support_notice_staff_log(uuid,uuid,text,text) TO :"support_runtime";
GRANT EXECUTE ON FUNCTION vynvori_support.support_remedy_authorize(uuid,uuid,text,uuid,text,text,text,integer,text,text,text,text,integer,text,bigint,text,text,text,timestamptz,integer,text) TO :"support_runtime";
GRANT EXECUTE ON FUNCTION vynvori_support.support_remedy_dry_run(uuid,uuid,text,uuid,text,timestamptz,integer,text) TO :"support_runtime";
GRANT EXECUTE ON FUNCTION vynvori_support.support_remedy_staff_get(uuid,uuid,text,text) TO :"support_runtime";
GRANT EXECUTE ON FUNCTION vynvori_support.support_remedy_customer_get(uuid,uuid) TO :"support_runtime";
GRANT EXECUTE ON FUNCTION vynvori_support.support_reconciliation_propose(uuid,uuid,text,text,uuid,text,text,text,integer,text,timestamptz,integer,text) TO :"support_runtime";
GRANT EXECUTE ON FUNCTION vynvori_support.support_reconciliation_approve(uuid,uuid,text,uuid,text,text,text,integer,text,timestamptz,integer,text) TO :"support_runtime";
GRANT EXECUTE ON FUNCTION vynvori_support.support_reconciliation_escalate(uuid,uuid,text,text,integer,text,text) TO :"support_runtime";
GRANT EXECUTE ON FUNCTION vynvori_support.support_reconciliation_staff_read(uuid,uuid,text,text,text) TO :"support_runtime";
GRANT EXECUTE ON FUNCTION vynvori_support.support_reconciliation_customer_get(uuid,uuid) TO :"support_runtime";
GRANT EXECUTE ON FUNCTION vynvori_support.support_quarantine_decide(uuid,uuid,text,text,text,integer,text,timestamptz,integer,text) TO :"support_runtime";
GRANT EXECUTE ON FUNCTION vynvori_support.support_rate_consume(text,uuid,integer,integer) TO :"support_runtime";
GRANT EXECUTE ON FUNCTION vynvori_support.support_notice_enqueue(uuid,integer,text,text,bigint,bigint,bigint) TO :"support_worker";
GRANT EXECUTE ON FUNCTION vynvori_support.support_notice_attempt_record(uuid,text,text,integer) TO :"support_worker";
GRANT EXECUTE ON FUNCTION vynvori_support.support_notice_pending(boolean,integer,integer) TO :"support_worker";
GRANT EXECUTE ON FUNCTION vynvori_support.support_notice_find_stale(timestamptz,integer,integer) TO :"support_worker";
GRANT EXECUTE ON FUNCTION vynvori_support.support_rate_prune(timestamptz,integer) TO :"support_pruner";
GRANT EXECUTE ON FUNCTION vynvori_support.support_case_invariant_violations() TO :"support_monitor";
GRANT EXECUTE ON FUNCTION vynvori_support.support_case_deadlines(timestamptz,uuid,text,boolean,integer) TO :"support_monitor";
GRANT EXECUTE ON FUNCTION vynvori_support.support_policy_in_force(timestamptz) TO :"support_monitor";
GRANT EXECUTE ON FUNCTION vynvori_support.support_notice_find_stale(timestamptz,integer,integer) TO :"support_monitor";
GRANT EXECUTE ON FUNCTION vynvori_support.staff_grant_issue(uuid,uuid,text,text[],text[],text,boolean,timestamptz,timestamptz,text) TO :"support_operator";
GRANT EXECUTE ON FUNCTION vynvori_support.staff_grant_revoke(uuid,text,text) TO :"support_operator";
GRANT EXECUTE ON FUNCTION vynvori_support.support_policy_version_create(text,integer,integer,integer,integer,integer,integer,integer,integer,integer,integer,text) TO :"support_operator";
GRANT EXECUTE ON FUNCTION vynvori_support.support_policy_decide(uuid,text,text,text,text) TO :"support_operator";
GRANT EXECUTE ON FUNCTION vynvori_support.support_remedy_terms_create(text,text,text[],text[],text,text) TO :"support_operator";
GRANT EXECUTE ON FUNCTION vynvori_support.support_remedy_terms_decide(uuid,text,text,text,text) TO :"support_operator";
COMMIT;
```

Why each table privilege: every table the definer inserts into it also reads (idempotent replay, guards, row checks); only `support_cases` moves (state, revision, `updated_at`); only `rate_limit_buckets` is upserted (`ON CONFLICT ... DO UPDATE`) and pruned. The definer holds **no `DELETE` or `UPDATE` on any evidence table**: the append-only triggers refuse them as well, and the grant is a second wall. Nothing is granted on `vynvori_identity`: the definer function bodies read no profile column.

### Step 4: (merged into step 3)

The numbering of the M7 proposal is kept where it helps comparison; there is no separate definer step here, because the definer's table grants are in step 3.

### Step 5: re-own every non-pure function to the definer (one transaction)

<!-- s13-sql:reown -->
```sql
BEGIN;
GRANT :"support_definer" TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;
GRANT CREATE ON SCHEMA vynvori_support TO :"support_definer";
ALTER FUNCTION vynvori_support.reject_mutation() OWNER TO :"support_definer";
ALTER FUNCTION vynvori_support.staff_authorize(uuid,text,text,text,text,uuid,timestamptz,integer,text) OWNER TO :"support_definer";
ALTER FUNCTION vynvori_support.staff_grant_events_check() OWNER TO :"support_definer";
ALTER FUNCTION vynvori_support.staff_grant_issue(uuid,uuid,text,text[],text[],text,boolean,timestamptz,timestamptz,text) OWNER TO :"support_definer";
ALTER FUNCTION vynvori_support.staff_grant_revoke(uuid,text,text) OWNER TO :"support_definer";
ALTER FUNCTION vynvori_support.staff_write_guard() OWNER TO :"support_definer";
ALTER FUNCTION vynvori_support.support_case_add_evidence_customer(uuid,uuid,text,text,text,text,text,integer,integer) OWNER TO :"support_definer";
ALTER FUNCTION vynvori_support.support_case_add_evidence_staff(uuid,uuid,text,text,text,text,text,text,integer,text) OWNER TO :"support_definer";
ALTER FUNCTION vynvori_support.support_case_apply_event(uuid,text,text,text,text,text,text,text,uuid,boolean,uuid) OWNER TO :"support_definer";
ALTER FUNCTION vynvori_support.support_case_assign(uuid,uuid,text,uuid,integer,text,text) OWNER TO :"support_definer";
ALTER FUNCTION vynvori_support.support_case_child_check() OWNER TO :"support_definer";
ALTER FUNCTION vynvori_support.support_case_customer_get(uuid,uuid) OWNER TO :"support_definer";
ALTER FUNCTION vynvori_support.support_case_customer_list(uuid,text,uuid,integer) OWNER TO :"support_definer";
ALTER FUNCTION vynvori_support.support_case_deadlines(timestamptz,uuid,text,boolean,integer) OWNER TO :"support_definer";
ALTER FUNCTION vynvori_support.support_case_event_check() OWNER TO :"support_definer";
ALTER FUNCTION vynvori_support.support_case_invariant_violations() OWNER TO :"support_definer";
ALTER FUNCTION vynvori_support.support_case_open_customer(uuid,text,text,text,text,text,text) OWNER TO :"support_definer";
ALTER FUNCTION vynvori_support.support_case_open_system(uuid,text,text,text,text,text,text,text,text) OWNER TO :"support_definer";
ALTER FUNCTION vynvori_support.support_case_staff_gate(uuid,text,text,text,uuid,text,text) OWNER TO :"support_definer";
ALTER FUNCTION vynvori_support.support_case_staff_get(uuid,uuid,text,boolean,text) OWNER TO :"support_definer";
ALTER FUNCTION vynvori_support.support_case_staff_list(uuid,text,text,uuid,text,uuid,integer,text) OWNER TO :"support_definer";
ALTER FUNCTION vynvori_support.support_case_transition(uuid,uuid,text,text,integer,text,text,text) OWNER TO :"support_definer";
ALTER FUNCTION vynvori_support.support_case_update_guard() OWNER TO :"support_definer";
ALTER FUNCTION vynvori_support.support_case_write_guard() OWNER TO :"support_definer";
ALTER FUNCTION vynvori_support.support_notice_attempt_check() OWNER TO :"support_definer";
ALTER FUNCTION vynvori_support.support_notice_attempt_record(uuid,text,text,integer) OWNER TO :"support_definer";
ALTER FUNCTION vynvori_support.support_notice_customer_list(uuid,uuid,text,uuid,integer) OWNER TO :"support_definer";
ALTER FUNCTION vynvori_support.support_notice_enqueue(uuid,integer,text,text,bigint,bigint,bigint) OWNER TO :"support_definer";
ALTER FUNCTION vynvori_support.support_notice_find_stale(timestamptz,integer,integer) OWNER TO :"support_definer";
ALTER FUNCTION vynvori_support.support_notice_invariant_violations() OWNER TO :"support_definer";
ALTER FUNCTION vynvori_support.support_notice_on_case_event() OWNER TO :"support_definer";
ALTER FUNCTION vynvori_support.support_notice_pending(boolean,integer,integer) OWNER TO :"support_definer";
ALTER FUNCTION vynvori_support.support_notice_row_check() OWNER TO :"support_definer";
ALTER FUNCTION vynvori_support.support_notice_staff_log(uuid,uuid,text,text) OWNER TO :"support_definer";
ALTER FUNCTION vynvori_support.support_notice_write_guard() OWNER TO :"support_definer";
ALTER FUNCTION vynvori_support.support_policy_approval_check() OWNER TO :"support_definer";
ALTER FUNCTION vynvori_support.support_policy_decide(uuid,text,text,text,text) OWNER TO :"support_definer";
ALTER FUNCTION vynvori_support.support_policy_in_force(timestamptz) OWNER TO :"support_definer";
ALTER FUNCTION vynvori_support.support_policy_invariant_violations() OWNER TO :"support_definer";
ALTER FUNCTION vynvori_support.support_policy_version_create(text,integer,integer,integer,integer,integer,integer,integer,integer,integer,integer,text) OWNER TO :"support_definer";
ALTER FUNCTION vynvori_support.support_policy_write_guard() OWNER TO :"support_definer";
ALTER FUNCTION vynvori_support.support_quarantine_check() OWNER TO :"support_definer";
ALTER FUNCTION vynvori_support.support_quarantine_decide(uuid,uuid,text,text,text,integer,text,timestamptz,integer,text) OWNER TO :"support_definer";
ALTER FUNCTION vynvori_support.support_quarantine_write_guard() OWNER TO :"support_definer";
ALTER FUNCTION vynvori_support.support_rate_consume(text,uuid,integer,integer) OWNER TO :"support_definer";
ALTER FUNCTION vynvori_support.support_rate_operations() OWNER TO :"support_definer";
ALTER FUNCTION vynvori_support.support_rate_prune(timestamptz,integer) OWNER TO :"support_definer";
ALTER FUNCTION vynvori_support.support_reconciliation_approve(uuid,uuid,text,uuid,text,text,text,integer,text,timestamptz,integer,text) OWNER TO :"support_definer";
ALTER FUNCTION vynvori_support.support_reconciliation_check() OWNER TO :"support_definer";
ALTER FUNCTION vynvori_support.support_reconciliation_customer_get(uuid,uuid) OWNER TO :"support_definer";
ALTER FUNCTION vynvori_support.support_reconciliation_escalate(uuid,uuid,text,text,integer,text,text) OWNER TO :"support_definer";
ALTER FUNCTION vynvori_support.support_reconciliation_propose(uuid,uuid,text,text,uuid,text,text,text,integer,text,timestamptz,integer,text) OWNER TO :"support_definer";
ALTER FUNCTION vynvori_support.support_reconciliation_staff_read(uuid,uuid,text,text,text) OWNER TO :"support_definer";
ALTER FUNCTION vynvori_support.support_reconciliation_write_guard() OWNER TO :"support_definer";
ALTER FUNCTION vynvori_support.support_remedy_authorize(uuid,uuid,text,uuid,text,text,text,integer,text,text,text,text,integer,text,bigint,text,text,text,timestamptz,integer,text) OWNER TO :"support_definer";
ALTER FUNCTION vynvori_support.support_remedy_check() OWNER TO :"support_definer";
ALTER FUNCTION vynvori_support.support_remedy_customer_get(uuid,uuid) OWNER TO :"support_definer";
ALTER FUNCTION vynvori_support.support_remedy_dry_run(uuid,uuid,text,uuid,text,timestamptz,integer,text) OWNER TO :"support_definer";
ALTER FUNCTION vynvori_support.support_remedy_staff_get(uuid,uuid,text,text) OWNER TO :"support_definer";
ALTER FUNCTION vynvori_support.support_remedy_terms_approval_check() OWNER TO :"support_definer";
ALTER FUNCTION vynvori_support.support_remedy_terms_create(text,text,text[],text[],text,text) OWNER TO :"support_definer";
ALTER FUNCTION vynvori_support.support_remedy_terms_decide(uuid,text,text,text,text) OWNER TO :"support_definer";
ALTER FUNCTION vynvori_support.support_remedy_terms_in_force(timestamptz) OWNER TO :"support_definer";
ALTER FUNCTION vynvori_support.support_remedy_write_guard() OWNER TO :"support_definer";
REVOKE CREATE ON SCHEMA vynvori_support FROM :"support_definer";
REVOKE :"support_definer" FROM CURRENT_USER;
COMMIT;
```

The executor takes `SET` membership (`INHERIT FALSE`, so it never inherits a definer's privileges; `reown_back` takes `INHERIT TRUE` instead, because handing a function back needs the privileges of its owner) and the definer takes `CREATE` on the schema, both only inside this transaction. The re-own list is **every function that is not a PUBLIC-executable pure helper** (immutable or stable, not a trigger): the 64 functions above, which include the invoker-rights guards. The guards compare `current_user` to the owner of their own apply function, so after this step the only legitimate writer of each guarded table is the definer, which has no members. The acceptance test recomputes this list from the catalog and fails if a later migration adds a function the list does not name.

### Step 6: end state (must return zero rows)

<!-- s13-sql:end_state -->
```sql
WITH
  proposal_roles(role) AS (VALUES (:'support_definer'), (:'support_runtime'), (:'support_worker'), (:'support_pruner'), (:'support_monitor'), (:'support_operator')),
  expected_exec(role, fn) AS (VALUES
    (:'support_runtime', 'support_case_open_customer(uuid,text,text,text,text,text,text)'),
    (:'support_runtime', 'support_case_add_evidence_customer(uuid,uuid,text,text,text,text,text,integer,integer)'),
    (:'support_runtime', 'support_case_customer_get(uuid,uuid)'),
    (:'support_runtime', 'support_case_customer_list(uuid,text,uuid,integer)'),
    (:'support_runtime', 'support_case_transition(uuid,uuid,text,text,integer,text,text,text)'),
    (:'support_runtime', 'support_case_assign(uuid,uuid,text,uuid,integer,text,text)'),
    (:'support_runtime', 'support_case_add_evidence_staff(uuid,uuid,text,text,text,text,text,text,integer,text)'),
    (:'support_runtime', 'support_case_staff_get(uuid,uuid,text,boolean,text)'),
    (:'support_runtime', 'support_case_staff_list(uuid,text,text,uuid,text,uuid,integer,text)'),
    (:'support_runtime', 'support_notice_customer_list(uuid,uuid,text,uuid,integer)'),
    (:'support_runtime', 'support_notice_staff_log(uuid,uuid,text,text)'),
    (:'support_runtime', 'support_remedy_authorize(uuid,uuid,text,uuid,text,text,text,integer,text,text,text,text,integer,text,bigint,text,text,text,timestamptz,integer,text)'),
    (:'support_runtime', 'support_remedy_dry_run(uuid,uuid,text,uuid,text,timestamptz,integer,text)'),
    (:'support_runtime', 'support_remedy_staff_get(uuid,uuid,text,text)'),
    (:'support_runtime', 'support_remedy_customer_get(uuid,uuid)'),
    (:'support_runtime', 'support_reconciliation_propose(uuid,uuid,text,text,uuid,text,text,text,integer,text,timestamptz,integer,text)'),
    (:'support_runtime', 'support_reconciliation_approve(uuid,uuid,text,uuid,text,text,text,integer,text,timestamptz,integer,text)'),
    (:'support_runtime', 'support_reconciliation_escalate(uuid,uuid,text,text,integer,text,text)'),
    (:'support_runtime', 'support_reconciliation_staff_read(uuid,uuid,text,text,text)'),
    (:'support_runtime', 'support_reconciliation_customer_get(uuid,uuid)'),
    (:'support_runtime', 'support_quarantine_decide(uuid,uuid,text,text,text,integer,text,timestamptz,integer,text)'),
    (:'support_runtime', 'support_rate_consume(text,uuid,integer,integer)'),
    (:'support_worker', 'support_notice_enqueue(uuid,integer,text,text,bigint,bigint,bigint)'),
    (:'support_worker', 'support_notice_attempt_record(uuid,text,text,integer)'),
    (:'support_worker', 'support_notice_pending(boolean,integer,integer)'),
    (:'support_worker', 'support_notice_find_stale(timestamptz,integer,integer)'),
    (:'support_pruner', 'support_rate_prune(timestamptz,integer)'),
    (:'support_monitor', 'support_case_invariant_violations()'),
    (:'support_monitor', 'support_case_deadlines(timestamptz,uuid,text,boolean,integer)'),
    (:'support_monitor', 'support_policy_in_force(timestamptz)'),
    (:'support_monitor', 'support_notice_find_stale(timestamptz,integer,integer)'),
    (:'support_operator', 'staff_grant_issue(uuid,uuid,text,text[],text[],text,boolean,timestamptz,timestamptz,text)'),
    (:'support_operator', 'staff_grant_revoke(uuid,text,text)'),
    (:'support_operator', 'support_policy_version_create(text,integer,integer,integer,integer,integer,integer,integer,integer,integer,integer,text)'),
    (:'support_operator', 'support_policy_decide(uuid,text,text,text,text)'),
    (:'support_operator', 'support_remedy_terms_create(text,text,text[],text[],text,text)'),
    (:'support_operator', 'support_remedy_terms_decide(uuid,text,text,text,text)')),
  expected_table(role, tbl, priv) AS (VALUES
    (:'support_definer', 'case_assignments', 'SELECT'),
    (:'support_definer', 'case_assignments', 'INSERT'),
    (:'support_definer', 'case_events', 'SELECT'),
    (:'support_definer', 'case_events', 'INSERT'),
    (:'support_definer', 'case_evidence', 'SELECT'),
    (:'support_definer', 'case_evidence', 'INSERT'),
    (:'support_definer', 'case_intake_keys', 'SELECT'),
    (:'support_definer', 'case_intake_keys', 'INSERT'),
    (:'support_definer', 'notification_attempts', 'SELECT'),
    (:'support_definer', 'notification_attempts', 'INSERT'),
    (:'support_definer', 'policy_approvals', 'SELECT'),
    (:'support_definer', 'policy_approvals', 'INSERT'),
    (:'support_definer', 'quarantine_decisions', 'SELECT'),
    (:'support_definer', 'quarantine_decisions', 'INSERT'),
    (:'support_definer', 'reconciliation_decisions', 'SELECT'),
    (:'support_definer', 'reconciliation_decisions', 'INSERT'),
    (:'support_definer', 'reconciliation_escalations', 'SELECT'),
    (:'support_definer', 'reconciliation_escalations', 'INSERT'),
    (:'support_definer', 'reconciliation_proposals', 'SELECT'),
    (:'support_definer', 'reconciliation_proposals', 'INSERT'),
    (:'support_definer', 'remedy_decisions', 'SELECT'),
    (:'support_definer', 'remedy_decisions', 'INSERT'),
    (:'support_definer', 'remedy_dry_runs', 'SELECT'),
    (:'support_definer', 'remedy_dry_runs', 'INSERT'),
    (:'support_definer', 'remedy_execution_states', 'SELECT'),
    (:'support_definer', 'remedy_execution_states', 'INSERT'),
    (:'support_definer', 'remedy_terms_approvals', 'SELECT'),
    (:'support_definer', 'remedy_terms_approvals', 'INSERT'),
    (:'support_definer', 'remedy_terms_versions', 'SELECT'),
    (:'support_definer', 'remedy_terms_versions', 'INSERT'),
    (:'support_definer', 'staff_audit', 'SELECT'),
    (:'support_definer', 'staff_audit', 'INSERT'),
    (:'support_definer', 'staff_grant_events', 'SELECT'),
    (:'support_definer', 'staff_grant_events', 'INSERT'),
    (:'support_definer', 'staff_grants', 'SELECT'),
    (:'support_definer', 'staff_grants', 'INSERT'),
    (:'support_definer', 'support_outbox', 'SELECT'),
    (:'support_definer', 'support_outbox', 'INSERT'),
    (:'support_definer', 'support_policy_versions', 'SELECT'),
    (:'support_definer', 'support_policy_versions', 'INSERT'),
    (:'support_definer', 'support_cases', 'SELECT'),
    (:'support_definer', 'support_cases', 'INSERT'),
    (:'support_definer', 'support_cases', 'UPDATE'),
    (:'support_definer', 'rate_limit_buckets', 'SELECT'),
    (:'support_definer', 'rate_limit_buckets', 'INSERT'),
    (:'support_definer', 'rate_limit_buckets', 'UPDATE'),
    (:'support_definer', 'rate_limit_buckets', 'DELETE'),
    (:'support_monitor', 'support_cases', 'SELECT'),
    (:'support_monitor', 'case_events', 'SELECT'),
    (:'support_monitor', 'case_assignments', 'SELECT'),
    (:'support_monitor', 'staff_audit', 'SELECT'),
    (:'support_monitor', 'reconciliation_decisions', 'SELECT'),
    (:'support_monitor', 'reconciliation_escalations', 'SELECT'),
    (:'support_monitor', 'remedy_decisions', 'SELECT'),
    (:'support_monitor', 'remedy_execution_states', 'SELECT'),
    (:'support_monitor', 'support_policy_versions', 'SELECT'),
    (:'support_monitor', 'policy_approvals', 'SELECT'),
    (:'support_monitor', 'support_outbox', 'SELECT'),
    (:'support_monitor', 'notification_attempts', 'SELECT')),
  actual_exec AS (
    SELECT coalesce(r.rolname, 'PUBLIC') AS role, p.oid AS fn_oid FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    CROSS JOIN LATERAL aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a LEFT JOIN pg_roles r ON r.oid = a.grantee
    WHERE n.nspname = 'vynvori_support' AND a.privilege_type = 'EXECUTE' AND a.grantee <> p.proowner),
  actual_table AS (
    SELECT r.rolname AS role, c.relname AS tbl, a.privilege_type AS priv FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN LATERAL aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a JOIN pg_roles r ON r.oid = a.grantee
    WHERE n.nspname = 'vynvori_support' AND c.relkind = 'r' AND a.grantee <> c.relowner)
SELECT problem FROM (
  SELECT 'proposal role missing or with a forbidden attribute: ' || pr.role AS problem FROM proposal_roles pr
    LEFT JOIN pg_roles r ON r.rolname = pr.role WHERE r.oid IS NULL OR r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls OR r.rolcanlogin
  UNION ALL SELECT 'a proposal role holds a membership or is a member: ' || ro.rolname || ' / ' || mo.rolname FROM pg_auth_members m JOIN pg_roles ro ON ro.oid = m.roleid JOIN pg_roles mo ON mo.oid = m.member
    WHERE (ro.rolname IN (SELECT role FROM proposal_roles) OR mo.rolname IN (SELECT role FROM proposal_roles))
      AND NOT (mo.rolname = current_user AND m.admin_option AND NOT m.inherit_option AND NOT m.set_option)
  UNION ALL SELECT 'a non-pure support function is not owned by the definer: ' || p.oid::regprocedure::text FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'vynvori_support' AND NOT (has_function_privilege('public', p.oid, 'EXECUTE') AND p.provolatile IN ('i', 's') AND p.prorettype <> 'trigger'::regtype)
      AND pg_get_userbyid(p.proowner) <> :'support_definer'
  UNION ALL SELECT 'the definer owns a function that is public or pure: ' || p.oid::regprocedure::text FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'vynvori_support' AND pg_get_userbyid(p.proowner) = :'support_definer' AND has_function_privilege('public', p.oid, 'EXECUTE') AND p.provolatile IN ('i', 's') AND p.prorettype <> 'trigger'::regtype
  UNION ALL SELECT 'a non-pure support function is executable by PUBLIC: ' || p.oid::regprocedure::text FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'vynvori_support' AND has_function_privilege('public', p.oid, 'EXECUTE') AND NOT (p.provolatile IN ('i', 's') AND p.prorettype <> 'trigger'::regtype)
  UNION ALL SELECT 'expected function not found: ' || e.fn FROM expected_exec e WHERE to_regprocedure('vynvori_support.' || e.fn) IS NULL
  UNION ALL SELECT 'EXECUTE missing: ' || e.role || ' on ' || e.fn FROM expected_exec e WHERE to_regprocedure('vynvori_support.' || e.fn) IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM actual_exec a WHERE a.role = e.role AND a.fn_oid = to_regprocedure('vynvori_support.' || e.fn)::oid)
  UNION ALL SELECT 'EXECUTE not in the proposal: ' || a.role || ' on ' || a.fn_oid::regprocedure::text FROM actual_exec a
    WHERE a.role <> 'PUBLIC' AND NOT EXISTS (SELECT 1 FROM expected_exec e WHERE e.role = a.role AND to_regprocedure('vynvori_support.' || e.fn)::oid = a.fn_oid)
  UNION ALL SELECT 'table privilege missing: ' || e.role || ' ' || e.priv || ' on ' || e.tbl FROM expected_table e
    WHERE NOT EXISTS (SELECT 1 FROM actual_table a WHERE a.role = e.role AND a.tbl = e.tbl AND a.priv = e.priv)
  UNION ALL SELECT 'table privilege not in the proposal: ' || a.role || ' ' || a.priv || ' on ' || a.tbl FROM actual_table a
    WHERE NOT EXISTS (SELECT 1 FROM expected_table e WHERE e.role = a.role AND e.tbl = a.tbl AND e.priv = a.priv)
  UNION ALL SELECT 'a column-level privilege exists on ' || c.relname FROM pg_attribute at JOIN pg_class c ON c.oid = at.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'vynvori_support' AND at.attacl IS NOT NULL
  UNION ALL SELECT 'schema privilege differs: ' || coalesce(r.rolname, 'PUBLIC') || ' ' || a.privilege_type FROM pg_namespace n
    CROSS JOIN LATERAL aclexplode(coalesce(n.nspacl, acldefault('n', n.nspowner))) a LEFT JOIN pg_roles r ON r.oid = a.grantee
    WHERE n.nspname = 'vynvori_support' AND a.grantee <> n.nspowner AND NOT (r.rolname IN (SELECT role FROM proposal_roles) AND a.privilege_type = 'USAGE' AND NOT a.is_grantable)
  UNION ALL SELECT 'schema USAGE missing: ' || pr.role FROM proposal_roles pr WHERE NOT has_schema_privilege(pr.role, 'vynvori_support', 'USAGE')
  UNION ALL SELECT 'PUBLIC may create temporary tables' FROM pg_database d CROSS JOIN LATERAL aclexplode(coalesce(d.datacl, acldefault('d', d.datdba))) a
    WHERE d.datname = current_database() AND a.grantee = 0 AND a.privilege_type = 'TEMPORARY'
) problems ORDER BY problem;
```

The check is exact in both directions: a missing grant and a grant that is not in the proposal both appear as rows. It also checks the five role attributes, that no membership exists besides the executor's `ADMIN OPTION` row, that every non-pure function is owned by the definer and executable by no `PUBLIC`, that no column-level privilege exists, the schema privileges, and the database-wide `TEMPORARY` revoke.

### Step 7: attach logins (outside the repository)

The logins (the operator login only for the bootstrap) are created by the founder with passwords from the secret manager, never in a repository, and each must be a different role from the executor. Create them with `CREATE ROLE <name> LOGIN NOINHERIT ...` or the platform's equivalent, then:

<!-- s13-sql:attach_logins -->
```sql
BEGIN;
GRANT :"support_runtime" TO :"support_runtime_login";
GRANT :"support_worker" TO :"support_worker_login";
GRANT :"support_pruner" TO :"support_pruner_login";
GRANT :"support_monitor" TO :"support_monitor_login";
GRANT :"support_operator" TO :"support_operator_login";
COMMIT;
```

Then this check must print **zero rows** (the logins are exactly the five members, with no other proposal role, no administrator role, and INHERIT on):

<!-- s13-sql:logins_state -->
```sql
WITH pairs(login, role) AS (VALUES
    (:'support_runtime_login', :'support_runtime'), (:'support_worker_login', :'support_worker'),
    (:'support_pruner_login', :'support_pruner'), (:'support_monitor_login', :'support_monitor'),
    (:'support_operator_login', :'support_operator'))
SELECT problem FROM (
  SELECT 'login lacks its role: ' || login AS problem FROM pairs WHERE NOT pg_has_role(login, role, 'MEMBER')
  UNION ALL SELECT 'login is a member of another proposal role: ' || p.login || ' in ' || ro.rolname FROM pairs p JOIN pg_roles lo ON lo.rolname = p.login
    JOIN pg_auth_members m ON m.member = lo.oid JOIN pg_roles ro ON ro.oid = m.roleid WHERE ro.rolname IN (:'support_definer', :'support_runtime', :'support_worker', :'support_pruner', :'support_monitor', :'support_operator') AND ro.rolname <> p.role
  UNION ALL SELECT 'a role other than the five logins and the executor is a member of a proposal role: ' || mo.rolname || ' in ' || ro.rolname FROM pg_auth_members m
    JOIN pg_roles ro ON ro.oid = m.roleid JOIN pg_roles mo ON mo.oid = m.member WHERE ro.rolname IN (:'support_definer', :'support_runtime', :'support_worker', :'support_pruner', :'support_monitor', :'support_operator')
      AND mo.rolname <> current_user AND mo.rolname NOT IN (SELECT login FROM pairs)
  UNION ALL SELECT 'a login is too powerful: ' || l.rolname FROM pg_roles l WHERE l.rolname IN (SELECT login FROM pairs)
    AND (l.rolsuper OR l.rolcreaterole OR l.rolcreatedb OR l.rolreplication OR l.rolbypassrls OR NOT l.rolinherit OR NOT l.rolcanlogin
      OR pg_has_role(l.oid, 'pg_write_all_data', 'MEMBER') OR pg_has_role(l.oid, 'pg_read_all_data', 'MEMBER') OR pg_has_role(l.oid, 'pg_execute_server_program', 'MEMBER')
      OR pg_has_role(l.oid, 'pg_read_server_files', 'MEMBER') OR pg_has_role(l.oid, 'pg_write_server_files', 'MEMBER'))
  UNION ALL SELECT 'the executor is a member of a login or holds a login role: ' || l.rolname FROM pg_roles l WHERE l.rolname IN (SELECT login FROM pairs) AND pg_has_role(current_user, l.oid, 'MEMBER')
) problems ORDER BY problem;
```

The variables are `support_runtime_login`, `support_worker_login`, `support_pruner_login`, `support_monitor_login` and `support_operator_login`. A login must connect with its role's privileges inherited (the default) and must not be a member of any other proposal role, the executor or a `pg_write_all_data`-style admin role. Rotating a login is `detach` then `attach` for the new one:

<!-- s13-sql:detach_logins -->
```sql
BEGIN;
REVOKE :"support_runtime" FROM :"support_runtime_login";
REVOKE :"support_worker" FROM :"support_worker_login";
REVOKE :"support_pruner" FROM :"support_pruner_login";
REVOKE :"support_monitor" FROM :"support_monitor_login";
REVOKE :"support_operator" FROM :"support_operator_login";
COMMIT;
```

## 5. Undo, and the migration rollback after the re-own

**Undo the proposal.** (1) `detach_logins`. (2) `reown_back`: returns every function to the executor. (3) `drop_roles`: revokes every proposal grant and drops the five roles. The acceptance test proves the resulting privileges equal the snapshot taken before step 2.

<!-- s13-sql:reown_back -->
```sql
BEGIN;
GRANT :"support_definer" TO CURRENT_USER WITH INHERIT TRUE, SET FALSE;
ALTER FUNCTION vynvori_support.reject_mutation() OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_support.staff_authorize(uuid,text,text,text,text,uuid,timestamptz,integer,text) OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_support.staff_grant_events_check() OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_support.staff_grant_issue(uuid,uuid,text,text[],text[],text,boolean,timestamptz,timestamptz,text) OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_support.staff_grant_revoke(uuid,text,text) OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_support.staff_write_guard() OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_support.support_case_add_evidence_customer(uuid,uuid,text,text,text,text,text,integer,integer) OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_support.support_case_add_evidence_staff(uuid,uuid,text,text,text,text,text,text,integer,text) OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_support.support_case_apply_event(uuid,text,text,text,text,text,text,text,uuid,boolean,uuid) OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_support.support_case_assign(uuid,uuid,text,uuid,integer,text,text) OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_support.support_case_child_check() OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_support.support_case_customer_get(uuid,uuid) OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_support.support_case_customer_list(uuid,text,uuid,integer) OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_support.support_case_deadlines(timestamptz,uuid,text,boolean,integer) OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_support.support_case_event_check() OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_support.support_case_invariant_violations() OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_support.support_case_open_customer(uuid,text,text,text,text,text,text) OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_support.support_case_open_system(uuid,text,text,text,text,text,text,text,text) OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_support.support_case_staff_gate(uuid,text,text,text,uuid,text,text) OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_support.support_case_staff_get(uuid,uuid,text,boolean,text) OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_support.support_case_staff_list(uuid,text,text,uuid,text,uuid,integer,text) OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_support.support_case_transition(uuid,uuid,text,text,integer,text,text,text) OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_support.support_case_update_guard() OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_support.support_case_write_guard() OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_support.support_notice_attempt_check() OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_support.support_notice_attempt_record(uuid,text,text,integer) OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_support.support_notice_customer_list(uuid,uuid,text,uuid,integer) OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_support.support_notice_enqueue(uuid,integer,text,text,bigint,bigint,bigint) OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_support.support_notice_find_stale(timestamptz,integer,integer) OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_support.support_notice_invariant_violations() OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_support.support_notice_on_case_event() OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_support.support_notice_pending(boolean,integer,integer) OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_support.support_notice_row_check() OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_support.support_notice_staff_log(uuid,uuid,text,text) OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_support.support_notice_write_guard() OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_support.support_policy_approval_check() OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_support.support_policy_decide(uuid,text,text,text,text) OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_support.support_policy_in_force(timestamptz) OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_support.support_policy_invariant_violations() OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_support.support_policy_version_create(text,integer,integer,integer,integer,integer,integer,integer,integer,integer,integer,text) OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_support.support_policy_write_guard() OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_support.support_quarantine_check() OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_support.support_quarantine_decide(uuid,uuid,text,text,text,integer,text,timestamptz,integer,text) OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_support.support_quarantine_write_guard() OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_support.support_rate_consume(text,uuid,integer,integer) OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_support.support_rate_operations() OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_support.support_rate_prune(timestamptz,integer) OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_support.support_reconciliation_approve(uuid,uuid,text,uuid,text,text,text,integer,text,timestamptz,integer,text) OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_support.support_reconciliation_check() OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_support.support_reconciliation_customer_get(uuid,uuid) OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_support.support_reconciliation_escalate(uuid,uuid,text,text,integer,text,text) OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_support.support_reconciliation_propose(uuid,uuid,text,text,uuid,text,text,text,integer,text,timestamptz,integer,text) OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_support.support_reconciliation_staff_read(uuid,uuid,text,text,text) OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_support.support_reconciliation_write_guard() OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_support.support_remedy_authorize(uuid,uuid,text,uuid,text,text,text,integer,text,text,text,text,integer,text,bigint,text,text,text,timestamptz,integer,text) OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_support.support_remedy_check() OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_support.support_remedy_customer_get(uuid,uuid) OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_support.support_remedy_dry_run(uuid,uuid,text,uuid,text,timestamptz,integer,text) OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_support.support_remedy_staff_get(uuid,uuid,text,text) OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_support.support_remedy_terms_approval_check() OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_support.support_remedy_terms_create(text,text,text[],text[],text,text) OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_support.support_remedy_terms_decide(uuid,text,text,text,text) OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_support.support_remedy_terms_in_force(timestamptz) OWNER TO CURRENT_USER;
ALTER FUNCTION vynvori_support.support_remedy_write_guard() OWNER TO CURRENT_USER;
REVOKE :"support_definer" FROM CURRENT_USER;
COMMIT;
```

<!-- s13-sql:drop_roles -->
```sql
BEGIN;
REVOKE ALL ON ALL TABLES IN SCHEMA vynvori_support FROM :"support_definer", :"support_runtime", :"support_worker", :"support_pruner", :"support_monitor", :"support_operator";
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA vynvori_support FROM :"support_definer", :"support_runtime", :"support_worker", :"support_pruner", :"support_monitor", :"support_operator";
REVOKE ALL ON SCHEMA vynvori_support FROM :"support_definer", :"support_runtime", :"support_worker", :"support_pruner", :"support_monitor", :"support_operator";
DROP ROLE :"support_definer";
DROP ROLE :"support_runtime";
DROP ROLE :"support_worker";
DROP ROLE :"support_pruner";
DROP ROLE :"support_monitor";
DROP ROLE :"support_operator";
COMMIT;
```

**Migration rollback after the re-own.** A rollback that only drops objects (0010) runs as the executor even while the definer owns the functions, because the executor owns the schema. A rollback that **restores a function body** with `CREATE OR REPLACE` (the rollbacks of 0007 and 0009 do; the others only drop) needs the function's owner: run `detach_logins` and `reown_back` first, run the rollback as the executor, then run steps 3 to 6 again (a function the rollback removed or restored needs its grant, owner and end-state row again). The test shows `CREATE OR REPLACE` refused while the definer owns the function, a plain `DROP` allowed, and both the replace and the 0010 rollback working after `reown_back`.

## 6. Break-glass (corrected note)

The executor owns the tables and can `DISABLE TRIGGER`, so it is the break-glass identity: its use is a founder act, recorded outside the database, never a login of the application. A superuser bypasses everything. None of the five roles can `SET ROLE` to the definer, and the test proves that for a login that also holds `pg_write_all_data`. Do not give the executor to a deployment, a worker or a thread.

## 7. Hard gates (not closed by this proposal)

1. **Founder values unset** (M8a-Plan §12): this proposal needs none, but the feature does: `M8A_LIMIT_RATE_*`, `M8A_CASE_MESSAGE_MAX_CHARS`, `M8A_CASE_ATTACHMENT_MAX`, `M8A_STAFF_STEP_UP_MAX_AGE_SECONDS` and the other values in [M8a-Closure-Checklists.md](M8a-Closure-Checklists.md). Each stays unset and its capability closed.
2. **`support_rate_prune` is unscheduled.** Without a scheduled job the bucket table grows by one row per owner, operation and window. Scheduling is deployment work (not repository work) and a launch blocker.
3. **Step-up has no source.** The staff step-up marker is an M1b follow-up; remedy authorisation, quarantine decisions and reconciliation propose and approve send no marker and the database denies. They stay inert until M1b supplies one and the founder sets the max age.
4. **Ledger and composition links (D13)** are held: see §2. No ledger composition and no provider-evidence port exist, so reconciliation propose and approve are inert as well.
5. **Evidence rows that need SA11 or SA10d** (staff screens, overview, vendor cost, the customer hold view) are NOT_RUN in [M8a-Evidence.md](M8a-Evidence.md).
6. **Real-database rehearsal.** This proposal has been run only against a disposable local PostgreSQL and CI's PostgreSQL 17.6. Staging was deleted; a rehearsal on a Neon branch needs the founder.

## 8. Honest limits

1. **The superuser is outside this model.** A superuser or the executor can do anything, including break the guards; the model limits the application and the dispatcher, not an administrator.
2. **`ADMIN OPTION` row.** `CREATE ROLE` leaves the executor with `ADMIN OPTION` on each role (not usable membership: `INHERIT FALSE`, `SET FALSE`). It lets the executor grant and drop the roles, nothing else. Step 6 checks the row's exact shape.
3. **Per-grant necessity is proven for the case, notice, staff and rate flows only.** Remedy, reconciliation and quarantine table grants rest on the same grants in their own step tests (which use the same definer shape), not on a revoke-one-at-a-time proof here.
4. **Tied to migrations 0001 to 0010.** A migration that adds a function or a table makes the test fail until this document names it; that is deliberate.
5. **Roles are cluster-global.** Names are the founder's choice; on a cluster that hosts other databases, pick names that are unique to this one.
6. **Connection budget.** Five logins and the executor are six connections of the database's `max_connections`; the application pool size is deployment configuration with no default here.
7. **Not a substitute for the flags.** A role that can execute the commands is not a route that is open.

## 9. How this document is tested

`packages/db/tests/support-acceptance.test.ts` reads this document, extracts every `<!-- s13-sql:NAME -->` block, substitutes the variables like psql and executes them, verbatim, in this order as a **non-superuser executor** (a role with `CREATEROLE` that owns the migrated objects). It then runs the application commands as logins that hold only a proposal role, and shows: the exact end state; each runtime command is callable and the runtime has no table access; the operator commands, the worker and prune commands and `SET ROLE` to the definer are refused to the runtime; the case, notice, staff, rate and monitor flows work end to end through the real library; the end-state check detects deliberate deviations; a function replace is refused after the re-own and succeeds after `reown_back`, and the 0010 rollback then runs; and undo restores the pre-proposal privileges. The pure test (no database) checks that the blocks parse, that every function and table named exists in the migrations, that the re-own list equals the catalog's non-pure set, and that no secret, password or real value appears.
