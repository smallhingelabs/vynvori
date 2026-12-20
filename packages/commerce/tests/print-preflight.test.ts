import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PREFLIGHT_CHECK_CODES, type CompositionSceneV1, type LicensedFontV1, type PreflightCheckCode } from "@vynvori/contracts";
import { PreflightReportV2Schema } from "@vynvori/contracts/production-internal";
import {
  PreflightInputError, preflightSceneSha256, printProfileDefinitionSha256, runPrintPreflight,
  type PreflightAssetFacts, type PreflightInput,
} from "../src/print-preflight";

// M5 S3 (ADR-0031 D5). Every number, id and hash below is SYNTHETIC test data. None is a supplier value and none is exported from src/.
const SYNTHETIC_VERSION_ID = "11111111-1111-4111-8111-111111111111";
const SYNTHETIC_ASSET_HASH = "a".repeat(64);
const SYNTHETIC_FONT_HASH = "f".repeat(64);
const SYNTHETIC_MIN_PPI = 111;
const SYNTHETIC_ZONE = { widthMm: 100, heightMm: 120, safeMarginMm: 5 };
const SYNTHETIC_FORMATS = new Set(["png", "jpeg", "webp"]);

const checks = (over: Partial<Record<PreflightCheckCode, "hard" | "advisory">> = {}) =>
  Object.fromEntries(PREFLIGHT_CHECK_CODES.map(code => [code, over[code] ?? "hard"])) as Record<PreflightCheckCode, "hard" | "advisory">;
const profile = (over: Record<string, unknown> = {}) => ({
  schemaVersion: "print-profile.v2", profileId: "synthetic-profile", version: "1", status: "draft_unapproved", supplierRef: "synthetic-supplier",
  label: "Synthetic profile", productFamily: "synthetic-tee",
  zones: [{ zoneId: "zone-a", widthMm: SYNTHETIC_ZONE.widthMm, heightMm: SYNTHETIC_ZONE.heightMm, safeMarginMm: SYNTHETIC_ZONE.safeMarginMm, bleedMm: 2, platenWidthMm: null, platenHeightMm: null }],
  minEffectivePpi: SYNTHETIC_MIN_PPI, minEffectivePpiBasis: "synthetic basis", acceptedFormats: ["png"], colour: { kind: "srgb" },
  transparentBackground: "required", whiteUnderbase: "not_applicable", checks: checks(), smallStrokeMinMm: 1,
  approvalRef: null, approvalSha256: null, ...over,
});

const imageLayer = (over: Record<string, unknown> = {}) => ({
  kind: "image" as const, layerId: "layer-1", sourceAssetId: "asset-1", sourceAssetSha256: SYNTHETIC_ASSET_HASH,
  xMm: 20, yMm: 20, widthMm: 50, heightMm: 50, rotationDeg: 0, zIndex: 0, visible: true, ...over,
});
const textLayer = (over: Record<string, unknown> = {}) => ({
  kind: "text" as const, layerId: "text-1", text: "synthetic", fontAssetId: "font-1", fontFileSha256: SYNTHETIC_FONT_HASH, fontLicenseVersion: "lic-1",
  fontSizePt: 12, color: "#000000", xMm: 20, yMm: 80, widthMm: 40, heightMm: 10, rotationDeg: 0, zIndex: 1, visible: true, ...over,
});
const scene = (layers: unknown[], over: Record<string, unknown> = {}) => ({
  schemaVersion: "composition-scene.v1", productFamily: "synthetic-tee", printProfileId: "synthetic-profile", printProfileVersion: "1",
  pages: [{ zoneId: "zone-a", layers }], ...over,
}) as unknown as CompositionSceneV1;

const facts = (over: Partial<PreflightAssetFacts> = {}): PreflightAssetFacts => ({
  sha256: SYNTHETIC_ASSET_HASH, format: "png", widthPx: 1200, heightPx: 1200, scanStatus: "clean", pixelsComplete: true, animated: false,
  alpha: "present", analysis: { gradientRisk: false, minStrokePx: null }, ...over,
});
const font: LicensedFontV1 = { fontAssetId: "font-1", family: "Synthetic", fileSha256: SYNTHETIC_FONT_HASH, licenseVersion: "lic-1" };

const input = (over: Partial<PreflightInput> = {}): PreflightInput => ({
  compositionVersionId: SYNTHETIC_VERSION_ID, scene: scene([imageLayer(), textLayer()]), profile: profile(),
  assets: new Map([["asset-1", facts()]]), fonts: new Map([["font-1", font]]), supportedSourceFormats: SYNTHETIC_FORMATS, ...over,
});
const codes = (report: ReturnType<typeof runPrintPreflight>) => report.issues.map(issue => `${issue.code}:${issue.detail ?? ""}`);
const runtimeProfile = () => profile() as unknown as Parameters<typeof printProfileDefinitionSha256>[0];

test("a clean synthetic scene passes with no issues, a stable hash and a schema-valid report", () => {
  const report = runPrintPreflight(input());
  assert.equal(report.result, "passed");
  assert.deepEqual(report.issues, []);
  assert.equal(report.profileDefinitionSha256, printProfileDefinitionSha256(runtimeProfile()));
  assert.equal(report.sceneSha256, preflightSceneSha256(input().scene));
  assert.equal(PreflightReportV2Schema.safeParse(report).success, true);
});

test("bounds: a layer past the zone edge is LAYER_OUT_OF_BOUNDS and an unknown zone fails the same way", () => {
  assert.deepEqual(codes(runPrintPreflight(input({ scene: scene([imageLayer({ xMm: 80 })]) }))), ["LAYER_OUT_OF_BOUNDS:"]);
  const unknown = scene([]); (unknown as { pages: unknown[] }).pages = [{ zoneId: "zone-x", layers: [imageLayer()] }];
  assert.deepEqual(codes(runPrintPreflight(input({ scene: unknown }))), ["LAYER_OUT_OF_BOUNDS:zone_unknown"]);
});
test("forbidden overlap: a layer inside the zone but inside the safe margin band", () => {
  const report = runPrintPreflight(input({ scene: scene([imageLayer({ xMm: 2, widthMm: 20, heightMm: 20 })]) }));
  assert.deepEqual(codes(report), ["LAYER_FORBIDDEN_OVERLAP:safe_margin"]);
  assert.equal(report.result, "blocked");
});
test("oversize: a layer larger than the zone, including by rotation, is OVERSIZE only (no second bounds issue)", () => {
  assert.deepEqual(codes(runPrintPreflight(input({ scene: scene([imageLayer({ xMm: 0, yMm: 0, widthMm: 150 })]) }))), ["OVERSIZE:"]);
  const rotated = runPrintPreflight(input({ scene: scene([imageLayer({ xMm: 10, yMm: 10, widthMm: 80, heightMm: 80, rotationDeg: 45 })]) }));
  assert.deepEqual(codes(rotated), ["OVERSIZE:"]);
});
test("effective PPI: exactly the profile floor passes and one pixel less fails (the floor comes from the profile)", () => {
  const layer = imageLayer({ xMm: 20, yMm: 20, widthMm: 25.4, heightMm: 25.4 });
  const at = runPrintPreflight(input({ scene: scene([layer]), assets: new Map([["asset-1", facts({ widthPx: SYNTHETIC_MIN_PPI, heightPx: SYNTHETIC_MIN_PPI })]]) }));
  assert.deepEqual(codes(at), []);
  const below = runPrintPreflight(input({ scene: scene([layer]), assets: new Map([["asset-1", facts({ widthPx: SYNTHETIC_MIN_PPI - 1, heightPx: SYNTHETIC_MIN_PPI })]]) }));
  assert.deepEqual(codes(below), ["LOW_EFFECTIVE_PPI:"]);
  const raised = runPrintPreflight(input({ profile: profile({ minEffectivePpi: 10000 }) }));
  assert.deepEqual(codes(raised), ["LOW_EFFECTIVE_PPI:"], "a different profile floor changes the verdict with no code change");
});
test("alpha: required transparency with no alpha, or a baked checkerboard, is ALPHA_MISSING; an allowed background is not checked", () => {
  const none = runPrintPreflight(input({ assets: new Map([["asset-1", facts({ alpha: "none" })]]) }));
  assert.deepEqual(codes(none), ["ALPHA_MISSING:"]);
  const baked = runPrintPreflight(input({ assets: new Map([["asset-1", facts({ alpha: "checkerboard_baked" })]]) }));
  assert.deepEqual(codes(baked), ["ALPHA_MISSING:checkerboard_baked"]);
  const allowed = runPrintPreflight(input({ profile: profile({ transparentBackground: "allowed" }), assets: new Map([["asset-1", facts({ alpha: "none" })]]) }));
  assert.deepEqual(codes(allowed), []);
});
test("fonts: an unregistered font, a different file hash and a different licence version are each FONT_UNLICENSED", () => {
  const withText = (fonts: Map<string, LicensedFontV1>) => codes(runPrintPreflight(input({ fonts })));
  assert.deepEqual(withText(new Map()), ["FONT_UNLICENSED:"]);
  assert.deepEqual(withText(new Map([["font-1", { ...font, fileSha256: "e".repeat(64) }]])), ["FONT_UNLICENSED:"]);
  assert.deepEqual(withText(new Map([["font-1", { ...font, licenseVersion: "lic-2" }]])), ["FONT_UNLICENSED:"]);
});
test("source formats: an unsupported container and any animated input are FORMAT_UNSUPPORTED", () => {
  assert.deepEqual(codes(runPrintPreflight(input({ assets: new Map([["asset-1", facts({ format: "gif" })]]) }))), ["FORMAT_UNSUPPORTED:"]);
  assert.deepEqual(codes(runPrintPreflight(input({ assets: new Map([["asset-1", facts({ animated: true })]]) }))), ["FORMAT_UNSUPPORTED:animated"]);
});
test("source hash: an unresolved asset, a different hash and a scan state other than clean are ASSET_HASH_MISSING with a reason", () => {
  assert.deepEqual(codes(runPrintPreflight(input({ assets: new Map() }))), ["ASSET_HASH_MISSING:asset_unresolved"]);
  assert.deepEqual(codes(runPrintPreflight(input({ assets: new Map([["asset-1", facts({ sha256: "b".repeat(64) })]]) }))), ["ASSET_HASH_MISSING:hash_mismatch"]);
  for (const scanStatus of ["pending", "quarantined", "unknown"] as const) {
    assert.deepEqual(codes(runPrintPreflight(input({ assets: new Map([["asset-1", facts({ scanStatus })]]) }))), [`ASSET_HASH_MISSING:scan_${scanStatus}`]);
  }
});
test("missing pixels: an incomplete decode or a non-positive dimension is MISSING_PIXELS and skips the pixel checks", () => {
  assert.deepEqual(codes(runPrintPreflight(input({ assets: new Map([["asset-1", facts({ pixelsComplete: false })]]) }))), ["MISSING_PIXELS:"]);
  assert.deepEqual(codes(runPrintPreflight(input({ assets: new Map([["asset-1", facts({ widthPx: 0 })]]) }))), ["MISSING_PIXELS:"]);
});
test("gradient and small stroke come from decoder analysis; a missing analysis fails closed as not_measured", () => {
  const gradient = runPrintPreflight(input({ assets: new Map([["asset-1", facts({ analysis: { gradientRisk: true, minStrokePx: null } })]]) }));
  assert.deepEqual(codes(gradient), ["GRADIENT_RISK:"]);
  // 50 mm over 1200 px; a 10 px stroke is a fraction of a millimetre, below the profile floor.
  const thin = runPrintPreflight(input({ assets: new Map([["asset-1", facts({ analysis: { gradientRisk: false, minStrokePx: 10 } })]]) }));
  assert.deepEqual(codes(thin), ["SMALL_STROKE:"]);
  const thick = runPrintPreflight(input({ assets: new Map([["asset-1", facts({ analysis: { gradientRisk: false, minStrokePx: 100 } })]]) }));
  assert.deepEqual(codes(thick), []);
  const unmeasured = runPrintPreflight(input({ assets: new Map([["asset-1", facts({ analysis: null })]]) }));
  assert.deepEqual(codes(unmeasured), ["GRADIENT_RISK:not_measured", "SMALL_STROKE:not_measured"]);
  assert.equal(unmeasured.result, "blocked");
});
test("underbase note: one per printed zone when the profile needs it, none for an empty zone or not_applicable", () => {
  const needs = runPrintPreflight(input({ profile: profile({ whiteUnderbase: "supplier_generates", checks: checks({ UNDERBASE_NOTE: "advisory" }) }) }));
  assert.deepEqual(codes(needs), ["UNDERBASE_NOTE:underbase_supplier_generates"]);
  assert.equal(needs.result, "passed", "an advisory note alone never blocks");
  assert.equal(needs.issues[0]?.layerId, null);
  assert.deepEqual(codes(runPrintPreflight(input({ scene: scene([]), profile: profile({ whiteUnderbase: "artwork_includes" }) }))), []);
  assert.deepEqual(codes(runPrintPreflight(input())), []);
});

test("severity is the profile's: the same finding is advisory or hard with no code change", () => {
  const layers = scene([imageLayer({ xMm: 80 })]);
  const hard = runPrintPreflight(input({ scene: layers }));
  assert.equal(hard.result, "blocked"); assert.equal(hard.issues[0]?.severity, "hard");
  const soft = runPrintPreflight(input({ scene: layers, profile: profile({ checks: checks({ LAYER_OUT_OF_BOUNDS: "advisory" }) }) }));
  assert.equal(soft.result, "passed"); assert.equal(soft.issues[0]?.severity, "advisory");
});

test("an incomplete profile gives profile_incomplete with no issue list and no definition hash, even for a bad scene", () => {
  const brokenScene = scene([imageLayer({ xMm: 500 })]);
  const bad: unknown[] = [
    null, "not a profile", {}, profile({ schemaVersion: "print-profile.v1" }), profile({ minEffectivePpi: undefined }), profile({ smallStrokeMinMm: undefined }),
    profile({ zones: [] }), profile({ extraKey: 1 }), profile({ acceptedFormats: ["jpeg"] }), profile({ colour: { kind: "cmyk" } }),
    profile({ checks: Object.fromEntries(Object.entries(checks()).filter(([code]) => code !== "GRADIENT_RISK")) }),
    profile({ checks: { ...checks(), GRADIENT_RISK: "maybe" } }), profile({ status: "supplier_approved" }),
  ];
  for (const candidate of bad) {
    const report = runPrintPreflight(input({ scene: brokenScene, profile: candidate }));
    assert.equal(report.result, "profile_incomplete", JSON.stringify(candidate)?.slice(0, 80));
    assert.deepEqual(report.issues, []);
    assert.equal(report.profileDefinitionSha256, null);
    assert.equal(report.profileId, "synthetic-profile");
  }
});
test("a profile that is not the one the scene was frozen against is an input error, not a report", () => {
  for (const other of [profile({ version: "2" }), profile({ profileId: "other" }), profile({ productFamily: "other" })]) {
    assert.throws(() => runPrintPreflight(input({ profile: other })), (error: unknown) => error instanceof PreflightInputError && error.code === "PROFILE_MISMATCH");
  }
});
test("a draft and a supplier-approved profile both produce a report: the report never states eligibility", () => {
  const approved = profile({ status: "supplier_approved", approvalRef: "synthetic-approval", approvalSha256: "d".repeat(64) });
  const draft = runPrintPreflight(input()), signed = runPrintPreflight(input({ profile: approved }));
  assert.equal(draft.result, "passed"); assert.equal(signed.result, "passed");
  assert.notEqual(draft.profileDefinitionSha256, signed.profileDefinitionSha256, "the report binds to the exact definition text");
  assert.equal("eligible" in draft || "printReleaseEligible" in draft, false);
});
test("invisible layers are not checked", () => {
  assert.deepEqual(codes(runPrintPreflight(input({ scene: scene([imageLayer({ xMm: 900, visible: false })]) }))), []);
});

test("determinism: the same input gives the same report hash; ordering of pages, layers, map entries and object keys does not change it", () => {
  const worst = [imageLayer({ layerId: "b-img", sourceAssetId: "asset-2", xMm: 80 }), imageLayer({ layerId: "a-img", xMm: 2, widthMm: 20, heightMm: 20 }), textLayer({ fontAssetId: "missing" })];
  const assetsA = new Map([["asset-1", facts({ alpha: "none" })], ["asset-2", facts({ pixelsComplete: false })]]);
  const assetsB = new Map([["asset-2", facts({ pixelsComplete: false })], ["asset-1", facts({ alpha: "none" })]]);
  const first = runPrintPreflight(input({ scene: scene(worst), assets: assetsA, profile: profile({ whiteUnderbase: "supplier_generates" }) }));
  const again = runPrintPreflight(input({ scene: scene(worst), assets: assetsA, profile: profile({ whiteUnderbase: "supplier_generates" }) }));
  const shuffledProfile = Object.fromEntries(Object.entries(profile({ whiteUnderbase: "supplier_generates" })).reverse());
  const shuffled = runPrintPreflight(input({ scene: scene([...worst].reverse()), assets: assetsB, profile: shuffledProfile }));
  assert.equal(again.reportSha256, first.reportSha256);
  assert.equal(shuffled.reportSha256, first.reportSha256);
  assert.deepEqual(shuffled, first);
  assert.ok(first.issues.length >= 5, "the scenario exercises several check classes");
  const different = runPrintPreflight(input({ scene: scene(worst), assets: assetsA, profile: profile({ whiteUnderbase: "artwork_includes" }) }));
  assert.notEqual(different.reportSha256, first.reportSha256);
});
test("issue order is by code, then zone, then layer, and the contract schema agrees", () => {
  const layers = [imageLayer({ layerId: "z-layer", xMm: 80 }), imageLayer({ layerId: "a-layer", sourceAssetId: "asset-2", xMm: 80 }), imageLayer({ layerId: "m-layer", xMm: 2, widthMm: 20, heightMm: 20, sourceAssetId: "asset-3" })];
  const assets = new Map([["asset-1", facts()], ["asset-2", facts()], ["asset-3", facts()]]);
  const report = runPrintPreflight(input({ scene: scene(layers), assets }));
  const keys = report.issues.map(issue => [issue.code, issue.zoneId ?? "", issue.layerId ?? ""].join("\u0000"));
  assert.deepEqual(keys, [...keys].sort());
  assert.deepEqual(report.issues.map(issue => `${issue.code}/${issue.layerId}`), ["LAYER_FORBIDDEN_OVERLAP/m-layer", "LAYER_OUT_OF_BOUNDS/a-layer", "LAYER_OUT_OF_BOUNDS/z-layer"]);
  assert.equal(PreflightReportV2Schema.safeParse(report).success, true);
});
test("one issue per (code, zone, layer): two layers on one unresolved asset give one issue each", () => {
  const report = runPrintPreflight(input({ scene: scene([imageLayer({ layerId: "l1" }), imageLayer({ layerId: "l2" })]), assets: new Map() }));
  assert.deepEqual(report.issues.map(issue => issue.layerId), ["l1", "l2"]);
});

test("the definition hash matches the database's printProfileV2Sha256 for the same profile (golden, also asserted in packages/db)", () => {
  const parityProfile = {
    schemaVersion: "print-profile.v2", profileId: "synthetic-profile", version: "1", status: "draft_unapproved", supplierRef: "synthetic-supplier",
    label: "Synthetic profile", productFamily: "synthetic-tee",
    zones: [{ zoneId: "zone-a", widthMm: 100, heightMm: 120, safeMarginMm: 5, bleedMm: 2, platenWidthMm: null, platenHeightMm: null }],
    minEffectivePpi: 111, minEffectivePpiBasis: "synthetic basis", acceptedFormats: ["png"], colour: { kind: "srgb" },
    transparentBackground: "required", whiteUnderbase: "supplier_generates",
    checks: Object.fromEntries(PREFLIGHT_CHECK_CODES.map(code => [code, code === "LOW_EFFECTIVE_PPI" ? "hard" : "advisory"])), smallStrokeMinMm: 1,
    approvalRef: null, approvalSha256: null,
  };
  assert.equal(printProfileDefinitionSha256(parityProfile as never), PARITY_GOLDEN);
});
const PARITY_GOLDEN = "c915b08850cf063df8bfdff97a2aae637e4ab4ac8a4b8cca2c728eabf65ef4f4";

test("static: src/print-preflight.ts has no numeric threshold, no I/O, no clock and no randomness", () => {
  const source = readFileSync(join(import.meta.dirname, "../src/print-preflight.ts"), "utf8");
  const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1").replace(/`(?:\\.|[^`\\])*`/g, "``").replace(/"(?:\\.|[^"\\])*"/g, '""');
  const numbers = [...code.matchAll(/(?<![\w.$])\d+(?:\.\d+)?(?![\w.])/g)].map(match => match[0]);
  assert.deepEqual([...new Set(numbers)].sort(), ["0", "1"], "only the identity constants 0 and 1 may appear (array indexes and sort results)");
  assert.doesNotMatch(code, /\b(Date|Math\.random|setTimeout|fetch|process\.|require\(|readFile|writeFile|XMLHttpRequest|crypto\.random)/);
  assert.doesNotMatch(source, /from\s+"(node:fs|node:net|node:http|node:https|node:child_process|node:dns)"/);
});
