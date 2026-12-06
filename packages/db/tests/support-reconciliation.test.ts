import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Pool, type Client } from "pg";
import type { ProviderOutcomeEvidencePort } from "@vynvori/contracts/ledger-internal";
import { readVendorCostByOperation } from "../src/ledger-evidence";
import { orphanFinderPort, ownerReservationAmounts } from "../src/ledger-invariants";
import { ledgerMigrationPlan } from "../src/ledger-migrations";
import { claimPromo, getPromoClaim, markPromoOutcome } from "../src/ledger-promo";
import { authorizeQuote, recordWorkflowRef, type ReservationRecord } from "../src/ledger-reservations";
import { holdReservation } from "../src/ledger-settlement";
import { openSystemCase, transitionCase } from "../src/support-cases";
import { supportMigrationPlan } from "../src/support-migrations";
import {
  RECONCILIATION_CODES, approveReconciliation, customerHoldView, escalateReconciliation, proposeReconciliation, readReconciliationCase, readVendorCost, reconciliationOverview,
  type ApproveReconciliationInput, type OrphanFinderPort, type OwnerHoldAmountsPort, type ProposeReconciliationInput, type VendorCostPort,
} from "../src/support-reconciliation";
import { registerSyntheticGrantSource, grantSyntheticCredits, syntheticProfileWithWallet } from "./ledger-fixture";
import { SYNTHETIC_BUNDLE_HOLD, SYNTHETIC_CHARGES, SYNTHETIC_HOLDS, consent, currentPricePolicy, eligibilityPort, issueTestQuote } from "./ledger-reservation-fixture";
import { OTHER_STORE, STORE, dropCaseRoles, insertProfile, iso, issueGrant, newCaseRoles, poolAsRole, prepareCaseRuntime, q } from "./support-cases-fixture";
import { assertDisposableTarget, databaseFor, dropSupport, freshSupport, supportTarget } from "./support-fixture";

/**
 * M8a SA7 hold reconciliation, support side (ADR-0027 D5/D6 and its "M8a SA7" section; support 0006 with ledger 0012 in ONE disposable
 * database vynvori_m8a_reconciliation_test, because approve crosses both journals in one transaction). The ledger plan is applied raw (its runner accepts only
 * vynvori_m7_* databases), exactly as the quarantine test applies the composition plan.
 *
 * CI's `synthetic` is a SUPERUSER, so every claim about what the runtime may do runs as a NON-superuser role after the same rollout re-own
 * the founder-run rollout performs: support functions to one NOLOGIN support definer, EXECUTE on exactly the two ledger commands to that
 * definer, EXECUTE on exactly the five SA7 commands to the runtime. The ledger commands stay owned by the fixture superuser here (their
 * own re-own is ledger 0012's test). Pool budget: runtime 3, ledger fixture pool 2, writer 1, vendor-cost reader 1, plus the admin
 * client, plus the two SA10 read roles (orphan finder, owner amounts) 1 each = 10 connections. Every unit value is SYNTHETIC. Database tests count only when CI's db-integration job runs them.
 */

const here = (relative: string) => fileURLToPath(new URL(relative, import.meta.url));
const read = (relative: string) => readFileSync(here(relative), "utf8");
const strip = (sql: string) => sql.split("\n").filter(line => !line.trim().startsWith("--")).join("\n");
const sqlCode = (code: string) => (error: unknown) => (error as { code?: string }).code === code;
const SUPPORT_0006 = () => read("../support-migrations/0006_reconciliation.sql");
const SUPPORT_0006_DOWN = () => read("../support-migrations/rollback/0006_reconciliation.down.sql");
const SUPPORT_0007_DOWN = () => read("../support-migrations/rollback/0007_remedies.down.sql");
const SUPPORT_0008_DOWN = () => read("../support-migrations/rollback/0008_quarantine_releases.down.sql");
const SUPPORT_0010_DOWN = () => read("../support-migrations/rollback/0010_rate_limits.down.sql");
const SUPPORT_0009_DOWN = () => read("../support-migrations/rollback/0009_remedies_hardening.down.sql");
/** A test-only step-up window. It is NOT a product value: the founder sets the real one (M8A_STAFF_STEP_UP_MAX_AGE_SECONDS). */
const CONFIG = { stepUpMaxAgeSeconds: 600 } as const;
const COMMANDS = [
  "support_reconciliation_propose(uuid,uuid,text,text,uuid,text,text,text,integer,text,timestamptz,integer,text)",
  "support_reconciliation_approve(uuid,uuid,text,uuid,text,text,text,integer,text,timestamptz,integer,text)",
  "support_reconciliation_escalate(uuid,uuid,text,text,integer,text,text)",
  "support_reconciliation_staff_read(uuid,uuid,text,text,text)",
  "support_reconciliation_customer_get(uuid,uuid)",
] as const;
const GUARDS = ["support_reconciliation_write_guard()", "support_reconciliation_check()"] as const;
const LEDGER_COMMANDS = [
  "ledger_command_resolve_hold(uuid,text,uuid,text,uuid,text,text,text,boolean,boolean)",
  "ledger_command_record_promo_decision(uuid,text,uuid,text,uuid,text,text,text,boolean,boolean)",
] as const;
const TABLES = ["reconciliation_proposals", "reconciliation_decisions", "reconciliation_escalations"] as const;
type Outcome = "reconciled_delivered" | "reconciled_uncharged_failure";

/** A fake Plane B port: evidence only for the one operation, of the shape the outcome needs. */
const port = (operationId: string, outcome: Outcome, ref = "plane-b/evidence-1", over: Record<string, unknown> = {}): ProviderOutcomeEvidencePort => ({
  evidenceFor: async (op: string) => op !== operationId ? null : outcome === "reconciled_delivered"
    ? { transition: "settle", operationId: op, evidenceKind: "persisted_delivered", evidenceRef: ref, hasVerifiedManifestHash: true, ownerAndRightsVerified: true, ...over }
    : { transition: "release", operationId: op, evidenceKind: "verified_zero_charge_failure", evidenceRef: ref, ...over },
} as ProviderOutcomeEvidencePort);

// ---- pure: migration ------------------------------------------------------------------------------------------------------------

test("pure: support 0006 is additive, grants nothing, pins every function's search_path, and its only ledger objects are the two attested commands", () => {
  const code = strip(SUPPORT_0006());
  assert.ok(!/^\s*GRANT\b/im.test(code) && !/\bCREATE\s+ROLE\b/i.test(code) && !/\bOWNER\s+TO\b/i.test(code), "no grant, role or owner change");
  assert.ok(!/\bCASCADE\b/i.test(code) && !/\bDROP\b/i.test(code) && !/\bDELETE\s+FROM\b/i.test(code) && !/\bUPDATE\s+vynvori/i.test(code) && !/\bTRUNCATE\b/i.test(code.replace(/BEFORE TRUNCATE/g, "")), "no drop, delete, update or truncate");
  assert.ok(!/\bEXECUTE\s+(format|'|\$)/i.test(code), "no dynamic SQL");
  assert.equal([...code.matchAll(/SECURITY DEFINER/g)].length, 5, "five definer commands");
  assert.equal([...code.matchAll(/CREATE TABLE vynvori_support\.\w+\(/g)].length, 3);
  assert.equal([...code.matchAll(/CREATE FUNCTION vynvori_support\.\w+\(/g)].length, 7);
  assert.equal([...code.matchAll(/SET search_path = pg_catalog, pg_temp/g)].length, 7, "every new function pins search_path");
  assert.equal([...code.matchAll(/ENABLE ALWAYS TRIGGER/g)].length, 12, "every guard fires under session_replication_role = replica");
  assert.deepEqual([...new Set([...code.matchAll(/vynvori_ledger\.(\w+)/g)].map(match => match[1]))].sort(), ["ledger_command_record_promo_decision", "ledger_command_resolve_hold"],
    "the only ledger objects named are the two attested commands");
  assert.ok(!/vendor_cost_evidence|medusa|stripe|\bemail\b/i.test(code), "the vendor-cost table is never named by the migration; no commerce object, no email");
  assert.ok(!/\b(amount|price|cents|currency|credit|balance|refund|payment|units)\w*\s+(integer|bigint|numeric|text)/i.test(code), "no money column or argument");
  assert.match(code, /staff_authorize\(p_actor, 'reconciliation:resolve'/, "the permission is reconciliation:resolve, checked fresh in the same statement");
  assert.match(code, /CHECK \(proposer_grant_id <> approver_grant_id\)/, "two distinct grants, enforced by a CHECK as well");
  for (const fn of [...COMMANDS, ...GUARDS]) assert.ok(code.includes(`REVOKE ALL ON FUNCTION vynvori_support.${fn} FROM PUBLIC`), fn);
  const down = strip(SUPPORT_0006_DOWN());
  assert.ok(!/^\s*GRANT\b/im.test(down) && !/\bCASCADE\b/i.test(down) && !/\bTRUNCATE\b/i.test(down) && !/DELETE\s+FROM\s+vynvori_support\./i.test(down), "the rollback deletes no record");
  assert.match(down, /pg_advisory_xact_lock\(742110, 8\)/);
  assert.equal([...down.matchAll(/^DO \$rollback\$/gm)].length, 1, "one DO block: a failed guard is never followed by a surviving DROP");
  assert.equal([...down.matchAll(/DROP FUNCTION/g)].length, 7);
  assert.equal([...down.matchAll(/DROP TABLE/g)].length, 3);
});

// ---- pure: library ----------------------------------------------------------------------------------------------------------------

test("pure: the library takes no owner, no amount, no state and no time, reads no environment, and has no timer, retry or provider call", () => {
  const source = read("../src/support-reconciliation.ts").replace(/\/\*[\s\S]*?\*\//g, "").split("\n").filter(line => !line.trim().startsWith("//")).join("\n");
  assert.ok(!/process\.env/.test(source));
  assert.ok(!/setInterval|setTimeout|retry|from "(openai|@anthropic-ai|stripe|@medusajs)/i.test(source));
  assert.ok(!/INSERT\s+INTO|UPDATE\s+vynvori|DELETE\s+FROM/i.test(source), "only definer calls and the two read-only ledger reads");
  const keys = (name: string) => {
    const match = new RegExp(`const ${name} = z\\.object\\(\\{([\\s\\S]*?)\\}\\)\\.strict\\(\\);`).exec(source);
    assert.ok(match, name);
    return [...match[1]!.matchAll(/(?:^|[\s,{])(\w+):\s/g)].map(entry => entry[1]).sort();
  };
  assert.deepEqual(keys("ProposeSchema"), ["actorProfileId", "caseId", "commandKey", "correlationId", "expectedRevision", "operationId", "outcome", "stepUpAt", "storefrontId", "subjectId", "subjectKind"]);
  assert.deepEqual(keys("ApproveSchema"), ["actorProfileId", "caseId", "commandKey", "correlationId", "expectedRevision", "operationId", "proposalId", "stepUpAt", "storefrontId"]);
  assert.deepEqual(keys("EscalateSchema"), ["actorProfileId", "caseId", "commandKey", "correlationId", "expectedRevision", "reasonCode", "storefrontId"]);
  for (const name of ["ProposeSchema", "ApproveSchema", "EscalateSchema"]) assert.ok(!/\b(amount|units|price|cents|currency|owner|userId|state|settled|released|at)\b/i.test(keys(name).join(" ").replace(/stepUpAt/, "")), name + " has no amount, state, owner or time field");
  assert.ok(!/"clean"|reconciled_unknown|\bdefault\w*Outcome\b/.test(source), "no default or third outcome");
  assert.ok(!/vynvori_ledger|vendor_cost_evidence|credit_reservations|from "\.\/ledger-/.test(source), "the module names no ledger table and imports no ledger module: every ledger read is a port (ledger isolation rules stay untouched)");
  assert.equal(RECONCILIATION_CODES.length, new Set(RECONCILIATION_CODES).size);
});

test("pure: nothing under apps/ or packages/commerce imports the reconciliation module", () => {
  const offenders: string[] = [];
  const walk = (directory: string) => {
    for (const name of readdirSync(directory)) {
      if (name === "node_modules" || name === ".next") continue;
      const path = join(directory, name), info = statSync(path);
      if (info.isDirectory()) { walk(path); continue; }
      if (!/\.(ts|tsx|mjs|js)$/.test(name) || /\.test\.|[\\/]tests[\\/]/.test(path)) continue;
      // Only the one reviewed runtime (SA10c, support-runtime.ts, no ledger module and no evidence port) may import it.
      if (!/[\\/]apps[\\/]web[\\/]src[\\/]server[\\/]support-runtime\.ts$/.test(path) && /support-reconciliation|@vynvori\/db\/support-reconciliation/.test(readFileSync(path, "utf8"))) offenders.push(path);
    }
  };
  for (const root of [here("../../../apps"), here("../../commerce/src")]) walk(root);
  assert.deepEqual(offenders, []);
});

const fakePool = (behaviour: (sql: string, values: unknown[]) => Promise<{ rows: unknown[] }>) => {
  const calls: { sql: string; values: unknown[] }[] = [];
  const pool = { query: async (sql: string, values: unknown[]) => { calls.push({ sql, values }); return behaviour(sql, values); } } as unknown as Pool;
  return { pool, calls };
};
const proposeInput = (over: Partial<ProposeReconciliationInput> = {}): ProposeReconciliationInput => ({
  actorProfileId: randomUUID(), caseId: randomUUID(), storefrontId: STORE, subjectKind: "reservation", subjectId: randomUUID(), outcome: "reconciled_delivered", operationId: "op-1",
  expectedRevision: 2, commandKey: "rp-1", stepUpAt: new Date().toISOString(), ...over,
});
const approveInput = (over: Partial<ApproveReconciliationInput> = {}): ApproveReconciliationInput => ({
  actorProfileId: randomUUID(), caseId: randomUUID(), storefrontId: STORE, proposalId: randomUUID(), operationId: "op-1", expectedRevision: 2, commandKey: "ra-1", stepUpAt: new Date().toISOString(), ...over,
});

test("pure: malformed input and configuration are INVALID_REQUEST before any SQL, and the port is not read for them", async () => {
  let portReads = 0;
  const counting = { evidenceFor: async () => { portReads++; return null; } } as ProviderOutcomeEvidencePort;
  const { pool, calls } = fakePool(async () => { throw new Error("must not be called"); });
  const badPropose: unknown[] = [
    proposeInput({ actorProfileId: "admin@vynvori.example" }), proposeInput({ actorProfileId: randomUUID().toUpperCase() }), proposeInput({ outcome: "reconciled_unknown" as never }),
    { ...proposeInput(), ownerProfileId: randomUUID() }, { ...proposeInput(), amount: 5 }, { ...proposeInput(), state: "resolved_upheld" }, proposeInput({ subjectKind: "order" as never }),
    proposeInput({ stepUpAt: "2026-12-04T10:00:00" }), proposeInput({ expectedRevision: 0 }), proposeInput({ commandKey: "" }), proposeInput({ storefrontId: "X" }), proposeInput({ operationId: "has space" }),
    proposeInput({ correlationId: "has space" }),
  ];
  for (const input of badPropose) assert.deepEqual(await proposeReconciliation(pool, input as ProposeReconciliationInput, { providerEvidence: counting }, CONFIG), { ok: false, code: "INVALID_REQUEST" }, JSON.stringify(input));
  const badApprove: unknown[] = [
    approveInput({ proposalId: "x" }), { ...approveInput(), outcome: "reconciled_delivered" }, { ...approveInput(), evidenceRef: "plane-b/evidence-1" }, { ...approveInput(), amount: 1 },
    approveInput({ commandKey: "k".repeat(129) }), approveInput({ stepUpAt: "yesterday" }),
  ];
  for (const input of badApprove) assert.deepEqual(await approveReconciliation(pool, input as ApproveReconciliationInput, { providerEvidence: counting }, CONFIG), { ok: false, code: "INVALID_REQUEST" }, JSON.stringify(input));
  for (const stepUpMaxAgeSeconds of [0, -1, 1.5, 2_147_483_648, Number.NaN]) {
    assert.deepEqual(await proposeReconciliation(pool, proposeInput(), { providerEvidence: counting }, { stepUpMaxAgeSeconds }), { ok: false, code: "INVALID_REQUEST" });
    assert.deepEqual(await approveReconciliation(pool, approveInput(), { providerEvidence: counting }, { stepUpMaxAgeSeconds }), { ok: false, code: "INVALID_REQUEST" });
  }
  assert.deepEqual(await escalateReconciliation(pool, { actorProfileId: randomUUID(), caseId: randomUUID(), storefrontId: STORE, reasonCode: "Bad Reason", expectedRevision: 1, commandKey: "e-1" }), { ok: false, code: "INVALID_REQUEST" });
  assert.deepEqual(await readReconciliationCase(pool, { actorProfileId: "x", caseId: randomUUID(), storefrontId: STORE }), { ok: false, code: "INVALID_REQUEST" });
  assert.deepEqual(await customerHoldView(pool, { amountsFor: async () => ({ heldUnits: 0, settledUnits: 0, releasedUnits: 0 }) }, "x", randomUUID()), { ok: false, code: "INVALID_REQUEST" });
  assert.deepEqual(await reconciliationOverview(pool, { findOrphans: async () => ({ orphans: [], truncated: false }) }, { actorProfileId: randomUUID(), storefrontId: STORE, olderThan: new Date(Number.NaN) }), { ok: false, code: "INVALID_REQUEST" });
  assert.equal(calls.length, 0);
  assert.equal(portReads, 0);
});

test("pure: the port's evidence is re-validated; absent, throwing, wrong-kind, other-operation or invoice-shaped evidence reaches the database as NO reference", async () => {
  const caseId = randomUUID(), proposalId = randomUUID();
  const refFor = async (evidenceFor: ((operationId: string) => Promise<unknown>) | undefined, outcome: Outcome = "reconciled_delivered") => {
    const { pool, calls } = fakePool(async () => ({ rows: [{ r: { ok: true, code: "OK", caseId, proposalId, outcome, replayed: false } }] }));
    await proposeReconciliation(pool, proposeInput({ caseId, outcome, operationId: "op-1" }), { providerEvidence: evidenceFor ? { evidenceFor } as unknown as ProviderOutcomeEvidencePort : undefined }, CONFIG);
    return calls[0]!.values[7];
  };
  assert.equal(await refFor(async () => ({ transition: "settle", operationId: "op-1", evidenceKind: "persisted_delivered", evidenceRef: "ref-1", hasVerifiedManifestHash: true, ownerAndRightsVerified: true })), "ref-1");
  assert.equal(await refFor(async () => ({ transition: "release", operationId: "op-1", evidenceKind: "verified_zero_charge_failure", evidenceRef: "ref-2" }), "reconciled_uncharged_failure"), "ref-2");
  assert.equal(await refFor(undefined), null, "absent port");
  assert.equal(await refFor(async () => null), null, "no evidence");
  assert.equal(await refFor(async () => { throw new Error("provider down"); }), null, "a port that throws");
  assert.equal(await refFor(async () => ({ transition: "settle", operationId: "op-other", evidenceKind: "persisted_delivered", evidenceRef: "ref-1", hasVerifiedManifestHash: true, ownerAndRightsVerified: true })), null, "another operation");
  assert.equal(await refFor(async () => ({ transition: "release", operationId: "op-1", evidenceKind: "verified_zero_charge_failure", evidenceRef: "ref-2" })), null, "uncharged-failure evidence cannot back a delivery");
  assert.equal(await refFor(async () => ({ transition: "settle", operationId: "op-1", evidenceKind: "persisted_delivered", evidenceRef: "ref-1", hasVerifiedManifestHash: true, ownerAndRightsVerified: true }), "reconciled_uncharged_failure"), null, "delivery evidence cannot back a release");
  assert.equal(await refFor(async () => ({ transition: "settle", operationId: "op-1", evidenceKind: "persisted_delivered", evidenceRef: "ref-1", hasVerifiedManifestHash: false, ownerAndRightsVerified: true })), null, "no verified manifest hash");
  assert.equal(await refFor(async () => ({ transition: "settle", operationId: "op-1", evidenceKind: "vendor_invoice", evidenceRef: "inv-1", hasVerifiedManifestHash: true, ownerAndRightsVerified: true })), null, "a vendor invoice is not evidence");
  assert.equal(await refFor(async () => ({ transition: "hold", operationId: "op-1", evidenceKind: "outcome_unknown", evidenceRef: "ref-3", reason: "outcome_unknown" })), null, "an unknown outcome is not a resolution");
  assert.equal(await refFor(async () => ({ transition: "settle", operationId: "op-1", evidenceKind: "persisted_delivered", evidenceRef: "r".repeat(513), hasVerifiedManifestHash: true, ownerAndRightsVerified: true })), null, "an oversized reference");
  assert.equal(await refFor(async () => ({ transition: "settle", operationId: "op-1", evidenceKind: "persisted_delivered", evidenceRef: "ref-1", hasVerifiedManifestHash: true, ownerAndRightsVerified: true, amountUsdMicros: 5 })), null, "an unexpected field is not accepted");
  // approve passes kind AND reference (so a reference cannot match across kinds)
  const { pool, calls } = fakePool(async () => ({ rows: [{ r: { ok: false, code: "EVIDENCE_REQUIRED" } }] }));
  await approveReconciliation(pool, approveInput({ operationId: "op-1" }), { providerEvidence: port("op-1", "reconciled_uncharged_failure", "ref-9") }, CONFIG);
  assert.deepEqual([calls[0]!.values[5], calls[0]!.values[6]], ["verified_zero_charge_failure", "ref-9"]);
});

test("pure: database answers map to typed results; the raw driver error is dropped; a malformed or self-contradicting row is UNAVAILABLE", async () => {
  const caseId = randomUUID(), proposalId = randomUUID(), decisionId = randomUUID();
  const deps = { providerEvidence: port("op-1", "reconciled_delivered") };
  const propose = (row: unknown) => proposeReconciliation(fakePool(async () => ({ rows: [{ r: row }] })).pool, proposeInput({ operationId: "op-1" }), deps, CONFIG);
  const approve = (row: unknown) => approveReconciliation(fakePool(async () => ({ rows: [{ r: row }] })).pool, approveInput({ operationId: "op-1" }), deps, CONFIG);
  assert.deepEqual(await propose({ ok: true, code: "OK", caseId, proposalId, outcome: "reconciled_delivered", replayed: false }), { ok: true, caseId, proposalId, outcome: "reconciled_delivered", replayed: false });
  assert.deepEqual(await propose({ ok: true, code: "OK", caseId, proposalId, outcome: "reconciled_delivered", replayed: false, extra: 1 }), { ok: false, code: "UNAVAILABLE" });
  const okApprove = { ok: true, code: "OK", caseId, state: "resolved_upheld", revision: 4, decisionId, outcome: "reconciled_delivered", replayed: false };
  assert.deepEqual(await approve(okApprove), { ok: true, caseId, state: "resolved_upheld", revision: 4, decisionId, outcome: "reconciled_delivered", replayed: false });
  assert.deepEqual(await approve({ ...okApprove, state: "resolved_not_upheld" }), { ok: false, code: "UNAVAILABLE" }, "outcome and state must agree");
  assert.deepEqual(await approve({ ...okApprove, outcome: "reconciled_uncharged_failure" }), { ok: false, code: "UNAVAILABLE" });
  assert.deepEqual(await approve({ ok: false, code: "STALE_REVISION", currentRevision: 7 }), { ok: false, code: "STALE_REVISION", currentRevision: 7 });
  for (const code of RECONCILIATION_CODES.filter(c => !["OK", "INVALID_REQUEST"].includes(c))) assert.deepEqual(await approve({ ok: false, code }), { ok: false, code }, code);
  assert.deepEqual(await approve({ ok: false, code: "INVALID_REQUEST" }), { ok: false, code: "UNAVAILABLE" }, "the database never answers INVALID_REQUEST");
  assert.deepEqual(await approve({ ok: false, code: "SOMETHING_NEW" }), { ok: false, code: "UNAVAILABLE" });
  assert.deepEqual(await approve(undefined), { ok: false, code: "UNAVAILABLE" });
  const throwing = (error: unknown) => approveReconciliation(fakePool(async () => { throw error; }).pool, approveInput({ operationId: "op-1" }), deps, CONFIG);
  assert.deepEqual(await throwing(Object.assign(new Error("secret detail"), { code: "22023" })), { ok: false, code: "INVALID_REQUEST" });
  assert.deepEqual(await throwing(Object.assign(new Error("secret detail"), { code: "XX000" })), { ok: false, code: "UNAVAILABLE" });
  assert.deepEqual(await throwing(Object.assign(new Error("secret detail"), { code: "42501" })), { ok: false, code: "UNAVAILABLE" });
  const { pool, calls } = fakePool(async () => ({ rows: [{ r: { ok: false, code: "DENIED" } }] }));
  await approveReconciliation(pool, approveInput({ stepUpAt: null, operationId: "op-1" }), deps, { stepUpMaxAgeSeconds: undefined });
  assert.equal(calls[0]!.values[9], null, "no step-up is passed as null");
  assert.equal(calls[0]!.values[10], null, "an unset window is passed as null (the database denies)");
});

test("pure: a vendor-cost handle that is not a port is refused, port output is validated, and the customer view is built from named fields only", async () => {
  const { pool } = fakePool(async () => { throw new Error("must not be called"); });
  assert.deepEqual(await readVendorCost(pool, pool as never, { actorProfileId: randomUUID(), caseId: randomUUID(), storefrontId: STORE }), { ok: false, code: "INVALID_REQUEST" }, "a database handle is not a cost port");
  const caseId = randomUUID(), operationId = "op-1";
  const costDb = fakePool(async () => ({ rows: [{ r: { ok: true, code: "OK", caseId, operationId, ownerProfileId: randomUUID() } }] })).pool;
  const line = { evidenceKind: "invoice", evidenceRef: "inv-1", amountUsdMicros: 5, recordedAt: "2026-12-06T00:00:00.000Z" };
  const read = (lines: unknown) => readVendorCost(costDb, { costFor: async () => lines } as unknown as VendorCostPort, { actorProfileId: randomUUID(), caseId, storefrontId: STORE });
  assert.deepEqual(await read([line]), { ok: true, lines: [line] });
  assert.deepEqual(await read([{ ...line, extra: 1 }]), { ok: false, code: "UNAVAILABLE" }, "an unexpected field");
  assert.deepEqual(await read([{ ...line, evidenceKind: "settled" }]), { ok: false, code: "UNAVAILABLE" });
  assert.deepEqual(await read([{ ...line, amountUsdMicros: -1 }]), { ok: false, code: "UNAVAILABLE" });
  assert.deepEqual(await readVendorCost(costDb, { costFor: async () => { throw new Error("down"); } } as unknown as VendorCostPort, { actorProfileId: randomUUID(), caseId, storefrontId: STORE }), { ok: false, code: "UNAVAILABLE" });
  const db = fakePool(async () => ({ rows: [{ r: { ok: true, code: "OK", caseId, state: "reconciling", operationId: "op-1" } }] })).pool;
  const amounts = (value: unknown): OwnerHoldAmountsPort => ({ amountsFor: async () => value as never });
  const view = await customerHoldView(db, amounts({ heldUnits: 4, settledUnits: 0, releasedUnits: 0, staff: "leak", evidenceRef: "leak" }), randomUUID(), caseId);
  assert.deepEqual(view, { ok: true, view: { caseId, status: "open", heldUnits: 4, settledUnits: 0, releasedUnits: 0 } });
  assert.deepEqual(Object.keys((view as { view: object }).view).sort(), ["caseId", "heldUnits", "releasedUnits", "settledUnits", "status"]);
  assert.deepEqual(await customerHoldView(db, amounts({ heldUnits: "x", settledUnits: 1, releasedUnits: 0 }), randomUUID(), caseId), { ok: false, code: "UNAVAILABLE" });
  assert.deepEqual(await customerHoldView(db, amounts({ heldUnits: -1, settledUnits: 1, releasedUnits: 0 }), randomUUID(), caseId), { ok: false, code: "UNAVAILABLE" });
  assert.deepEqual(await customerHoldView(db, { amountsFor: async () => { throw new Error("down"); } }, randomUUID(), caseId), { ok: false, code: "UNAVAILABLE" });
});

// ---- Postgres -----------------------------------------------------------------------------------------------------------------------

async function applyLedgerPlanRaw(admin: Client) {
  const plan = ledgerMigrationPlan();
  await admin.query("BEGIN");
  try {
    for (const migration of plan.migrations) await admin.query(migration.sql);
    await admin.query("COMMIT");
  } catch (error) { await admin.query("ROLLBACK").catch(() => undefined); throw error; }
  return plan.migrations.length;
}

interface Roles { readonly caseRoles: ReturnType<typeof newCaseRoles>; readonly costReader: string; readonly finderReader: string; readonly amountsReader: string }
const newRoles = (): Roles => { const caseRoles = newCaseRoles(); return { caseRoles, costReader: caseRoles.definer.replace("m8a_cdef_", "m8a_rvc_"), finderReader: caseRoles.definer.replace("m8a_cdef_", "m8a_rvf_"), amountsReader: caseRoles.definer.replace("m8a_cdef_", "m8a_rva_") }; };
/** Rollout re-own and grants (ADR-0027 SA7 rollout), exactly as documented and nothing broader. */
async function prepareRoles(admin: Client, roles: Roles) {
  await prepareCaseRuntime(admin, roles.caseRoles);
  const { definer, runtime } = roles.caseRoles;
  await admin.query(`GRANT SELECT, INSERT ON ${TABLES.map(table => "vynvori_support." + table).join(", ")} TO ${q(definer)}`);
  await admin.query(`GRANT USAGE ON SCHEMA vynvori_ledger TO ${q(definer)}`);
  for (const command of LEDGER_COMMANDS) await admin.query(`GRANT EXECUTE ON FUNCTION vynvori_ledger.${command} TO ${q(definer)}`);
  for (const command of COMMANDS) await admin.query(`GRANT EXECUTE ON FUNCTION vynvori_support.${command} TO ${q(runtime)}`);
  // The dedicated vendor-cost read role (ADR-0021 F5): it can read cost rows and nothing else; the runtime role has no path to them.
  await admin.query(`CREATE ROLE ${q(roles.costReader)} NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB`);
  await admin.query(`GRANT USAGE ON SCHEMA vynvori_ledger TO ${q(roles.costReader)}`);
  await admin.query(`GRANT SELECT ON vynvori_ledger.vendor_cost_evidence TO ${q(roles.costReader)}`);
  // SA10 read roles. The orphan finder reads reservations and the hold entry times (no cost, no wallet). The customer hold view's amounts reader holds
  // column-level SELECT on exactly the five reservation columns its query touches: it must never be the S8 checker role (eleven ledger tables).
  for (const role of [roles.finderReader, roles.amountsReader]) {
    await admin.query(`CREATE ROLE ${q(role)} NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB`);
    await admin.query(`GRANT USAGE ON SCHEMA vynvori_ledger TO ${q(role)}`);
  }
  await admin.query(`GRANT SELECT ON vynvori_ledger.credit_reservations, vynvori_ledger.ledger_entries TO ${q(roles.finderReader)}`);
  await admin.query(`GRANT SELECT (user_id, operation_id, state, hold_units, charge_units) ON vynvori_ledger.credit_reservations TO ${q(roles.amountsReader)}`);
}
async function dropRoles(admin: Client, roles: Roles) {
  await dropCaseRoles(admin, roles.caseRoles);
  await admin.query(`REASSIGN OWNED BY ${q(roles.costReader)} TO CURRENT_USER`).catch(() => undefined);
  await admin.query(`DROP OWNED BY ${q(roles.costReader)}`).catch(() => undefined);
  await admin.query(`DROP ROLE IF EXISTS ${q(roles.costReader)}`).catch(() => undefined);
  for (const role of [roles.finderReader, roles.amountsReader]) {
    await admin.query(`REASSIGN OWNED BY ${q(role)} TO CURRENT_USER`).catch(() => undefined);
    await admin.query(`DROP OWNED BY ${q(role)}`).catch(() => undefined);
    await admin.query(`DROP ROLE IF EXISTS ${q(role)}`).catch(() => undefined);
  }
}

test("SA7 hold reconciliation across support 0006 and ledger 0012 under dedicated non-superuser roles (Postgres)", { skip: supportTarget.skip }, async t => {
  assert.ok(supportTarget.url, "CI_REQUIRE_PG_TESTS=1 requires M8A_TEST_POSTGRES_URL or M2_CREATIVE_DATABASE_URL");
  const admin: Client = await freshSupport("reconciliation");
  const roles = newRoles();
  const pools: Pool[] = [];
  let runtime!: Pool, ledger!: Pool, writer!: Pool, costPool!: Pool, finderPool!: Pool, amountsPool!: Pool;
  try {
    await applyLedgerPlanRaw(admin);
    await prepareRoles(admin, roles);
    runtime = await poolAsRole("reconciliation", roles.caseRoles.runtime, 3); pools.push(runtime);
    writer = await poolAsRole("reconciliation", roles.caseRoles.writer, 1); pools.push(writer);
    costPool = await poolAsRole("reconciliation", roles.costReader, 1); pools.push(costPool);
    finderPool = await poolAsRole("reconciliation", roles.finderReader, 1); pools.push(finderPool);
    amountsPool = await poolAsRole("reconciliation", roles.amountsReader, 1); pools.push(amountsPool);
    const url = assertDisposableTarget(supportTarget.url!, databaseFor("reconciliation")); url.pathname = "/" + databaseFor("reconciliation");
    ledger = new Pool({ connectionString: url.toString(), max: 2 }); ledger.on("error", () => undefined); pools.push(ledger);

    /** The three ledger-side ports, built from the SA10 production adapters, each over its own dedicated non-superuser read role (never the checker, never the runtime). */
    const finder: OrphanFinderPort = orphanFinderPort(finderPool);
    const costPortFor = (reader: Pool): VendorCostPort => ({ costFor: operationId => readVendorCostByOperation(reader, operationId) });
    const amountsPort: OwnerHoldAmountsPort = { amountsFor: (owner, operationId) => ownerReservationAmounts(amountsPool, owner, operationId) };

    const staff = {
      support: await insertProfile(admin), a: await insertProfile(admin), b: await insertProfile(admin), finance: await insertProfile(admin), stranger: await insertProfile(admin),
    };
    const resolver = ["reconciliation:resolve", "case:decide", "case:read", "case:read_evidence"];
    const grants = {
      support: await issueGrant(admin, { profileId: staff.support, role: "support", permissions: ["case:assign", "case:escalate", "case:read", "case:read_evidence"] }),
      a: await issueGrant(admin, { profileId: staff.a, role: "finance_analyst", permissions: resolver }),
      b: await issueGrant(admin, { profileId: staff.b, role: "finance_analyst", permissions: resolver }),
      finance: await issueGrant(admin, { profileId: staff.finance, role: "finance_analyst", permissions: ["billing:view_vendor_cost", "case:read"] }),
      aOtherStore: await issueGrant(admin, { profileId: staff.stranger, role: "finance_analyst", permissions: resolver, scope: [OTHER_STORE] }),
    };
    let keySeq = 0;
    const key = (label = "k") => `${label}-${++keySeq}-${randomUUID().slice(0, 6)}`;
    const step = () => iso(-60_000);

    /** Ledger idempotency keys are 16 to 128 characters. */
    const lkey = (label: string) => `${label}-${String(++keySeq).padStart(6, "0")}-${randomUUID().slice(0, 8)}`;
    const source = await registerSyntheticGrantSource(admin);
    let funds = 0;
    const fund = (userId: string, units: number) => grantSyntheticCredits(ledger, { userId, grantSourceId: source, sourceRef: `funds-${++funds}`, units });
    const buckets = async (userId: string) => {
      const row = (await admin.query("SELECT available_units::int a, reserved_units::int r, held_for_review_units::int h, consumed_units::int c FROM vynvori_ledger.wallets WHERE user_id = $1", [userId])).rows[0];
      return { a: row.a as number, r: row.r as number, h: row.h as number, c: row.c as number };
    };
    const resState = async (id: string) => (await admin.query("SELECT state FROM vynvori_ledger.credit_reservations WHERE reservation_id = $1", [id])).rows[0].state as string;
    const totals = async () => (await admin.query(`SELECT (SELECT count(*) FROM vynvori_support.reconciliation_proposals)::int p, (SELECT count(*) FROM vynvori_support.reconciliation_decisions)::int d,
      (SELECT count(*) FROM vynvori_support.reconciliation_escalations)::int e, (SELECT count(*) FROM vynvori_ledger.ledger_hold_resolutions)::int l, (SELECT count(*) FROM vynvori_ledger.ledger_entries)::int le,
      (SELECT count(*) FROM vynvori_support.case_events)::int ce`)).rows[0] as { p: number; d: number; e: number; l: number; le: number; ce: number };
    const caseRow = async (caseId: string) => (await admin.query("SELECT state, revision FROM vynvori_support.support_cases WHERE case_id = $1", [caseId])).rows[0] as { state: string; revision: number };
    const lastAudit = async (caseId: string, permission = "reconciliation:resolve") =>
      (await admin.query("SELECT decision, reason_code FROM vynvori_support.staff_audit WHERE resource_id = $1 AND permission = $2 ORDER BY occurred_at DESC LIMIT 1", [caseId, permission])).rows[0] as { decision: string; reason_code: string } | undefined;

    /** A funded user with one bundle (holds 4/3/3, charges 3/3/2), all dispatched, the first two held for review, the third still reserved. */
    const heldBundle = async () => {
      const user = await syntheticProfileWithWallet(admin);
      await fund(user, SYNTHETIC_BUNDLE_HOLD);
      const bundle = await authorizeQuote(ledger, { userId: user, quoteVersionId: await issueTestQuote(ledger, user, "bundle", "bundle-" + randomUUID()), idempotencyKey: lkey("authorize"), consent: consent(), now: new Date(), pricePolicy: currentPricePolicy, eligibility: eligibilityPort() });
      for (const r of bundle.reservations) await recordWorkflowRef(ledger, { userId: user, component: "workflow", reservationId: r.reservationId, workflowRef: "wf/" + randomUUID(), idempotencyKey: lkey("dispatch") });
      const [r0, r1, r2] = bundle.reservations as [ReservationRecord, ReservationRecord, ReservationRecord];
      for (const r of [r0, r1]) await holdReservation(ledger, { userId: user, component: "workflow", reservationId: r.reservationId, evidence: { transition: "hold", operationId: r.operationId, evidenceKind: "outcome_unknown", evidenceRef: "plane-b/unknown-1", reason: "outcome_unknown" }, idempotencyKey: lkey("hold") });
      return { user, r0, r1, r2 };
    };
    /** A provider_unknown case opened by the ledger observer for `operationId`, routed to reconciling (support routes, a decider reconciles). */
    const reconcileCase = async (owner: string, operationId: string, to: "open" | "under_review" | "reconciling" = "reconciling", kind: "provider_unknown" | "quarantine_review" = "provider_unknown") => {
      const opened = await openSystemCase(runtime, { ownerProfileId: owner, storefrontId: STORE, kind, sourceKind: kind === "provider_unknown" ? "unknown_hold" : "scan_timeout", sourceRef: "hold:" + randomUUID(), subjectRef: operationId, actor: "ledger" });
      assert.ok(opened.ok, JSON.stringify(opened));
      let revision = opened.revision;
      if (to !== "open") {
        const routed = await transitionCase(runtime, { actorProfileId: staff.support, caseId: opened.caseId, storefrontId: STORE, toState: "under_review", expectedRevision: revision, reasonCode: "review", commandKey: key() });
        assert.ok(routed.ok, JSON.stringify(routed));
        revision = routed.revision;
      }
      if (to === "reconciling") {
        const moved = await transitionCase(runtime, { actorProfileId: staff.a, caseId: opened.caseId, storefrontId: STORE, toState: "reconciling", expectedRevision: revision, reasonCode: "evidence_requested", commandKey: key() });
        assert.ok(moved.ok, JSON.stringify(moved));
        revision = moved.revision;
      }
      return { caseId: opened.caseId, revision, owner, operationId };
    };
    type Case = Awaited<ReturnType<typeof reconcileCase>>;
    type Subject = { kind: "reservation" | "promo_claim"; id: string };
    const propose = (c: Case, subject: Subject, outcome: Outcome, over: Partial<ProposeReconciliationInput> = {}, deps?: { providerEvidence: ProviderOutcomeEvidencePort | undefined }) =>
      proposeReconciliation(runtime, { actorProfileId: staff.a, caseId: c.caseId, storefrontId: STORE, subjectKind: subject.kind, subjectId: subject.id, outcome, operationId: c.operationId, expectedRevision: c.revision,
        commandKey: key("propose"), stepUpAt: step(), ...over }, deps ?? { providerEvidence: port(c.operationId, outcome) }, CONFIG);
    const approve = (c: Case, proposalId: string, outcome: Outcome, over: Partial<ApproveReconciliationInput> = {}, deps?: { providerEvidence: ProviderOutcomeEvidencePort | undefined }, config: { stepUpMaxAgeSeconds: number | undefined } = CONFIG) =>
      approveReconciliation(runtime, { actorProfileId: staff.b, caseId: c.caseId, storefrontId: STORE, proposalId, operationId: c.operationId, expectedRevision: c.revision,
        commandKey: key("approve"), stepUpAt: step(), ...over }, deps ?? { providerEvidence: port(c.operationId, outcome) }, config);
    const proposed = async (c: Case, subject: Subject, outcome: Outcome) => {
      const done = await propose(c, subject, outcome);
      assert.ok(done.ok, JSON.stringify(done));
      return done.proposalId;
    };
    const reservation = (r: ReservationRecord): Subject => ({ kind: "reservation", id: r.reservationId });

    await t.test("catalogue: both journals applied, 12 guards ENABLE ALWAYS, nothing executable by PUBLIC, the runtime holds exactly the five commands, and no role path reaches the ledger or the tables", async () => {
      assert.deepEqual((await admin.query("SELECT file FROM vynvori_support_migrations.applied ORDER BY file")).rows.map(row => row.file), supportMigrationPlan().migrations.map(m => m.file));
      assert.equal((await admin.query("SELECT count(*)::int n FROM pg_proc WHERE oid = 'vynvori_ledger.ledger_command_resolve_hold(uuid,text,uuid,text,uuid,text,text,text,boolean,boolean)'::regprocedure")).rows[0].n, 1);
      const triggers = (await admin.query(`SELECT t.tgenabled FROM pg_trigger t WHERE NOT t.tgisinternal AND t.tgrelid IN (${TABLES.map(table => `'vynvori_support.${table}'::regclass`).join(", ")})`)).rows as { tgenabled: string }[];
      assert.equal(triggers.length, 12);
      assert.ok(triggers.every(trigger => trigger.tgenabled === "A"));
      for (const fn of [...COMMANDS, ...GUARDS]) assert.equal((await admin.query("SELECT has_function_privilege('public', $1::regprocedure, 'EXECUTE') AS p", ["vynvori_support." + fn])).rows[0].p, false, fn);
      for (const fn of COMMANDS) assert.equal((await admin.query("SELECT has_function_privilege($1, $2::regprocedure, 'EXECUTE') AS p", [roles.caseRoles.runtime, "vynvori_support." + fn])).rows[0].p, true, fn);
      for (const fn of GUARDS) assert.equal((await admin.query("SELECT has_function_privilege($1, $2::regprocedure, 'EXECUTE') AS p", [roles.caseRoles.runtime, "vynvori_support." + fn])).rows[0].p, false, fn);
      for (const command of LEDGER_COMMANDS) {
        assert.equal((await admin.query("SELECT has_function_privilege($1, $2::regprocedure, 'EXECUTE') AS p", [roles.caseRoles.runtime, "vynvori_ledger." + command])).rows[0].p, false, "the runtime cannot call the ledger command: " + command);
        assert.equal((await admin.query("SELECT has_function_privilege($1, $2::regprocedure, 'EXECUTE') AS p", [roles.caseRoles.definer, "vynvori_ledger." + command])).rows[0].p, true, "only the support definer can: " + command);
      }
      await assert.rejects(runtime.query("SELECT * FROM vynvori_ledger.ledger_command_resolve_hold($1,'direct-call-0123456789',$2,'reconciled_delivered',$3,'staff:x','op','ref',true,true)", [randomUUID(), randomUUID(), randomUUID()]), sqlCode("42501"));
      for (const table of TABLES) {
        await assert.rejects(runtime.query(`INSERT INTO vynvori_support.${table} DEFAULT VALUES`), sqlCode("42501"), "runtime INSERT " + table);
        await assert.rejects(runtime.query(`SELECT 1 FROM vynvori_support.${table}`), sqlCode("42501"), "runtime SELECT " + table);
      }
      await assert.rejects(runtime.query("SELECT 1 FROM vynvori_ledger.vendor_cost_evidence"), sqlCode("42501"), "the runtime has no path to vendor cost");
      assert.equal((await admin.query("SELECT count(*)::int AS n FROM pg_auth_members WHERE roleid = $1::regrole", [roles.caseRoles.definer])).rows[0].n, 0, "no role is a member of the definer owner (membership would pass the write guards)");
      const columns = (await admin.query(`SELECT column_name FROM information_schema.columns WHERE table_schema = 'vynvori_support' AND table_name IN (${TABLES.map(table => `'${table}'`).join(", ")})`)).rows;
      assert.ok(!columns.some(row => /email|amount|price|cents|currency|credit|balance|refund|cost|units/i.test(String(row.column_name))));
    });

    await t.test("privilege model B: a role with plain INSERT, pg_write_all_data or the fixture superuser cannot write a proposal, decision or escalation; the guards also hold under session_replication_role = replica", async () => {
      const h = await heldBundle();
      const c = await reconcileCase(h.user, h.r0.operationId);
      const before = await totals();
      const rawProposal = (client: { query(text: string, values?: unknown[]): Promise<unknown> }) => client.query(
        `INSERT INTO vynvori_support.reconciliation_proposals(proposal_id, case_id, storefront_id, subject_kind, subject_id, outcome, evidence_kind, evidence_ref, operation_id, grant_id, audit_id, command_key, command_hash)
         VALUES (gen_random_uuid(), $1, $2, 'reservation', $3, 'reconciled_delivered', 'persisted_delivered', 'raw-ref', $4, $5, gen_random_uuid(), 'raw-key', repeat('a', 64))`,
        [c.caseId, STORE, h.r0.reservationId, h.r0.operationId, grants.a]);
      await assert.rejects(rawProposal(writer), (error: unknown) => /command functions/.test((error as Error).message), "pg_write_all_data is refused by the guard");
      await assert.rejects(rawProposal(admin), (error: unknown) => /command functions/.test((error as Error).message), "the superuser is refused once the functions are re-owned");
      await admin.query("BEGIN");
      try {
        await admin.query("SET LOCAL session_replication_role = replica");
        await assert.rejects(rawProposal(admin), (error: unknown) => /command functions/.test((error as Error).message), "ENABLE ALWAYS survives replica mode");
      } finally { await admin.query("ROLLBACK"); }
      const truncateAll = `TRUNCATE ${TABLES.map(table => "vynvori_support." + table).join(", ")}`; // one statement, so the foreign keys between them do not pre-empt the trigger
      await assert.rejects(admin.query(truncateAll), (error: unknown) => /append-only/i.test((error as Error).message) && sqlCode("23000")(error), "TRUNCATE");
      await admin.query("BEGIN");
      try {
        await admin.query("SET LOCAL session_replication_role = replica");
        await assert.rejects(admin.query(truncateAll), (error: unknown) => /append-only/i.test((error as Error).message), "TRUNCATE under replica mode");
      } finally { await admin.query("ROLLBACK"); }
      assert.deepEqual(await totals(), before);
    });

    await t.test("reconciled_delivered: propose by A then approve by B settles at the frozen charge in ONE ledger entry, closes the case resolved_upheld, records the decision, and a replay answers from the record", async () => {
      const h = await heldBundle();
      const H0 = SYNTHETIC_HOLDS[0], C0 = SYNTHETIC_CHARGES[0], H1 = SYNTHETIC_HOLDS[1];
      const c = await reconcileCase(h.user, h.r0.operationId);
      assert.deepEqual(await buckets(h.user), { a: 0, r: SYNTHETIC_BUNDLE_HOLD - H0 - H1, h: H0 + H1, c: 0 });
      const proposeKey = key("propose");
      const proposal = await propose(c, reservation(h.r0), "reconciled_delivered", { commandKey: proposeKey });
      assert.ok(proposal.ok, JSON.stringify(proposal));
      assert.equal(proposal.replayed, false);
      assert.deepEqual(await buckets(h.user), { a: 0, r: SYNTHETIC_BUNDLE_HOLD - H0 - H1, h: H0 + H1, c: 0 }, "a proposal moves nothing");
      assert.equal(await resState(h.r0.reservationId), "reconciliation_hold");
      assert.deepEqual(await caseRow(c.caseId), { state: "reconciling", revision: c.revision });
      assert.deepEqual(await propose(c, reservation(h.r0), "reconciled_delivered", { commandKey: proposeKey }), { ...proposal, replayed: true }, "a retry under the key replays");
      assert.deepEqual(await propose(c, reservation(h.r0), "reconciled_uncharged_failure", { commandKey: proposeKey }), { ok: false, code: "IDEMPOTENCY_CONFLICT" });
      assert.deepEqual(await lastAudit(c.caseId), { decision: "allow", reason_code: "allowed" });

      const approveKey = key("approve");
      const done = await approve(c, proposal.proposalId, "reconciled_delivered", { commandKey: approveKey });
      assert.ok(done.ok, JSON.stringify(done));
      assert.deepEqual([done.state, done.outcome, done.replayed, done.revision], ["resolved_upheld", "reconciled_delivered", false, c.revision + 1]);
      assert.deepEqual(await caseRow(c.caseId), { state: "resolved_upheld", revision: c.revision + 1 });
      assert.equal(await resState(h.r0.reservationId), "settled");
      assert.deepEqual(await buckets(h.user), { a: H0 - C0, r: SYNTHETIC_BUNDLE_HOLD - H0 - H1, h: H1, c: C0 }, "settled at the frozen charge; the sibling hold and the reserved sibling are untouched");
      const entries = (await admin.query("SELECT entry_kind FROM vynvori_ledger.ledger_entries WHERE reservation_id = $1 ORDER BY entry_kind", [h.r0.reservationId])).rows.map(row => row.entry_kind);
      assert.deepEqual(entries, ["hold", "hold_settle", "reserve"]);

      const decision = (await admin.query("SELECT * FROM vynvori_support.reconciliation_decisions WHERE case_id = $1", [c.caseId])).rows;
      assert.equal(decision.length, 1);
      const d = decision[0]!;
      assert.deepEqual([d.decision_id, d.proposal_id, d.user_id, d.storefront_id, d.subject_kind, d.subject_id, d.outcome, d.evidence_kind, d.evidence_ref, d.operation_id, d.proposer_grant_id, d.approver_grant_id],
        [done.decisionId, proposal.proposalId, h.user, STORE, "reservation", h.r0.reservationId, "reconciled_delivered", "persisted_delivered", "plane-b/evidence-1", h.r0.operationId, grants.a, grants.b]);
      const resolution = (await admin.query("SELECT decision_id, attested_staff_ref, operation_id, evidence_kind, evidence_ref, subject_kind, command_id FROM vynvori_ledger.ledger_hold_resolutions WHERE reservation_id = $1", [h.r0.reservationId])).rows[0];
      assert.deepEqual([resolution.decision_id, resolution.attested_staff_ref, resolution.operation_id, resolution.evidence_kind, resolution.evidence_ref, resolution.subject_kind, resolution.command_id],
        [done.decisionId, grants.b, h.r0.operationId, "persisted_delivered", "plane-b/evidence-1", "reservation", d.ledger_command_id], "the ledger record cites the SAME decision, the approver's grant and the evidence");
      const event = (await admin.query("SELECT event_kind, to_state, actor_kind, actor_ref, audit_id FROM vynvori_support.case_events WHERE event_id = $1", [d.event_id])).rows[0];
      assert.deepEqual([event.event_kind, event.to_state, event.actor_kind, event.actor_ref, event.audit_id], ["state_changed", "resolved_upheld", "staff", grants.b, d.audit_id]);
      assert.deepEqual(await lastAudit(c.caseId), { decision: "allow", reason_code: "allowed" });

      const before = await totals();
      assert.deepEqual(await approve(c, proposal.proposalId, "reconciled_delivered", { commandKey: approveKey }, { providerEvidence: undefined }), { ...done, replayed: true }, "the replay answers from the record: no port needed");
      assert.deepEqual(await approve(c, proposal.proposalId, "reconciled_delivered", { commandKey: approveKey, expectedRevision: c.revision + 5 }), { ok: false, code: "IDEMPOTENCY_CONFLICT" }, "same key, another payload");
      assert.deepEqual(await approve(c, proposal.proposalId, "reconciled_delivered"), { ok: false, code: "CASE_CLOSED" }, "a new key on the closed case");
      assert.deepEqual(await propose(c, reservation(h.r0), "reconciled_delivered"), { ok: false, code: "CASE_CLOSED" });
      assert.deepEqual(await totals(), before, "nothing is applied twice");
      assert.equal((await admin.query("SELECT count(*)::int n FROM vynvori_ledger.ledger_commands WHERE user_id = $1 AND command_kind = 'reservation_hold_resolve'", [h.user])).rows[0].n, 1);
    });

    await t.test("reconciled_uncharged_failure: the WHOLE hold returns to available in ONE hold_release entry and the case closes resolved_not_upheld", async () => {
      const h = await heldBundle();
      const H0 = SYNTHETIC_HOLDS[0], H1 = SYNTHETIC_HOLDS[1];
      const c = await reconcileCase(h.user, h.r1.operationId);
      const proposalId = await proposed(c, reservation(h.r1), "reconciled_uncharged_failure");
      const done = await approve(c, proposalId, "reconciled_uncharged_failure");
      assert.ok(done.ok, JSON.stringify(done));
      assert.deepEqual([done.state, done.outcome], ["resolved_not_upheld", "reconciled_uncharged_failure"]);
      assert.equal(await resState(h.r1.reservationId), "released");
      assert.deepEqual(await buckets(h.user), { a: H1, r: SYNTHETIC_BUNDLE_HOLD - H0 - H1, h: H0, c: 0 });
      assert.deepEqual((await admin.query("SELECT entry_kind FROM vynvori_ledger.ledger_entries WHERE reservation_id = $1 ORDER BY entry_kind", [h.r1.reservationId])).rows.map(row => row.entry_kind), ["hold", "hold_release", "reserve"]);
      assert.equal((await admin.query("SELECT evidence_kind FROM vynvori_support.reconciliation_decisions WHERE case_id = $1", [c.caseId])).rows[0].evidence_kind, "verified_zero_charge_failure");
    });

    await t.test("two people always: the same person, a second grant of the same person, and the case owner are refused; the proposer cannot approve, and nothing moves", async () => {
      const h = await heldBundle();
      const c = await reconcileCase(h.user, h.r0.operationId);
      const proposalId = await proposed(c, reservation(h.r0), "reconciled_delivered");
      const before = await totals(), wallet = await buckets(h.user);
      assert.deepEqual(await approve(c, proposalId, "reconciled_delivered", { actorProfileId: staff.a }), { ok: false, code: "SAME_APPROVER" });
      const second = await issueGrant(admin, { profileId: staff.a, role: "administrator", permissions: ["reconciliation:resolve", "case:read"] });
      assert.ok(second);
      assert.deepEqual(await approve(c, proposalId, "reconciled_delivered", { actorProfileId: staff.a }), { ok: false, code: "SAME_APPROVER" }, "a second grant of the same PERSON does not count");
      assert.deepEqual(await totals(), before);
      assert.deepEqual(await buckets(h.user), wallet);
      assert.equal(await resState(h.r0.reservationId), "reconciliation_hold");
      assert.deepEqual(await caseRow(c.caseId), { state: "reconciling", revision: c.revision });
      // the case owner can never be an actor, even with a resolving grant of their own
      const ownerGrant = await issueGrant(admin, { profileId: h.user, role: "finance_analyst", permissions: resolver });
      assert.ok(ownerGrant);
      assert.deepEqual(await propose(c, reservation(h.r0), "reconciled_delivered", { actorProfileId: h.user }), { ok: false, code: "DENIED" });
      assert.deepEqual(await lastAudit(c.caseId), { decision: "deny", reason_code: "self_resource" });
      assert.deepEqual(await approve(c, proposalId, "reconciled_delivered", { actorProfileId: h.user }), { ok: false, code: "DENIED" });
      assert.deepEqual(await totals(), before);
      // the database CHECK is the last backstop for two distinct grants
      await assert.rejects(admin.query("INSERT INTO vynvori_support.reconciliation_decisions(decision_id, case_id, proposal_id, event_id, user_id, storefront_id, subject_kind, subject_id, outcome, evidence_kind, evidence_ref, operation_id, proposer_grant_id, approver_grant_id, audit_id, ledger_command_id) VALUES (gen_random_uuid(), $1, $2, gen_random_uuid(), $3, $4, 'reservation', $5, 'reconciled_delivered', 'persisted_delivered', 'x', $6, $7, $7, gen_random_uuid(), gen_random_uuid())",
        [c.caseId, proposalId, h.user, STORE, h.r0.reservationId, h.r0.operationId, grants.a]), () => true);
    });

    await t.test("staff gate: no step-up, a stale, future or unconfigured step-up, a missing permission, another storefront and a revoked-scope staff are all DENIED with an audit row, and write nothing", async () => {
      const h = await heldBundle();
      const c = await reconcileCase(h.user, h.r0.operationId);
      const proposalId = await proposed(c, reservation(h.r0), "reconciled_delivered");
      const before = await totals();
      const denied = { ok: false, code: "DENIED" };
      const cases: [string, () => Promise<unknown>, string][] = [
        ["propose without step-up", () => propose(c, reservation(h.r0), "reconciled_delivered", { stepUpAt: null }), "step_up_required"],
        ["propose with a stale step-up", () => propose(c, reservation(h.r0), "reconciled_delivered", { stepUpAt: iso(-3_600_000) }), "step_up_stale"],
        ["propose with a future step-up", () => propose(c, reservation(h.r0), "reconciled_delivered", { stepUpAt: iso(3_600_000) }), "step_up_invalid"],
        ["propose with no configured window", () => proposeReconciliation(runtime, { actorProfileId: staff.a, caseId: c.caseId, storefrontId: STORE, subjectKind: "reservation", subjectId: h.r0.reservationId, outcome: "reconciled_delivered",
          operationId: c.operationId, expectedRevision: c.revision, commandKey: key(), stepUpAt: step() }, { providerEvidence: port(c.operationId, "reconciled_delivered") }, { stepUpMaxAgeSeconds: undefined }), "step_up_unconfigured"],
        ["propose by support (no reconciliation:resolve)", () => propose(c, reservation(h.r0), "reconciled_delivered", { actorProfileId: staff.support }), "permission_not_granted"],
        ["propose by staff of another storefront", () => propose(c, reservation(h.r0), "reconciled_delivered", { actorProfileId: staff.stranger }), "storefront_out_of_scope"],
        ["propose by a profile with no grant at all", () => propose(c, reservation(h.r0), "reconciled_delivered", { actorProfileId: randomUUID() }), "no_active_grant"],
        ["approve without step-up", () => approve(c, proposalId, "reconciled_delivered", { stepUpAt: null }), "step_up_required"],
        ["approve with a stale step-up", () => approve(c, proposalId, "reconciled_delivered", { stepUpAt: iso(-3_600_000) }), "step_up_stale"],
        ["approve by support", () => approve(c, proposalId, "reconciled_delivered", { actorProfileId: staff.support }), "permission_not_granted"],
        ["approve by another storefront's staff", () => approve(c, proposalId, "reconciled_delivered", { actorProfileId: staff.stranger }), "storefront_out_of_scope"],
        ["approve with no configured window", () => approve(c, proposalId, "reconciled_delivered", {}, undefined, { stepUpMaxAgeSeconds: undefined }), "step_up_unconfigured"],
      ];
      for (const [label, run, reason] of cases) {
        const result = await run();
        assert.deepEqual(result, denied, label);
        const audit = await lastAudit(c.caseId);
        assert.equal(audit?.decision, "deny", label);
        if (!/no grant at all|another storefront/.test(label)) assert.equal(audit?.reason_code, reason, label);
      }
      assert.deepEqual(await totals(), { ...before, ce: before.ce }, "a denial writes nothing but its audit row");
      assert.deepEqual(await caseRow(c.caseId), { state: "reconciling", revision: c.revision });
      assert.equal(await resState(h.r0.reservationId), "reconciliation_hold");
    });

    await t.test("evidence is mandatory and bound: no port, no evidence, a throwing port, wrong-kind evidence and a vendor invoice record no proposal; changed evidence or a changed kind blocks the approval; nothing moves", async () => {
      const h = await heldBundle();
      const c = await reconcileCase(h.user, h.r0.operationId);
      const before = await totals(), wallet = await buckets(h.user);
      const required = { ok: false, code: "EVIDENCE_REQUIRED" };
      assert.deepEqual(await propose(c, reservation(h.r0), "reconciled_delivered", {}, { providerEvidence: undefined }), required);
      assert.deepEqual(await propose(c, reservation(h.r0), "reconciled_delivered", {}, { providerEvidence: { evidenceFor: async () => null } as ProviderOutcomeEvidencePort }), required);
      assert.deepEqual(await propose(c, reservation(h.r0), "reconciled_delivered", {}, { providerEvidence: { evidenceFor: async () => { throw new Error("provider down"); } } as ProviderOutcomeEvidencePort }), required);
      assert.deepEqual(await propose(c, reservation(h.r0), "reconciled_delivered", {}, { providerEvidence: port(c.operationId, "reconciled_uncharged_failure") }), required, "release evidence cannot back a delivery");
      assert.deepEqual(await propose(c, reservation(h.r0), "reconciled_uncharged_failure", {}, { providerEvidence: port(c.operationId, "reconciled_delivered") }), required, "delivery evidence cannot back a release");
      assert.deepEqual(await propose(c, reservation(h.r0), "reconciled_delivered", {}, { providerEvidence: port("op-someone-else", "reconciled_delivered") }), required, "evidence of another operation");
      assert.deepEqual(await propose(c, reservation(h.r0), "reconciled_delivered", {}, { providerEvidence: port(c.operationId, "reconciled_delivered", "inv-1", { evidenceKind: "vendor_invoice" }) }), required, "a vendor invoice is not evidence");
      assert.deepEqual(await propose(c, reservation(h.r0), "reconciled_delivered", { operationId: "op-not-this-case" }, { providerEvidence: port("op-not-this-case", "reconciled_delivered") }), { ok: false, code: "OPERATION_MISMATCH" });
      assert.deepEqual(await totals(), before, "no proposal, no ledger change");
      assert.deepEqual(await buckets(h.user), wallet);
      assert.deepEqual(await lastAudit(c.caseId), { decision: "allow", reason_code: "allowed" }, "the attempt itself is audited");

      const proposalId = await proposed(c, reservation(h.r0), "reconciled_delivered");
      const after = await totals();
      assert.deepEqual(await approve(c, proposalId, "reconciled_delivered", {}, { providerEvidence: undefined }), required, "approval needs the evidence now");
      assert.deepEqual(await approve(c, proposalId, "reconciled_delivered", {}, { providerEvidence: port(c.operationId, "reconciled_delivered", "plane-b/changed") }), { ok: false, code: "EVIDENCE_CHANGED" }, "another reference");
      assert.deepEqual(await approve(c, proposalId, "reconciled_delivered", {}, { providerEvidence: port(c.operationId, "reconciled_uncharged_failure") }), { ok: false, code: "EVIDENCE_CHANGED" }, "another kind with the SAME reference does not match");
      assert.deepEqual(await approve(c, proposalId, "reconciled_delivered", { operationId: "op-not-this-case" }, { providerEvidence: port("op-not-this-case", "reconciled_delivered") }), { ok: false, code: "OPERATION_MISMATCH" });
      assert.deepEqual(await totals(), after);
      assert.deepEqual(await buckets(h.user), wallet);
      assert.equal(await resState(h.r0.reservationId), "reconciliation_hold");
    });

    await t.test("case answers: unknown or other-storefront case, a case of another kind, a case not yet reconciling, a stale revision and an unknown proposal each answer precisely and write nothing", async () => {
      const h = await heldBundle();
      const good = await reconcileCase(h.user, h.r0.operationId);
      const proposalId = await proposed(good, reservation(h.r0), "reconciled_delivered");
      const other = await heldBundle(), otherCase = await reconcileCase(other.user, other.r0.operationId);
      const quarantine = await reconcileCase(h.user, "asset-" + randomUUID(), "under_review", "quarantine_review");
      const early = await reconcileCase(h.user, h.r1.operationId, "under_review");
      const before = await totals();
      assert.deepEqual(await propose({ ...good, caseId: randomUUID() }, reservation(h.r0), "reconciled_delivered"), { ok: false, code: "NOT_FOUND" });
      assert.deepEqual(await propose(good, reservation(h.r0), "reconciled_delivered", { storefrontId: OTHER_STORE }), { ok: false, code: "DENIED" }, "a brand the staff may not act in");
      assert.deepEqual(await propose(good, reservation(h.r0), "reconciled_delivered", { actorProfileId: staff.stranger, storefrontId: OTHER_STORE }), { ok: false, code: "NOT_FOUND" }, "in scope but the case belongs to another storefront");
      assert.deepEqual(await propose(quarantine, reservation(h.r0), "reconciled_delivered"), { ok: false, code: "NOT_RECONCILIATION_CASE" });
      assert.deepEqual(await propose(early, reservation(h.r1), "reconciled_delivered"), { ok: false, code: "NOT_RECONCILING" });
      assert.deepEqual(await propose({ ...good, revision: good.revision + 3 }, reservation(h.r0), "reconciled_delivered"), { ok: false, code: "STALE_REVISION", currentRevision: good.revision });
      assert.deepEqual(await approve({ ...good, revision: good.revision + 3 }, proposalId, "reconciled_delivered"), { ok: false, code: "STALE_REVISION", currentRevision: good.revision });
      assert.deepEqual(await approve(good, randomUUID(), "reconciled_delivered"), { ok: false, code: "PROPOSAL_NOT_FOUND" });
      assert.deepEqual(await approve(otherCase, proposalId, "reconciled_delivered"), { ok: false, code: "PROPOSAL_NOT_FOUND" }, "another case's proposal cannot be approved here");
      assert.deepEqual(await totals(), before);
    });

    await t.test("ledger refusals are RESULTS and record nothing here: a reserved (never held) subject, another owner's reservation, and a reservation of another operation; a repeated refusal converges", async () => {
      const h = await heldBundle();
      const stranger = await heldBundle();
      // 1. a reserved sibling: the case names r2's operation, but r2 was never held
      const reserved = await reconcileCase(h.user, h.r2.operationId);
      const p1 = await proposed(reserved, reservation(h.r2), "reconciled_delivered");
      // 2. another owner's reservation named on this owner's case
      const foreign = await reconcileCase(h.user, h.r1.operationId);
      const p2 = await proposed(foreign, reservation(stranger.r0), "reconciled_delivered");
      // 3. this owner's held reservation, but of an operation the case does not name
      const crossed = await reconcileCase(h.user, h.r0.operationId);
      const p3 = await proposed(crossed, reservation(h.r1), "reconciled_delivered");
      const before = await totals(), wallet = await buckets(h.user), strangerWallet = await buckets(stranger.user);
      const refusalKey = key("refuse");
      const first = await approve(reserved, p1, "reconciled_delivered", { commandKey: refusalKey });
      assert.deepEqual(first, { ok: false, code: first.ok ? "OK" : first.code });
      assert.ok(!first.ok && ["INVALID_TRANSITION", "EVIDENCE_INVALID", "SUBJECT_NOT_FOUND"].includes(first.code), JSON.stringify(first));
      const again = await approve(reserved, p1, "reconciled_delivered", { commandKey: refusalKey });
      assert.deepEqual(again, first, "a refused approval repeated under the same key converges on the same refusal");
      const second = await approve(foreign, p2, "reconciled_delivered");
      assert.ok(!second.ok && ["SUBJECT_NOT_FOUND", "EVIDENCE_INVALID", "INVALID_TRANSITION"].includes(second.code), JSON.stringify(second));
      const third = await approve(crossed, p3, "reconciled_delivered");
      assert.ok(!third.ok && ["EVIDENCE_INVALID", "INVALID_TRANSITION", "SUBJECT_NOT_FOUND"].includes(third.code), JSON.stringify(third));
      const after = await totals();
      assert.deepEqual({ ...after, le: before.le, l: before.l }, { ...before, le: before.le, l: before.l }, "no decision, no case event");
      assert.equal(after.l, before.l, "no ledger resolution");
      assert.equal(after.le, before.le, "no ledger entry");
      assert.deepEqual(await buckets(h.user), wallet);
      assert.deepEqual(await buckets(stranger.user), strangerWallet, "another customer's wallet is untouched");
      for (const c of [reserved, foreign, crossed]) assert.deepEqual(await caseRow(c.caseId), { state: "reconciling", revision: c.revision });
      for (const r of [h.r0, h.r1, stranger.r0]) assert.equal(await resState(r.reservationId), "reconciliation_hold");
      assert.equal(await resState(h.r2.reservationId), "reserved");
    });

    await t.test("atomicity: when the support half fails after the ledger half succeeded, BOTH roll back; the same approval then succeeds exactly once", async () => {
      const h = await heldBundle();
      const c = await reconcileCase(h.user, h.r0.operationId);
      const proposalId = await proposed(c, reservation(h.r0), "reconciled_delivered");
      const before = await totals(), wallet = await buckets(h.user), approveKey = key("atomic");
      await admin.query(`REVOKE INSERT ON vynvori_support.reconciliation_decisions FROM ${q(roles.caseRoles.definer)}`);
      try {
        assert.deepEqual(await approve(c, proposalId, "reconciled_delivered", { commandKey: approveKey }), { ok: false, code: "UNAVAILABLE" });
      } finally {
        await admin.query(`GRANT INSERT ON vynvori_support.reconciliation_decisions TO ${q(roles.caseRoles.definer)}`);
      }
      assert.deepEqual(await totals(), before, "the ledger hold_settle and the case event rolled back with the failed decision insert");
      assert.deepEqual(await buckets(h.user), wallet);
      assert.equal(await resState(h.r0.reservationId), "reconciliation_hold");
      assert.deepEqual(await caseRow(c.caseId), { state: "reconciling", revision: c.revision });
      const done = await approve(c, proposalId, "reconciled_delivered", { commandKey: approveKey });
      assert.ok(done.ok, JSON.stringify(done));
      assert.equal(await resState(h.r0.reservationId), "settled");
      assert.equal((await admin.query("SELECT count(*)::int n FROM vynvori_ledger.ledger_hold_resolutions WHERE reservation_id = $1", [h.r0.reservationId])).rows[0].n, 1);
    });

    await t.test("a promo claim whose outcome is unknown: the attested decision records the human act, moves no claim state, and closes the case", async () => {
      const user = await syntheticProfileWithWallet(admin), operationId = "promo-op-" + randomUUID();
      const { claim } = await claimPromo(ledger, { userId: user, operationId, idempotencyKey: lkey("claim") });
      await markPromoOutcome(ledger, { userId: user, claimId: claim.claimId, idempotencyKey: lkey("unknown"), outcome: "claim_unknown", evidence: { operationId, evidenceRef: "plane-b.unknown", evidenceKind: "outcome_unknown", hasVerifiedManifestHash: false, ownerAndRightsVerified: false } });
      const c = await reconcileCase(user, operationId);
      const subject: Subject = { kind: "promo_claim", id: claim.claimId };
      const proposalId = await proposed(c, subject, "reconciled_delivered");
      const done = await approve(c, proposalId, "reconciled_delivered");
      assert.ok(done.ok, JSON.stringify(done));
      assert.equal(done.state, "resolved_upheld");
      const row = (await admin.query("SELECT subject_kind, claim_id, reservation_id, attested_staff_ref, decision_id FROM vynvori_ledger.ledger_hold_resolutions WHERE claim_id = $1", [claim.claimId])).rows[0];
      assert.deepEqual([row.subject_kind, row.reservation_id, row.attested_staff_ref, row.decision_id], ["promo_claim", null, grants.b, done.decisionId]);
      const state = await getPromoClaim(ledger, user);
      assert.deepEqual([state.state, state.eventSeq], ["claim_unknown", 2], "the decision alone moves no claim state: the system path applies it citing this decision");
      // a claim of another customer cannot be resolved on this case
      const other = await syntheticProfileWithWallet(admin), otherOp = "promo-op-" + randomUUID();
      const otherClaim = (await claimPromo(ledger, { userId: other, operationId: otherOp, idempotencyKey: lkey("claim") })).claim;
      await markPromoOutcome(ledger, { userId: other, claimId: otherClaim.claimId, idempotencyKey: lkey("unknown"), outcome: "claim_unknown", evidence: { operationId: otherOp, evidenceRef: "plane-b.unknown", evidenceKind: "outcome_unknown", hasVerifiedManifestHash: false, ownerAndRightsVerified: false } });
      const c2 = await reconcileCase(user, "promo-op-" + randomUUID());
      const p2 = await proposed(c2, { kind: "promo_claim", id: otherClaim.claimId }, "reconciled_uncharged_failure");
      const refused = await approve(c2, p2, "reconciled_uncharged_failure");
      assert.ok(!refused.ok && ["SUBJECT_NOT_FOUND", "EVIDENCE_INVALID", "INVALID_TRANSITION"].includes(refused.code), JSON.stringify(refused));
      assert.deepEqual(await caseRow(c2.caseId), { state: "reconciling", revision: c2.revision });
    });

    await t.test("escalation: support records it with case:escalate, it moves nothing, a second request is ALREADY_ESCALATED, a resolver without that permission is DENIED, and resolution is still possible afterwards", async () => {
      const h = await heldBundle();
      const c = await reconcileCase(h.user, h.r0.operationId);
      const before = await totals(), wallet = await buckets(h.user);
      const escalateKey = key("escalate");
      const input = { actorProfileId: staff.support, caseId: c.caseId, storefrontId: STORE, reasonCode: "evidence_unavailable", expectedRevision: c.revision, commandKey: escalateKey } as const;
      const first = await escalateReconciliation(runtime, input);
      assert.ok(first.ok, JSON.stringify(first));
      assert.equal(first.replayed, false);
      assert.deepEqual(await escalateReconciliation(runtime, input), { ...first, replayed: true });
      assert.deepEqual(await escalateReconciliation(runtime, { ...input, reasonCode: "other_reason" }), { ok: false, code: "IDEMPOTENCY_CONFLICT" });
      assert.deepEqual(await escalateReconciliation(runtime, { ...input, commandKey: key("escalate") }), { ok: false, code: "ALREADY_ESCALATED", escalationId: first.escalationId });
      assert.deepEqual(await escalateReconciliation(runtime, { ...input, actorProfileId: staff.a, commandKey: key("escalate") }), { ok: false, code: "DENIED" }, "finance holds no case:escalate");
      assert.deepEqual(await escalateReconciliation(runtime, { ...input, actorProfileId: h.user, commandKey: key("escalate") }), { ok: false, code: "DENIED" });
      assert.deepEqual(await totals(), { ...before, e: before.e + 1 });
      assert.deepEqual(await buckets(h.user), wallet, "an escalation moves no credits");
      assert.equal(await resState(h.r0.reservationId), "reconciliation_hold");
      assert.deepEqual(await caseRow(c.caseId), { state: "reconciling", revision: c.revision }, "and no case state");
      assert.deepEqual(await escalateReconciliation(runtime, { ...input, caseId: randomUUID(), commandKey: key("escalate") }), { ok: false, code: "NOT_FOUND" });
      const proposalId = await proposed(c, reservation(h.r0), "reconciled_delivered");
      assert.ok((await approve(c, proposalId, "reconciled_delivered")).ok, "escalation does not block a later evidence-backed resolution");
      const closed = await reconcileCase(h.user, h.r1.operationId);
      const p = await proposed(closed, reservation(h.r1), "reconciled_uncharged_failure");
      assert.ok((await approve(closed, p, "reconciled_uncharged_failure")).ok);
      assert.deepEqual(await escalateReconciliation(runtime, { ...input, caseId: closed.caseId, expectedRevision: closed.revision + 1, commandKey: key("escalate") }), { ok: false, code: "CASE_CLOSED" });
      const quarantine = await reconcileCase(h.user, "asset-" + randomUUID(), "under_review", "quarantine_review");
      assert.deepEqual(await escalateReconciliation(runtime, { ...input, caseId: quarantine.caseId, expectedRevision: quarantine.revision, commandKey: key("escalate") }), { ok: false, code: "NOT_RECONCILIATION_CASE" });
      assert.deepEqual(await escalateReconciliation(runtime, { ...input, caseId: (await reconcileCase(h.user, h.r2.operationId)).caseId, expectedRevision: 99, commandKey: key("escalate") }), { ok: false, code: "STALE_REVISION", currentRevision: 3 });
    });

    await t.test("staff reads: the case record needs case:read_evidence, the owner reads nothing about their own case, the overview intersects the ledger finder with this storefront's open cases, and the audit survives a denial", async () => {
      const h = await heldBundle();
      const c = await reconcileCase(h.user, h.r0.operationId);
      const proposalId = await proposed(c, reservation(h.r0), "reconciled_delivered");
      const view = await readReconciliationCase(runtime, { actorProfileId: staff.support, caseId: c.caseId, storefrontId: STORE });
      assert.ok(view.ok, JSON.stringify(view));
      assert.deepEqual([view.view.state, view.view.operationId, view.view.ownerProfileId, view.view.decision, view.view.escalation], ["reconciling", h.r0.operationId, h.user, null, null]);
      assert.deepEqual(view.view.proposals.map(p => [p.proposalId, p.subjectKind, p.subjectId, p.outcome, p.evidenceKind, p.evidenceRef]),
        [[proposalId, "reservation", h.r0.reservationId, "reconciled_delivered", "persisted_delivered", "plane-b/evidence-1"]]);
      const grantOwner = async (grantId: string) => (await admin.query("SELECT profile_id FROM vynvori_support.staff_grants WHERE grant_id = $1", [grantId])).rows[0].profile_id as string;
      assert.equal(await grantOwner(view.view.proposals[0]!.proposerGrantId), staff.a, "the proposal names the proposer's grant");
      assert.ok((await approve(c, proposalId, "reconciled_delivered")).ok);
      const closed = await readReconciliationCase(runtime, { actorProfileId: staff.support, caseId: c.caseId, storefrontId: STORE });
      assert.ok(closed.ok && closed.view.decision?.approverGrantId === grants.b && (await grantOwner(closed.view.decision.proposerGrantId)) === staff.a && closed.view.state === "resolved_upheld");
      assert.deepEqual(await readReconciliationCase(runtime, { actorProfileId: staff.finance, caseId: c.caseId, storefrontId: STORE }), { ok: false, code: "DENIED" }, "case:read alone does not show evidence");
      assert.deepEqual(await readReconciliationCase(runtime, { actorProfileId: h.user, caseId: c.caseId, storefrontId: STORE }), { ok: false, code: "DENIED" }, "no grant, no read");
      assert.deepEqual(await readReconciliationCase(runtime, { actorProfileId: staff.stranger, caseId: c.caseId, storefrontId: STORE }), { ok: false, code: "DENIED" }, "another storefront's staff");
      assert.equal((await lastAudit(c.caseId, "case:read_evidence"))?.decision, "deny");
      assert.deepEqual(await readReconciliationCase(runtime, { actorProfileId: staff.support, caseId: randomUUID(), storefrontId: STORE }), { ok: false, code: "NOT_FOUND" });
      assert.deepEqual(Object.keys(JSON.parse(JSON.stringify(closed.ok ? closed.view : {}))).sort(), ["caseId", "decision", "escalation", "operationId", "ownerProfileId", "proposals", "revision", "state"], "no vendor cost, no amount");

      const fresh = await heldBundle();
      const open = await reconcileCase(fresh.user, fresh.r0.operationId);
      const overview = await reconciliationOverview(runtime, finder, { actorProfileId: staff.support, storefrontId: STORE, olderThan: new Date(Date.now() + 60_000) });
      assert.ok(overview.ok, JSON.stringify(overview));
      assert.ok(overview.overview.held.some(orphan => orphan.operationId === fresh.r0.operationId), "a held reservation with an open case here is listed");
      assert.ok(!overview.overview.held.some(orphan => orphan.operationId === h.r0.operationId), "a resolved hold is not");
      assert.deepEqual(Object.keys(overview.overview).sort(), ["held", "truncated"], "no count of anything outside this storefront or without a case");
      assert.equal(overview.overview.truncated, false);
      assert.ok(!JSON.stringify(overview.overview).includes(fresh.r1.operationId), "a held reservation without a case here is not named");
      // the staff member's own cases are not listed (nothing about one's own wallet)
      const own = await heldBundle();
      await issueGrant(admin, { profileId: own.user, role: "finance_analyst", permissions: resolver });
      await reconcileCase(own.user, own.r0.operationId);
      const ownView = await reconciliationOverview(runtime, finder, { actorProfileId: own.user, storefrontId: STORE, olderThan: new Date(Date.now() + 60_000) });
      assert.ok(ownView.ok && !ownView.overview.held.some(orphan => orphan.operationId === own.r0.operationId), "own case excluded");
      assert.ok(overview.overview.held.every(orphan => orphan.userId !== own.user));
      const seenByOthers = await reconciliationOverview(runtime, finder, { actorProfileId: staff.support, storefrontId: STORE, olderThan: new Date(Date.now() + 60_000) });
      assert.ok(seenByOthers.ok && seenByOthers.overview.held.some(orphan => orphan.operationId === own.r0.operationId), "but other staff do see it");
      assert.ok(open.caseId);
      assert.deepEqual(await reconciliationOverview(runtime, finder, { actorProfileId: staff.finance, storefrontId: STORE, olderThan: new Date(Date.now() + 60_000) }), { ok: false, code: "DENIED" });
      const elsewhere = await reconciliationOverview(runtime, finder, { actorProfileId: staff.stranger, storefrontId: OTHER_STORE, olderThan: new Date(Date.now() + 60_000) });
      assert.ok(elsewhere.ok && elsewhere.overview.held.length === 0, "the other storefront's staff see none of this storefront's operations (a bare count at most)");
      assert.deepEqual(await reconciliationOverview(runtime, finder, { actorProfileId: staff.stranger, storefrontId: STORE, olderThan: new Date(Date.now() + 60_000) }), { ok: false, code: "DENIED" }, "and cannot ask for this storefront's overview");
    });

    await t.test("vendor cost: only billing:view_vendor_cost reads it, over the dedicated read role's own handle; support, the runtime handle and the case owner cannot, and cost is never an input to a resolution", async () => {
      const h = await heldBundle();
      const c = await reconcileCase(h.user, h.r0.operationId);
      await admin.query("INSERT INTO vynvori_ledger.vendor_cost_evidence(evidence_id, operation_id, evidence_kind, evidence_ref, amount_usd_micros, recorded_by) VALUES (gen_random_uuid(), $1, 'invoice', 'inv-synthetic-1', 1234, 'synthetic'), (gen_random_uuid(), $1, 'unknown', 'unk-1', NULL, 'synthetic')", [h.r0.operationId]);
      const cost = await readVendorCost(runtime, costPortFor(costPool), { actorProfileId: staff.finance, caseId: c.caseId, storefrontId: STORE });
      assert.ok(cost.ok, JSON.stringify(cost));
      assert.deepEqual(cost.lines.map(line => [line.evidenceKind, line.evidenceRef, line.amountUsdMicros]).sort(), [["invoice", "inv-synthetic-1", 1234], ["unknown", "unk-1", null]]);
      assert.deepEqual(await readVendorCost(runtime, costPortFor(costPool), { actorProfileId: staff.support, caseId: c.caseId, storefrontId: STORE }), { ok: false, code: "DENIED" }, "support holds case:read_evidence, not billing:view_vendor_cost");
      assert.deepEqual(await readVendorCost(runtime, costPortFor(costPool), { actorProfileId: staff.a, caseId: c.caseId, storefrontId: STORE }), { ok: false, code: "DENIED" }, "resolvers do not see cost either");
      assert.deepEqual(await readVendorCost(runtime, costPortFor(costPool), { actorProfileId: h.user, caseId: c.caseId, storefrontId: STORE }), { ok: false, code: "DENIED" });
      assert.deepEqual(await readVendorCost(runtime, runtime as never, { actorProfileId: staff.finance, caseId: c.caseId, storefrontId: STORE }), { ok: false, code: "INVALID_REQUEST" }, "a database handle is not a cost port");
      assert.deepEqual(await readVendorCost(runtime, costPortFor(runtime), { actorProfileId: staff.finance, caseId: c.caseId, storefrontId: STORE }), { ok: false, code: "UNAVAILABLE" }, "a port built on the runtime role cannot read cost: the grant decides, not the library");
      assert.deepEqual(await readVendorCost(runtime, costPortFor(costPool), { actorProfileId: staff.finance, caseId: randomUUID(), storefrontId: STORE }), { ok: false, code: "NOT_FOUND" });
      await assert.rejects(costPool.query("INSERT INTO vynvori_ledger.vendor_cost_evidence(evidence_id) VALUES (gen_random_uuid())"), sqlCode("42501"), "the cost reader cannot write");
      await assert.rejects(costPool.query("SELECT 1 FROM vynvori_ledger.wallets"), sqlCode("42501"), "nor read a wallet");
      // an invoice present, no provider evidence: the resolution stays impossible
      assert.deepEqual(await propose(c, reservation(h.r0), "reconciled_delivered", {}, { providerEvidence: undefined }), { ok: false, code: "EVIDENCE_REQUIRED" });
      assert.equal(await resState(h.r0.reservationId), "reconciliation_hold");
    });

    await t.test("customer view: the owner sees the case, a two-value status and THEIR OWN amounts; another profile, a non-hold case and an unknown id are the same NOT_FOUND; no staff, evidence or proposal field exists", async () => {
      const h = await heldBundle();
      const H0 = SYNTHETIC_HOLDS[0], C0 = SYNTHETIC_CHARGES[0];
      const c = await reconcileCase(h.user, h.r0.operationId);
      const keys = (value: object) => Object.keys(value).sort();
      const open = await customerHoldView(runtime, amountsPort, h.user, c.caseId);
      assert.deepEqual(open, { ok: true, view: { caseId: c.caseId, status: "open", heldUnits: H0, settledUnits: 0, releasedUnits: 0 } });
      const proposalId = await proposed(c, reservation(h.r0), "reconciled_delivered");
      assert.deepEqual(await customerHoldView(runtime, amountsPort, h.user, c.caseId), open, "a proposal changes nothing the customer sees");
      assert.ok((await approve(c, proposalId, "reconciled_delivered")).ok);
      const resolved = await customerHoldView(runtime, amountsPort, h.user, c.caseId);
      assert.deepEqual(resolved, { ok: true, view: { caseId: c.caseId, status: "resolved", heldUnits: 0, settledUnits: C0, releasedUnits: H0 - C0 } });
      assert.deepEqual(keys((resolved as { view: object }).view), ["caseId", "heldUnits", "releasedUnits", "settledUnits", "status"]);
      assert.deepEqual(await customerHoldView(runtime, amountsPort, staff.stranger, c.caseId), { ok: false, code: "NOT_FOUND" }, "another profile");
      assert.deepEqual(await customerHoldView(runtime, amountsPort, h.user, randomUUID()), { ok: false, code: "NOT_FOUND" });
      const quarantine = await reconcileCase(h.user, "asset-" + randomUUID(), "under_review", "quarantine_review");
      assert.deepEqual(await customerHoldView(runtime, amountsPort, h.user, quarantine.caseId), { ok: false, code: "NOT_FOUND" }, "a non-hold case is not shown here");
    });

    await t.test("a proposal does not outlive its proposer: after the proposer's grant is revoked the approval is refused (PROPOSER_NOT_ACTIVE), and a fresh proposal by a live person works", async () => {
      const h = await heldBundle();
      const c = await reconcileCase(h.user, h.r0.operationId);
      const leaver = await insertProfile(admin);
      const leaverGrant = await issueGrant(admin, { profileId: leaver, role: "finance_analyst", permissions: resolver });
      const proposalId = await proposed(c, reservation(h.r0), "reconciled_delivered");
      const stale = await propose(c, reservation(h.r0), "reconciled_delivered", { actorProfileId: leaver });
      assert.ok(stale.ok, JSON.stringify(stale));
      await admin.query("SELECT vynvori_support.staff_grant_revoke($1,$2,$3)", [leaverGrant, "synthetic_revocation", "founder-synthetic"]);
      const before = await totals();
      assert.deepEqual(await approve(c, stale.proposalId, "reconciled_delivered"), { ok: false, code: "PROPOSER_NOT_ACTIVE" });
      assert.deepEqual(await totals(), before);
      assert.equal(await resState(h.r0.reservationId), "reconciliation_hold");
      assert.ok((await approve(c, proposalId, "reconciled_delivered")).ok, "the other proposal, by a live person, is approvable");
    });

    await t.test("replays need no port: a recorded proposal answers from the record when the port is down at retry time", async () => {
      const h = await heldBundle();
      const c = await reconcileCase(h.user, h.r0.operationId);
      const commandKey = key("replay");
      const first = await propose(c, reservation(h.r0), "reconciled_delivered", { commandKey });
      assert.ok(first.ok, JSON.stringify(first));
      assert.deepEqual(await propose(c, reservation(h.r0), "reconciled_delivered", { commandKey }, { providerEvidence: undefined }), { ...first, replayed: true });
      assert.deepEqual(await propose(c, reservation(h.r0), "reconciled_delivered", { commandKey }, { providerEvidence: port(c.operationId, "reconciled_delivered", "plane-b/other-ref") }), { ...first, replayed: true });
      assert.deepEqual(await propose(c, reservation(h.r0), "reconciled_uncharged_failure", { commandKey }), { ok: false, code: "IDEMPOTENCY_CONFLICT" });
    });

    await t.test("M1 residual closed (support 0007): a provider_unknown case cannot reach ANY terminal state through the plain transition command, so the hold stays held and the case stays open until the two-person approve resolves it", async () => {
      const h = await heldBundle();
      const H0 = SYNTHETIC_HOLDS[0];
      const c = await reconcileCase(h.user, h.r0.operationId);
      for (const toState of ["resolved_upheld", "resolved_not_upheld", "resolved_no_action"] as const) {
        const refused = await transitionCase(runtime, { actorProfileId: staff.a, caseId: c.caseId, storefrontId: STORE, toState, expectedRevision: c.revision, reasonCode: "closed_by_one", commandKey: key() });
        assert.deepEqual(refused, { ok: false, code: "USE_RECONCILIATION" }, toState);
      }
      assert.equal(await resState(h.r0.reservationId), "reconciliation_hold");
      assert.deepEqual(await customerHoldView(runtime, amountsPort, h.user, c.caseId), { ok: true, view: { caseId: c.caseId, status: "open", heldUnits: H0, settledUnits: 0, releasedUnits: 0 } },
        "the case is open and the customer is told so, with the held amount");
      assert.equal((await admin.query("SELECT state FROM vynvori_support.support_cases WHERE case_id = $1", [c.caseId])).rows[0].state, "reconciling");
    });

    await t.test("concurrency: two approvers racing for one proposal produce exactly one ledger resolution, one decision and one winner; the other sees the closed case", async () => {
      const h = await heldBundle();
      const c = await reconcileCase(h.user, h.r0.operationId);
      const proposalId = await proposed(c, reservation(h.r0), "reconciled_delivered");
      const third = await insertProfile(admin);
      await issueGrant(admin, { profileId: third, role: "finance_analyst", permissions: resolver });
      const before = await totals();
      const results = await Promise.all([
        approve(c, proposalId, "reconciled_delivered", { actorProfileId: staff.b }),
        approve(c, proposalId, "reconciled_delivered", { actorProfileId: third }),
        approve(c, proposalId, "reconciled_delivered", { actorProfileId: staff.b }),
      ]);
      const winners = results.filter(result => result.ok && !result.replayed);
      assert.equal(winners.length, 1, JSON.stringify(results));
      for (const result of results) if (!result.ok) assert.ok(["CASE_CLOSED", "STALE_REVISION", "NOT_RECONCILING"].includes(result.code), JSON.stringify(result));
      const after = await totals();
      assert.deepEqual([after.d - before.d, after.l - before.l], [1, 1]);
      assert.equal(await resState(h.r0.reservationId), "settled");
    });

    await t.test("records are immutable: row changes and removals are refused for the runtime, the writer role and the fixture superuser, under replica mode too", async () => {
      const before = await totals();
      assert.ok(before.p > 0 && before.d > 0 && before.e > 0, "every table holds rows by now");
      const mutations = (table: string) => [`UPDATE vynvori_support.${table} SET created_at = now()`, "DEL" + `ETE FROM vynvori_support.${table}`];
      for (const table of TABLES) {
        for (const sql of mutations(table)) {
          await assert.rejects(admin.query(sql), (error: unknown) => /immutable|append-only|not allowed|rejected/i.test((error as Error).message) || sqlCode("23000")(error) || sqlCode("55000")(error), sql);
          await assert.rejects(writer.query(sql), (error: unknown) => (error as { code?: string }).code !== undefined, "writer: " + sql);
          await assert.rejects(runtime.query(sql), sqlCode("42501"), "runtime: " + sql);
          await admin.query("BEGIN");
          try {
            await admin.query("SET LOCAL session_replication_role = replica");
            await assert.rejects(admin.query(sql), (error: unknown) => (error as { code?: string }).code !== undefined, "replica: " + sql);
          } finally { await admin.query("ROLLBACK"); }
        }
      }
      assert.deepEqual(await totals(), before);
    });

    // LAST subtest: it rolls back migrations on the shared database, so nothing after it may rely on the schema.
    await t.test("rollback: refuses while 0007 and 0008 are applied, then refuses while any reconciliation record exists (records are restored from backup, never deleted); nothing is dropped", async () => {
      const body = (sql: string) => admin.query(sql);
      await assert.rejects(body(SUPPORT_0006_DOWN()), (error: unknown) => /later support migration is applied/.test((error as Error).message));
      assert.equal((await admin.query("SELECT count(*)::int n FROM vynvori_support_migrations.applied WHERE file = '0006_reconciliation.sql'")).rows[0].n, 1);
      await body(SUPPORT_0010_DOWN());
      await body(SUPPORT_0009_DOWN());
      await body(SUPPORT_0008_DOWN());
      await assert.rejects(body(SUPPORT_0006_DOWN()), (error: unknown) => /later support migration is applied/.test((error as Error).message), "0007 (SA8) is still applied above 0006");
      await body(SUPPORT_0007_DOWN()); // empty remedy tables: it rolls back for real
      await assert.rejects(body(SUPPORT_0006_DOWN()), (error: unknown) => /reconciliation records exist/.test((error as Error).message));
      const left = (await admin.query("SELECT count(*)::int n FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'vynvori_support' AND p.proname LIKE 'support_reconciliation_%'")).rows[0].n;
      assert.equal(left, 7, "all seven functions are still there");
      assert.equal((await admin.query("SELECT count(*)::int n FROM vynvori_support.reconciliation_decisions")).rows[0].n > 0, true, "and the records");
      assert.equal((await admin.query("SELECT count(*)::int n FROM vynvori_support_migrations.applied WHERE file = '0006_reconciliation.sql'")).rows[0].n, 1, "the journal row stays");
    });
  } finally {
    for (const pool of pools.splice(0)) await pool.end().catch(() => undefined);
    await dropRoles(admin, roles).catch(() => undefined);
    await admin.end().catch(() => undefined);
    await dropSupport("reconciliation").catch(() => undefined);
  }
});
