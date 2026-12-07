import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { Client } from "pg";
import { connectLedgerReadPorts } from "../src/ledger-read-ports";
import { assertDisposableTarget, databaseFor, dropLedger, freshLedger, ledgerTarget } from "./ledger-fixture";

/**
 * M8a SA10d follow-up: the executable proof of docs/implementation/M8a-Ledger-Read-Roles-Proposal.md. The SQL blocks are read from the document and executed VERBATIM
 * (after psql-style variable substitution) as a NON-SUPERUSER executor that owns the ledger schema and the three tables, as on a managed database. The three reads then
 * run as REAL logins (random passwords generated here, never stored). Every value is SYNTHETIC. Database tests count only when CI's db-integration job runs them.
 */
const PROPOSAL_URL = new URL("../../../docs/implementation/M8a-Ledger-Read-Roles-Proposal.md", import.meta.url);
const BLOCK_NAMES = ["preconditions", "roles", "privileges", "end_state", "attach_logins", "logins_state", "detach_logins", "drop_roles"] as const;
type BlockName = (typeof BLOCK_NAMES)[number];
const VARIABLES = ["ledger_finder_reader", "ledger_cost_reader", "ledger_amounts_reader", "ledger_finder_login", "ledger_cost_login", "ledger_amounts_login"] as const;
type Vars = Record<(typeof VARIABLES)[number], string>;

function blocks(text = readFileSync(PROPOSAL_URL, "utf8")): Map<BlockName, string> {
  const out = new Map<BlockName, string>();
  for (const match of text.matchAll(/<!-- s10d-sql:([a-z_]+) -->\n```sql\n([\s\S]*?)\n```/g)) {
    const name = match[1] as BlockName;
    if (!(BLOCK_NAMES as readonly string[]).includes(name)) throw new Error("unknown block " + name);
    if (out.has(name)) throw new Error("duplicate block " + name);
    out.set(name, match[2]!);
  }
  return out;
}
function render(sql: string, vars: Partial<Vars>): string {
  if (sql.includes("$")) throw new Error("dollar quoting is not allowed in a proposal block");
  const out = sql.replace(/:(["'])([a-z_]+)\1/g, (_, quote: string, name: string) => {
    const value = (vars as Record<string, string | undefined>)[name];
    if (value === undefined) throw new Error("unset variable " + name);
    return quote === '"' ? '"' + value.replace(/"/g, '""') + '"' : "'" + value.replace(/'/g, "''") + "'";
  });
  if (/:["'][a-z_]/.test(out)) throw new Error("unsubstituted variable");
  return out;
}

test("SA10d-DOC: the ledger read roles proposal parses, names every block once, uses only known variables, and holds no secret", () => {
  const text = readFileSync(PROPOSAL_URL, "utf8");
  assert.match(text, /PROPOSAL, NOT APPLIED/);
  const parsed = blocks(text);
  assert.deepEqual([...parsed.keys()].sort(), [...BLOCK_NAMES].sort());
  const vars = Object.fromEntries(VARIABLES.map(name => [name, name])) as Vars;
  for (const [name, sql] of parsed) { assert.doesNotThrow(() => render(sql, vars), name); assert.ok(!/\bPASSWORD\b/i.test(sql), name + " sets no password"); }
  assert.doesNotMatch(text, /postgres(ql)?:\/\/[^\s<]*:[^\s<@]+@/, "no connection string with a password");
  assert.doesNotMatch(text, /\bPASSWORD\s+'/i);
  for (const name of ["M8A_LEDGER_FINDER_DATABASE_URL", "M8A_LEDGER_COST_DATABASE_URL", "M8A_LEDGER_AMOUNTS_DATABASE_URL"]) assert.ok(text.includes(name), name);
  // the support proposal links here, so the held ledger side is traceable
  assert.match(readFileSync(new URL("../../../docs/implementation/M8a-Runtime-Grants-Proposal.md", import.meta.url), "utf8"), /M8a-Ledger-Read-Roles-Proposal\.md/);
});

test("SA10d-G: the proposal executed as a non-superuser executor; the three reads as real logins; each deviation is detected and undone; undo and drop", { skip: ledgerTarget.skip }, async t => {
  assert.ok(ledgerTarget.url, "CI_REQUIRE_PG_TESTS=1 requires M7_TEST_POSTGRES_URL or M2_CREATIVE_DATABASE_URL");
  const name = "readroles", database = databaseFor(name);
  const superuser: Client = await freshLedger(name);
  const suffix = randomUUID().replace(/-/g, "").slice(0, 10);
  const vars: Vars = {
    ledger_finder_reader: `rr_find_${suffix}`, ledger_cost_reader: `rr_cost_${suffix}`, ledger_amounts_reader: `rr_amt_${suffix}`,
    ledger_finder_login: `rr_find_login_${suffix}`, ledger_cost_login: `rr_cost_login_${suffix}`, ledger_amounts_login: `rr_amt_login_${suffix}`,
  };
  const executorName = `rr_exec_${suffix}`, secrets = new Map<string, string>();
  const secret = (role: string) => { if (!secrets.has(role)) secrets.set(role, randomBytes(18).toString("hex")); return secrets.get(role)!; };
  const urlAs = (role: string) => { const url = assertDisposableTarget(ledgerTarget.url!, database); url.pathname = "/" + database; url.username = role; url.password = secret(role); return url.toString(); };
  const clients: Client[] = [];
  const connectAs = async (role: string) => { const c = new Client({ connectionString: urlAs(role) }); await c.connect(); clients.push(c); return c; };
  const parsed = blocks();
  const sql = (blockName: BlockName) => render(parsed.get(blockName)!, vars);
  const rows = async (client: Client, blockName: BlockName) => (await client.query(sql(blockName))).rows.map(r => String((r as { problem: string }).problem));
  const denied = (error: unknown) => (error as { code?: string }).code === "42501";
  try {
    // Fixture (superuser only): a non-superuser executor that owns the ledger schema and the three tables; the database-wide TEMP revoke the other proposals run in their step 2.
    await superuser.query(`REVOKE TEMPORARY ON DATABASE ${database} FROM PUBLIC`);
    await superuser.query(`CREATE ROLE ${executorName} LOGIN PASSWORD '${secret(executorName)}' NOSUPERUSER CREATEROLE`);
    await superuser.query(`ALTER SCHEMA vynvori_ledger OWNER TO ${executorName}`);
    for (const table of ["credit_reservations", "ledger_entries", "vendor_cost_evidence"]) await superuser.query(`ALTER TABLE vynvori_ledger.${table} OWNER TO ${executorName}`);
    for (const login of [vars.ledger_finder_login, vars.ledger_cost_login, vars.ledger_amounts_login]) await superuser.query(`CREATE ROLE ${login} LOGIN PASSWORD '${secret(login)}' NOSUPERUSER`);
    const executor = await connectAs(executorName);
    const restore = async () => {
      await executor.query(`REVOKE ALL ON vynvori_ledger.credit_reservations, vynvori_ledger.ledger_entries, vynvori_ledger.vendor_cost_evidence FROM ${[vars.ledger_finder_reader, vars.ledger_cost_reader, vars.ledger_amounts_reader].join(", ")}`);
      await executor.query(sql("privileges"));
    };

    await t.test("S10D-G1: preconditions return zero rows before the apply, and name the problem for a superuser executor", async () => {
      assert.deepEqual(await rows(executor, "preconditions"), []);
      const asSuper = await rows(superuser, "preconditions");
      assert.ok(asSuper.some(p => /superuser/.test(p)), asSuper.join("; "));
    });

    await t.test("S10D-G2: roles and privileges apply verbatim as the executor, and the end state is exact (zero rows)", async () => {
      await executor.query(sql("roles"));
      await executor.query(sql("privileges"));
      assert.deepEqual(await rows(executor, "end_state"), []);
      assert.ok((await rows(executor, "preconditions")).some(p => /role already exists/.test(p)), "a second run is refused by the preconditions");
    });

    await t.test("S10D-G3: logins attach, the logins check is clean, and each login reads exactly its own thing", async () => {
      await executor.query(sql("attach_logins"));
      assert.deepEqual(await rows(executor, "logins_state"), []);
      const finder = await connectAs(vars.ledger_finder_login), cost = await connectAs(vars.ledger_cost_login), amounts = await connectAs(vars.ledger_amounts_login);
      await finder.query("SELECT count(*) FROM vynvori_ledger.credit_reservations"); await finder.query("SELECT count(*) FROM vynvori_ledger.ledger_entries");
      await assert.rejects(finder.query("SELECT count(*) FROM vynvori_ledger.vendor_cost_evidence"), denied);
      await assert.rejects(finder.query("SELECT count(*) FROM vynvori_ledger.wallets"), denied);
      await cost.query("SELECT count(*) FROM vynvori_ledger.vendor_cost_evidence");
      await assert.rejects(cost.query("SELECT count(*) FROM vynvori_ledger.credit_reservations"), denied);
      await amounts.query("SELECT user_id, operation_id, state, hold_units, charge_units FROM vynvori_ledger.credit_reservations");
      await assert.rejects(amounts.query("SELECT * FROM vynvori_ledger.credit_reservations"), denied);
      await assert.rejects(amounts.query("SELECT count(*) FROM vynvori_ledger.ledger_entries"), denied);
      for (const client of [finder, cost, amounts]) {
        await assert.rejects(client.query("INSERT INTO vynvori_ledger.vendor_cost_evidence DEFAULT VALUES"), denied);
        await assert.rejects(client.query("CREATE TEMP TABLE x (a int)"), denied);
        await assert.rejects(client.query("CREATE TABLE public.x (a int)"), denied);
      }
      const functions = (await superuser.query("SELECT p.oid::regprocedure::text AS f FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'vynvori_ledger' AND p.prokind = 'f' LIMIT 3")).rows as { f: string }[];
      assert.ok(functions.length > 0);
      for (const { f } of functions) for (const client of [finder, cost, amounts]) assert.equal((await client.query("SELECT has_function_privilege(current_user, $1::regprocedure, 'EXECUTE') AS ok", [f])).rows[0].ok, false, f);
    });

    await t.test("S10D-G4: the web module's three ports run over the real logins (read-only sessions) on an empty ledger, and refuse one login twice", async () => {
      const ports = connectLedgerReadPorts({ finder: urlAs(vars.ledger_finder_login), cost: urlAs(vars.ledger_cost_login), amounts: urlAs(vars.ledger_amounts_login) });
      try {
        assert.deepEqual(await ports.finder!.findOrphans(new Date(Date.now() + 3_600_000)), { orphans: [], truncated: false });
        assert.deepEqual(await ports.cost!.costFor("op-readroles"), []);
        assert.deepEqual(await ports.amounts!.amountsFor(randomUUID(), "op-readroles"), { heldUnits: 0, settledUnits: 0, releasedUnits: 0 });
      } finally { await ports.close(); }
      assert.throws(() => connectLedgerReadPorts({ finder: urlAs(vars.ledger_finder_login), cost: urlAs(vars.ledger_finder_login) }), /different database roles/);
    });

    await t.test("S10D-G5: the end-state and logins checks detect deliberate deviations, one at a time, and each is undone", async () => {
      const reader = vars.ledger_cost_reader, amounts = vars.ledger_amounts_reader, finder = vars.ledger_finder_reader;
      const extraColumn = ((await superuser.query("SELECT attname FROM pg_attribute WHERE attrelid = 'vynvori_ledger.credit_reservations'::regclass AND attnum > 0 AND NOT attisdropped AND attname NOT IN ('user_id','operation_id','state','hold_units','charge_units') ORDER BY attnum LIMIT 1")).rows[0] as { attname: string }).attname;
      const aFunction = ((await superuser.query("SELECT p.oid::regprocedure::text AS f FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'vynvori_ledger' AND p.prokind = 'f' ORDER BY p.oid LIMIT 1")).rows[0] as { f: string }).f;
      type Deviation = { label: string; as: Client; apply: string; undo: string; expect: RegExp; block?: BlockName };
      const deviations: Deviation[] = [
        { label: "write privilege", as: executor, apply: `GRANT INSERT ON vynvori_ledger.vendor_cost_evidence TO ${reader}`, undo: `REVOKE INSERT ON vynvori_ledger.vendor_cost_evidence FROM ${reader}`, expect: /unexpected table privilege: .* INSERT/ },
        { label: "table-level select for the narrow reader", as: executor, apply: `GRANT SELECT ON vynvori_ledger.credit_reservations TO ${amounts}`, undo: `REVOKE SELECT ON vynvori_ledger.credit_reservations FROM ${amounts}`, expect: /unexpected table privilege: .* SELECT on credit_reservations/ },
        { label: "extra column", as: executor, apply: `GRANT SELECT (${extraColumn}) ON vynvori_ledger.credit_reservations TO ${amounts}`, undo: `REVOKE SELECT (${extraColumn}) ON vynvori_ledger.credit_reservations FROM ${amounts}`, expect: /unexpected column privilege/ },
        { label: "second table for the cost reader", as: executor, apply: `GRANT SELECT ON vynvori_ledger.ledger_entries TO ${reader}`, undo: `REVOKE SELECT ON vynvori_ledger.ledger_entries FROM ${reader}`, expect: /unexpected table privilege: .* SELECT on ledger_entries/ },
        { label: "grant option", as: executor, apply: `GRANT SELECT ON vynvori_ledger.ledger_entries TO ${finder} WITH GRANT OPTION`, undo: `REVOKE GRANT OPTION FOR SELECT ON vynvori_ledger.ledger_entries FROM ${finder}`, expect: /grant option/ },
        { label: "execute on a ledger function", as: superuser, apply: `GRANT EXECUTE ON FUNCTION ${aFunction} TO ${reader}`, undo: `REVOKE EXECUTE ON FUNCTION ${aFunction} FROM ${reader}`, expect: /can execute a ledger function/ },
        { label: "role membership", as: superuser, apply: `GRANT pg_read_all_data TO ${finder}`, undo: `REVOKE pg_read_all_data FROM ${finder}`, expect: /a reader is a member of another role/ },
        { label: "reader can log in", as: superuser, apply: `ALTER ROLE ${finder} LOGIN`, undo: `ALTER ROLE ${finder} NOLOGIN`, expect: /role attributes/ },
        { label: "temporary tables", as: superuser, apply: `GRANT TEMPORARY ON DATABASE ${database} TO PUBLIC`, undo: `REVOKE TEMPORARY ON DATABASE ${database} FROM PUBLIC`, expect: /may create temporary tables/ },
        { label: "login with an admin data role", as: superuser, apply: `GRANT pg_write_all_data TO ${vars.ledger_cost_login}`, undo: `REVOKE pg_write_all_data FROM ${vars.ledger_cost_login}`, expect: /a login is too powerful/, block: "logins_state" },
        { label: "login in another reader role", as: superuser, apply: `GRANT ${finder} TO ${vars.ledger_cost_login}`, undo: `REVOKE ${finder} FROM ${vars.ledger_cost_login}`, expect: /login is a member of another reader role/, block: "logins_state" },
      ];
      // end_state describes the roles BEFORE the logins attach, so its deviations run detached; the logins checks run attached.
      await executor.query(sql("detach_logins"));
      assert.deepEqual(await rows(executor, "end_state"), [], "detached baseline");
      for (const d of deviations) {
        const attached = d.block === "logins_state";
        if (attached) await executor.query(sql("attach_logins"));
        await d.as.query(d.apply);
        try { assert.ok((await rows(executor, d.block ?? "end_state")).some(p => d.expect.test(p)), d.label); }
        finally { await d.as.query(d.undo); }
        if (d.label === "table-level select for the narrow reader") await restore();
        assert.deepEqual(await rows(executor, d.block ?? "end_state"), [], `${d.label} is undone`);
        if (attached) await executor.query(sql("detach_logins"));
      }
      await executor.query(sql("attach_logins"));
      assert.deepEqual(await rows(executor, "logins_state"), []);
    });

    await t.test("S10D-G6: detach and drop undo the proposal; the preconditions are clean again and no ledger object changed", async () => {
      const ledgerObjects = async () => JSON.stringify((await superuser.query("SELECT (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'vynvori_ledger')::int AS relations, (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'vynvori_ledger')::int AS functions, (SELECT count(*) FROM vynvori_ledger.ledger_entries)::int AS entries")).rows[0]);
      const before = await ledgerObjects();
      await executor.query(sql("detach_logins"));
      await executor.query(sql("drop_roles"));
      assert.deepEqual(await rows(executor, "preconditions"), []);
      assert.equal(await ledgerObjects(), before);
      assert.equal((await superuser.query("SELECT count(*)::int AS n FROM pg_roles WHERE rolname = ANY($1)", [[vars.ledger_finder_reader, vars.ledger_cost_reader, vars.ledger_amounts_reader]])).rows[0].n, 0);
    });
  } finally {
    for (const client of clients) await client.end().catch(() => undefined);
    await superuser.end().catch(() => undefined);
    await dropLedger(name).catch(() => undefined);
    // The roles are cluster-wide: drop the fixture's executor and logins once the database (and everything they own) is gone.
    const admin = assertDisposableTarget(ledgerTarget.url!, database); admin.pathname = "/postgres";
    const adminClient = new Client({ connectionString: admin.toString() });
    await adminClient.connect().then(async () => {
      for (const role of [executorName, vars.ledger_finder_login, vars.ledger_cost_login, vars.ledger_amounts_login, vars.ledger_finder_reader, vars.ledger_cost_reader, vars.ledger_amounts_reader]) await adminClient.query(`DROP ROLE IF EXISTS ${role}`).catch(() => undefined);
    }, () => undefined);
    await adminClient.end().catch(() => undefined);
  }
});
