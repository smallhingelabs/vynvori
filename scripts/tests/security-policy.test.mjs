import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { evaluate, snapshot, digest, sha256, APPROVED_POLICY_SHA256, validateActivations, validateFlagLifecycle, isRealDate } from "../security/audit-policy.mjs";
import { safeEvidence, summarizeAudit } from "../security/run-audit.mjs";
import { historicalState, REVIEWED_BASELINE } from "./reviewed-security-baseline.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
const policy = JSON.parse(await fs.readFile(new URL("../../security/m2-exception-policy.json", import.meta.url), "utf8"));
const audit = JSON.parse(await fs.readFile(new URL("../../security/fixtures/m2-reviewed-audit.json", import.meta.url), "utf8"));
const current = await snapshot(root, policy).then(state => ({ state }), error => ({ error }));
// Historical workspace metadata comes from immutable Git objects; third-party resolution still uses the real install.
const state = await historicalState(root, policy);
const now = new Date("2026-10-16T00:00:00Z");
const call = (overrides = {}) => evaluate({ policy, state, stdout: JSON.stringify(audit), exitCode: 1, now, ...overrides });
const rejected = (result, code) => { assert.equal(result.accepted, false); assert.equal(result.status, "REJECTED"); if (code) assert.equal(result.code, code); };

test("immutable PR4 baseline bytes match reviewed policy; current Cloud Run source is rejected", () => {
  assert.equal(REVIEWED_BASELINE, "259d3883f9d346cbfd117b014beb6bc5d9b18a72");
  assert.equal(digest(state.surface), digest(policy.fingerprint.securitySurface));
  if (current.error) assert.equal(current.error.message, "LOCK_FINGERPRINT_MISMATCH");
  else { assert.notEqual(digest(current.state.surface), digest(state.surface)); rejected(call({ state: current.state }), "SECURITY_BOUNDARY_CHANGED"); }
});

test("reviewed fingerprint/graph passes before expiry and records all findings", () => {
  assert.equal(digest(policy), APPROVED_POLICY_SHA256);
  const result = call();
  assert.equal(result.accepted, true, result.code);
  assert.equal(result.status, "ACCEPTED_WITH_TEMPORARY_EXCEPTION");
  assert.equal(result.originalAuditExitCode, 1);
  assert.equal(result.counts.total, 79);
  assert.deepEqual([...new Set(result.records.flatMap(record => record.mappedOrigins))].sort(), policy.exceptions.map(entry => entry.ghsa).sort());
});

for (const severity of ["high", "moderate", "low", "info", "critical"]) test(`new ${severity} advisory is rejected without severity filtering`, () => {
  const changed = structuredClone(audit);
  changed.vulnerabilities.braces.via.push({ ...changed.vulnerabilities.braces.via[0], severity, url: "https://github.com/advisories/GHSA-1111-2222-3333" });
  rejected(call({ stdout: JSON.stringify(changed) }), "UNAPPROVED_ADVISORY");
});
test("unknown package cannot borrow an approved GHSA", () => {
  const changed = structuredClone(audit);
  changed.vulnerabilities.unreviewed = { ...changed.vulnerabilities.braces, name: "unreviewed" };
  rejected(call({ stdout: JSON.stringify(changed) }), "UNREVIEWED_AFFECTED_PACKAGE");
});
test("approved GHSA must retain the exact originating package", () => {
  const changed = structuredClone(audit);
  changed.vulnerabilities.braces.via[0].name = "unknown";
  rejected(call({ stdout: JSON.stringify(changed) }), "ADVISORY_ORIGIN_MISMATCH");
});
test("unapproved installed package version fails", () => {
  const changed = structuredClone(state);
  changed.installed["node_modules/braces"].version = "3.0.4";
  rejected(call({ state: changed }), "INSTALLED_PACKAGE_CHANGED");
});
test("any lockfile byte change fails even with an unchanged audit count", () => {
  rejected(call({ state: { ...state, lockSha256: sha256("changed lockfile") } }), "LOCK_FINGERPRINT_MISMATCH");
});
test("changed installed dependency chain and resolution fail", () => {
  const changed = structuredClone(state);
  changed.installed["node_modules/micromatch"].dependencies.braces = "unreviewed";
  rejected(call({ state: changed }), "INSTALLED_DEPENDENCY_CHAIN_CHANGED");
  const resolution = structuredClone(state);
  resolution.resolutions[0].resolved = "node_modules/unreviewed";
  rejected(call({ state: resolution }), "INSTALLED_RESOLUTION_CHANGED");
  rejected(call({ state: { ...state, edges: state.edges.slice(1) } }), "DEPENDENCY_ANCESTRY_CHANGED");
});
test("changed manifest inventory or dependency fields fail", () => {
  rejected(call({ state: { ...state, manifests: { ...state.manifests, "packages/auth-bridge/package.json": "new" } } }), "MANIFEST_FINGERPRINT_MISMATCH");
});
test("missing, malformed and incomplete audit output fail", () => {
  for (const stdout of ["", "not json", "{", "null", "{}", JSON.stringify({ ...audit, metadata: {} })]) rejected(call({ stdout }));
  const changed = structuredClone(audit);
  changed.vulnerabilities.braces.via = [];
  rejected(call({ stdout: JSON.stringify(changed) }), "ADVISORY_RECORD_INCOMPLETE");
});
test("network, spawn, signal and inconsistent-exit failures cannot be excepted", () => {
  rejected(call({ executionError: true }), "AUDIT_EXECUTION_FAILURE");
  rejected(call({ signal: "SIGKILL" }), "AUDIT_EXECUTION_FAILURE");
  rejected(call({ exitCode: 2 }), "AUDIT_EXECUTION_FAILURE");
  rejected(call({ stdout: JSON.stringify({ error: { code: "EAI_AGAIN" } }) }), "AUDIT_EXECUTION_FAILURE");
  rejected(call({ exitCode: 0 }), "AUDIT_EXIT_STATUS_INCONSISTENT");
});
test("unmappable originating and propagated vulnerability records fail", () => {
  const changed = structuredClone(audit);
  changed.vulnerabilities.braces.via[0].url = "https://example.invalid/unmapped";
  rejected(call({ stdout: JSON.stringify(changed) }), "UNMAPPABLE_ADVISORY_ORIGIN");
  const reference = structuredClone(audit);
  reference.vulnerabilities.micromatch.via = ["missing-package"];
  rejected(call({ stdout: JSON.stringify(reference) }), "UNMAPPABLE_ADVISORY_REFERENCE");
});
test("absolute expiry cannot be extended and the boundary instant is rejected", () => {
  assert.equal(call({ now: new Date("2026-11-15T23:59:58Z") }).accepted, true);
  for (const value of ["2026-11-15T23:59:59Z", "2026-11-16T00:00:00Z"]) rejected(call({ now: new Date(value) }), "APPROVAL_EXPIRED_OR_INVALID_TIME");
});
test("policy or approval-metadata edits cannot bless themselves", () => {
  for (const key of ["authority", "expiresAt", "approvedOn", "scope"]) {
    const changed = structuredClone(policy); changed[key] = "unreviewed";
    rejected(call({ policy: changed }), "POLICY_FINGERPRINT_MISMATCH");
  }
});
test("changed customer/Store boundary, M1b files or workflow exposure fail", () => {
  for (const file of ["apps/medusa/src/config.ts", "apps/medusa/src/api/middlewares.ts", ".github/workflows/m2.yml", "packages/auth-bridge/src/index.ts"]) {
    rejected(call({ state: { ...state, surface: { ...state.surface, [file]: sha256("changed boundary") } } }), "SECURITY_BOUNDARY_CHANGED");
  }
});
test("detectable remote environment and feature activation invalidate the exception", () => {
  for (const env of [{ M2_ENV: "staging" }, { VERCEL_ENV: "production" }, { K_SERVICE: "remote" }, { VYNVORI_PAYMENTS_LIVE: "true" }, { M2_MEDUSA_ORIGIN: "https://remote.example" }]) rejected(call({ env }));
});
test("a fully clean audit can pass without obsolete-origin requirements; changed dependencies still require review", () => {
  const clean = { ...audit, vulnerabilities: {}, metadata: { ...audit.metadata, vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0, total: 0 } } };
  assert.equal(call({ stdout: JSON.stringify(clean), exitCode: 0 }).status, "CLEAN");
  rejected(call({ stdout: JSON.stringify(clean), exitCode: 0, state: { ...state, lockSha256: sha256("patched but not yet reviewed") } }), "LOCK_FINGERPRINT_MISMATCH");
});
test("audit artifacts cannot expose credential-like command output", () => {
  assert.equal(safeEvidence(JSON.stringify(audit), {}), true);
  assert.equal(safeEvidence("https://synthetic:password@registry.invalid", {}), false);
  assert.equal(safeEvidence("credential-token-synthetic", { NPM_TOKEN: "credential-token-synthetic" }), false);
});
test("rejected new origins still appear in parsed audit evidence", () => {
  const changed = structuredClone(audit);
  changed.vulnerabilities.braces.via.push({ ...changed.vulnerabilities.braces.via[0], url: "https://github.com/advisories/GHSA-1111-2222-3333" });
  rejected(call({ stdout: JSON.stringify(changed) }), "UNAPPROVED_ADVISORY");
  const summary = summarizeAudit(JSON.stringify(changed), state);
  assert.equal(summary.totals.total, 79);
  assert.equal(summary.records.find(record => record.name === "braces").originatingGhsas[1].ghsa, "GHSA-1111-2222-3333");
});
test("consistent counts cannot bless a truncated propagation graph", () => {
  const truncated = structuredClone(audit);
  truncated.vulnerabilities = { braces: truncated.vulnerabilities.braces, "sprintf-js": truncated.vulnerabilities["sprintf-js"] };
  truncated.metadata.vulnerabilities = { info: 0, low: 0, moderate: 1, high: 1, critical: 0, total: 2 };
  rejected(call({ stdout: JSON.stringify(truncated) }), "AUDIT_GRAPH_INCOMPLETE");
});
test("new root npm configuration, shrinkwrap or partial-workspace audit requires review", () => {
  rejected(call({ state: { ...state, rootConfiguration: { ...state.rootConfiguration, "npm-shrinkwrap.json": sha256("unreviewed graph") } } }), "UNREVIEWED_NPM_CONFIGURATION");
  rejected(call({ env: { NPM_CONFIG_REGISTRY: "https://unreviewed.invalid" } }), "UNREVIEWED_AUDIT_REGISTRY");
  rejected(call({ env: { npm_config_workspaces: "false" } }), "PARTIAL_WORKSPACE_AUDIT");
});

// ---- Flag activation policy (ADR-0028 D5, F3). Synthetic registry and rows only; the real file is checked in flags-cli.test.mjs. ----
const STOREFRONTS = ["vynvori", "memeskins"], DEPLOYMENTS = ["local", "ci", "preview", "production"];
const flagFor = (patch = {}) => ({ kind: "launch-gate", risk: "ux", owner: "M9", description: "synthetic", brands: ["vynvori"], deployments: ["preview"], requires: { flags: [], config: [] }, evidence: ["ACC-01"], reviewBy: "2027-06-30", ...patch });
const FLAG_REGISTRY = { "synthetic.bad": flagFor({ requires: { flags: ["synthetic.missing"], config: ["not a key"] } }), "synthetic.gate": flagFor(), "synthetic.release": flagFor({ kind: "release" }), "synthetic.child": flagFor({ requires: { flags: ["synthetic.gate"], config: ["SYNTHETIC_KEY"] } }), "synthetic.all": flagFor({ brands: "all", deployments: ["local", "ci", "preview", "production"], evidence: [] }) };
const FLAG_NOW = new Date("2026-12-04T12:00:00Z");
const activation = (patch = {}) => ({ flag: "synthetic.gate", brand: "vynvori", deployment: "preview", decision: "cmsg_SyntheticFounderDecision0000000000000000001", evidence: ["ACC-01 executed, CI run https://example.invalid/run/1"], note: "synthetic", ...patch });
const policyCodes = rows => validateActivations({ rows, registry: FLAG_REGISTRY, storefronts: STOREFRONTS, deployments: DEPLOYMENTS, now: FLAG_NOW }).map(violation => violation.code);

test("flag policy: an empty activation list and a complete row pass", () => {
  assert.deepEqual(policyCodes([]), []);
  assert.deepEqual(policyCodes([activation()]), []);
  assert.deepEqual(policyCodes([activation({ decision: "registry decisions log 2026-12-04" })]), []);
  assert.deepEqual(policyCodes([activation({ flag: "synthetic.release", expires: "2026-12-31" })]), []);
  assert.deepEqual(policyCodes([activation({ expires: "2026-12-04" })]), [], "valid through the end of its day");
  assert.deepEqual(policyCodes([activation(), activation({ flag: "synthetic.child" })]), []);
});

test("flag policy: each rule fails closed with its own code", () => {
  const cases = [
    [[activation({ flag: "synthetic.unknown" })], "ACTIVATION_UNKNOWN_FLAG"],
    [[activation({ flag: "constructor" })], "ACTIVATION_UNKNOWN_FLAG"],
    [[activation({ brand: "memeskins" })], "ACTIVATION_OUT_OF_SCOPE"],
    [[activation({ deployment: "production" })], "ACTIVATION_OUT_OF_SCOPE"],
    [[activation({ flag: "synthetic.all", brand: "unknown-brand" })], "ACTIVATION_UNKNOWN_BRAND"],
    [[activation({ flag: "synthetic.all", deployment: "staging" })], "ACTIVATION_UNKNOWN_DEPLOYMENT"],
    [[activation({ decision: "" })], "ACTIVATION_DECISION_MISSING"],
    [[activation({ decision: "the founder said yes" })], "ACTIVATION_DECISION_MISSING"],
    [[activation({ decision: "cmsg_" })], "ACTIVATION_DECISION_MISSING"],
    [[activation({ decision: "cmsg_placeholder" })], "ACTIVATION_DECISION_MISSING"],
    [[activation({ decision: "cmsg_xxxxxxxxxx" })], "ACTIVATION_DECISION_MISSING"],
    [[activation({ decision: "CMSG_SyntheticFounderDecision0000000000000000001" })], "ACTIVATION_DECISION_MISSING"],
    [[activation({ decision: "registry: founder said yes 2026-12-04 trust me" })], "ACTIVATION_DECISION_MISSING"],
    [[activation({ decision: "registry decisions log 2026-99-99" })], "ACTIVATION_DECISION_MISSING"],
    [[activation({ decision: "registry decisions log 2026-12-04 and more" })], "ACTIVATION_DECISION_MISSING"],
    [[activation({ brand: ["vynvori"] })], "ACTIVATION_UNKNOWN_BRAND"],
    [[activation({ deployment: { x: 1 } })], "ACTIVATION_UNKNOWN_DEPLOYMENT"],
    [[activation({ flag: "synthetic.bad" })], "ACTIVATION_PREREQUISITE_UNKNOWN"],
    [[activation({ decision: 7 })], "ACTIVATION_DECISION_MISSING"],
    [[activation({ evidence: [] })], "ACTIVATION_EVIDENCE_MISSING"],
    [[activation({ evidence: [""] })], "ACTIVATION_EVIDENCE_MISSING"],
    [[activation({ evidence: "ACC-01" })], "ACTIVATION_EVIDENCE_MISSING"],
    [[activation({ evidence: ["CI run only"] })], "ACTIVATION_EVIDENCE_INCOMPLETE"],
    [[activation({ note: "" })], "ACTIVATION_NOTE_MISSING"],
    [[activation({ flag: "synthetic.release" })], "ACTIVATION_EXPIRES_REQUIRED"],
    [[activation({ expires: "tomorrow" })], "ACTIVATION_EXPIRES_INVALID"],
    [[activation({ expires: "2026-02-30" })], "ACTIVATION_EXPIRES_INVALID"],
    [[activation({ expires: "2026-12-03" })], "ACTIVATION_EXPIRED"],
    [[activation({ flag: "synthetic.release", expires: "2020-01-01" })], "ACTIVATION_EXPIRED"],
    [[activation(), activation()], "ACTIVATION_DUPLICATE"],
    [[activation({ flag: "synthetic.child" })], "ACTIVATION_PREREQUISITE_UNRESOLVED"],
    [[activation({ flag: "synthetic.child", deployment: "preview" }), activation({ flag: "synthetic.gate", brand: "vynvori", deployment: "preview", expires: "2020-01-01" })], "ACTIVATION_PREREQUISITE_UNRESOLVED"],
    [[{ ...activation(), extra: "field" }], "ACTIVATION_ROW_MALFORMED"],
    [[(({ note, ...rest }) => rest)(activation())], "ACTIVATION_ROW_MALFORMED"],
    [[null], "ACTIVATION_ROW_MALFORMED"],
    [["synthetic.gate"], "ACTIVATION_ROW_MALFORMED"],
  ];
  for (const [rows, code] of cases) assert.ok(policyCodes(rows).includes(code), `${code} for ${JSON.stringify(rows)}`);
  assert.deepEqual(validateActivations({ rows: "nope", registry: FLAG_REGISTRY, storefronts: STOREFRONTS, deployments: DEPLOYMENTS, now: FLAG_NOW }).map(violation => violation.code), ["ACTIVATIONS_NOT_A_LIST"]);
});

test("flag policy: a prerequisite is resolved only for the same brand and deployment", () => {
  const registry = { ...FLAG_REGISTRY, "synthetic.gate": flagFor({ brands: "all", deployments: ["preview", "production"] }), "synthetic.child": flagFor({ brands: "all", deployments: ["preview", "production"], requires: { flags: ["synthetic.gate"], config: [] } }) };
  const run = rows => validateActivations({ rows, registry, storefronts: STOREFRONTS, deployments: DEPLOYMENTS, now: FLAG_NOW }).map(violation => violation.code);
  assert.deepEqual(run([activation({ flag: "synthetic.gate" }), activation({ flag: "synthetic.child" })]), []);
  assert.deepEqual(run([activation({ flag: "synthetic.gate", deployment: "production" }), activation({ flag: "synthetic.child" })]), ["ACTIVATION_PREREQUISITE_UNRESOLVED"]);
  assert.deepEqual(run([activation({ flag: "synthetic.gate", brand: "memeskins" }), activation({ flag: "synthetic.child" })]), ["ACTIVATION_PREREQUISITE_UNRESOLVED"]);
});

test("flag policy: text from a row that is not a registry key is never echoed", () => {
  const hostile = "unknown.flag\n::error::injected";
  const violations = validateActivations({ rows: [activation({ flag: hostile }), { flag: hostile }], registry: FLAG_REGISTRY, storefronts: STOREFRONTS, deployments: DEPLOYMENTS, now: FLAG_NOW });
  assert.deepEqual(violations.map(violation => violation.code), ["ACTIVATION_UNKNOWN_FLAG", "ACTIVATION_ROW_MALFORMED"]);
  assert.ok(violations.every(violation => violation.flag === null));
  assert.ok(!JSON.stringify(violations).includes("injected"));
});

test("flag policy: violations name the flag and never carry row text", () => {
  const secret = "synthetic-secret-note-value";
  const violations = validateActivations({ rows: [activation({ note: secret, decision: secret, evidence: [secret], expires: secret })], registry: FLAG_REGISTRY, storefronts: STOREFRONTS, deployments: DEPLOYMENTS, now: FLAG_NOW });
  assert.ok(violations.length > 0);
  assert.ok(!JSON.stringify(violations).includes(secret));
  assert.ok(violations.every(violation => violation.flag === "synthetic.gate"));
});

test("flag policy: bad inputs are a programming error, not a pass", () => {
  assert.throws(() => validateActivations({ rows: [], registry: FLAG_REGISTRY, storefronts: STOREFRONTS, deployments: DEPLOYMENTS, now: new Date(Number.NaN) }), /FLAG_POLICY_INPUT/);
  assert.throws(() => validateActivations({ rows: [], registry: null, storefronts: STOREFRONTS, deployments: DEPLOYMENTS, now: FLAG_NOW }), /FLAG_POLICY_INPUT/);
  assert.throws(() => validateFlagLifecycle({ registry: FLAG_REGISTRY, now: new Date(Number.NaN) }), /FLAG_POLICY_INPUT/);
});

test("flag lifecycle: a flag past its reviewBy date fails with the review-or-remove message", () => {
  assert.deepEqual(validateFlagLifecycle({ registry: FLAG_REGISTRY, now: FLAG_NOW }), []);
  assert.deepEqual(validateFlagLifecycle({ registry: FLAG_REGISTRY, now: new Date("2027-06-30T23:59:59Z") }), [], "valid through reviewBy");
  const late = validateFlagLifecycle({ registry: FLAG_REGISTRY, now: new Date("2027-07-01T00:00:00Z") });
  assert.deepEqual(late.map(violation => violation.flag).sort(), Object.keys(FLAG_REGISTRY).sort());
  assert.ok(late.every(violation => violation.code === "FLAG_REVIEW_OVERDUE" && violation.detail === "review or remove this flag"));
  for (const bad of ["", "soon", "2027-02-30", "2027-06-30T00:00:00Z", undefined]) assert.deepEqual(validateFlagLifecycle({ registry: { x: flagFor({ reviewBy: bad }) }, now: FLAG_NOW }).map(violation => violation.code), ["FLAG_REVIEW_DATE_INVALID"], String(bad));
  assert.equal(isRealDate("2028-02-29"), true);
  assert.equal(isRealDate("2027-02-29"), false);
});

test("the VYNVORI_* false-only check still rejects an enabled operational flag", () => {
  rejected(call({ env: { VYNVORI_PAYMENTS_LIVE: "true" } }), "OPERATIONAL_FEATURE_ENABLED");
  rejected(call({ env: { VYNVORI_IDENTITY_CENTRAL_SSO: "1" } }), "OPERATIONAL_FEATURE_ENABLED");
  assert.equal(call({ env: { VYNVORI_PAYMENTS_LIVE: "false" } }).accepted, true);
});
