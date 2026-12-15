/**
 * Supplier print profile v2 (M5 S1; ADR-0031 D5, D2; docs 08 and 16). A NEW schema version, as `PrintProfileV1` requires ("a new
 * schema version, not a flag flip"): V1 can only describe preview-only profiles, V2 can describe a profile a supplier signed off.
 *
 * This module defines SHAPES ONLY. There is no default, no example supplier value and no numeric threshold anywhere in it: every
 * dimension, margin, bleed, resolution floor, format list and threshold is a required field that a founder-approved profile
 * instance supplies, so an incomplete profile fails the schema (the preflight maps that to `PROFILE_INCOMPLETE`). Numeric fixtures
 * exist only under `tests/` and are named `SYNTHETIC_*`.
 *
 * Approval is a separate, append-only record (`PrintProfileApprovalV1`), never a flag on a stored profile version: a stored version
 * is immutable and `status` here only says whether the DEFINITION was written as a draft or as the text a supplier signed.
 * Eligibility for print release needs an approval row, a complete profile and no later revoke row (S2 implements that; S1 only
 * fixes the shapes). Nothing here is private to a customer.
 */
import { z } from "zod";
import { HashSha256Schema, IsoDateSchema } from "./ids";

export const PRINT_PROFILE_V2_SCHEMA_VERSION = "print-profile.v2" as const;

/**
 * Output formats the renderer can produce. v1 implements PNG only (D6); a profile may therefore list only formats named here, and a
 * new format is a new schema version plus a renderer change, never a string a supplier can add.
 */
export const PRINT_OUTPUT_FORMATS = Object.freeze(["png"] as const);
export const PrintOutputFormatSchema = z.enum(PRINT_OUTPUT_FORMATS);
export type PrintOutputFormat = z.infer<typeof PrintOutputFormatSchema>;

/**
 * Every preflight check class (doc 08, ADR-0031 D5). Which of them is `hard` and which `advisory` is a profile field, never code.
 * Sorted, so the profile and the report order are stable.
 */
export const PREFLIGHT_CHECK_CODES = Object.freeze([
  "ALPHA_MISSING", "ASSET_HASH_MISSING", "FONT_UNLICENSED", "FORMAT_UNSUPPORTED", "GRADIENT_RISK", "LAYER_FORBIDDEN_OVERLAP",
  "LAYER_OUT_OF_BOUNDS", "LOW_EFFECTIVE_PPI", "MISSING_PIXELS", "OVERSIZE", "SMALL_STROKE", "UNDERBASE_NOTE",
] as const);
export const PreflightCheckCodeSchema = z.enum(PREFLIGHT_CHECK_CODES);
export type PreflightCheckCode = z.infer<typeof PreflightCheckCodeSchema>;

export const PreflightSeveritySchema = z.enum(["hard", "advisory"]);
export type PreflightSeverity = z.infer<typeof PreflightSeveritySchema>;

const IdSchema = z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/);
const ProfileIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/);
const VersionSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/);

export const PrintProfileZoneV2Schema = z.object({
  zoneId: z.string().min(1),
  widthMm: z.number().positive().max(2000),
  heightMm: z.number().positive().max(2000),
  safeMarginMm: z.number().nonnegative(),
  bleedMm: z.number().nonnegative(),
  /** Platen or sheet area the zone prints on, when the supplier states one. `null` means the supplier gave none. */
  platenWidthMm: z.number().positive().max(5000).nullable(),
  platenHeightMm: z.number().positive().max(5000).nullable(),
}).strict().refine(zone => (zone.platenWidthMm === null) === (zone.platenHeightMm === null), "platen width and height come together");

export const PrintProfileColourV2Schema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("srgb") }).strict(),
  /** An accepted ICC profile is named by the SHA-256 of the file the supplier accepted. The profile bytes are not committed. */
  z.object({ kind: z.literal("icc"), iccProfileSha256: HashSha256Schema }).strict(),
]);

export const PrintProfileV2Schema = z.object({
  schemaVersion: z.literal(PRINT_PROFILE_V2_SCHEMA_VERSION),
  profileId: ProfileIdSchema,
  version: VersionSchema,
  /**
   * `draft_unapproved` is a definition nobody signed. `supplier_approved` is the exact text the supplier signed off, and it must carry
   * the approval references. Neither value makes a profile release-eligible by itself (see the module note).
   */
  status: z.enum(["draft_unapproved", "supplier_approved"]),
  /** Opaque supplier reference. No supplier name is defined or implied by this contract. */
  supplierRef: IdSchema,
  label: z.string().min(1),
  productFamily: z.string().min(1),
  zones: z.array(PrintProfileZoneV2Schema).min(1),
  /** Effective resolution policy: the floor and what it is measured against. Both come from the supplier. */
  minEffectivePpi: z.number().positive(),
  minEffectivePpiBasis: z.string().min(1).max(200),
  acceptedFormats: z.array(PrintOutputFormatSchema).min(1),
  colour: PrintProfileColourV2Schema,
  transparentBackground: z.enum(["required", "allowed", "forbidden"]),
  whiteUnderbase: z.enum(["supplier_generates", "artwork_includes", "not_applicable"]),
  /** Severity of every check class, from the supplier. All classes are required (a record over a closed enum): no check is silently optional. */
  checks: z.record(PreflightCheckCodeSchema, PreflightSeveritySchema),
  /** Threshold for SMALL_STROKE, which every profile lists. Required, so a profile cannot leave a listed check without its number. */
  smallStrokeMinMm: z.number().positive(),
  /** Set exactly when status is `supplier_approved`. */
  approvalRef: IdSchema.nullable(),
  approvalSha256: HashSha256Schema.nullable(),
}).strict().superRefine((profile, ctx) => {
  const issue = (message: string, path: (string | number)[]) => ctx.addIssue({ code: "custom", message, path });
  if (new Set(profile.zones.map(zone => zone.zoneId)).size !== profile.zones.length) issue("duplicate zoneId", ["zones"]);
  if (new Set(profile.acceptedFormats).size !== profile.acceptedFormats.length) issue("duplicate accepted format", ["acceptedFormats"]);
  const approved = profile.approvalRef !== null && profile.approvalSha256 !== null;
  if ((profile.approvalRef === null) !== (profile.approvalSha256 === null)) issue("approvalRef and approvalSha256 come together", ["approvalSha256"]);
  else if ((profile.status === "supplier_approved") !== approved) issue("approval references are required exactly when status is supplier_approved", ["status"]);
});
export type PrintProfileV2 = z.infer<typeof PrintProfileV2Schema>;

/**
 * Append-only approval or revoke record for one stored profile version (D2). `definitionSha256` binds the record to the exact stored
 * definition, so editing a profile makes the approval inapplicable. Written only by a founder-executed command, never by a migration.
 * `actorUserId` is the verified profile id (issuer + subject), never an email.
 */
export const PrintProfileApprovalV1Schema = z.object({
  schemaVersion: z.literal("print-profile-approval.v1"),
  profileId: ProfileIdSchema,
  version: VersionSchema,
  definitionSha256: HashSha256Schema,
  kind: z.enum(["approve", "revoke"]),
  supplierRef: IdSchema,
  approvalRef: IdSchema,
  approvalSha256: HashSha256Schema,
  actorUserId: z.string().min(1),
  /** Required for a revoke; `null` for an approve. */
  reason: z.string().min(1).max(500).nullable(),
  recordedAt: IsoDateSchema,
}).strict().refine(record => (record.kind === "revoke") === (record.reason !== null), "a revoke carries a reason and an approve does not");
export type PrintProfileApprovalV1 = z.infer<typeof PrintProfileApprovalV1Schema>;
