/**
 * M5 S3 (ADR-0031 D5): the deterministic print preflight. A PURE function: no I/O, no clock, no randomness, no network. It maps a frozen
 * composition scene, the facts about every resolved source asset and font, and a supplier print profile v2 to a `PreflightReportV2`
 * whose `reportSha256` is the SHA-256 of the canonical JSON of every other field.
 *
 * Mechanics, not numbers. Every dimension, floor and severity comes from the profile; this file contains no numeric threshold (a static
 * test enforces it). Which of the twelve check classes is `hard` and which `advisory` is a profile field. A profile that fails the strict
 * `PrintProfileV2Schema` (or misses a check severity) yields `profile_incomplete` and no issue list: the job goes to `preflight_blocked`.
 *
 * What this function does NOT decide: whether the profile version is release-eligible. That is the live database authority
 * `vynvori_production.print_profile_release_eligible` (S2), asked by the quote gate and the release guard. A draft profile still produces
 * a report here, so a draft can be exercised end to end, but a report never makes anything printable.
 *
 * Pixel facts (alpha, gradient risk, thinnest stroke, completeness of the decode) are measured by the decoder and renderer, never here.
 * A measured check whose fact is absent fails closed at the profile's severity with detail `not_measured`.
 */
import { createHash } from "node:crypto";
import {
  MM_QUANTUM, PrintProfileV2Schema, canonicalSceneJson, effectivePpi, PREFLIGHT_CHECK_CODES, rotatedBounds,
  type CompositionSceneV1, type LicensedFontV1, type PreflightCheckCode, type PreflightSeverity, type PrintProfileV2,
} from "@vynvori/contracts";
import { PreflightReportV2Schema, type PreflightIssueV2, type PreflightReportV2 } from "@vynvori/contracts/production-internal";

/** Facts about one resolved source asset, produced by intake and the decoder (S7, S4). The engine trusts none of them blindly: it compares the hash. */
export type PreflightAssetFacts = Readonly<{
  sha256: string;
  /** Lower-case container format the decoder detected, for example `png`. Checked against `supportedSourceFormats`. */
  format: string;
  widthPx: number;
  heightPx: number;
  scanStatus: "pending" | "clean" | "quarantined" | "unknown";
  /** False when the decode was truncated or the declared pixel count was not delivered. */
  pixelsComplete: boolean;
  /** True for more than one frame. Animated input is never a print source. */
  animated: boolean;
  /** `checkerboard_baked` is a transparency illusion painted into opaque pixels: it counts as no alpha. */
  alpha: "none" | "present" | "checkerboard_baked";
  /** `null` means the decoder has not measured it, which fails closed for the checks that need it. */
  analysis: Readonly<{ gradientRisk: boolean; minStrokePx: number | null }> | null;
}>;

export type PreflightInput = Readonly<{
  compositionVersionId: string;
  scene: CompositionSceneV1;
  /** Untrusted: parsed here. Anything that is not a complete `PrintProfileV2` gives `profile_incomplete`. */
  profile: unknown;
  /** Resolved asset facts by `sourceAssetId`. An id with no entry is an unresolved asset. */
  assets: ReadonlyMap<string, PreflightAssetFacts>;
  fonts: ReadonlyMap<string, LicensedFontV1>;
  /** Source formats the intake accepts (typed config owned by the caller). */
  supportedSourceFormats: ReadonlySet<string>;
}>;

export class PreflightInputError extends Error {
  constructor(readonly code: "PROFILE_MISMATCH" | "REPORT_INVALID", detail: string) { super(`${code}: ${detail}`); this.name = "PreflightInputError"; }
}

/** Same encoding as `canonicalJson` in packages/db: sorted keys at every depth, plain values only, no -0 or non-finite number. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value) || Object.is(value, -0)) throw new PreflightInputError("REPORT_INVALID", "number is not canonical");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  if (typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) throw new PreflightInputError("REPORT_INVALID", "value is not a plain object");
  const record = value as Record<string, unknown>;
  return "{" + Object.keys(record).sort().map(key => JSON.stringify(key) + ":" + canonicalJson(record[key])).join(",") + "}";
}
const sha256Hex = (text: string) => createHash("sha256").update(text).digest("hex");

/** SHA-256 of the canonical JSON of a complete profile: the same definition hash the database stores (`printProfileV2Sha256`). */
export const printProfileDefinitionSha256 = (profile: PrintProfileV2) => sha256Hex(canonicalJson(profile));
export const preflightSceneSha256 = (scene: CompositionSceneV1) => sha256Hex(canonicalSceneJson(scene));

const issueKey = (issue: PreflightIssueV2) => [issue.code, issue.zoneId ?? "", issue.layerId ?? ""].join("\u0000");

function completeProfile(raw: unknown): PrintProfileV2 | null {
  const parsed = PrintProfileV2Schema.safeParse(raw);
  if (!parsed.success) return null;
  // The schema types `checks` as a record over the closed enum; refuse a profile that leaves any class without a severity, whatever the parser version does.
  for (const code of PREFLIGHT_CHECK_CODES) if (parsed.data.checks[code] === undefined) return null;
  return parsed.data;
}

function seal(report: Omit<PreflightReportV2, "reportSha256">): PreflightReportV2 {
  const full = { ...report, reportSha256: sha256Hex(canonicalJson(report)) };
  const checked = PreflightReportV2Schema.safeParse(full);
  if (!checked.success) throw new PreflightInputError("REPORT_INVALID", checked.error.issues[0]?.message ?? "report failed its schema");
  return checked.data;
}

export function runPrintPreflight(input: PreflightInput): PreflightReportV2 {
  const { scene } = input;
  const base = {
    schemaVersion: "preflight-report.v2" as const, compositionVersionId: input.compositionVersionId as PreflightReportV2["compositionVersionId"],
    sceneSha256: preflightSceneSha256(scene), profileId: scene.printProfileId, profileVersion: scene.printProfileVersion,
  };
  const profile = completeProfile(input.profile);
  if (profile === null) return seal({ ...base, profileDefinitionSha256: null, result: "profile_incomplete", issues: [] });
  if (profile.profileId !== scene.printProfileId || profile.version !== scene.printProfileVersion || profile.productFamily !== scene.productFamily) {
    throw new PreflightInputError("PROFILE_MISMATCH", "the profile is not the one the scene was frozen against");
  }

  const found = new Map<string, PreflightIssueV2>();
  const add = (code: PreflightCheckCode, zoneId: string | null, layerId: string | null, detail: string | null) => {
    const issue: PreflightIssueV2 = { code, severity: profile.checks[code] as PreflightSeverity, zoneId, layerId, detail };
    if (!found.has(issueKey(issue))) found.set(issueKey(issue), issue); // one issue per (code, zone, layer): the first cause wins, in a fixed visiting order
  };
  const zones = new Map(profile.zones.map(zone => [zone.zoneId, zone]));
  const eps = 1 / MM_QUANTUM;
  const zonesWithPrint = new Set<string>();

  for (const page of [...scene.pages].sort((a, b) => (a.zoneId < b.zoneId ? -1 : a.zoneId > b.zoneId ? 1 : 0))) {
    const zone = zones.get(page.zoneId);
    for (const layer of page.layers) {
      if (!layer.visible) continue;
      zonesWithPrint.add(page.zoneId);
      if (zone === undefined) { add("LAYER_OUT_OF_BOUNDS", page.zoneId, layer.layerId, "zone_unknown"); continue; }
      const bounds = rotatedBounds(layer);
      const tooWide = bounds.maxX - bounds.minX > zone.widthMm + eps, tooTall = bounds.maxY - bounds.minY > zone.heightMm + eps;
      if (tooWide || tooTall) add("OVERSIZE", page.zoneId, layer.layerId, null);
      else if (bounds.minX < -eps || bounds.minY < -eps || bounds.maxX > zone.widthMm + eps || bounds.maxY > zone.heightMm + eps) add("LAYER_OUT_OF_BOUNDS", page.zoneId, layer.layerId, null);
      else if (bounds.minX < zone.safeMarginMm - eps || bounds.minY < zone.safeMarginMm - eps ||
               bounds.maxX > zone.widthMm - zone.safeMarginMm + eps || bounds.maxY > zone.heightMm - zone.safeMarginMm + eps) add("LAYER_FORBIDDEN_OVERLAP", page.zoneId, layer.layerId, "safe_margin");

      if (layer.kind === "text") {
        const font = input.fonts.get(layer.fontAssetId);
        if (font === undefined || font.fileSha256 !== layer.fontFileSha256 || font.licenseVersion !== layer.fontLicenseVersion) add("FONT_UNLICENSED", page.zoneId, layer.layerId, null);
        continue;
      }

      const facts = input.assets.get(layer.sourceAssetId);
      if (facts === undefined) { add("ASSET_HASH_MISSING", page.zoneId, layer.layerId, "asset_unresolved"); continue; }
      if (facts.sha256 !== layer.sourceAssetSha256) { add("ASSET_HASH_MISSING", page.zoneId, layer.layerId, "hash_mismatch"); continue; }
      if (facts.scanStatus !== "clean") { add("ASSET_HASH_MISSING", page.zoneId, layer.layerId, `scan_${facts.scanStatus}`); continue; }

      if (!input.supportedSourceFormats.has(facts.format)) add("FORMAT_UNSUPPORTED", page.zoneId, layer.layerId, null);
      else if (facts.animated) add("FORMAT_UNSUPPORTED", page.zoneId, layer.layerId, "animated");
      const dimensionsKnown = Number.isInteger(facts.widthPx) && Number.isInteger(facts.heightPx) && facts.widthPx > 0 && facts.heightPx > 0;
      if (!facts.pixelsComplete || !dimensionsKnown) { add("MISSING_PIXELS", page.zoneId, layer.layerId, null); continue; }
      if (effectivePpi(facts, layer) < profile.minEffectivePpi) add("LOW_EFFECTIVE_PPI", page.zoneId, layer.layerId, null);
      if (profile.transparentBackground === "required" && facts.alpha !== "present") add("ALPHA_MISSING", page.zoneId, layer.layerId, facts.alpha === "checkerboard_baked" ? "checkerboard_baked" : null);
      if (facts.analysis === null) {
        add("GRADIENT_RISK", page.zoneId, layer.layerId, "not_measured");
        add("SMALL_STROKE", page.zoneId, layer.layerId, "not_measured");
      } else {
        if (facts.analysis.gradientRisk) add("GRADIENT_RISK", page.zoneId, layer.layerId, null);
        if (facts.analysis.minStrokePx !== null && facts.analysis.minStrokePx * Math.min(layer.widthMm / facts.widthPx, layer.heightMm / facts.heightPx) < profile.smallStrokeMinMm) {
          add("SMALL_STROKE", page.zoneId, layer.layerId, null);
        }
      }
    }
  }
  if (profile.whiteUnderbase !== "not_applicable") for (const zoneId of [...zonesWithPrint].sort()) add("UNDERBASE_NOTE", zoneId, null, `underbase_${profile.whiteUnderbase}`);

  const issues = [...found.values()].sort((a, b) => { const x = issueKey(a), y = issueKey(b); return x < y ? -1 : x > y ? 1 : 0; });
  return seal({ ...base, profileDefinitionSha256: printProfileDefinitionSha256(profile), result: issues.some(issue => issue.severity === "hard") ? "blocked" : "passed", issues });
}
