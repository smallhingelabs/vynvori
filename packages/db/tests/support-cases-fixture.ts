import { randomBytes, randomUUID } from "node:crypto";
import { Pool, type Client } from "pg";
import { assertDisposableTarget, databaseFor, supportTarget, type SupportTestName } from "./support-fixture";

/**
 * Shared Postgres fixture for the SA3 case tests (ADR-0027). CI's `synthetic` is a SUPERUSER, so a test run as synthetic would pass with
 * ANY design. The superuser connection therefore only creates roles, applies the plan, performs the ROLLOUT RE-OWN of every support
 * function to one dedicated NOLOGIN owner (exactly what the founder-run rollout does) and seeds profiles and grants. Every assertion
 * about what the runtime may do runs as a NON-superuser role. Roles are cluster-global: random names, dropped at the end.
 */
export const STORE = "vynvori", OTHER_STORE = "memeskins";
export const SYNTHETIC_ISSUER = "https://synthetic.invalid";
/** Test-only limits. They are NOT product values: the founder sets the real ones, and the library has no default. */
export const TEST_LIMITS = Object.freeze({ messageMaxChars: 40, attachmentMax: 2 });

export const q = (identifier: string) => '"' + identifier.replace(/"/g, '""') + '"';
export const HOUR = 3_600_000;
export const iso = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();

/** The ten SECURITY DEFINER case commands: the only functions the runtime role may execute. */
export const CASE_COMMANDS = [
  "support_case_open_customer(uuid,text,text,text,text,text,text)",
  "support_case_open_system(uuid,text,text,text,text,text,text,text,text)",
  "support_case_add_evidence_customer(uuid,uuid,text,text,text,text,text,integer,integer)",
  "support_case_transition(uuid,uuid,text,text,integer,text,text,text)",
  "support_case_assign(uuid,uuid,text,uuid,integer,text,text)",
  "support_case_add_evidence_staff(uuid,uuid,text,text,text,text,text,text,integer,text)",
  "support_case_staff_get(uuid,uuid,text,boolean,text)",
  "support_case_staff_list(uuid,text,text,uuid,text,uuid,integer,text)",
  "support_case_customer_get(uuid,uuid)",
  "support_case_customer_list(uuid,text,uuid,integer)",
] as const;
export const CASE_TABLES = ["support_cases", "case_events", "case_evidence", "case_assignments", "case_intake_keys"] as const;

/** SA5 (migration 0005). The case-event trigger writes the outbox as the function owner, so the rollout MUST grant the owner these tables or every case command fails closed. */
export const NOTICE_TABLES = ["support_outbox", "notification_attempts"] as const;
/** The six SECURITY DEFINER notice commands the runtime role may execute (SA5). */
export const NOTICE_COMMANDS = [
  "support_notice_enqueue(uuid,integer,text,text,bigint,bigint,bigint)",
  "support_notice_attempt_record(uuid,text,text,integer)",
  "support_notice_pending(boolean,integer,integer)",
  "support_notice_customer_list(uuid,uuid,text,uuid,integer)",
  "support_notice_staff_log(uuid,uuid,text,text)",
  "support_notice_find_stale(timestamptz,integer,integer)",
] as const;

export interface CaseRoles { readonly definer: string; readonly runtime: string; readonly writer: string; readonly all: readonly string[] }
export const newCaseRoles = (): CaseRoles => {
  const suffix = randomBytes(6).toString("hex");
  const definer = "m8a_cdef_" + suffix, runtime = "m8a_crt_" + suffix, writer = "m8a_cw_" + suffix;
  return { definer, runtime, writer, all: [definer, runtime, writer] };
};

/** Creates the roles and performs the rollout re-own. After this call a superuser's direct write is refused by the guards, like any other role's. */
export async function prepareCaseRuntime(admin: Client, roles: CaseRoles) {
  for (const role of roles.all) await admin.query(`CREATE ROLE ${q(role)} NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB`);
  await admin.query(`GRANT pg_write_all_data TO ${q(roles.writer)}`); // a managed-database admin role may include this
  for (const role of [roles.runtime, roles.writer, roles.definer]) await admin.query(`GRANT USAGE ON SCHEMA vynvori_support TO ${q(role)}`);
  await admin.query(`GRANT USAGE ON SCHEMA vynvori_identity TO ${q(roles.definer)}`);
  await admin.query(`GRANT SELECT, INSERT, UPDATE ON ${CASE_TABLES.map(table => "vynvori_support." + table).join(", ")} TO ${q(roles.definer)}`);
  // 0005 may be rolled back inside a test (the 0003 rollback tests do): grant on the notice tables only while they exist.
  const noticeTables = (await admin.query("SELECT to_regclass('vynvori_support.support_outbox') IS NOT NULL AS present")).rows[0].present as boolean;
  if (noticeTables) await admin.query(`GRANT SELECT, INSERT ON ${NOTICE_TABLES.map(table => "vynvori_support." + table).join(", ")} TO ${q(roles.definer)}`);
  await admin.query(`GRANT SELECT, INSERT ON vynvori_support.staff_grants, vynvori_support.staff_grant_events, vynvori_support.staff_audit TO ${q(roles.definer)}`);
  await admin.query(`GRANT REFERENCES ON vynvori_identity.profiles TO ${q(roles.definer)}`);
  await admin.query(`GRANT SELECT ON vynvori_support.support_cases TO ${q(roles.writer)}`); // the writer may read, and still may not write
  // Rollout re-own: every function of the support schema that is not a pure helper belongs to the one NOLOGIN owner.
  const functions = (await admin.query(`SELECT p.oid::regprocedure::text AS sig FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'vynvori_support' AND NOT (has_function_privilege('public', p.oid, 'EXECUTE') AND p.provolatile IN ('i','s') AND p.prorettype <> 'trigger'::regtype)`)).rows as { sig: string }[];
  for (const { sig } of functions) await admin.query(`ALTER FUNCTION ${sig} OWNER TO ${q(roles.definer)}`);
  for (const command of noticeTables ? [...CASE_COMMANDS, ...NOTICE_COMMANDS] : CASE_COMMANDS) await admin.query(`GRANT EXECUTE ON FUNCTION vynvori_support.${command} TO ${q(roles.runtime)}`);
  return functions.length;
}
export async function dropCaseRoles(admin: Client, roles: CaseRoles) {
  for (const role of roles.all) {
    await admin.query(`REASSIGN OWNED BY ${q(role)} TO CURRENT_USER`).catch(() => undefined);
    await admin.query(`DROP OWNED BY ${q(role)}`).catch(() => undefined);
    await admin.query(`DROP ROLE IF EXISTS ${q(role)}`).catch(() => undefined);
  }
}

/** A pool whose every connection runs as `role` (startup option), verified non-superuser. Fails loudly, never masks a crash. */
export async function poolAsRole(name: SupportTestName, role: string, max: number) {
  const database = databaseFor(name), url = assertDisposableTarget(supportTarget.url!, database); url.pathname = "/" + database;
  const pool = new Pool({ connectionString: url.toString(), max, options: `-c role=${role}` });
  pool.on("error", () => undefined);
  pool.on("connect", client => {
    client.query("SELECT current_user AS u, current_setting('is_superuser') AS su").then(result => {
      const row = result.rows[0] as { u: string; su: string };
      if (row.u !== role || row.su !== "off") throw new Error(`pooled connection is not the restricted role ${role}`);
    }).catch(error => { process.nextTick(() => { throw error; }); });
  });
  return pool;
}

export async function insertProfile(client: Client, subject = "synthetic-" + randomUUID(), issuer = SYNTHETIC_ISSUER) {
  const id = randomUUID();
  await client.query("INSERT INTO vynvori_identity.profiles(id, issuer, subject) VALUES($1,$2,$3)", [id, issuer, subject]);
  return id;
}

export type StaffRoleName = "support" | "qa_reviewer" | "fulfilment_operator" | "finance_analyst" | "administrator";
/** Issues a staff grant through the founder-run operator function (superuser here). All arguments are synthetic. */
export async function issueGrant(db: Client, input: { profileId: string; role: StaffRoleName; permissions: string[]; scope?: string[]; from?: string; until?: string }) {
  const grantId = randomUUID();
  await db.query("SELECT vynvori_support.staff_grant_issue($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)", [
    grantId, input.profileId, input.role, input.permissions, input.scope ?? [STORE], "policy-synthetic", false, input.from ?? iso(-HOUR), input.until ?? iso(HOUR), "founder-synthetic",
  ]);
  return grantId;
}
/** The three staff personas the case tests use. `support` routes, `decider` decides and closes, `reader` only reads. */
export async function seedStaff(admin: Client, scope: string[] = [STORE]) {
  const support = await insertProfile(admin), decider = await insertProfile(admin), reader = await insertProfile(admin);
  const grants = {
    support: await issueGrant(admin, { profileId: support, role: "support", permissions: ["case:assign", "case:read", "case:read_evidence"], scope }),
    decider: await issueGrant(admin, { profileId: decider, role: "qa_reviewer", permissions: ["case:decide", "case:read", "case:read_evidence"], scope }),
    reader: await issueGrant(admin, { profileId: reader, role: "fulfilment_operator", permissions: ["case:read"], scope }),
  };
  return { support, decider, reader, grants };
}
