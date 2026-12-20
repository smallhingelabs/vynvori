import "server-only";
import { PartnerReleaseV1Schema, type PartnerReleaseV1 } from "@vynvori/contracts/production-internal";

/**
 * The packaged print manifest for the print partner (M5 S11; ADR-0031 D15 and the S11 addendum).
 *
 * D15: "the partner sees the print artifact and the shipping label data it needs, and no other customer data". This module is that
 * allow-list, as strict allow-lists, so a field nobody reviewed cannot leak by being passed along:
 *  - `toPartnerReleaseV1` builds the contract record the transport carries. It holds ids, hashes and the opaque partner reference only:
 *    no Medusa order id, no owner, no customer, no address, no proof bytes. This is all that ever crosses `PartnerReleaseTransport`.
 *  - `buildPartnerPrintPackage` builds what a partner receives when it redeems an `artifact` grant: that release record, the print
 *    master's facts (hash, size, pixels, millimetres, alpha, colour profile; never the proof), the profile reference, and the shipping
 *    label. The label is fetched from the commerce system of record at redemption time, validated against a strict allow-list (name,
 *    address lines, locality, region, postal code, country), never stored in Neon, never logged, never put on the event bus.
 *
 * No value is invented: the label fields are the minimum a parcel label carries; WHICH partner and WHICH transport exist are founder
 * decisions (none is chosen, so `PartnerLabelPort` has no implementation here and an absent port refuses).
 */
export type StoredReleaseForPartner = Readonly<{
  releaseId: string; jobId: string; storefrontId: string; qaDecisionIds: readonly string[]; printMasterSha256: string; proofSha256: string;
  partnerRef: string; idempotencyKey: string; releasedAt: string; printProfileId: string; printProfileVersion: string;
  master: Readonly<{ artifactBytes: number; pxWidth: number; pxHeight: number; widthMm: number; heightMm: number; hasAlpha: boolean; colourProfile: string }>;
}>;

export class PartnerManifestError extends Error {
  constructor(readonly code: "RELEASE_INVALID" | "LABEL_INVALID") { super(code); this.name = "PartnerManifestError"; }
}

/**
 * The contract record of one release. `qaDecisionId` is the FIRST approval on the released binding (decision order, as 0004 stores
 * them); with the two-person rule the second approval stays in Neon, reachable from the release id.
 */
export function toPartnerReleaseV1(stored: StoredReleaseForPartner): PartnerReleaseV1 {
  const parsed = PartnerReleaseV1Schema.safeParse({
    schemaVersion: "partner-release.v1", releaseId: stored?.releaseId, productionJobId: stored?.jobId, storefrontId: stored?.storefrontId,
    qaDecisionId: stored?.qaDecisionIds?.[0], printMasterSha256: stored?.printMasterSha256, proofSha256: stored?.proofSha256,
    partnerRef: stored?.partnerRef, idempotencyKey: stored?.idempotencyKey, releasedAt: stored?.releasedAt,
  });
  if (!parsed.success) throw new PartnerManifestError("RELEASE_INVALID");
  return parsed.data;
}

// Labels must not carry CR, LF or any other control byte (a label line is printed and parsed by partner tooling).
// C0 and C1 controls, soft hyphen, line and paragraph separators, zero-width and bidi format characters, word joiners and the BOM:
// the partner prints and parses these lines, so none of them may hide or reorder text.
const CONTROL = new RegExp("[\\u0000-\\u001f\\u007f-\\u009f\\u00ad\\u061c\\u180e\\u200b-\\u200f\\u2028-\\u202e\\u2060-\\u2069\\ufeff]");
const text = (value: unknown, max: number): value is string =>
  typeof value === "string" && value.length >= 1 && value.length <= max && value.trim() === value && !CONTROL.test(value);
const exactKeys = (value: unknown, keys: readonly string[]): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype
  && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));

/** The only customer data a partner may see. Strict: an adapter that passes a phone, an email or anything else fails closed. */
export type PartnerShippingLabelV1 = Readonly<{
  schemaVersion: "partner-shipping-label.v1"; recipientName: string; addressLines: readonly string[]; locality: string; region: string | null;
  postalCode: string | null; countryCode: string;
}>;
export const PARTNER_LABEL_FIELDS = Object.freeze(["schemaVersion", "recipientName", "addressLines", "locality", "region", "postalCode", "countryCode"] as const);
/** Returns a fresh, frozen copy of an allow-listed label, or `null` when the input has any other key or any invalid value. */
export function parsePartnerShippingLabel(value: unknown): PartnerShippingLabelV1 | null {
  if (!exactKeys(value, PARTNER_LABEL_FIELDS)) return null;
  const lines = value.addressLines;
  if (value.schemaVersion !== "partner-shipping-label.v1" || !text(value.recipientName, 120) || !Array.isArray(lines) || lines.length < 1 || lines.length > 3
      || !lines.every(line => text(line, 120)) || !text(value.locality, 80) || !(value.region === null || text(value.region, 80))
      || !(value.postalCode === null || text(value.postalCode, 20)) || typeof value.countryCode !== "string" || !/^[A-Z]{2}$/.test(value.countryCode)) return null;
  return Object.freeze({
    schemaVersion: "partner-shipping-label.v1", recipientName: value.recipientName, addressLines: Object.freeze([...(lines as string[])]),
    locality: value.locality, region: value.region as string | null, postalCode: value.postalCode as string | null, countryCode: value.countryCode,
  });
}

export type PartnerLabelOutcome = { kind: "found"; value: unknown } | { kind: "not_found" } | { kind: "unavailable" };
/** Label data from the commerce system of record (Medusa) for one release. No implementation exists yet: absent means refuse. */
export interface PartnerLabelPort {
  fetchLabel(request: Readonly<{ releaseId: string; productionJobId: string; storefrontId: string }>, signal: AbortSignal): Promise<PartnerLabelOutcome>;
}

export type PartnerPrintPackageV1 = Readonly<{
  schemaVersion: "partner-print-package.v1";
  release: PartnerReleaseV1;
  artifact: Readonly<{ sha256: string; format: "png"; byteLength: number; pxWidth: number; pxHeight: number; widthMm: number; heightMm: number; hasAlpha: boolean; colourProfile: "srgb" | "icc" }>;
  printProfile: Readonly<{ profileId: string; version: string }>;
  shippingLabel: PartnerShippingLabelV1;
}>;

const positiveInt = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
const positive = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value > 0;

/** Pure. Builds the package from allow-listed fields only; a release or master fact that does not validate, or a bad label, refuses. */
export function buildPartnerPrintPackage(stored: StoredReleaseForPartner, label: unknown): PartnerPrintPackageV1 {
  const release = toPartnerReleaseV1(stored);
  const shippingLabel = parsePartnerShippingLabel(label);
  if (!shippingLabel) throw new PartnerManifestError("LABEL_INVALID");
  const m = stored.master;
  if (!m || !positiveInt(m.artifactBytes) || !positiveInt(m.pxWidth) || !positiveInt(m.pxHeight) || !positive(m.widthMm) || !positive(m.heightMm)
      || typeof m.hasAlpha !== "boolean" || (m.colourProfile !== "srgb" && m.colourProfile !== "icc")
      || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(String(stored.printProfileId)) || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/.test(String(stored.printProfileVersion))) {
    throw new PartnerManifestError("RELEASE_INVALID");
  }
  return Object.freeze({
    schemaVersion: "partner-print-package.v1", release: Object.freeze(release),
    artifact: Object.freeze({
      sha256: release.printMasterSha256, format: "png", byteLength: m.artifactBytes, pxWidth: m.pxWidth, pxHeight: m.pxHeight, widthMm: m.widthMm,
      heightMm: m.heightMm, hasAlpha: m.hasAlpha, colourProfile: m.colourProfile,
    }),
    printProfile: Object.freeze({ profileId: stored.printProfileId, version: stored.printProfileVersion }),
    shippingLabel,
  });
}
