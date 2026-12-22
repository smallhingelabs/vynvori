import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";
import { findLeakedInternalFields } from "../src/errors";
import * as barrel from "../src/index";
import * as internalBarrel from "../src/internal";
import {
  PRINT_OUTPUT_FORMATS, PREFLIGHT_CHECK_CODES, PrintProfileApprovalV1Schema, PrintProfileV2Schema,
} from "../src/print-profile-v2";
import {
  PRODUCTION_CONSUMED_EVENT_TYPES, PRODUCTION_PRODUCED_EVENT_TYPES, PartnerReleaseV1Schema, PreflightReportV2Schema, PrintManifestV1Schema,
  ProductionEventV1Schema, QaDecisionV1Schema, RenderRequestV1Schema, RenderResultV1Schema, RightsDecisionV1Schema,
} from "../src/production-internal";
import {
  CustomerProofApprovalRequestV1Schema, PRODUCTION_ERROR_CODES, PRODUCTION_STATUS_LABELS, ProductionErrorV1Schema, ProductionOrderStatusV1Schema,
} from "../src/production-public";
import { COMMERCE_EVENT_TYPES, CommerceEventV1Schema } from "../src/commerce-events";
import { SYNTHETIC_HASH_A, SYNTHETIC_HASH_B } from "./fixtures";

// Every number, id and hash below is SYNTHETIC test data (M5 plan constraint 3). None is a supplier value and none is exported from src/.
const SYNTHETIC_HASH_C = "c".repeat(64);
const SYNTHETIC_CHECKS = Object.fromEntries(PREFLIGHT_CHECK_CODES.map(code => [code, code === "LOW_EFFECTIVE_PPI" || code === "LAYER_OUT_OF_BOUNDS" ? "hard" : "advisory"]));
const SYNTHETIC_PROFILE = () => ({
  schemaVersion: "print-profile.v2", profileId: "synthetic-profile", version: "1", status: "draft_unapproved", supplierRef: "synthetic-supplier",
  label: "Synthetic profile", productFamily: "synthetic-tee",
  zones: [{ zoneId: "zone-a", widthMm: 100, heightMm: 120, safeMarginMm: 5, bleedMm: 2, platenWidthMm: null, platenHeightMm: null }],
  minEffectivePpi: 111, minEffectivePpiBasis: "synthetic basis", acceptedFormats: ["png"], colour: { kind: "srgb" },
  transparentBackground: "required", whiteUnderbase: "supplier_generates", checks: { ...SYNTHETIC_CHECKS }, smallStrokeMinMm: 1,
  approvalRef: null, approvalSha256: null,
});
const readSrc = (name: string) => readFileSync(new URL(`../src/${name}`, import.meta.url), "utf8");

test("every M5-produced event type has one fixture that parses and re-serialises byte for byte", () => {
  const dir = new URL("./fixtures/production/", import.meta.url);
  const files = readdirSync(dir).filter(name => name.endsWith(".json")).sort();
  assert.deepEqual(files, PRODUCTION_PRODUCED_EVENT_TYPES.map(type => `${type.replace(/^(composition|production)\./, "")}.json`).sort());
  for (const file of files) {
    const raw = readFileSync(new URL(file, dir), "utf8").trim();
    const event = ProductionEventV1Schema.parse(JSON.parse(raw));
    assert.equal(`${event.eventType.replace(/^(composition|production)\./, "")}.json`, file);
    assert.equal(JSON.stringify(event), raw, file + " round-trips");
  }
});

test("consumed events are M4's spellings and every one has an M4 fixture that parses", () => {
  assert.deepEqual([...PRODUCTION_CONSUMED_EVENT_TYPES], [...PRODUCTION_CONSUMED_EVENT_TYPES].sort());
  for (const type of PRODUCTION_CONSUMED_EVENT_TYPES) {
    assert.ok((COMMERCE_EVENT_TYPES as readonly string[]).includes(type), type);
    const fixture = JSON.parse(readFileSync(new URL(`./fixtures/commerce/${type.replace(/^commerce\./, "")}.json`, import.meta.url), "utf8"));
    assert.equal(CommerceEventV1Schema.parse(fixture).eventType, type);
  }
});

test("events are strict: unknown field, wrong producer, version, aggregate mismatch and an unknown type are all rejected", () => {
  const base = JSON.parse(readFileSync(new URL("./fixtures/production/qa_decision.v1.json", import.meta.url), "utf8"));
  assert.throws(() => ProductionEventV1Schema.parse({ ...base, extra: 1 }));
  assert.throws(() => ProductionEventV1Schema.parse({ ...base, payload: { ...base.payload, customerAddress: "x" } }));
  assert.throws(() => ProductionEventV1Schema.parse({ ...base, producer: "vynvori-medusa" }));
  assert.throws(() => ProductionEventV1Schema.parse({ ...base, schemaVersion: 2 }));
  assert.throws(() => ProductionEventV1Schema.parse({ ...base, aggregateId: "job-other" }));
  assert.throws(() => ProductionEventV1Schema.parse({ ...base, eventType: "production.qa_decision.v2" }));
  assert.throws(() => ProductionEventV1Schema.parse({ ...base, payload: { ...base.payload, decision: "maybe" } }));
});

test("print profile v2: a complete synthetic profile parses and a partial or inconsistent one never does", () => {
  assert.doesNotThrow(() => PrintProfileV2Schema.parse(SYNTHETIC_PROFILE()));
  assert.deepEqual([...PRINT_OUTPUT_FORMATS], ["png"]);
  assert.throws(() => PrintProfileV2Schema.parse({}), "no defaults: empty input fails");
  const without = (key: string) => { const profile = SYNTHETIC_PROFILE() as Record<string, unknown>; delete profile[key]; return profile; };
  for (const key of ["minEffectivePpi", "minEffectivePpiBasis", "acceptedFormats", "colour", "transparentBackground", "whiteUnderbase", "checks", "smallStrokeMinMm", "supplierRef", "zones"]) {
    assert.throws(() => PrintProfileV2Schema.parse(without(key)), key);
  }
  const lackingCheck = SYNTHETIC_PROFILE(); delete (lackingCheck.checks as Record<string, unknown>).OVERSIZE;
  assert.throws(() => PrintProfileV2Schema.parse(lackingCheck), "every check class needs a severity");
  assert.throws(() => PrintProfileV2Schema.parse({ ...SYNTHETIC_PROFILE(), acceptedFormats: ["tiff"] }), "only formats the renderer can produce");
  assert.throws(() => PrintProfileV2Schema.parse({ ...SYNTHETIC_PROFILE(), schemaVersion: "print-profile.v1" }));
  assert.throws(() => PrintProfileV2Schema.parse({ ...SYNTHETIC_PROFILE(), zones: [...SYNTHETIC_PROFILE().zones, ...SYNTHETIC_PROFILE().zones] }), "duplicate zone");
  assert.throws(() => PrintProfileV2Schema.parse({ ...SYNTHETIC_PROFILE(), zones: [{ ...SYNTHETIC_PROFILE().zones[0], platenWidthMm: 300 }] }), "platen sides come together");
  assert.throws(() => PrintProfileV2Schema.parse({ ...SYNTHETIC_PROFILE(), colour: { kind: "icc" } }), "an ICC profile is named by hash");
  assert.throws(() => PrintProfileV2Schema.parse({ ...SYNTHETIC_PROFILE(), extra: true }));
});

test("print profile v2: an approved status needs the approval references, and references without the status are refused", () => {
  const approved = { ...SYNTHETIC_PROFILE(), status: "supplier_approved", approvalRef: "synthetic-approval-1", approvalSha256: SYNTHETIC_HASH_A };
  assert.doesNotThrow(() => PrintProfileV2Schema.parse(approved));
  assert.throws(() => PrintProfileV2Schema.parse({ ...approved, approvalRef: null, approvalSha256: null }), "approved without references");
  assert.throws(() => PrintProfileV2Schema.parse({ ...approved, approvalSha256: null }), "references come together");
  assert.throws(() => PrintProfileV2Schema.parse({ ...SYNTHETIC_PROFILE(), approvalRef: "synthetic-approval-1", approvalSha256: SYNTHETIC_HASH_A }), "draft carrying references");
});

test("print profile approval record: a revoke carries a reason, an approve does not", () => {
  const record = { schemaVersion: "print-profile-approval.v1", profileId: "synthetic-profile", version: "1", definitionSha256: SYNTHETIC_HASH_A, kind: "approve", supplierRef: "synthetic-supplier", approvalRef: "synthetic-approval-1", approvalSha256: SYNTHETIC_HASH_B, actorUserId: "00000000-0000-4000-8000-000000000001", reason: null, recordedAt: "2026-12-10T00:00:00.000Z" };
  assert.doesNotThrow(() => PrintProfileApprovalV1Schema.parse(record));
  assert.throws(() => PrintProfileApprovalV1Schema.parse({ ...record, reason: "x" }));
  assert.throws(() => PrintProfileApprovalV1Schema.parse({ ...record, kind: "revoke" }));
  assert.doesNotThrow(() => PrintProfileApprovalV1Schema.parse({ ...record, kind: "revoke", reason: "supplier withdrew sign-off" }));
});

const report = () => ({
  schemaVersion: "preflight-report.v2", compositionVersionId: "version-synthetic-01", sceneSha256: SYNTHETIC_HASH_A, profileId: "synthetic-profile", profileVersion: "1",
  profileDefinitionSha256: SYNTHETIC_HASH_B, result: "blocked", reportSha256: SYNTHETIC_HASH_C,
  issues: [
    { code: "LAYER_OUT_OF_BOUNDS", severity: "hard", zoneId: "zone-a", layerId: "layer-1", detail: null },
    { code: "SMALL_STROKE", severity: "advisory", zoneId: "zone-a", layerId: "layer-2", detail: null },
  ],
});
test("preflight report: blocked exactly when a hard issue exists, issues sorted, incomplete profile has no issues", () => {
  assert.doesNotThrow(() => PreflightReportV2Schema.parse(report()));
  assert.throws(() => PreflightReportV2Schema.parse({ ...report(), result: "passed" }), "hard issue but passed");
  assert.throws(() => PreflightReportV2Schema.parse({ ...report(), issues: [report().issues[1], report().issues[0]] }), "unsorted issues");
  assert.throws(() => PreflightReportV2Schema.parse({ ...report(), issues: [report().issues[1]], result: "blocked" }), "blocked without a hard issue");
  assert.doesNotThrow(() => PreflightReportV2Schema.parse({ ...report(), issues: [report().issues[1]], result: "passed" }));
  assert.doesNotThrow(() => PreflightReportV2Schema.parse({ ...report(), issues: [], result: "profile_incomplete", profileDefinitionSha256: null }));
  assert.throws(() => PreflightReportV2Schema.parse({ ...report(), issues: [], result: "profile_incomplete" }), "incomplete profile has no definition hash");
  assert.throws(() => PreflightReportV2Schema.parse({ ...report(), profileDefinitionSha256: null }), "a computed report needs the definition hash");
  assert.throws(() => PreflightReportV2Schema.parse({ ...report(), issues: [{ ...report().issues[0], detail: "free text with spaces" }] }), "detail is a token");
});

test("render request and result: sorted unique hashes, no URL or bytes field, blocked iff a hard error", () => {
  const request = { schemaVersion: "render-request.v1", jobId: "job-synthetic-01", compositionVersionId: "version-synthetic-01", printProfileId: "synthetic-profile", printProfileVersion: "1", expectedSourceHashes: [SYNTHETIC_HASH_A, SYNTHETIC_HASH_B], outputVariant: "print_master", idempotencyKey: SYNTHETIC_HASH_C };
  assert.doesNotThrow(() => RenderRequestV1Schema.parse(request));
  assert.throws(() => RenderRequestV1Schema.parse({ ...request, expectedSourceHashes: [SYNTHETIC_HASH_B, SYNTHETIC_HASH_A] }), "unsorted");
  assert.throws(() => RenderRequestV1Schema.parse({ ...request, expectedSourceHashes: [SYNTHETIC_HASH_A, SYNTHETIC_HASH_A] }), "duplicate");
  assert.throws(() => RenderRequestV1Schema.parse({ ...request, expectedSourceHashes: [] }));
  assert.throws(() => RenderRequestV1Schema.parse({ ...request, sourceUrl: "https://example.invalid/a.png" }), "the worker accepts no URL");
  assert.throws(() => RenderRequestV1Schema.parse({ ...request, outputVariant: "digital_export" }), "only print_master and qa_proof in M5");
  const issue = { code: "LOW_EFFECTIVE_PPI", severity: "hard", zoneId: null, layerId: "layer-1", detail: null };
  const result = { schemaVersion: "render-result.v1", state: "rendered", artifactManifestId: "manifest-synthetic-01", sha256: SYNTHETIC_HASH_A, pxWidth: 10, pxHeight: 12, warnings: [], hardErrors: [], engineVersion: "synthetic-engine-1" };
  assert.doesNotThrow(() => RenderResultV1Schema.parse(result));
  assert.throws(() => RenderResultV1Schema.parse({ ...result, hardErrors: [issue] }), "rendered with a hard error");
  assert.throws(() => RenderResultV1Schema.parse({ ...result, state: "blocked" }), "blocked with no hard error");
  assert.doesNotThrow(() => RenderResultV1Schema.parse({ ...result, state: "blocked", hardErrors: [issue] }));
});

const qa = () => ({
  schemaVersion: "qa-decision.v1", qaDecisionId: "qadec-synthetic-01", productionJobId: "job-synthetic-01", storefrontId: "vynvori",
  actorUserId: "00000000-0000-4000-8000-000000000002", roleSnapshot: "qa_reviewer", stepUpAt: "2026-12-10T00:00:00.000Z", proofSha256: SYNTHETIC_HASH_A, masterSha256: SYNTHETIC_HASH_B,
  printProfileId: "synthetic-profile", printProfileVersion: "1", compositionVersionId: "version-synthetic-01", sceneSha256: SYNTHETIC_HASH_C,
  rights: { outcome: "cleared", storefrontShown: "vynvori" }, decision: "approved", reason: null, evidenceRefs: [], decidedAt: "2026-12-10T00:01:00.000Z",
});
test("QA decision: an approval needs cleared rights and the job's storefront; every other decision needs a reason", () => {
  assert.doesNotThrow(() => QaDecisionV1Schema.parse(qa()));
  assert.throws(() => QaDecisionV1Schema.parse({ ...qa(), rights: { outcome: "not_cleared", storefrontShown: "vynvori" } }), "approval with uncleared rights");
  assert.throws(() => QaDecisionV1Schema.parse({ ...qa(), rights: { outcome: "cleared", storefrontShown: "memeskins" } }), "rights item shows another storefront");
  for (const decision of ["rejected", "request_customer_reapproval", "hold"]) {
    assert.throws(() => QaDecisionV1Schema.parse({ ...qa(), decision }), decision + " without reason");
    assert.doesNotThrow(() => QaDecisionV1Schema.parse({ ...qa(), decision, reason: "synthetic reason", rights: { outcome: "not_cleared", storefrontShown: "vynvori" } }));
  }
  assert.throws(() => QaDecisionV1Schema.parse({ ...qa(), roleSnapshot: "customer" }));
  assert.throws(() => QaDecisionV1Schema.parse({ ...qa(), actorEmail: "a@b.invalid" }), "no email field exists");
  assert.throws(() => QaDecisionV1Schema.parse({ ...qa(), decision: "approve" }));
  assert.throws(() => QaDecisionV1Schema.parse({ ...qa(), proofSha256: "not-a-hash" }));
});

test("manifest, partner release and rights decision are strict", () => {
  const manifest = {
    schemaVersion: "print-manifest.v1", manifestId: "manifest-synthetic-01", productionJobId: "job-synthetic-01", storefrontId: "vynvori", outputVariant: "print_master",
    compositionVersionId: "version-synthetic-01", sceneSha256: SYNTHETIC_HASH_A, printProfileId: "synthetic-profile", printProfileVersion: "1", profileDefinitionSha256: SYNTHETIC_HASH_B,
    preflightReportSha256: SYNTHETIC_HASH_C, renderIdempotencyKey: SYNTHETIC_HASH_A, engineVersion: "synthetic-engine-1",
    lineage: { originalSha256s: [SYNTHETIC_HASH_A], derivativeSha256s: [] },
    artifact: { sha256: SYNTHETIC_HASH_B, format: "png", pxWidth: 10, pxHeight: 12, widthMm: 100, heightMm: 120, hasAlpha: true, colourProfile: "srgb", coveragePpm: 500000 },
    rasterLayers: [{ layerId: "layer-1", sourceAssetSha256: SYNTHETIC_HASH_A, printedWidthMm: 50, printedHeightMm: 50, effectivePpi: 150 }], createdAt: "2026-12-10T00:00:00.000Z",
  };
  assert.doesNotThrow(() => PrintManifestV1Schema.parse(manifest));
  assert.throws(() => PrintManifestV1Schema.parse({ ...manifest, artifact: { ...manifest.artifact, format: "tiff" } }));
  assert.throws(() => PrintManifestV1Schema.parse({ ...manifest, artifact: { ...manifest.artifact, coveragePpm: 1_000_001 } }));
  assert.throws(() => PrintManifestV1Schema.parse({ ...manifest, storefrontId: "Not A Brand" }));
  const release = { schemaVersion: "partner-release.v1", releaseId: "rel-synthetic-01", productionJobId: "job-synthetic-01", storefrontId: "vynvori", qaDecisionId: "qadec-synthetic-01", printMasterSha256: SYNTHETIC_HASH_B, proofSha256: SYNTHETIC_HASH_A, partnerRef: "synthetic-partner", idempotencyKey: "job-synthetic-01:release:1", releasedAt: "2026-12-10T00:10:00.000Z" };
  assert.doesNotThrow(() => PartnerReleaseV1Schema.parse(release));
  assert.throws(() => PartnerReleaseV1Schema.parse({ ...release, shippingAddress: "x" }), "no customer data goes to the partner record");
  const rights = { schemaVersion: "rights-decision.v1", subject: { kind: "asset", assetId: "asset-synthetic-01", sha256: SYNTHETIC_HASH_A }, storefrontId: "vynvori", use: "print", decision: "unknown", policyVersion: "synthetic-rights-1", decidedAt: "2026-12-10T00:00:00.000Z" };
  assert.doesNotThrow(() => RightsDecisionV1Schema.parse(rights));
  assert.throws(() => RightsDecisionV1Schema.parse({ ...rights, use: "export" }), "print use only");
});

test("public production contracts parse, carry the twelve doc 11 labels and leak no internal field", () => {
  assert.equal(PRODUCTION_STATUS_LABELS.length, 12);
  assert.equal(PRODUCTION_STATUS_LABELS[0], "Checking artwork");
  assert.equal(PRODUCTION_STATUS_LABELS[11], "Support review");
  assert.deepEqual([...PRODUCTION_ERROR_CODES], [...PRODUCTION_ERROR_CODES].sort());
  const view = ProductionOrderStatusV1Schema.parse({
    schemaVersion: "production-order-status.v1", medusaOrderId: "order_SYNTHETIC01", storefrontId: "vynvori",
    lines: [{ medusaLineItemId: "ordli_SYNTHETIC01", label: "Awaiting customer proof approval", proofApprovalPending: true, updatedAt: "2026-12-10T00:00:00.000Z" }],
  });
  assert.deepEqual(findLeakedInternalFields(view), []);
  assert.throws(() => ProductionOrderStatusV1Schema.parse({ ...view, lines: [{ ...view.lines[0], label: "Printed" }] }), "labels are a closed set");
  assert.throws(() => ProductionOrderStatusV1Schema.parse({ ...view, lines: [{ ...view.lines[0], eta: "2026-12-20" }] }), "no ETA field exists");
  const error = ProductionErrorV1Schema.parse({ schemaVersion: "production-error.v1", code: "NOT_FOUND", correlationId: "corr_SYNTHETIC01" });
  assert.deepEqual(findLeakedInternalFields(error), []);
  const approval = CustomerProofApprovalRequestV1Schema.parse({ schemaVersion: "customer-proof-approval.v1", medusaLineItemId: "ordli_SYNTHETIC01", shownProofSha256: SYNTHETIC_HASH_A, decision: "approve" });
  assert.deepEqual(findLeakedInternalFields(approval), []);
  assert.throws(() => CustomerProofApprovalRequestV1Schema.parse({ ...approval, qaDecisionId: "x" }), "a customer approval is not a QA decision");
});

test("the public barrel exports the public production modules and none of the internal one; the internal subpath exports it", () => {
  for (const name of ["PrintProfileV2Schema", "PrintProfileApprovalV1Schema", "ProductionStatusLabelSchema", "ProductionOrderStatusV1Schema", "ProductionErrorCodeSchema"]) {
    assert.ok(name in barrel, name + " is public");
  }
  for (const name of ["QaDecisionV1Schema", "PrintManifestV1Schema", "PartnerReleaseV1Schema", "RenderRequestV1Schema", "ProductionEventV1Schema", "PreflightReportV2Schema"]) {
    assert.ok(!(name in barrel), name + " must stay out of the public barrel");
    assert.ok(name in internalBarrel, name + " is on the internal subpath");
  }
});

test("source has no default value, no numeric business value and a payment port that is only a view of M4's port (M5 constraint 3)", () => {
  for (const file of ["print-profile-v2.ts", "production-internal.ts", "production-public.ts"]) {
    const source = readSrc(file).replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    assert.doesNotMatch(source, /\.default\(|\.catch\(|\.prefault\(/, file + " has no schema default");
    assert.doesNotMatch(source, /(?<![\w.])\d{2,}\s*(?:mm|ppi|px|dpi)\b/i, file + " names no dimension");
  }
  const internal = readSrc("production-internal.ts");
  assert.match(internal, /import type \{ MedusaCommercePort \} from "\.\/commerce-internal"/, "the payment port is a view of M4's port");
  assert.match(internal, /export type PaymentVerificationPort = Pick<MedusaCommercePort, "fetchPaymentState">;/);
  assert.match(internal, /export type \{ StaffDirectoryPort \} from "\.\/support-internal"/, "M5 builds no second staff directory");
});

// M5 S10 (coordinator grant 2026-12-20): exactly one apps/ file may import a production database module, the gated customer composition root, the same shape as the
// support allowance. Any other importer still fails this test.
const PRODUCTION_COMPOSITION_ROOTS = ["apps/web/src/server/production-runtime.ts"];
test("nothing under apps/ imports the production journal except the gated production composition root", () => {
  const walk = (dir: URL): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    if (entry.name === "node_modules" || entry.name === ".next") return [];
    const child = new URL(entry.name + (entry.isDirectory() ? "/" : ""), dir);
    return entry.isDirectory() ? walk(child) : /\.(ts|tsx|mjs)$/.test(entry.name) ? [child.pathname] : [];
  });
  const root = new URL("../../../", import.meta.url).pathname;
  const offenders = walk(new URL("../../../apps/", import.meta.url)).filter(file => /@vynvori\/db\/production|packages\/db\/src\/production-(?!migrations)/.test(readFileSync(file, "utf8")))
    .map(file => file.slice(root.length)).filter(file => !PRODUCTION_COMPOSITION_ROOTS.includes(file));
  assert.deepEqual(offenders, []);
});
