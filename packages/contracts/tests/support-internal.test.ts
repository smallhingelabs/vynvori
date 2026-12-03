import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as barrel from "../src/index";
import { SupportCaseViewV1Schema } from "../src/screens";
import {
  HoldResolutionEvidenceV1Schema, isSupportCaseTransitionAllowed, QuarantineReleaseDecisionV1Schema, QuarantineReleaseOutcomeV1Schema, ReconciliationDecisionV1Schema,
  ReconciliationOutcomeV1Schema, SUPPORT_CASE_TRANSITIONS, SUPPORT_DEFERRED_CAPABILITIES, SUPPORT_PUBLIC_KIND, SUPPORT_PUBLIC_STATE, SUPPORT_STOREFRONT_ID_PATTERN,
  SUPPORT_TERMINAL_STATES, SupportCaseEventV1Schema, SupportCaseKindV1Schema, SupportCaseStateV1Schema, SupportDeliveryStateV1Schema,
  SupportNotificationIntentV1Schema, SupportPolicyVersionV1Schema, SupportStorefrontIdV1Schema, SupportTemplateKeyV1Schema,
  type NotificationTransportPort, type ProviderOutcomeEvidencePort, type RemedyExecutorPort,
} from "../src/support-internal";

// SYNTHETIC_* fixtures live in tests only and are never exported from src/ (M8a plan constraint 2).
const SYNTHETIC_CASE = "aaaaaaaa-1111-4111-8111-bbbbbbbbbbbb";
const SYNTHETIC_USER = "cccccccc-2222-4222-8222-dddddddddddd";
const SYNTHETIC_DECISION = "eeeeeeee-3333-4333-8333-ffffffffffff";
const SYNTHETIC_HASH = "a".repeat(64);
const ok = (schema: { safeParse(v: unknown): { success: boolean } }, value: unknown) => schema.safeParse(value).success;
const decision = (over: Record<string, unknown> = {}) => ({
  decisionId: SYNTHETIC_DECISION, caseId: SYNTHETIC_CASE, subjectKind: "reservation", subjectId: "reservation-1", outcome: "reconciled_delivered",
  evidence: { evidenceKind: "persisted_delivered", evidenceRef: "evidence-1", evidenceSha256: SYNTHETIC_HASH }, staffGrantRef: "grant-1", secondApproverGrantRef: null, ...over,
});

test("the case state graph: closed cases never reopen, every state is reachable from open, and every edge targets a known state", () => {
  const states = SupportCaseStateV1Schema.options;
  assert.deepEqual(Object.keys(SUPPORT_CASE_TRANSITIONS).sort(), [...states].sort(), "the graph covers every state exactly once");
  for (const state of SUPPORT_TERMINAL_STATES) assert.deepEqual(SUPPORT_CASE_TRANSITIONS[state], [], state + " is terminal");
  for (const [from, targets] of Object.entries(SUPPORT_CASE_TRANSITIONS)) for (const to of targets) assert.ok(states.includes(to), `${from} -> ${to}`);
  const seen = new Set<string>(["open"]); let grew = true;
  while (grew) { grew = false; for (const state of [...seen]) for (const to of SUPPORT_CASE_TRANSITIONS[state as keyof typeof SUPPORT_CASE_TRANSITIONS]) if (!seen.has(to)) { seen.add(to); grew = true; } }
  assert.deepEqual([...seen].sort(), [...states].sort());
  for (const terminal of SUPPORT_TERMINAL_STATES) for (const to of states) assert.ok(!isSupportCaseTransitionAllowed(terminal, to), `${terminal} never reopens to ${to}`);
  assert.ok(!isSupportCaseTransitionAllowed("open", "remedy_pending"), "a remedy cannot be pending before review");
  assert.ok(!isSupportCaseTransitionAllowed("open", "resolved_upheld"), "upheld needs review first");
  assert.ok(isSupportCaseTransitionAllowed("open", "under_review"));
});

test("the public mapping is total, lands only on public states and kinds, and keeps quarantine review staff-only", () => {
  const publicStates = new Set<string>(SupportCaseViewV1Schema.shape.state.options), publicKinds = new Set<string>(SupportCaseViewV1Schema.shape.kind.options);
  for (const state of SupportCaseStateV1Schema.options) assert.ok(publicStates.has(SUPPORT_PUBLIC_STATE[state]), state);
  for (const kind of SupportCaseKindV1Schema.options) { const mapped = SUPPORT_PUBLIC_KIND[kind]; assert.ok(mapped === null || publicKinds.has(mapped), kind); }
  assert.equal(SUPPORT_PUBLIC_KIND.quarantine_review, null);
  assert.equal(SUPPORT_PUBLIC_KIND.provider_unknown, "financial_reconciliation");
  assert.equal(SUPPORT_PUBLIC_KIND.persistence_failure, "financial_reconciliation");
  assert.equal(SUPPORT_PUBLIC_KIND.route_revoked, "lost_capability");
  assert.equal(SUPPORT_PUBLIC_KIND.bundle_partial, "partial_bundle");
  for (const state of SUPPORT_TERMINAL_STATES) assert.equal(SUPPORT_PUBLIC_STATE[state], "resolved");
  for (const kind of publicKinds) assert.ok((Object.values(SUPPORT_PUBLIC_KIND) as (string | null)[]).includes(kind), "every public kind has an internal source: " + kind);
});

test("a case event is strict and must follow the graph", () => {
  const event = (over: Record<string, unknown> = {}) => ({ caseId: SYNTHETIC_CASE, seq: 1, fromState: null, toState: "open", actorKind: "system", actorRef: "m6b-observer", reasonCode: "unknown_hold", at: "2026-01-01T00:00:00.000Z", ...over });
  assert.ok(ok(SupportCaseEventV1Schema, event()));
  assert.ok(ok(SupportCaseEventV1Schema, event({ seq: 2, fromState: "open", toState: "triaged", actorKind: "staff" })));
  assert.ok(!ok(SupportCaseEventV1Schema, event({ fromState: "resolved_upheld", toState: "open" })), "closed never reopens");
  assert.ok(!ok(SupportCaseEventV1Schema, event({ fromState: "open", toState: "remedy_pending" })), "edge not in the graph");
  assert.ok(!ok(SupportCaseEventV1Schema, event({ seq: 0 })));
  assert.ok(!ok(SupportCaseEventV1Schema, event({ actorKind: "browser_role" })), "no browser-supplied actor kind");
  assert.ok(!ok(SupportCaseEventV1Schema, event({ extra: 1 })), "strict");
});

test("the policy version carries no values: every numeric field is nullable and none has a default", () => {
  const unset = { policyVersion: "synthetic-v0", maxHoldSeconds: null, firstResponseSeconds: null, remedyDecisionSeconds: null, remedyExecutionSeconds: null, stepUpMaxAgeSeconds: null, twoPersonThresholdUnits: null, notificationRetryCount: null, staleNoticeSeconds: null, caseMessageMaxChars: null, caseAttachmentMax: null };
  assert.ok(ok(SupportPolicyVersionV1Schema, unset));
  for (const key of Object.keys(unset).filter(k => k !== "policyVersion")) {
    assert.ok(!ok(SupportPolicyVersionV1Schema, Object.fromEntries(Object.entries(unset).filter(([k]) => k !== key))), `${key} has no default: omitting it is invalid`);
    assert.ok(!ok(SupportPolicyVersionV1Schema, { ...unset, [key]: 0 }), `${key}: zero is not a duration or limit`);
    assert.ok(!ok(SupportPolicyVersionV1Schema, { ...unset, [key]: -1 }), `${key}: negative`);
    assert.ok(!ok(SupportPolicyVersionV1Schema, { ...unset, [key]: 1.5 }), `${key}: fractional`);
  }
  assert.ok(!ok(SupportPolicyVersionV1Schema, { ...unset, extra: 1 }), "strict");
  const parsed = SupportPolicyVersionV1Schema.parse(unset);
  assert.ok(Object.entries(parsed).filter(([k]) => k !== "policyVersion").every(([, v]) => v === null), "parsing never fills a number in");
});

test("a reconciliation decision has only the two authoritative outcomes and matching evidence; a second approver must differ", () => {
  assert.deepEqual([...ReconciliationOutcomeV1Schema.options].sort(), ["reconciled_delivered", "reconciled_uncharged_failure"]);
  assert.ok(ok(ReconciliationDecisionV1Schema, decision()));
  assert.ok(ok(ReconciliationDecisionV1Schema, decision({ outcome: "reconciled_uncharged_failure", evidence: { evidenceKind: "verified_zero_charge_failure", evidenceRef: "evidence-2", evidenceSha256: null } })));
  assert.ok(!ok(ReconciliationDecisionV1Schema, decision({ outcome: "reconciled_uncharged_failure" })), "a delivery proof cannot release a hold");
  assert.ok(!ok(ReconciliationDecisionV1Schema, decision({ evidence: { evidenceKind: "verified_zero_charge_failure", evidenceRef: "e", evidenceSha256: null } })), "a zero-charge proof cannot settle a hold");
  for (const kind of ["provider_invoice", "operator_assertion", "vendor_cost_message", "outcome_unknown"]) assert.ok(!ok(HoldResolutionEvidenceV1Schema, { evidenceKind: kind, evidenceRef: "e", evidenceSha256: null }), kind + " is never evidence");
  assert.ok(!ok(ReconciliationDecisionV1Schema, decision({ outcome: "refund" })), "no remedy outcome here");
  assert.ok(ok(ReconciliationDecisionV1Schema, decision({ secondApproverGrantRef: "grant-2" })));
  assert.ok(!ok(ReconciliationDecisionV1Schema, decision({ secondApproverGrantRef: "grant-1" })), "the same grant cannot approve twice");
  assert.ok(!ok(ReconciliationDecisionV1Schema, decision({ amount: 5 })), "no caller-supplied amount (strict)");
  assert.ok(!ok(ReconciliationDecisionV1Schema, decision({ subjectKind: "wallet" })));
});

test("a quarantine decision can confirm a threat or permit a re-scan and can never declare an asset clean", () => {
  assert.deepEqual([...QuarantineReleaseOutcomeV1Schema.options].sort(), ["confirmed_threat", "released_for_rescan"]);
  const q = (over: Record<string, unknown> = {}) => ({ decisionId: SYNTHETIC_DECISION, caseId: SYNTHETIC_CASE, assetId: "asset-1", storefrontId: "memeskins", outcome: "released_for_rescan", staffGrantRef: "grant-1", reasonCode: "scan_timeout_reviewed", ...over });
  assert.ok(ok(QuarantineReleaseDecisionV1Schema, q()));
  assert.ok(ok(QuarantineReleaseDecisionV1Schema, q({ storefrontId: null, outcome: "confirmed_threat" })), "an untagged asset (ADR-0025) has a null storefront");
  for (const outcome of ["clean", "released", "approved", "scan_passed"]) assert.ok(!ok(QuarantineReleaseDecisionV1Schema, q({ outcome })), outcome);
  assert.ok(!ok(QuarantineReleaseDecisionV1Schema, q({ storefrontId: "Bad_Id" })));
});

test("the storefront id shape equals the composition-journal CHECK (ADR-0025)", () => {
  assert.equal(SUPPORT_STOREFRONT_ID_PATTERN.source, "^[a-z][a-z0-9-]{1,30}$");
  for (const good of ["vynvori", "memeskins", "ab", "a" + "b".repeat(30)]) assert.ok(ok(SupportStorefrontIdV1Schema, good), good);
  for (const bad of ["", "a", "1abc", "Abc", "a_b", "a b", "a" + "b".repeat(31), "abc\n", "-abc"]) assert.ok(!ok(SupportStorefrontIdV1Schema, bad), JSON.stringify(bad));
});

test("a notification intent is strict, keyed by case, event and template, and the template keys are unique", () => {
  const intent = (over: Record<string, unknown> = {}) => ({ caseId: SYNTHETIC_CASE, eventSeq: 1, templateKey: "case_created", recipientUserId: SYNTHETIC_USER, storefrontId: "vynvori", ...over });
  assert.ok(ok(SupportNotificationIntentV1Schema, intent()));
  assert.ok(!ok(SupportNotificationIntentV1Schema, intent({ eventSeq: 0 })));
  assert.ok(!ok(SupportNotificationIntentV1Schema, intent({ templateKey: "free_text" })));
  assert.ok(!ok(SupportNotificationIntentV1Schema, intent({ recipientUserId: SYNTHETIC_USER.toUpperCase() })), "lowercase uuid only");
  assert.ok(!ok(SupportNotificationIntentV1Schema, intent({ body: "hello", providerCost: 1 })), "an intent carries references, never content or cost");
  assert.equal(new Set(SupportTemplateKeyV1Schema.options).size, SupportTemplateKeyV1Schema.options.length);
  assert.deepEqual([...SupportDeliveryStateV1Schema.options], ["queued", "sent", "delivered", "failed", "not_configured"]);
});

test("deferred capabilities are names only, all not_implemented, and the module defines no staff permission, role map or staff port (SA2 owns them)", () => {
  assert.ok(Object.isFrozen(SUPPORT_DEFERRED_CAPABILITIES));
  assert.deepEqual(SUPPORT_DEFERRED_CAPABILITIES.map(c => c.capability).sort(), ["live_refund_executor", "live_remedy_executor", "notification_transport", "provider_outcome_evidence_source"]);
  for (const entry of SUPPORT_DEFERRED_CAPABILITIES) { assert.equal(entry.status, "not_implemented"); assert.ok(Object.isFrozen(entry)); }
  const src = readFileSync(new URL("../src/support-internal.ts", import.meta.url), "utf8");
  const outside = src.replace(/\/\/ ---- SA2 STAFF BLOCK[\s\S]*?end SA2 STAFF BLOCK -+\n/, "");
  assert.doesNotMatch(outside.replace(/\/\/.*$/gm, ""), /StaffAssertion|StaffDirectoryPort|STAFF_PERMISSIONS|StaffRole/, "no staff definitions outside SA2's marked block");
  assert.match(src, /---- SA2 STAFF BLOCK -/, "the staff block is still the one marked region");
  assert.match(src, /STAFF_PERMISSIONS/, "SA2 filled the block");
  // compile-time shape check only (types, never implemented here)
  const _types: [NotificationTransportPort?, RemedyExecutorPort?, ProviderOutcomeEvidencePort?] = []; void _types;
});

test("no numeric business value, flag, timer or provider call in the module", () => {
  const src = readFileSync(new URL("../src/support-internal.ts", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  assert.doesNotMatch(src, /\b(setTimeout|setInterval|fetch|VYNVORI_|process\.env|featureDefaults)\b/);
  assert.doesNotMatch(src, /=\s*\d{2,}\b|\.default\(\s*\d/, "no numeric constant or default with two or more digits");
});

test("support-internal is server-only, exported by subpath, and absent from the public barrel", () => {
  const src = readFileSync(new URL("../src/support-internal.ts", import.meta.url), "utf8");
  assert.match(src, /^import "server-only";$/m);
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(pkg.exports["./support-internal"], "./src/support-internal.ts");
  assert.ok(!readFileSync(new URL("../src/index.ts", import.meta.url), "utf8").includes("support-internal"));
  for (const name of ["SupportCaseStateV1Schema", "SUPPORT_CASE_TRANSITIONS", "ReconciliationDecisionV1Schema", "QuarantineReleaseDecisionV1Schema", "SUPPORT_DEFERRED_CAPABILITIES", "SupportPolicyVersionV1Schema"]) assert.equal((barrel as Record<string, unknown>)[name], undefined, name);
});
