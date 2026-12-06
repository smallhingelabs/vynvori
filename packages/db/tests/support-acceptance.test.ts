import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { Client, Pool } from "pg";
import { addCustomerEvidence, assignCase, getCaseForStaff, getCustomerCase, listCasesForStaff, listCustomerCases, openCustomerCase, openSystemCase, transitionCase } from "../src/support-cases";
import { getNoticeLogForStaff, listCustomerNotices } from "../src/support-notifications";
import { consumeSupportRate, pruneSupportRate } from "../src/support-rate";
import { assertDisposableTarget, databaseFor, dropSupport, freshSupport, supportTarget } from "./support-fixture";
import { insertProfile, q, seedStaff, STORE, TEST_LIMITS } from "./support-cases-fixture";

/**
 * M8a SA13 (M8a-Plan.md §7 SA13, §9): the acceptance suite and the executable proof of docs/implementation/M8a-Runtime-Grants-Proposal.md.
 *
 * The proposal's SQL blocks are read from the document and executed VERBATIM (after psql-style variable substitution) as a NON-SUPERUSER
 * executor that owns the migrated support objects, as on a managed database. Every library call then runs as a REAL login (random password
 * generated here, never stored) that holds only one proposal role. The superuser fixture connection only creates the executor and the logins,
 * moves ownership of the migrated objects to the executor, seeds profiles and staff grants through the operator commands, and reads the catalog.
 * Every unit value is SYNTHETIC; nothing here is a product value.
 *
 * Test names carry the ids of the evidence matrix (M8a-Evidence.md): S13-G* for the grants proposal, S13-A* for the section 9 acceptance rows.
 */

const PROPOSAL_URL = new URL("../../../docs/implementation/M8a-Runtime-Grants-Proposal.md", import.meta.url);
const EVIDENCE_URL = new URL("../../../docs/implementation/M8a-Evidence.md", import.meta.url);
const BLOCK_NAMES = ["preconditions", "roles", "privileges", "reown", "end_state", "attach_logins", "logins_state", "detach_logins", "reown_back", "drop_roles"] as const;
type BlockName = (typeof BLOCK_NAMES)[number];
const CHECK_BLOCKS: readonly BlockName[] = ["preconditions", "end_state", "logins_state"];
const ROLE_VARIABLES = ["support_definer", "support_runtime", "support_worker", "support_pruner", "support_monitor", "support_operator"] as const;
const LOGIN_VARIABLES = ["support_runtime_login", "support_worker_login", "support_pruner_login", "support_monitor_login", "support_operator_login"] as const;
type Vars = Record<(typeof ROLE_VARIABLES)[number] | (typeof LOGIN_VARIABLES)[number] | "support_database", string>;

/** Extracts the `<!-- s13-sql:NAME -->` fenced blocks. Duplicate or unknown names are a test failure, not a silent pick. */
function proposalBlocks(text = readFileSync(PROPOSAL_URL, "utf8")): Map<BlockName, string> {
  const blocks = new Map<BlockName, string>();
  for (const match of text.matchAll(/<!-- s13-sql:([a-z_]+) -->\n```sql\n([\s\S]*?)\n```/g)) {
    const name = match[1] as BlockName;
    if (!(BLOCK_NAMES as readonly string[]).includes(name)) throw new Error("unknown block " + name);
    if (blocks.has(name)) throw new Error("duplicate block " + name);
    blocks.set(name, match[2]!);
  }
  return blocks;
}
/** psql-equivalent substitution for blocks without dollar quoting: :"name" -> quoted identifier, :'name' -> quoted literal. */
function renderBlock(sql: string, vars: Partial<Vars>): string {
  if (sql.includes("$")) throw new Error("dollar quoting or parameters are not allowed in a proposal block (psql would not substitute inside them)");
  const out = sql.replace(/:(["'])([a-z_]+)\1/g, (_, quote: string, name: string) => {
    const value = (vars as Record<string, string | undefined>)[name];
    if (value === undefined) throw new Error("unset variable " + name);
    return quote === '"' ? '"' + value.replace(/"/g, '""') + '"' : "'" + value.replace(/'/g, "''") + "'";
  });
  if (/:["'][a-z_]/.test(out)) throw new Error("unsubstituted variable");
  return out;
}

// ---- traceability: evidence matrix rows -> tests that exist (title substrings, checked against the named file) ---------------------
type Row = { id: string; tests: readonly (readonly [file: string, title: string])[] };
const ACC = "support-acceptance.test.ts";
const EVIDENCE_ROWS: readonly Row[] = [
  { id: "S13-G1", tests: [[ACC, "S13-G1"]] }, { id: "S13-G2", tests: [[ACC, "S13-G2"]] }, { id: "S13-G3", tests: [[ACC, "S13-G3"]] }, { id: "S13-G4", tests: [[ACC, "S13-G4"]] },
  { id: "S13-G5", tests: [[ACC, "S13-G5"]] }, { id: "S13-G6", tests: [[ACC, "S13-G6"]] }, { id: "S13-G7", tests: [[ACC, "S13-G7"]] }, { id: "S13-G7b", tests: [[ACC, "S13-G7b"]] }, { id: "S13-G8", tests: [[ACC, "S13-G8"]] }, { id: "S13-G9", tests: [[ACC, "S13-G9"]] },
  { id: "ACC-35", tests: [["support-cases.test.ts", "the state graph through the library"], ["support-notifications.test.ts", "a case writes its notice in the same statement as the event"], ["support-monitors.test.ts", "a provider_unknown case closed without a reconciliation decision is found"], [ACC, "S13-A35"]] },
  { id: "ACC-36", tests: [] },
  { id: "ACC-31", tests: [[ACC, "S13-A31"]] },
  { id: "ACC-15", tests: [["support-reconciliation.test.ts", "has no timer, retry or provider call"], ["support-notifications.test.ts", "an unknown transport outcome is recorded, never retried by code"], [ACC, "S13-A15"]] },
  { id: "ACC-11", tests: [["support-reconciliation.test.ts", "reconciled_uncharged_failure: the WHOLE hold returns to available"]] },
  { id: "ACC-23", tests: [["support-concurrency.test.ts", "the same intake key from many requests creates exactly one case"], ["support-cases.test.ts", "staff idempotency: the same key and payload replays"], ["support-remedies.test.ts", "PE6-24: 12 concurrent identical authorizations"]] },
  { id: "ACC-22", tests: [["support-cases.test.ts", "customer reads: owner only"], ["support-cases.test.ts", "staff authority is checked fresh in the database"], ["support-staff.test.ts", "self-resource denial: nobody acts on a resource owned by their own profile"], ["support-staff.test.ts", "a signed staff assertion proves who"]] },
  { id: "ACC-07", tests: [["support-quarantine.test.ts", "confirmed_threat: the asset stays quarantined for good"]] },
  { id: "ACC-34", tests: [["support-cases.test.ts", "the customer wording is fixed, total, and carries no promise"], ["support-remedies.test.ts", "(PE6-25)"]] },
  { id: "CF-28", tests: [["support-staff.test.ts", "duty separation end to end"], ["support-cases.test.ts", "staff authority is checked fresh in the database"]] },
  { id: "PE6-17", tests: [["support-remedies.test.ts", "denials are one code and leave no remedy"]] },
  { id: "PE6-18", tests: [["support-remedies.test.ts", "PE6-18: a remedy needs an authorized step-up actor"]] },
  { id: "PE6-24", tests: [["support-remedies.test.ts", "PE6-24: 12 concurrent identical authorizations"]] },
  { id: "PE6-25", tests: [["support-remedies.test.ts", "(PE6-25)"]] },
];

test("S13-DOC: the grants proposal is complete, parses, renders like psql, names only real migrations, and holds no secret or value", () => {
  const text = readFileSync(PROPOSAL_URL, "utf8");
  assert.match(text, /PROPOSAL, NOT APPLIED/, "the document says it is a proposal, not applied");
  const blocks = proposalBlocks(text);
  assert.deepEqual([...blocks.keys()], [...BLOCK_NAMES], "every block present, in runbook order");
  const vars = Object.fromEntries([...ROLE_VARIABLES, ...LOGIN_VARIABLES, "support_database"].map(name => [name, name + "_x"])) as Vars;
  for (const [name, sql] of blocks) {
    assert.doesNotMatch(renderBlock(sql, vars), /:["'][a-z_]/, name);
    assert.doesNotMatch(sql, /\bCASCADE\b|\bTRUNCATE\b|\bDROP\s+(TABLE|SCHEMA|FUNCTION|DATABASE)\b|\bDELETE\s+FROM\b|\bALTER\s+ROLE\b|PASSWORD/, `${name}: nothing destructive, no password, no role alteration`);
    if (!CHECK_BLOCKS.includes(name)) assert.doesNotMatch(sql, /(?<!NO)SUPERUSER|(?<!NO)BYPASSRLS|(?<!NO)REPLICATION|(?<!NO)CREATEDB|(?<!NO)CREATEROLE|(?<!NO)LOGIN\b/, `${name}: no dangerous role attribute`);
  }
  // Journal pin equals the plan.
  const plan = JSON.parse(readFileSync(new URL("../support-migrations/plan.json", import.meta.url), "utf8")) as { migrations: { file: string; sha256: string }[] };
  for (const migration of plan.migrations) assert.ok(blocks.get("preconditions")!.includes(`'${migration.file}','${migration.sha256}'`), "journal pin " + migration.file);
  // No real value: no password, connection string or key, and no limit assignment.
  assert.doesNotMatch(text, /postgres(ql)?:\/\/|PASSWORD\s+'|sk_(live|test)_|BEGIN (RSA|PRIVATE)|M8A_[A-Z_]+=\d/i);
  assert.match(text, /No role password is in this document/);
  // Every function and table the privileges block names exists in a migration.
  const migrationText = plan.migrations.map(m => readFileSync(new URL("../support-migrations/" + m.file, import.meta.url), "utf8")).join("\n");
  const privileges = blocks.get("privileges")!;
  const functions = new Set([...privileges.matchAll(/GRANT EXECUTE ON FUNCTION vynvori_support\.([a-z_]+)\(/g)].map(m => m[1]!));
  assert.ok(functions.size >= 30, "the proposal grants the runtime, worker, pruner, monitor and operator commands");
  for (const name of functions) assert.match(migrationText, new RegExp(`CREATE (OR REPLACE )?FUNCTION vynvori_support\\.${name}\\(`), "function " + name);
  const tables = new Set<string>();
  for (const statement of privileges.matchAll(/GRANT (?:SELECT|INSERT|UPDATE|DELETE)[A-Z, ]* ON ([^;]*?)\s+TO /g)) for (const table of statement[1]!.matchAll(/vynvori_support\.([a-z_]+)/g)) tables.add(table[1]!);
  assert.ok(tables.size === 22, "all 22 support tables are named: " + tables.size);
  for (const name of tables) assert.match(migrationText, new RegExp(`CREATE TABLE vynvori_support\\.${name}\\b`), "table " + name);
  // The runtime, worker and pruner are never granted a table privilege.
  assert.ok(!/GRANT\s+(SELECT|INSERT|UPDATE|DELETE)[^;]*TO\s+:"support_(runtime|worker|pruner)"/.test(privileges), "no table privilege to the runtime, worker or pruner");
  assert.ok(!/GRANT[^;]*\bTO\s+PUBLIC\b/.test(privileges), "nothing is granted to PUBLIC");
});

test("S13-DOC: every evidence row names tests that exist, and the evidence record lists every row with an explicit NOT RUN column", () => {
  const evidence = readFileSync(EVIDENCE_URL, "utf8");
  assert.match(evidence, /NOT RUN/, "explicit NOT RUN column");
  for (const row of EVIDENCE_ROWS) {
    assert.ok(evidence.includes(row.id), "the evidence record mentions " + row.id);
    for (const [file, title] of row.tests) assert.ok(readFileSync(new URL("./" + file, import.meta.url), "utf8").includes(title), `${row.id}: ${file} has a test titled with "${title}"`);
  }
  assert.match(evidence, /ACC-36[^\n]*BLOCKED/, "ACC-36 stays BLOCKED and has no test");
});

test("S13-A15: no support module calls a provider, sets a timer or loops forever; unknown outcomes reach a human (static)", () => {
  for (const file of ["support-cases", "support-notifications", "support-reconciliation", "support-remedies", "support-quarantine", "support-rate", "support-staff"]) {
    const code = readFileSync(new URL(`../src/${file}.ts`, import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
    assert.doesNotMatch(code, /\bfetch\(|\bsetTimeout\(|\bsetInterval\(|\bwhile\s*\(true\)|from\s+["'](stripe|openai|@anthropic-ai|@fal-ai|undici|axios|node:https?)/, file + " calls no provider and has no timer or loop");
  }
});

// ---- Postgres ----------------------------------------------------------------------------------------------------------------------

const sqlstate = (code: string, pattern?: RegExp) => (error: unknown) => (error as { code?: string }).code === code && (pattern ? pattern.test((error as Error).message) : true);
const SNAPSHOT_SQL = `
  SELECT 'fn' AS k, p.oid::regprocedure::text AS obj, pg_get_userbyid(p.proowner)::text AS owner, coalesce((SELECT string_agg(coalesce(r.rolname, 'PUBLIC') || ':' || a.privilege_type, ',' ORDER BY coalesce(r.rolname, 'PUBLIC'), a.privilege_type)
    FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a LEFT JOIN pg_roles r ON r.oid = a.grantee WHERE a.grantee <> p.proowner), '') AS acl
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'vynvori_support'
  UNION ALL SELECT 'tbl', c.relname, pg_get_userbyid(c.relowner)::text, coalesce((SELECT string_agg(coalesce(r.rolname, 'PUBLIC') || ':' || a.privilege_type, ',' ORDER BY coalesce(r.rolname, 'PUBLIC'), a.privilege_type)
    FROM aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a LEFT JOIN pg_roles r ON r.oid = a.grantee WHERE a.grantee <> c.relowner), '')
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'vynvori_support' AND c.relkind = 'r'
  UNION ALL SELECT 'schema', n.nspname, pg_get_userbyid(n.nspowner)::text, coalesce((SELECT string_agg(coalesce(r.rolname, 'PUBLIC') || ':' || a.privilege_type, ',' ORDER BY coalesce(r.rolname, 'PUBLIC'), a.privilege_type)
    FROM aclexplode(coalesce(n.nspacl, acldefault('n', n.nspowner))) a LEFT JOIN pg_roles r ON r.oid = a.grantee WHERE a.grantee <> n.nspowner), '')
    FROM pg_namespace n WHERE n.nspname = 'vynvori_support'
  ORDER BY 1, 2`;

test("S13-G: the grants proposal executed as a non-superuser executor, the runtime flows as real logins, deviation detection, undo and rollback (Postgres)", { skip: supportTarget.skip }, async t => {
  assert.ok(supportTarget.url, "CI_REQUIRE_PG_TESTS=1 requires M8A_TEST_POSTGRES_URL or M2_CREATIVE_DATABASE_URL");
  const database = databaseFor("acceptance"), suffix = randomBytes(5).toString("hex");
  const admin: Client = await freshSupport("acceptance");
  const exec = "m8a13_exec_" + suffix;
  const vars: Vars = {
    support_database: database,
    support_definer: "m8a13_def_" + suffix, support_runtime: "m8a13_rt_" + suffix, support_worker: "m8a13_wk_" + suffix, support_pruner: "m8a13_pr_" + suffix, support_monitor: "m8a13_mon_" + suffix, support_operator: "m8a13_op_" + suffix,
    support_runtime_login: "m8a13_rtl_" + suffix, support_worker_login: "m8a13_wkl_" + suffix, support_pruner_login: "m8a13_prl_" + suffix, support_monitor_login: "m8a13_monl_" + suffix, support_operator_login: "m8a13_opl_" + suffix,
  };
  const variantLogin = "m8a13_var_" + suffix;
  const roles = [exec, ...ROLE_VARIABLES.map(v => vars[v]), ...LOGIN_VARIABLES.map(v => vars[v]), variantLogin];
  const passwords: Record<string, string> = Object.fromEntries([...LOGIN_VARIABLES.map(v => vars[v]), variantLogin].map(login => [login, randomBytes(24).toString("hex")]));
  const blocks = proposalBlocks();
  const pools: Pool[] = [];
  try {
    // The executor owns the migrated objects and the database (a managed database's migration owner). The superuser only moves ownership.
    await admin.query(`CREATE ROLE ${q(exec)} NOLOGIN NOSUPERUSER CREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS`);
    await admin.query(`ALTER DATABASE ${q(database)} OWNER TO ${q(exec)}`);
    await admin.query(`DO $do$ DECLARE r record; BEGIN
      FOR r IN SELECT nspname FROM pg_namespace WHERE nspname IN ('vynvori_support', 'vynvori_support_migrations') LOOP EXECUTE format('ALTER SCHEMA %I OWNER TO ${exec}', r.nspname); END LOOP;
      FOR r IN SELECT n.nspname, c.relname, c.relkind FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname IN ('vynvori_support', 'vynvori_support_migrations') AND c.relkind IN ('r', 'S', 'v')
        LOOP EXECUTE format('ALTER %s %I.%I OWNER TO ${exec}', CASE r.relkind WHEN 'S' THEN 'SEQUENCE' WHEN 'v' THEN 'VIEW' ELSE 'TABLE' END, r.nspname, r.relname); END LOOP;
      FOR r IN SELECT p.oid::regprocedure::text AS sig FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'vynvori_support' LOOP EXECUTE format('ALTER FUNCTION %s OWNER TO ${exec}', r.sig); END LOOP;
    END $do$`);
    const asExec = async (sql: string) => {
      await admin.query(`SET ROLE ${q(exec)}`);
      try { return await admin.query(sql) as unknown as { rows: Record<string, unknown>[] }; }
      catch (error) { await admin.query("ROLLBACK").catch(() => undefined); throw error; }
      finally { await admin.query("RESET ROLE"); }
    };
    const block = (name: BlockName) => asExec(renderBlock(blocks.get(name)!, vars));
    const problems = async (name: "preconditions" | "end_state" | "logins_state") => ((await block(name)).rows as { problem: string }[]).map(row => row.problem);
    // Step 6 runs BEFORE the logins are attached; afterwards its membership rows are the logins themselves (step 7's own check covers them), nothing else may remain.
    const endStateWithLogins = async () => (await problems("end_state")).filter(p => !LOGIN_VARIABLES.some(v => p.endsWith(" / " + vars[v])));
    const snapshot = async () => (await admin.query(SNAPSHOT_SQL)).rows as { k: string; obj: string; owner: string; acl: string }[];
    const before = await snapshot();
    const lastDigest = (JSON.parse(readFileSync(new URL("../support-migrations/plan.json", import.meta.url), "utf8")) as { migrations: { sha256: string }[] }).migrations.at(-1)!.sha256;

    await t.test("S13-G1: preconditions return zero rows before the apply, and refuse a superuser executor, a pre-existing role and a drifted journal", async () => {
      assert.deepEqual(await problems("preconditions"), []);
      const asSuperuser = (await admin.query(renderBlock(blocks.get("preconditions")!, vars))).rows.map((row: { problem: string }) => row.problem);
      assert.ok(asSuperuser.includes("executor is a superuser"), "a superuser executor is refused");
      await admin.query(`CREATE ROLE ${q(vars.support_runtime)} NOLOGIN`);
      assert.ok((await problems("preconditions")).includes("role exists already: " + vars.support_runtime));
      await admin.query(`DROP ROLE ${q(vars.support_runtime)}`);
      await admin.query("UPDATE vynvori_support_migrations.applied SET sha256 = repeat('0', 64) WHERE file = '0010_rate_limits.sql'");
      assert.ok((await problems("preconditions")).includes("journal row missing or with another digest: 0010_rate_limits.sql"));
      await admin.query("UPDATE vynvori_support_migrations.applied SET sha256 = $1 WHERE file = '0010_rate_limits.sql'", [lastDigest]);
      await admin.query("ALTER FUNCTION vynvori_support.support_rate_prune(timestamptz,integer) OWNER TO CURRENT_USER");
      assert.ok((await problems("preconditions")).some(p => p.startsWith("support function not owned by the executor")), "a function owned by someone else is refused");
      await admin.query(`ALTER FUNCTION vynvori_support.support_rate_prune(timestamptz,integer) OWNER TO ${q(exec)}`);
      assert.deepEqual(await problems("preconditions"), []);
    });

    await block("roles"); await block("privileges"); await block("reown");

    await t.test("S13-G2: the end state is exact (zero rows); the re-own list equals the catalog's non-pure set; nobody can act as the definer", async () => {
      assert.deepEqual(await problems("end_state"), []);
      const listed = [...blocks.get("reown")!.matchAll(/ALTER FUNCTION vynvori_support\.([^;]+?) OWNER TO/g)].map(m => m[1]!.replace(/\s/g, ""));
      const catalog = (await admin.query(`SELECT regexp_replace(regexp_replace(p.oid::regprocedure::text, '^vynvori_support\\.', ''), '\\s', '', 'g') AS sig FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'vynvori_support' AND NOT (has_function_privilege('public', p.oid, 'EXECUTE') AND p.provolatile IN ('i','s') AND p.prorettype <> 'trigger'::regtype)`)).rows
        .map((row: { sig: string }) => row.sig.replace(/timestampwithtimezone/g, "timestamptz"));
      assert.deepEqual([...listed].sort(), [...catalog].sort(), "a function added by a later migration must be named in the re-own step");
      const can = (await admin.query("SELECT r.rolname FROM pg_roles r WHERE NOT r.rolsuper AND r.rolname <> $1 AND (pg_has_role(r.oid, $1, 'USAGE') OR pg_has_role(r.oid, $1, 'SET'))", [vars.support_definer])).rows;
      assert.deepEqual(can, [], "nobody, not even the executor, can act as the definer after step 5");
    });

    // Real logins: random passwords, never stored.
    for (const login of [...LOGIN_VARIABLES.map(v => vars[v]), variantLogin]) await admin.query(`CREATE ROLE ${q(login)} LOGIN NOSUPERUSER NOCREATEROLE NOCREATEDB NOBYPASSRLS PASSWORD '${passwords[login]}'`);
    await block("attach_logins");
    const loginUrl = (login: string) => { const url = assertDisposableTarget(supportTarget.url!, database); url.pathname = "/" + database; url.username = login; url.password = passwords[login]!; return url.toString(); };
    const loginPool = (login: string, max = 3) => { const pool = new Pool({ connectionString: loginUrl(login), max }); pool.on("error", () => undefined); pools.push(pool); return pool; };
    const loginClient = async (login: string) => { const client = new Client({ connectionString: loginUrl(login) }); await client.connect(); return client; };
    const rt = loginPool(vars.support_runtime_login), worker = loginPool(vars.support_worker_login), pruner = loginPool(vars.support_pruner_login), monitor = loginPool(vars.support_monitor_login), operator = loginPool(vars.support_operator_login);

    await t.test("S13-G3: the logins are exactly the five members; a login with pg_write_all_data cannot act as the definer and is reported; a second proposal role is reported", async () => {
      assert.deepEqual(await problems("logins_state"), []);
      assert.deepEqual((await rt.query("SELECT current_user::text AS c, session_user::text AS s, current_setting('is_superuser') AS su")).rows[0], { c: vars.support_runtime_login, s: vars.support_runtime_login, su: "off" }, "a real login session, not the fixture superuser");
      await admin.query(`GRANT ${q(vars.support_runtime)} TO ${q(variantLogin)}`);
      await admin.query(`GRANT pg_write_all_data TO ${q(variantLogin)}`);
      try {
        const client = await loginClient(variantLogin);
        try {
          await assert.rejects(client.query(`SET ROLE ${q(vars.support_definer)}`), sqlstate("42501", /permission denied to set role/), "pg_write_all_data does not let a login act as the definer");
          await client.query(`SET ROLE ${q(vars.support_runtime)}`); await client.query("RESET ROLE"); // positive control
        } finally { await client.end(); }
        assert.ok((await problems("logins_state")).some(p => p.startsWith("a role other than the five logins")), "the extra member is reported");
      } finally {
        await admin.query(`REVOKE pg_write_all_data FROM ${q(variantLogin)}`);
        await admin.query(`REVOKE ${q(vars.support_runtime)} FROM ${q(variantLogin)}`);
      }
      assert.deepEqual(await problems("logins_state"), []);
      await admin.query(`GRANT ${q(vars.support_worker)} TO ${q(vars.support_runtime_login)}`);
      assert.ok((await problems("logins_state")).some(p => p.startsWith("login is a member of another proposal role")));
      await admin.query(`REVOKE ${q(vars.support_worker)} FROM ${q(vars.support_runtime_login)}`);
      assert.deepEqual(await problems("logins_state"), []);
    });

    // Seed staff and a customer through the founder-run operator commands (the fixture superuser stands in for the operator).
    const customer = await insertProfile(admin), staff = await seedStaff(admin);
    let seq = 0; const key = (label: string) => `${label}-${++seq}-${randomUUID().slice(0, 8)}`;
    let flowCaseId = "";

    await t.test("S13-G4: the runtime login runs the whole customer and staff case flow through the real library, and a case writes its notice", async () => {
      const opened = await openCustomerCase(rt, { ownerProfileId: customer, storefrontId: STORE, subjectRef: "op-acc-1", intakeKey: key("intake") });
      assert.ok(opened.ok, JSON.stringify(opened));
      flowCaseId = opened.caseId;
      const again = await openCustomerCase(rt, { ownerProfileId: customer, storefrontId: STORE, subjectRef: "op-acc-1", intakeKey: key("intake") }); assert.ok(again.ok && again.caseId === flowCaseId, "a second key for the open subject converges");
      assert.ok((await getCustomerCase(rt, customer, flowCaseId)).ok);
      const page = await listCustomerCases(rt, customer, { limit: 5 }); assert.ok(page.ok && page.items.length === 1);
      const message = await addCustomerEvidence(rt, { kind: "customer_message", ownerProfileId: customer, caseId: flowCaseId, body: "hello", commandKey: key("msg") }, TEST_LIMITS); assert.ok(message.ok, JSON.stringify(message));
      const triaged = await transitionCase(rt, { actorProfileId: staff.support, caseId: flowCaseId, storefrontId: STORE, toState: "triaged", expectedRevision: message.revision, reasonCode: "synthetic_test", commandKey: key("move") });
      assert.ok(triaged.ok, JSON.stringify(triaged));
      const assigned = await assignCase(rt, { actorProfileId: staff.support, caseId: flowCaseId, storefrontId: STORE, assigneeProfileId: staff.reader, expectedRevision: triaged.revision, commandKey: key("assign") }); assert.ok(assigned.ok, JSON.stringify(assigned));
      const detail = await getCaseForStaff(rt, { actorProfileId: staff.support, caseId: flowCaseId, storefrontId: STORE, includeEvidence: true }); assert.ok(detail.ok, JSON.stringify(detail));
      const inbox = await listCasesForStaff(rt, { actorProfileId: staff.support, storefrontId: STORE, page: { limit: 5 } }); assert.ok(inbox.ok, JSON.stringify(inbox));
      assert.deepEqual(await getCaseForStaff(rt, { actorProfileId: randomUUID(), caseId: flowCaseId, storefrontId: STORE, includeEvidence: false }), { ok: false, code: "DENIED" }, "an unknown actor is DENIED");
      assert.ok(Number((await admin.query("SELECT count(*) AS n FROM vynvori_support.staff_audit")).rows[0].n) >= 5, "staff_audit is written by the definer on the runtime's behalf");
      const notices = await listCustomerNotices(rt, customer, { limit: 10 }, { [STORE]: { brandName: "Synthetic Brand" } }); assert.ok(notices.ok && notices.items.length >= 1, "the case wrote its in-app notice through the definer, with no outbox privilege on the runtime");
      const log = await getNoticeLogForStaff(rt, { actorProfileId: staff.support, caseId: flowCaseId, storefrontId: STORE }); assert.ok(log.ok, JSON.stringify(log));
    });

    await t.test("S13-G5: every runtime command is callable (EXECUTE proven by calling it): never a permission error, only the command's own refusal", async () => {
      const arg = (type: string) => type === "uuid" ? randomUUID() : type === "text" ? "synthetic" : type === "integer" || type === "bigint" ? 1 : type === "boolean" ? false : type === "timestamptz" ? new Date().toISOString() : (() => { throw new Error("type " + type); })();
      const runtimeCommands = [...blocks.get("privileges")!.matchAll(/GRANT EXECUTE ON FUNCTION vynvori_support\.([a-z_]+)\(([^)]*)\) TO :"support_runtime";/g)];
      assert.ok(runtimeCommands.length >= 20, "the runtime holds " + runtimeCommands.length + " commands");
      const reached: string[] = [];
      for (const [, fn, types] of runtimeCommands) {
        const list = types!.split(",").filter(Boolean);
        try { await rt.query(`SELECT vynvori_support.${fn}(${list.map((type, i) => `$${i + 1}::${type}`).join(",")}) AS r`, list.map(arg)); reached.push(fn!); }
        catch (error) {
          const code = (error as { code?: string }).code;
          assert.notEqual(code, "42501", `${fn}: the runtime may execute it (${(error as Error).message})`);
          reached.push(fn! + ":" + code);
        }
      }
      assert.equal(reached.length, runtimeCommands.length);
    });

    await t.test("S13-G6: what the runtime may NOT do: no table access, no operator, worker, prune or system command, no helper, no guard, no SET ROLE, no DDL, no TEMP", async () => {
      const tables = (await admin.query("SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'vynvori_support' AND c.relkind = 'r' ORDER BY 1")).rows.map((r: { relname: string }) => r.relname);
      assert.equal(tables.length, 22);
      for (const table of tables) {
        await assert.rejects(rt.query(`SELECT * FROM vynvori_support.${table}`), sqlstate("42501"), `runtime cannot read ${table}`);
        await assert.rejects(rt.query(`INSERT INTO vynvori_support.${table} DEFAULT VALUES`), sqlstate("42501"), `runtime cannot write ${table}`);
        for (const [name, pool] of [["worker", worker], ["pruner", pruner]] as const) await assert.rejects(pool.query(`SELECT 1 FROM vynvori_support.${table}`), sqlstate("42501"), `${name} cannot read ${table}`);
      }
      const forbidden = ["staff_grant_issue(gen_random_uuid(), gen_random_uuid(), 'support', ARRAY['case:read'], ARRAY['x'], 'p', false, now(), now() + interval '1 hour', 'f')", "staff_grant_revoke(gen_random_uuid(), 'x', 'y')",
        "support_policy_decide(gen_random_uuid(), 'a', 'b', 'c', 'd')", "support_remedy_terms_decide(gen_random_uuid(), 'a', 'b', 'c', 'd')", "support_rate_prune(now(), 60)",
        "support_notice_pending(false, 1, 1)", "support_notice_attempt_record(gen_random_uuid(), 'a', 'b', 1)", "support_case_open_system(gen_random_uuid(), 'x', 'x', 'x', 'x', 'x', 'x', 'x', 'x')",
        "staff_authorize(gen_random_uuid(), 'a', 'b', 'c', 'd', gen_random_uuid(), now(), 1, 'e')", "support_case_apply_event(gen_random_uuid(), 'a', 'b', 'c', 'd', 'e', 'f', 'g', gen_random_uuid(), false, gen_random_uuid())", "reject_mutation()", "staff_write_guard()", "support_policy_in_force(now())"];
      for (const call of forbidden) await assert.rejects(rt.query(`SELECT vynvori_support.${call}`), sqlstate("42501"), `runtime cannot call ${call.split("(")[0]}`);
      for (const call of ["support_case_staff_get(gen_random_uuid(), gen_random_uuid(), 'x', false, 'y')", "support_rate_consume('CASE_OPEN', gen_random_uuid(), 60, 1)"]) {
        await assert.rejects(worker.query(`SELECT vynvori_support.${call}`), sqlstate("42501"), "the worker holds none of the runtime commands");
        await assert.rejects(pruner.query(`SELECT vynvori_support.${call}`), sqlstate("42501"), "the pruner holds none of the runtime commands");
      }
      await assert.rejects(rt.query(`SET ROLE ${q(vars.support_definer)}`), sqlstate("42501", /permission denied to set role/));
      await assert.rejects(rt.query("CREATE TABLE vynvori_support.probe(x int)"), sqlstate("42501"));
      await assert.rejects(rt.query("CREATE FUNCTION vynvori_support.probe() RETURNS int LANGUAGE sql AS 'SELECT 1'"), sqlstate("42501"));
      await assert.rejects(rt.query("CREATE TEMP TABLE probe(x int)"), sqlstate("42501"), "TEMPORARY is revoked from PUBLIC: the TEMP-trigger exploit cannot start");
      await assert.rejects(rt.query("ALTER FUNCTION vynvori_support.support_rate_consume(text,uuid,integer,integer) OWNER TO CURRENT_USER"));
      await assert.rejects(rt.query("TRUNCATE vynvori_support.support_cases"), sqlstate("42501"));
            await assert.rejects(asExec("SELECT vynvori_support.staff_grant_revoke(gen_random_uuid(), 'x', 'y') AS r"), sqlstate("42501"), "not even the executor runs an operator command: it needs the operator login");
    });

    await t.test("S13-G7: worker, pruner and monitor each do their one job and nothing else; the monitor is read-only", async () => {
      const stale = await worker.query("SELECT vynvori_support.support_notice_find_stale($1::timestamptz, 60, 5) AS r", [new Date().toISOString()]); assert.equal(stale.rows.length, 1);
      await worker.query("SELECT vynvori_support.support_notice_pending(true, 5, 1) AS r").catch((error: { code?: string; message: string }) => assert.notEqual(error.code, "42501", error.message));
      const owner = randomUUID();
      assert.equal(await consumeSupportRate(rt, { operation: "CASE_OPEN", ownerProfileId: owner, windowSeconds: 3600, max: 1 }), true);
      assert.equal(await consumeSupportRate(rt, { operation: "CASE_OPEN", ownerProfileId: owner, windowSeconds: 3600, max: 1 }), false, "the second request in the window is refused");
      assert.equal(await pruneSupportRate(pruner, { olderThan: new Date(Date.now() - 2 * 86_400_000), longestWindowSeconds: 3600 }), 0, "the pruner removes nothing newer than its cut-off");
      assert.ok((await monitor.query("SELECT count(*)::int AS n FROM vynvori_support.support_cases")).rows[0].n >= 1);
      assert.equal((await monitor.query("SELECT * FROM vynvori_support.support_case_invariant_violations()")).rows.length, 0, "no invariant violation after the flows above");
      await monitor.query("SELECT * FROM vynvori_support.support_policy_in_force($1::timestamptz)", [new Date().toISOString()]);
      await assert.rejects(monitor.query("INSERT INTO vynvori_support.case_events DEFAULT VALUES"), sqlstate("42501"));
      await assert.rejects(monitor.query("UPDATE vynvori_support.support_cases SET revision = revision"), sqlstate("42501"));
      await assert.rejects(monitor.query("SELECT * FROM vynvori_support.rate_limit_buckets"), sqlstate("42501"), "the monitor reads no rate bucket");
      await assert.rejects(monitor.query("SELECT vynvori_support.support_rate_consume('CASE_OPEN', gen_random_uuid(), 60, 1)"), sqlstate("42501"));
      assert.deepEqual(await endStateWithLogins(), [], "the flows changed no privilege");
    });

    await t.test("S13-G7b: the operator login issues and revokes a staff grant (the founder-run bootstrap) and can do nothing else; the runtime cannot", async () => {
      const subject = await insertProfile(admin), grantId = randomUUID();
      const issued = await operator.query("SELECT vynvori_support.staff_grant_issue($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) AS r", [grantId, subject, "support", ["case:read"], [STORE], "policy-synthetic", false, new Date(Date.now() - 3_600_000).toISOString(), new Date(Date.now() + 3_600_000).toISOString(), "founder-synthetic"]);
      assert.ok(issued.rows.length === 1);
      assert.ok((await getCaseForStaff(rt, { actorProfileId: subject, caseId: flowCaseId, storefrontId: STORE, includeEvidence: false })).ok, "the new grant works through the runtime");
      await operator.query("SELECT vynvori_support.staff_grant_revoke($1::uuid, $2::text, $3::text) AS r", [grantId, "departure", "founder-synthetic"]);
      assert.deepEqual(await getCaseForStaff(rt, { actorProfileId: subject, caseId: flowCaseId, storefrontId: STORE, includeEvidence: false }), { ok: false, code: "DENIED" }, "the revoke takes effect on the next command");
      await assert.rejects(operator.query("SELECT vynvori_support.support_case_customer_list(gen_random_uuid(), 'x', NULL, 1)"), sqlstate("42501"), "the operator holds no runtime command");
      await assert.rejects(operator.query("SELECT * FROM vynvori_support.staff_grants"), sqlstate("42501"), "the operator reads no table");
      await assert.rejects(rt.query("SELECT vynvori_support.staff_grant_issue(gen_random_uuid(), gen_random_uuid(), 'support', ARRAY['case:read'], ARRAY['x'], 'p', false, now(), now() + interval '1 hour', 'f')"), sqlstate("42501"));
    });

    await t.test("S13-A35: drill 'unknown provider outcome' (support side): a system fact opens a provider_unknown case, the customer and staff read it, and the runtime has no path that settles or releases", async () => {
      const owner = await insertProfile(admin);
      const system = await openSystemCase(admin as unknown as Pool, { ownerProfileId: owner, storefrontId: STORE, kind: "provider_unknown", sourceKind: "unknown_hold", sourceRef: "synthetic-op-" + randomUUID().slice(0, 8), subjectRef: "synthetic-hold", actor: "ledger" });
      assert.ok(system.ok, JSON.stringify(system));
      const view = await getCustomerCase(rt, owner, system.caseId); assert.ok(view.ok, "the customer reads the case through the runtime role");
      assert.ok(!/(provider|vendor|invoice|retry)/i.test(JSON.stringify(view)), "no provider detail in the customer projection");
      const staffView = await getCaseForStaff(rt, { actorProfileId: staff.decider, caseId: system.caseId, storefrontId: STORE, includeEvidence: false }); assert.ok(staffView.ok, JSON.stringify(staffView));
      // A propose without a step-up marker and an evidence reference records nothing (the routes send neither: step-up has no source yet).
      const proposal = await rt.query("SELECT vynvori_support.support_reconciliation_propose($1::uuid,$2::uuid,$3::text,$4::text,$5::uuid,$6::text,$7::text,$8::text,$9::integer,$10::text,$11::timestamptz,$12::integer,$13::text) AS r",
        [staff.decider, system.caseId, STORE, "reconciled_delivered", randomUUID(), "op", null, "k1", 2, "synthetic", null, null, "key-" + randomUUID().slice(0, 8)]).then(r => r.rows[0].r as { ok?: boolean }, (error: { code?: string }) => ({ ok: false, code: error.code }));
      assert.notEqual(proposal.ok, true, "nothing is proposed without a step-up and evidence: " + JSON.stringify(proposal));
      for (const table of ["reconciliation_proposals", "reconciliation_decisions"]) assert.equal((await admin.query(`SELECT count(*)::int AS n FROM vynvori_support.${table}`)).rows[0].n, 0, table + " is empty");
      assert.equal((await admin.query("SELECT to_regnamespace('vynvori_ledger') IS NULL AS absent")).rows[0].absent, true, "NOT_RUN leg: the ledger side needs the ledger journal and the D13 composition decision");
    });

    await t.test("S13-A31: drill 'provider billed, R2 write failed' is NOT_RUN here: it needs the Studio side (M6a, M6b); the support-side half is the unknown-hold case above", () => {
      assert.ok(true);
    });

    await t.test("S13-G8: the end-state check detects deliberate deviations, one at a time, and each is restored", async () => {
      const mutate = async (sql: string, expected: RegExp, undo: string) => {
        await admin.query(sql); // a superuser GRANT or REVOKE acts as the object's owner (the definer), which the executor cannot
        try { const found = await endStateWithLogins(); assert.ok(found.some(p => expected.test(p)), `${sql} -> ${expected}: ${JSON.stringify(found)}`); }
        finally { await admin.query(undo); }
        assert.deepEqual(await endStateWithLogins(), [], "restored: " + undo);
      };
      const rc = q(vars.support_runtime), mon = q(vars.support_monitor), def = q(vars.support_definer);
      await mutate(`GRANT SELECT ON vynvori_support.support_cases TO ${rc}`, /^table privilege not in the proposal: .* SELECT on support_cases$/, `REVOKE SELECT ON vynvori_support.support_cases FROM ${rc}`);
      await mutate(`REVOKE EXECUTE ON FUNCTION vynvori_support.support_rate_consume(text,uuid,integer,integer) FROM ${rc}`, /^EXECUTE missing: .* on support_rate_consume/, `GRANT EXECUTE ON FUNCTION vynvori_support.support_rate_consume(text,uuid,integer,integer) TO ${rc}`);
      await mutate(`GRANT EXECUTE ON FUNCTION vynvori_support.staff_grant_issue(uuid,uuid,text,text[],text[],text,boolean,timestamptz,timestamptz,text) TO ${rc}`, /^EXECUTE not in the proposal: .* on vynvori_support\.staff_grant_issue/, `REVOKE EXECUTE ON FUNCTION vynvori_support.staff_grant_issue(uuid,uuid,text,text[],text[],text,boolean,timestamptz,timestamptz,text) FROM ${rc}`);
      await mutate(`GRANT EXECUTE ON FUNCTION vynvori_support.staff_authorize(uuid,text,text,text,text,uuid,timestamptz,integer,text) TO PUBLIC`, /executable by PUBLIC/, `REVOKE EXECUTE ON FUNCTION vynvori_support.staff_authorize(uuid,text,text,text,text,uuid,timestamptz,integer,text) FROM PUBLIC`);
      await mutate(`GRANT UPDATE (state) ON vynvori_support.support_cases TO ${mon}`, /column-level privilege exists on support_cases/, `REVOKE UPDATE (state) ON vynvori_support.support_cases FROM ${mon}`);
      await mutate(`GRANT CREATE ON SCHEMA vynvori_support TO ${rc}`, /^schema privilege differs: .* CREATE$/, `REVOKE CREATE ON SCHEMA vynvori_support FROM ${rc}`);
      await mutate(`GRANT TEMPORARY ON DATABASE ${q(database)} TO PUBLIC`, /PUBLIC may create temporary tables/, `REVOKE TEMPORARY ON DATABASE ${q(database)} FROM PUBLIC`);
      await mutate(`GRANT DELETE ON vynvori_support.case_events TO ${def}`, /^table privilege not in the proposal: .* DELETE on case_events$/, `REVOKE DELETE ON vynvori_support.case_events FROM ${def}`);
      await admin.query(`ALTER ROLE ${rc} BYPASSRLS`);
      try { assert.ok((await endStateWithLogins()).some(p => p.startsWith("proposal role missing or with a forbidden attribute"))); } finally { await admin.query(`ALTER ROLE ${rc} NOBYPASSRLS`); }
      await admin.query(`GRANT ${def} TO ${rc}`);
      try { assert.ok((await endStateWithLogins()).some(p => p === `a proposal role holds a membership or is a member: ${vars.support_definer} / ${vars.support_runtime}`)); } finally { await admin.query(`REVOKE ${def} FROM ${rc}`); }
      assert.deepEqual(await endStateWithLogins(), []);
    });

    await t.test("S13-G9: while the definer owns the functions the executor cannot CREATE OR REPLACE one but may drop (schema owner); undo returns every privilege to the pre-proposal snapshot; then it can replace, and the 0010 rollback runs", async () => {
      for (const pool of pools.splice(0)) await pool.end().catch(() => undefined);
      const down = readFileSync(new URL("../support-migrations/rollback/0010_rate_limits.down.sql", import.meta.url), "utf8");
      const definition = (await admin.query("SELECT pg_get_functiondef('vynvori_support.support_rate_prune(timestamptz,integer)'::regprocedure) AS d")).rows[0].d as string;
      await assert.rejects(asExec(definition), /must be owner of function/, "a rollback that restores a function body (CREATE OR REPLACE) needs the function's owner");
      await asExec("BEGIN; DROP FUNCTION vynvori_support.support_rate_prune(timestamptz,integer); ROLLBACK;"); // a plain DROP is allowed to the schema owner (rolled back here)
      await block("detach_logins"); await block("reown_back"); await block("drop_roles");
      const after = await snapshot();
      const norm = (rows: typeof after) => rows.map(row => [row.k, row.obj, row.owner, row.acl.split(",").filter(entry => !entry.startsWith(exec + ":")).join(",")]);
      assert.deepEqual(norm(after), norm(before), "owners and privileges equal the pre-proposal snapshot (the executor's own entries aside)");
      assert.equal((await admin.query("SELECT count(*)::int AS n FROM pg_roles WHERE rolname = ANY($1)", [ROLE_VARIABLES.map(v => vars[v])])).rows[0].n, 0, "the six roles are gone");
      await asExec(definition); // the owner may replace again
      await asExec(down);
      assert.equal((await admin.query("SELECT count(*)::int AS n FROM vynvori_support_migrations.applied WHERE file = '0010_rate_limits.sql'")).rows[0].n, 0, "the journal row is gone");
      assert.equal((await admin.query("SELECT to_regclass('vynvori_support.rate_limit_buckets') IS NULL AS gone")).rows[0].gone, true, "the rollback removed the rate store");
    });
  } finally {
    for (const pool of pools) await pool.end().catch(() => undefined);
    await admin.end().catch(() => undefined);
    await dropSupport("acceptance").catch(() => undefined);
    const maintenance = assertDisposableTarget(supportTarget.url!, database); maintenance.pathname = "/postgres";
    const cleaner = new Client({ connectionString: maintenance.toString() }); await cleaner.connect();
    try { for (const role of roles) await cleaner.query(`DROP ROLE IF EXISTS ${q(role)}`).catch(() => undefined); } finally { await cleaner.end(); }
  }
});
