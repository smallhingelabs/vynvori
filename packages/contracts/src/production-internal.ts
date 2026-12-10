/**
 * INTERNAL ONLY. M5 production contracts (ADR-0031 D2 to D13; docs 08, 10, 11, 16, 22; M5-Plan S1): preflight report, render request
 * and result, print manifest, human QA decision, partner release, the three events M5 produces, the three it consumes, and the ports
 * its steps implement. Shapes and types only: no behaviour, no throwing stub, no numeric default. Missing values stay unset and the
 * feature stays closed (AGENTS.md rule 3).
 *
 * `server-only` makes an accidental client-bundle import fail the build, like `./internal`, `./ledger-internal` and
 * `./commerce-internal`. Exported by subpath only (`@vynvori/contracts/production-internal`), never from the public barrel. Hashes of
 * print masters and proofs, staff ids, evidence references and partner references live here and must never be serialized through a
 * public route; the customer-visible shapes are in `./production-public`.
 *
 * Nothing on an event carries a customer address, payment detail, artwork bytes or a prompt (D12): payloads hold ids and hashes only.
 */
import "server-only";
import { z } from "zod";
import { HashSha256Schema, IsoDateSchema, VersionIdSchema } from "./ids";
import { StorefrontIdSchema } from "./storefront";
import { PreflightCheckCodeSchema, PreflightSeveritySchema, PrintOutputFormatSchema } from "./print-profile-v2";
import { StaffRoleV1Schema } from "./support-internal";
import type { MedusaCommercePort } from "./commerce-internal";

export type { StaffDirectoryPort } from "./support-internal";

const IdSchema = z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/);
const MedusaIdSchema = z.string().regex(/^[A-Za-z0-9_]{1,128}$/);
const ProfileRefSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/);
const ProfileVersionSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/);
const CorrelationIdSchema = z.string().regex(/^[A-Za-z0-9._:-]{1,160}$/);
const SortedUniqueHashesSchema = z.array(HashSha256Schema).min(1).refine(hashes => hashes.every((hash, index) => index === 0 || (hashes[index - 1] as string) < hash), "hashes must be unique and sorted");

/** One production job (a paid line item). The id is minted by the intake definer (M4 S8); an opaque string here. */
export const ProductionJobIdSchema = IdSchema;

// ---- D5 preflight report -------------------------------------------------------------------------------------------------------

export const PreflightIssueV2Schema = z.object({
  code: PreflightCheckCodeSchema,
  severity: PreflightSeveritySchema,
  zoneId: z.string().min(1).nullable(),
  layerId: z.string().min(1).nullable(),
  /** A short machine token (for example a scan status). Never free text from a customer, never a URL. */
  detail: z.string().regex(/^[A-Za-z0-9_.:-]{1,64}$/).nullable(),
}).strict();
export type PreflightIssueV2 = z.infer<typeof PreflightIssueV2Schema>;

/**
 * Canonical report of the deterministic preflight (D5). `reportSha256` is the SHA-256 of the canonical JSON of every other field, so the
 * same input gives the same hash. `profile_incomplete` is the result for a profile that fails `PrintProfileV2Schema`: the job goes to
 * `preflight_blocked` and no issue list is computed. Issues are sorted by (code, zoneId, layerId); the engine (S3) guarantees the order and
 * the schema rejects an unsorted list, so a replay cannot differ in order alone.
 */
export const PreflightReportV2Schema = z.object({
  schemaVersion: z.literal("preflight-report.v2"),
  compositionVersionId: VersionIdSchema,
  sceneSha256: HashSha256Schema,
  profileId: ProfileRefSchema,
  profileVersion: ProfileVersionSchema,
  /** `null` only for `profile_incomplete`: an incomplete definition has no approved text to hash. */
  profileDefinitionSha256: HashSha256Schema.nullable(),
  result: z.enum(["passed", "blocked", "profile_incomplete"]),
  issues: z.array(PreflightIssueV2Schema),
  reportSha256: HashSha256Schema,
}).strict().superRefine((report, ctx) => {
  const issue = (message: string, path: (string | number)[]) => ctx.addIssue({ code: "custom", message, path });
  const key = (item: PreflightIssueV2) => [item.code, item.zoneId ?? "", item.layerId ?? ""].join("\u0000");
  for (let index = 1; index < report.issues.length; index += 1) {
    if (key(report.issues[index - 1] as PreflightIssueV2) > key(report.issues[index] as PreflightIssueV2)) { issue("issues must be sorted by code, zone, layer", ["issues"]); break; }
  }
  const hard = report.issues.some(item => item.severity === "hard");
  if (report.result === "profile_incomplete") {
    if (report.issues.length !== 0 || report.profileDefinitionSha256 !== null) issue("profile_incomplete carries no issues and no definition hash", ["result"]);
  } else {
    if (report.profileDefinitionSha256 === null) issue("a computed report needs the definition hash", ["profileDefinitionSha256"]);
    if ((report.result === "blocked") !== hard) issue("blocked exactly when a hard issue exists", ["result"]);
  }
});
export type PreflightReportV2 = z.infer<typeof PreflightReportV2Schema>;

// ---- D6 render request and result (doc 16: POST /v1/render/print) -----------------------------------------------------------------

export const RENDER_OUTPUT_VARIANTS = Object.freeze(["print_master", "qa_proof"] as const);
export const RenderOutputVariantSchema = z.enum(RENDER_OUTPUT_VARIANTS);
export type RenderOutputVariant = z.infer<typeof RenderOutputVariantSchema>;

/**
 * Inputs of the content-hash idempotency key (D6). `idempotencyKey` on the request is the SHA-256 of the canonical encoding of this
 * object (S4 builds it); a replay under the same key returns the stored manifest and must reproduce the byte-identical file hash.
 */
export const RenderIdempotencyInputV1Schema = z.object({
  schemaVersion: z.literal("render-idempotency.v1"),
  sceneSha256: HashSha256Schema,
  printProfileId: ProfileRefSchema,
  printProfileVersion: ProfileVersionSchema,
  medusaVariantId: MedusaIdSchema,
  outputVariant: RenderOutputVariantSchema,
  engineVersion: z.string().regex(/^[A-Za-z0-9._+-]{1,64}$/),
}).strict();
export type RenderIdempotencyInputV1 = z.infer<typeof RenderIdempotencyInputV1Schema>;

/**
 * Request to the renderer. The worker accepts no URL and no bytes: it resolves assets by id and expected hash through `AssetResolverPort`.
 * `expectedSourceHashes` is the sorted, unique set of source file hashes the scene references.
 */
export const RenderRequestV1Schema = z.object({
  schemaVersion: z.literal("render-request.v1"),
  jobId: ProductionJobIdSchema,
  compositionVersionId: VersionIdSchema,
  printProfileId: ProfileRefSchema,
  printProfileVersion: ProfileVersionSchema,
  expectedSourceHashes: SortedUniqueHashesSchema,
  outputVariant: RenderOutputVariantSchema,
  idempotencyKey: HashSha256Schema,
}).strict();
export type RenderRequestV1 = z.infer<typeof RenderRequestV1Schema>;

export const RenderResultV1Schema = z.object({
  schemaVersion: z.literal("render-result.v1"),
  state: z.enum(["rendered", "blocked"]),
  artifactManifestId: IdSchema,
  sha256: HashSha256Schema,
  pxWidth: z.number().int().positive(),
  pxHeight: z.number().int().positive(),
  warnings: z.array(PreflightIssueV2Schema),
  hardErrors: z.array(PreflightIssueV2Schema),
  engineVersion: z.string().regex(/^[A-Za-z0-9._+-]{1,64}$/),
}).strict().refine(result => (result.state === "blocked") === (result.hardErrors.length > 0), "blocked exactly when hardErrors is not empty");
export type RenderResultV1 = z.infer<typeof RenderResultV1Schema>;

// ---- D7 manifest and lineage -----------------------------------------------------------------------------------------------------

/** Per raster layer measurement. DPI metadata alone is never evidence of resolution: this is original crop width over printed width (D5, D6). */
export const RasterLayerMeasureV1Schema = z.object({
  layerId: z.string().min(1),
  sourceAssetSha256: HashSha256Schema,
  printedWidthMm: z.number().positive(),
  printedHeightMm: z.number().positive(),
  effectivePpi: z.number().positive(),
}).strict();

/**
 * Immutable manifest of one rendered artifact (print master or proof) with its lineage: originals are never mutated, a new profile
 * reprocesses an original into a NEW manifest and leaves old approvals untouched (D7). `objectKeyHash` names the private R2 object by its
 * content hash; the opaque key is built on the server and carries no user id.
 */
export const PrintManifestV1Schema = z.object({
  schemaVersion: z.literal("print-manifest.v1"),
  manifestId: IdSchema,
  productionJobId: ProductionJobIdSchema,
  storefrontId: StorefrontIdSchema,
  outputVariant: RenderOutputVariantSchema,
  compositionVersionId: VersionIdSchema,
  sceneSha256: HashSha256Schema,
  printProfileId: ProfileRefSchema,
  printProfileVersion: ProfileVersionSchema,
  profileDefinitionSha256: HashSha256Schema,
  preflightReportSha256: HashSha256Schema,
  renderIdempotencyKey: HashSha256Schema,
  engineVersion: z.string().regex(/^[A-Za-z0-9._+-]{1,64}$/),
  lineage: z.object({
    originalSha256s: SortedUniqueHashesSchema,
    derivativeSha256s: z.array(HashSha256Schema),
  }).strict(),
  artifact: z.object({
    sha256: HashSha256Schema,
    format: PrintOutputFormatSchema,
    pxWidth: z.number().int().positive(),
    pxHeight: z.number().int().positive(),
    widthMm: z.number().positive(),
    heightMm: z.number().positive(),
    hasAlpha: z.boolean(),
    colourProfile: z.enum(["srgb", "icc"]),
    /** Share of the artifact's pixels that are not fully transparent, in parts per million. */
    coveragePpm: z.number().int().min(0).max(1_000_000),
  }).strict(),
  rasterLayers: z.array(RasterLayerMeasureV1Schema),
  createdAt: IsoDateSchema,
}).strict();
export type PrintManifestV1 = z.infer<typeof PrintManifestV1Schema>;

// ---- D4 human QA decision -----------------------------------------------------------------------------------------------------

export const QA_DECISIONS = Object.freeze(["approved", "rejected", "request_customer_reapproval", "hold"] as const);
export const QaDecisionKindSchema = z.enum(QA_DECISIONS);
export type QaDecisionKind = z.infer<typeof QaDecisionKindSchema>;

/**
 * One append-only human decision, bound to the exact hashes it was made on (D4). An approval cannot be represented with an uncleared
 * rights item, and any decision other than `approved` needs a reason. The rights outcome is an explicit item that names the storefront the
 * reviewer was shown (D10, D13). `decidedAt` is database-assigned; the actor is a verified profile id, never an email, and the actor may
 * not be the order's own customer (checked by the S6 definer, not by this shape).
 */
export const QaDecisionV1Schema = z.object({
  schemaVersion: z.literal("qa-decision.v1"),
  qaDecisionId: IdSchema,
  productionJobId: ProductionJobIdSchema,
  storefrontId: StorefrontIdSchema,
  actorUserId: z.string().min(1),
  roleSnapshot: StaffRoleV1Schema,
  /** The session's step-up marker at decision time, or `null`. The maximum age is a founder value owned by the staff foundation. */
  stepUpAt: IsoDateSchema.nullable(),
  proofSha256: HashSha256Schema,
  masterSha256: HashSha256Schema,
  printProfileId: ProfileRefSchema,
  printProfileVersion: ProfileVersionSchema,
  compositionVersionId: VersionIdSchema,
  sceneSha256: HashSha256Schema,
  rights: z.object({ outcome: z.enum(["cleared", "not_cleared"]), storefrontShown: StorefrontIdSchema }).strict(),
  decision: QaDecisionKindSchema,
  reason: z.string().min(1).max(500).nullable(),
  evidenceRefs: z.array(IdSchema).max(20),
  decidedAt: IsoDateSchema,
}).strict().superRefine((record, ctx) => {
  const issue = (message: string, path: (string | number)[]) => ctx.addIssue({ code: "custom", message, path });
  if (record.decision !== "approved" && record.reason === null) issue("a reason is required for every decision but approved", ["reason"]);
  if (record.decision === "approved" && record.rights.outcome !== "cleared") issue("an approval needs a cleared rights item", ["rights", "outcome"]);
  if (record.rights.storefrontShown !== record.storefrontId) issue("the rights item must show the job's storefront", ["rights", "storefrontShown"]);
});
export type QaDecisionV1 = z.infer<typeof QaDecisionV1Schema>;

// ---- D15 partner release -----------------------------------------------------------------------------------------------------------

/**
 * The record of one release to the print partner. It binds the release to the exact approved hashes; the partner receives the print artifact
 * and the shipping label data it needs and no other customer data (D15). `partnerRef` is opaque: no supplier is chosen.
 */
export const PartnerReleaseV1Schema = z.object({
  schemaVersion: z.literal("partner-release.v1"),
  releaseId: IdSchema,
  productionJobId: ProductionJobIdSchema,
  storefrontId: StorefrontIdSchema,
  qaDecisionId: IdSchema,
  printMasterSha256: HashSha256Schema,
  proofSha256: HashSha256Schema,
  partnerRef: IdSchema,
  idempotencyKey: z.string().regex(/^[A-Za-z0-9._:-]{8,200}$/),
  releasedAt: IsoDateSchema,
}).strict();
export type PartnerReleaseV1 = z.infer<typeof PartnerReleaseV1Schema>;

// ---- D12 events ------------------------------------------------------------------------------------------------------------------------

/** Events M5 consumes, in M4's spellings (reconciliation C-04). M4 owns their schemas and fixtures (`./commerce-events`). */
export const PRODUCTION_CONSUMED_EVENT_TYPES = Object.freeze([
  "commerce.order_canceled.v1", "commerce.order_paid_verified.v1", "commerce.payment_refunded.v1",
] as const);
/** Events M5 produces (doc 25). A breaking change is a new version, never an edit (doc 10). */
export const PRODUCTION_PRODUCED_EVENT_TYPES = Object.freeze([
  "composition.preflight_completed.v1", "production.partner_release.v1", "production.qa_decision.v1",
] as const);
export const ProductionEventTypeSchema = z.enum(PRODUCTION_PRODUCED_EVENT_TYPES);
export type ProductionEventType = z.infer<typeof ProductionEventTypeSchema>;

const envelope = <T extends ProductionEventType, P extends z.ZodType<{ productionJobId: string }>>(eventType: T, payload: P) => z.object({
  eventId: z.string().regex(/^[A-Za-z0-9._:-]{1,160}$/),
  eventType: z.literal(eventType),
  occurredAt: IsoDateSchema,
  producer: z.literal("vynvori-production"),
  schemaVersion: z.literal(1),
  aggregateType: z.literal("production_job"),
  aggregateId: ProductionJobIdSchema,
  correlationId: CorrelationIdSchema,
  idempotencyKey: z.string().regex(/^[A-Za-z0-9._:-]{1,200}$/),
  payload,
}).strict().refine(event => event.aggregateId === (event as { payload: { productionJobId: string } }).payload.productionJobId, "aggregateId must equal payload.productionJobId");

export const PreflightCompletedPayloadV1Schema = z.object({
  productionJobId: ProductionJobIdSchema,
  storefrontId: StorefrontIdSchema,
  compositionVersionId: VersionIdSchema,
  sceneSha256: HashSha256Schema,
  printProfileId: ProfileRefSchema,
  printProfileVersion: ProfileVersionSchema,
  result: z.enum(["passed", "blocked", "profile_incomplete"]),
  reportSha256: HashSha256Schema,
}).strict();

export const QaDecisionPayloadV1Schema = z.object({
  productionJobId: ProductionJobIdSchema,
  storefrontId: StorefrontIdSchema,
  qaDecisionId: IdSchema,
  decision: QaDecisionKindSchema,
  proofSha256: HashSha256Schema,
}).strict();

export const PartnerReleasePayloadV1Schema = z.object({
  productionJobId: ProductionJobIdSchema,
  storefrontId: StorefrontIdSchema,
  releaseId: IdSchema,
  printMasterSha256: HashSha256Schema,
}).strict();

export const PreflightCompletedEventV1Schema = envelope("composition.preflight_completed.v1", PreflightCompletedPayloadV1Schema);
export const QaDecisionEventV1Schema = envelope("production.qa_decision.v1", QaDecisionPayloadV1Schema);
export const PartnerReleaseEventV1Schema = envelope("production.partner_release.v1", PartnerReleasePayloadV1Schema);
export type PreflightCompletedEventV1 = z.infer<typeof PreflightCompletedEventV1Schema>;
export type QaDecisionEventV1 = z.infer<typeof QaDecisionEventV1Schema>;
export type PartnerReleaseEventV1 = z.infer<typeof PartnerReleaseEventV1Schema>;

/** Every M5-produced event. Unknown types and versions are rejected. */
export const ProductionEventV1Schema = z.union([PreflightCompletedEventV1Schema, QaDecisionEventV1Schema, PartnerReleaseEventV1Schema]);
export type ProductionEventV1 = z.infer<typeof ProductionEventV1Schema>;

// ---- Ports (TYPES ONLY; no implementation and no throwing stub exists in S1) -------------------------------------------------------------

/**
 * Release re-fetches payment truth (D9): a NARROW VIEW of M4's `MedusaCommercePort`, not a second interface. The state it returns carries
 * `disputeStatus`, and `unknown` denies release outside a sandbox. An absent implementation means deny.
 */
export type PaymentVerificationPort = Pick<MedusaCommercePort, "fetchPaymentState">;

/** What a rights decision is about: one source asset or one font, for the print use only (D10). */
export const RightsSubjectV1Schema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("asset"), assetId: IdSchema, sha256: HashSha256Schema }).strict(),
  z.object({ kind: z.literal("font"), fontId: IdSchema, fontSha256: HashSha256Schema }).strict(),
]);
export type RightsSubjectV1 = z.infer<typeof RightsSubjectV1Schema>;

export const RightsDecisionV1Schema = z.object({
  schemaVersion: z.literal("rights-decision.v1"),
  subject: RightsSubjectV1Schema,
  storefrontId: StorefrontIdSchema,
  use: z.literal("print"),
  decision: z.enum(["approved", "denied", "unknown"]),
  policyVersion: z.string().regex(/^[A-Za-z0-9._:-]{1,64}$/),
  decidedAt: IsoDateSchema,
}).strict();
export type RightsDecisionV1 = z.infer<typeof RightsDecisionV1Schema>;

export type RightsDecisionOutcome = { kind: "decided"; value: RightsDecisionV1 } | { kind: "unavailable" };
/** Versioned rights decision per source asset and per font for the print use. Absent implementation means deny (D10). */
export interface RightsDecisionPort {
  decide(request: Readonly<{ subject: RightsSubjectV1; storefrontId: string; use: "print" }>, signal: AbortSignal): Promise<RightsDecisionOutcome>;
}

/** Facts about a stored original, as the trusted metadata service reports them. `scanStatus` is the scan's verdict, never edited here (F8). */
export type ResolvedAssetFactsV1 = Readonly<{
  assetId: string; sha256: string; mime: string; widthPx: number; heightPx: number; byteLength: number;
  scanStatus: "pending" | "clean" | "quarantined" | "unknown"; scanAdapter: string; scanEvidenceRef: string | null;
}>;
export type AssetResolveOutcome =
  | { kind: "found"; facts: ResolvedAssetFactsV1 }
  | { kind: "not_found" }
  | { kind: "hash_mismatch" }
  | { kind: "unavailable" };
/**
 * The renderer's only way to a source file (D6): by id and expected hash, through the trusted metadata service. The worker never accepts a
 * URL or request-supplied bytes. `readBytes` re-checks the hash and returns bytes only for a `clean` asset.
 */
export interface AssetResolverPort {
  resolve(assetId: string, expectedSha256: string, signal: AbortSignal): Promise<AssetResolveOutcome>;
  readBytes(assetId: string, expectedSha256: string, signal: AbortSignal): Promise<{ kind: "found"; bytes: Uint8Array } | { kind: "not_found" } | { kind: "hash_mismatch" } | { kind: "unavailable" }>;
}

/**
 * Outcome of one release attempt. `unknown` is NOT retried blind: it goes to reconciliation and a human (constraint 5). Acknowledgement
 * and later partner evidence are events, never job states (D15).
 */
export type PartnerTransportOutcome =
  | { kind: "accepted"; partnerAckRef: string }
  | { kind: "rejected"; code: "PARTNER_REJECTED" | "PARTNER_UNSUPPORTED" }
  | { kind: "unknown" };
/** A typed port with a mock in S11; the real transport depends on a supplier that is not chosen. */
export interface PartnerReleaseTransport {
  send(release: PartnerReleaseV1, signal: AbortSignal): Promise<PartnerTransportOutcome>;
}
