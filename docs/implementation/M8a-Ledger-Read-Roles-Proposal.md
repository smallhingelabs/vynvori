# M8a ledger read roles: proposal for the three support-route ledger reads (SA10d follow-up)

> **PROPOSAL, NOT APPLIED. Founder action only.** Nothing here has run on any real database. No thread runs these blocks, creates a role, a login or a password, or sets a connection string. This document is a companion to
> [M8a-Runtime-Grants-Proposal.md](M8a-Runtime-Grants-Proposal.md) (which holds the six support roles and keeps the ledger side out, founder decision D13). Decision: D13 option A, 2026-12-07, in
> [ADR-0027](ADR-0027-M8a-Paid-AI-Operational-Support.md) "SA10d". The executable half of this document is `packages/db/tests/ledger-read-roles.test.ts`, which runs every block below verbatim.

## 1. What this sets up

Three `NOLOGIN` read-only roles for the three ledger reads the support routes make through `packages/db/src/ledger-read-ports.ts`. Each web connection string (`M8A_LEDGER_FINDER_DATABASE_URL`, `M8A_LEDGER_COST_DATABASE_URL`, `M8A_LEDGER_AMOUNTS_DATABASE_URL`) names a **different login** that joins exactly one of these roles; the module refuses two keys that name one login. None of the roles can write, execute a ledger function, read the wallet or any other table, or reach another schema.

| Role | Read | Holds |
| --- | --- | --- |
| `ledger_finder_reader` | the orphan finder behind the staff reconciliation overview | `USAGE` on `vynvori_ledger`; `SELECT` on `credit_reservations` and `ledger_entries`. |
| `ledger_cost_reader` | vendor-cost lines of one operation (finance permission only, checked first by the support database) | `USAGE` on `vynvori_ledger`; `SELECT` on `vendor_cost_evidence`. |
| `ledger_amounts_reader` | the customer hold view: the owner's own held, settled and released amounts | `USAGE` on `vynvori_ledger`; column-level `SELECT (user_id, operation_id, state, hold_units, charge_units)` on `credit_reservations`. No table-level `SELECT`. |

## 2. Who runs it, and what must be true first

**Executor.** The role that applied the ledger migrations and owns schema `vynvori_ledger` and the three tables above. On a managed database it is not a superuser, so the blocks work without one. It needs `CREATEROLE` (PostgreSQL 16 or later gives it `ADMIN OPTION` on the roles it creates, with `INHERIT FALSE` and `SET FALSE`, which lets it grant and revoke their membership but not act as them). **PostgreSQL 16 or later.**

**The database-wide `TEMPORARY` revoke** (`REVOKE TEMPORARY ON DATABASE ... FROM PUBLIC`) is step 2 of the support proposal and of the ledger grants proposal. It is not repeated here; the end-state check below reports a reader that can still create temporary tables.

**How to run.** With `psql` and `ON_ERROR_STOP`, setting every variable, for example:

```text
psql "<connection string of the executor, from your secret manager>" -v ON_ERROR_STOP=1 \
  -v ledger_finder_reader=vynvori_ledger_finder_reader -v ledger_cost_reader=vynvori_ledger_cost_reader -v ledger_amounts_reader=vynvori_ledger_amounts_reader \
  -v ledger_finder_login=<login> -v ledger_cost_login=<login> -v ledger_amounts_login=<login>
```

then paste the blocks in order. The three check blocks (steps 1, 3 and 5) must print **zero rows**; any row is a reason to stop. The blocks contain no dollar-quoted text, so psql substitutes every `:"name"` (identifier) and `:'name'` (literal).

## 3. Steps

### Step 1: preconditions (must return zero rows)

<!-- s10d-sql:preconditions -->
```sql
SELECT problem FROM (
  SELECT 'the executor is a superuser (use the migration owner instead)' AS problem FROM pg_roles WHERE rolname = current_user AND rolsuper
  UNION ALL SELECT 'the executor cannot create roles' FROM pg_roles WHERE rolname = current_user AND NOT rolsuper AND NOT rolcreaterole
  UNION ALL SELECT 'schema vynvori_ledger is missing' WHERE NOT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'vynvori_ledger')
  UNION ALL SELECT 'the executor does not own schema vynvori_ledger' FROM pg_namespace WHERE nspname = 'vynvori_ledger' AND NOT pg_has_role(current_user, nspowner, 'USAGE')
  UNION ALL SELECT 'role already exists: ' || r FROM unnest(ARRAY[:'ledger_finder_reader', :'ledger_cost_reader', :'ledger_amounts_reader']) AS r WHERE EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r)
  UNION ALL SELECT 'the executor does not own table ' || t FROM unnest(ARRAY['credit_reservations', 'ledger_entries', 'vendor_cost_evidence']) AS t
    WHERE NOT EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'vynvori_ledger' AND c.relname = t AND pg_has_role(current_user, c.relowner, 'USAGE'))
  UNION ALL SELECT 'column is missing: credit_reservations.' || col FROM unnest(ARRAY['user_id', 'operation_id', 'state', 'hold_units', 'charge_units']) AS col
    WHERE NOT EXISTS (SELECT 1 FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'vynvori_ledger' AND c.relname = 'credit_reservations' AND a.attname = col AND a.attnum > 0 AND NOT a.attisdropped)
) problems ORDER BY problem;
```

### Step 2: roles and privileges

<!-- s10d-sql:roles -->
```sql
BEGIN;
CREATE ROLE :"ledger_finder_reader" NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
CREATE ROLE :"ledger_cost_reader" NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
CREATE ROLE :"ledger_amounts_reader" NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
COMMIT;
```

<!-- s10d-sql:privileges -->
```sql
BEGIN;
GRANT USAGE ON SCHEMA vynvori_ledger TO :"ledger_finder_reader", :"ledger_cost_reader", :"ledger_amounts_reader";
GRANT SELECT ON vynvori_ledger.credit_reservations, vynvori_ledger.ledger_entries TO :"ledger_finder_reader";
GRANT SELECT ON vynvori_ledger.vendor_cost_evidence TO :"ledger_cost_reader";
GRANT SELECT (user_id, operation_id, state, hold_units, charge_units) ON vynvori_ledger.credit_reservations TO :"ledger_amounts_reader";
COMMIT;
```

### Step 3: end state (must return zero rows; run before attaching logins)

<!-- s10d-sql:end_state -->
```sql
WITH
  readers(role) AS (VALUES (:'ledger_finder_reader'), (:'ledger_cost_reader'), (:'ledger_amounts_reader')),
  expected_table(role, tbl) AS (VALUES
    (:'ledger_finder_reader', 'credit_reservations'), (:'ledger_finder_reader', 'ledger_entries'), (:'ledger_cost_reader', 'vendor_cost_evidence')),
  expected_column(role, tbl, col) AS (VALUES
    (:'ledger_amounts_reader', 'credit_reservations', 'user_id'), (:'ledger_amounts_reader', 'credit_reservations', 'operation_id'), (:'ledger_amounts_reader', 'credit_reservations', 'state'),
    (:'ledger_amounts_reader', 'credit_reservations', 'hold_units'), (:'ledger_amounts_reader', 'credit_reservations', 'charge_units')),
  rels AS (SELECT c.oid, c.relname, c.relkind, c.relacl FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'vynvori_ledger' AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')),
  privs(priv) AS (VALUES ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE'), ('TRUNCATE'), ('REFERENCES'), ('TRIGGER'))
SELECT problem FROM (
  SELECT 'role missing: ' || r.role AS problem FROM readers r WHERE NOT EXISTS (SELECT 1 FROM pg_roles o WHERE o.rolname = r.role)
  UNION ALL SELECT 'role attributes: ' || o.rolname FROM pg_roles o JOIN readers r ON r.role = o.rolname
    WHERE o.rolcanlogin OR o.rolsuper OR o.rolcreatedb OR o.rolcreaterole OR o.rolreplication OR o.rolbypassrls
  UNION ALL SELECT 'a reader is a member of another role: ' || mo.rolname || ' in ' || ro.rolname FROM pg_auth_members m JOIN pg_roles mo ON mo.oid = m.member JOIN pg_roles ro ON ro.oid = m.roleid
    WHERE mo.rolname IN (SELECT role FROM readers)
  UNION ALL SELECT 'a reader has a member other than the executor: ' || mo.rolname || ' in ' || ro.rolname FROM pg_auth_members m JOIN pg_roles mo ON mo.oid = m.member JOIN pg_roles ro ON ro.oid = m.roleid
    WHERE ro.rolname IN (SELECT role FROM readers) AND mo.rolname <> current_user
  UNION ALL SELECT 'a reader owns an object: ' || r.role FROM readers r JOIN pg_roles o ON o.rolname = r.role
    WHERE EXISTS (SELECT 1 FROM pg_class WHERE relowner = o.oid) OR EXISTS (SELECT 1 FROM pg_proc WHERE proowner = o.oid) OR EXISTS (SELECT 1 FROM pg_namespace WHERE nspowner = o.oid)
  UNION ALL SELECT 'default privileges name a reader: ' || o.rolname FROM pg_default_acl d CROSS JOIN LATERAL aclexplode(d.defaclacl) a JOIN pg_roles o ON o.oid = a.grantee
    WHERE o.rolname IN (SELECT role FROM readers)
  UNION ALL SELECT 'unexpected table privilege: ' || r.role || ' ' || p.priv || ' on ' || t.relname FROM readers r CROSS JOIN rels t CROSS JOIN privs p
    WHERE t.relkind <> 'S' AND has_table_privilege(r.role, t.oid, p.priv) AND NOT (p.priv = 'SELECT' AND EXISTS (SELECT 1 FROM expected_table e WHERE e.role = r.role AND e.tbl = t.relname))
  UNION ALL SELECT 'table privilege missing: ' || e.role || ' SELECT on ' || e.tbl FROM expected_table e
    WHERE NOT has_table_privilege(e.role, 'vynvori_ledger.' || e.tbl, 'SELECT')
  UNION ALL SELECT 'unexpected column privilege: ' || r.role || ' ' || p.priv || ' on ' || t.relname || '.' || a.attname FROM readers r CROSS JOIN rels t JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum > 0 AND NOT a.attisdropped
    CROSS JOIN (VALUES ('SELECT'), ('INSERT'), ('UPDATE'), ('REFERENCES')) p(priv)
    WHERE t.relkind <> 'S' AND has_column_privilege(r.role, t.oid, a.attnum, p.priv)
      AND NOT (p.priv = 'SELECT' AND (EXISTS (SELECT 1 FROM expected_table e WHERE e.role = r.role AND e.tbl = t.relname) OR EXISTS (SELECT 1 FROM expected_column e WHERE e.role = r.role AND e.tbl = t.relname AND e.col = a.attname)))
  UNION ALL SELECT 'column privilege missing: ' || e.role || ' on ' || e.tbl || '.' || e.col FROM expected_column e
    WHERE NOT has_column_privilege(e.role, 'vynvori_ledger.' || e.tbl, e.col, 'SELECT')
  UNION ALL SELECT 'a reader can use a sequence: ' || r.role || ' ' || t.relname FROM readers r CROSS JOIN rels t
    WHERE t.relkind = 'S' AND (has_sequence_privilege(r.role, t.oid, 'USAGE') OR has_sequence_privilege(r.role, t.oid, 'SELECT') OR has_sequence_privilege(r.role, t.oid, 'UPDATE'))
  UNION ALL SELECT 'a reader holds a grant option: ' || o.rolname || ' on ' || t.relname FROM rels t CROSS JOIN LATERAL aclexplode(t.relacl) a JOIN pg_roles o ON o.oid = a.grantee
    WHERE o.rolname IN (SELECT role FROM readers) AND a.is_grantable
  UNION ALL SELECT 'a reader can execute a ledger function: ' || r.role || ' ' || f.proname FROM readers r CROSS JOIN pg_proc f JOIN pg_namespace n ON n.oid = f.pronamespace
    WHERE n.nspname = 'vynvori_ledger' AND has_function_privilege(r.role, f.oid, 'EXECUTE')
      AND f.proname NOT IN ('ledger_package_edge_allowed', 'promo_claim_edge_allowed', 'refinement_slot_edge_allowed')
  UNION ALL SELECT 'schema privilege differs: ' || r.role || ' ' || n.nspname || ' ' || p.priv FROM readers r CROSS JOIN pg_namespace n CROSS JOIN (VALUES ('USAGE'), ('CREATE')) p(priv)
    WHERE n.nspname NOT LIKE 'pg\_%' AND n.nspname <> 'information_schema' AND has_schema_privilege(r.role, n.oid, p.priv)
      AND NOT (p.priv = 'USAGE' AND n.nspname IN ('vynvori_ledger', 'public'))
  UNION ALL SELECT 'schema USAGE missing: ' || r.role FROM readers r WHERE NOT has_schema_privilege(r.role, 'vynvori_ledger', 'USAGE')
  UNION ALL SELECT 'a reader may create temporary tables: ' || r.role FROM readers r WHERE has_database_privilege(r.role, current_database(), 'TEMPORARY')
) problems ORDER BY problem;
```

The check is exact in both directions: a missing grant and a grant that is not in the proposal both appear as rows. It also covers role attributes, memberships, ownership, default privileges, grant options, every table, column and sequence of `vynvori_ledger`, `EXECUTE` on every ledger function (a default `PUBLIC` grant would show), every other schema, and `TEMPORARY`.

### Step 4: attach logins (outside the repository)

The three logins are created by the founder with passwords from the secret manager, never in a repository, each a different role from the executor and from each other. Create them with the platform's default `LOGIN` (a login must inherit its role, which is the default), then:

<!-- s10d-sql:attach_logins -->
```sql
BEGIN;
GRANT :"ledger_finder_reader" TO :"ledger_finder_login";
GRANT :"ledger_cost_reader" TO :"ledger_cost_login";
GRANT :"ledger_amounts_reader" TO :"ledger_amounts_login";
COMMIT;
```

### Step 5: logins state (must return zero rows)

<!-- s10d-sql:logins_state -->
```sql
WITH pairs(login, role) AS (VALUES (:'ledger_finder_login', :'ledger_finder_reader'), (:'ledger_cost_login', :'ledger_cost_reader'), (:'ledger_amounts_login', :'ledger_amounts_reader'))
SELECT problem FROM (
  SELECT 'login lacks its role: ' || login AS problem FROM pairs WHERE NOT pg_has_role(login, role, 'MEMBER')
  UNION ALL SELECT 'two logins are the same role: ' || a.login FROM pairs a JOIN pairs b ON a.login = b.login AND a.role <> b.role
  UNION ALL SELECT 'login is a member of another reader role: ' || p.login || ' in ' || ro.rolname FROM pairs p JOIN pg_roles lo ON lo.rolname = p.login JOIN pg_auth_members m ON m.member = lo.oid
    JOIN pg_roles ro ON ro.oid = m.roleid WHERE ro.rolname IN (SELECT role FROM pairs) AND ro.rolname <> p.role
  UNION ALL SELECT 'a role other than the three logins and the executor is a member of a reader role: ' || mo.rolname || ' in ' || ro.rolname FROM pg_auth_members m
    JOIN pg_roles ro ON ro.oid = m.roleid JOIN pg_roles mo ON mo.oid = m.member WHERE ro.rolname IN (SELECT role FROM pairs) AND mo.rolname <> current_user AND mo.rolname NOT IN (SELECT login FROM pairs)
  UNION ALL SELECT 'a login is too powerful: ' || l.rolname FROM pg_roles l WHERE l.rolname IN (SELECT login FROM pairs)
    AND (l.rolsuper OR l.rolcreaterole OR l.rolcreatedb OR l.rolreplication OR l.rolbypassrls OR NOT l.rolinherit OR NOT l.rolcanlogin
      OR pg_has_role(l.oid, 'pg_write_all_data', 'MEMBER') OR pg_has_role(l.oid, 'pg_read_all_data', 'MEMBER') OR pg_has_role(l.oid, 'pg_execute_server_program', 'MEMBER')
      OR pg_has_role(l.oid, 'pg_read_server_files', 'MEMBER') OR pg_has_role(l.oid, 'pg_write_server_files', 'MEMBER'))
  UNION ALL SELECT 'a login owns an object: ' || l.rolname FROM pg_roles l WHERE l.rolname IN (SELECT login FROM pairs)
    AND (EXISTS (SELECT 1 FROM pg_class WHERE relowner = l.oid) OR EXISTS (SELECT 1 FROM pg_proc WHERE proowner = l.oid) OR EXISTS (SELECT 1 FROM pg_namespace WHERE nspowner = l.oid))
) problems ORDER BY problem;
```

The variables are `ledger_finder_login`, `ledger_cost_login` and `ledger_amounts_login`. Rotate a password with the platform's own tool; detach a login with:

<!-- s10d-sql:detach_logins -->
```sql
BEGIN;
REVOKE :"ledger_finder_reader" FROM :"ledger_finder_login";
REVOKE :"ledger_cost_reader" FROM :"ledger_cost_login";
REVOKE :"ledger_amounts_reader" FROM :"ledger_amounts_login";
COMMIT;
```

## 4. Undo

Detach the logins first (the block above), then:

<!-- s10d-sql:drop_roles -->
```sql
BEGIN;
REVOKE ALL ON vynvori_ledger.credit_reservations, vynvori_ledger.ledger_entries, vynvori_ledger.vendor_cost_evidence FROM :"ledger_finder_reader", :"ledger_cost_reader", :"ledger_amounts_reader";
REVOKE ALL ON SCHEMA vynvori_ledger FROM :"ledger_finder_reader", :"ledger_cost_reader", :"ledger_amounts_reader";
DROP ROLE :"ledger_finder_reader";
DROP ROLE :"ledger_cost_reader";
DROP ROLE :"ledger_amounts_reader";
COMMIT;
```

The explicit table list means the executor needs to own only those three tables, not the whole schema. `REVOKE ALL` on them also removes the column-level grant of the amounts reader. Dropping the roles makes the three routes answer 503 `SUPPORT_NOT_CONFIGURED` once their connection strings are unset; unset them first. No ledger migration, row or function is touched by these blocks or by their undo.

## 5. Honest limits

1. Nothing here has run on a real database. The test runs the blocks as a non-superuser executor on a disposable PostgreSQL 16 that is owned by a superuser; a managed provider's own role model (pooler endpoints, `rds_superuser`-style roles) is the founder's rehearsal.
2. The reads are exercised over an empty ledger as the three real logins. The populated case (held, settled, released amounts, an orphan, a cost line) is `ledger-read-adapters.test.ts` with the same grants.
3. The web module sets `default_transaction_read_only=on` through the connection's `options` startup parameter, which a transaction pooler may reject: use each login's **direct** endpoint. A pooler that rejects it makes the ports fail closed.
4. A remote host needs `sslmode=require` or stronger in the connection string; the module refuses anything else, and refuses every other query parameter.
5. The proposal does not set a `statement_timeout` or `CONNECTION LIMIT` on the logins; the web module sets a five-second statement timeout and at most two connections per pool. A role-level limit is the founder's operations choice.
6. No password, host, database name or connection string is in this document.
7. Three pure ledger edge functions (`ledger_package_edge_allowed`, `promo_claim_edge_allowed`, `refinement_slot_edge_allowed`) keep `EXECUTE` for PUBLIC by ledger migrations 0004 and 0007, because CHECK constraints call them as the invoking role. They touch no table and expose nothing; the `end_state` block lists exactly these three as the accepted exception, so any other function a reader can run is reported.
