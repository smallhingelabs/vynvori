// M6a mock Studio: app-local `mock-studio.*` request and domain types (ADR-0026 D2, F2 and F3 of M6a-Plan).
//
// These are MOCK-ONLY PROPOSALS. The public contracts in @vynvori/contracts are not edited and are not extended; the
// types below stand in for the proposed contracts that docs 16, 21 and 25 name but the package does not hold yet (a brief,
// a Director job, a plan approval, a refinement intent, final availability, and one request per Studio endpoint).
// They are not exported from the package barrel and nothing outside apps/web/src/studio may import them. A later root PR
// (M6b) decides whether any of them is promoted into packages/contracts.
//
// Every schema is strict. Every mutating command carries an Idempotency-Key; commands that doc 16 says need an
// expected revision carry one. None of these types carries a storefront, owner, price, eligibility, stage or capability:
// the server derives all of those and never reads them from a request.
import { z } from "zod";
import { DirectionIdSchema, QuoteIdSchema, VersionIdSchema, type StudioScreenV1 } from "@vynvori/contracts";

/** What every screen component of SM4 to SM7 receives: one parsed public projection, nothing else. */
export type StudioScreenProps = Readonly<{ screen: StudioScreenV1 }>;

export const MOCK_STUDIO_SCHEMA_VERSION = "mock-studio.v1" as const;

/** Idempotency-Key header value: opaque, bounded, no separator that scope keys use. Never logged, never in a URL. */
export const IdempotencyKeySchema = z.string().regex(/^[A-Za-z0-9_-]{8,128}$/, "expected 8 to 128 characters from A-Z a-z 0-9 _ -");
const RevisionSchema = z.number().int().nonnegative();
const ConsentIdSchema = z.string().min(1).max(128);
const SlotOrdinalSchema = z.union([z.literal(1), z.literal(2)]);
const FreeTextSchema = (max: number) => z.string().trim().min(1).max(max);

// ---------- brief (CreativeBrief proposal, F3) ----------

const ExactTextSchema = z.array(FreeTextSchema(80)).max(6);
const RestrictionsSchema = z.array(FreeTextSchema(120)).max(8);

/** Guide Me: one considered choice per field (doc 21 ST-01). Labels are choices from the brand's content seam, never prices. */
export const GuidedBriefInputSchema = z.object({
  entryMode: z.literal("guided"),
  niche: FreeTextSchema(80),
  aesthetic: FreeTextSchema(80),
  palette: z.array(FreeTextSchema(40)).max(6),
  motif: FreeTextSchema(120),
  exactText: ExactTextSchema,
  referenceMood: FreeTextSchema(200).nullable(),
  restrictions: RestrictionsSchema,
  rightsAcknowledged: z.boolean(),
}).strict();

/** Create Freely: the customer's own words (doc 21 ST-02). Normalizes to the same brief as Guide Me. */
export const FreeBriefInputSchema = z.object({
  entryMode: z.literal("free"),
  prompt: FreeTextSchema(1200),
  exactText: ExactTextSchema,
  referenceNote: FreeTextSchema(200).nullable(),
  restrictions: RestrictionsSchema,
  rightsAcknowledged: z.boolean(),
}).strict();

export const BriefInputSchema = z.discriminatedUnion("entryMode", [GuidedBriefInputSchema, FreeBriefInputSchema]);
export type BriefInput = z.infer<typeof BriefInputSchema>;

/** The one normalized brief both entries produce (R05-A02 and A03). The engine fills it; a client never sends it. */
export const NormalizedBriefSchema = z.object({
  schemaVersion: z.literal(MOCK_STUDIO_SCHEMA_VERSION),
  revision: RevisionSchema,
  entryMode: z.enum(["guided", "free"]),
  summary: z.string().min(1),
  exactText: ExactTextSchema,
  restrictions: RestrictionsSchema,
  referenceCount: z.number().int().nonnegative(),
  rightsAcknowledged: z.boolean(),
}).strict();
export type NormalizedBrief = z.infer<typeof NormalizedBriefSchema>;

// ---------- Director, plan, refinement intent, final availability (F3) ----------

/** DirectorPlanJob proposal: bounded, non-billable overhead. A job carries no price and no provider reference. */
export const DirectorJobSchema = z.object({
  schemaVersion: z.literal(MOCK_STUDIO_SCHEMA_VERSION),
  jobId: z.string().min(1),
  briefRevision: RevisionSchema,
  state: z.enum(["queued", "planning", "plan_saved", "quota_reached", "moderated", "planner_error"]),
  billable: z.literal(false),
}).strict();
export type DirectorJob = z.infer<typeof DirectorJobSchema>;

/** Exactly three distinct reviewed directions, tied to the brief revision the customer read (doc 16 plan-approval). */
export const PlanApprovalSchema = z.object({
  draftPlanId: z.string().min(1),
  planRevision: RevisionSchema,
  briefRevision: RevisionSchema,
  directionIds: z.tuple([DirectionIdSchema, DirectionIdSchema, DirectionIdSchema])
    .refine(ids => new Set(ids).size === 3, "exactly three distinct direction IDs are required"),
  contentHash: z.string().regex(/^[0-9a-f]{64}$/, "expected 64 lowercase hex characters"),
}).strict();
export type PlanApproval = z.infer<typeof PlanApprovalSchema>;

/** Structured refinement controls (doc 21 ST-12): change, keep, exact typography, constraints. */
export const RefinementIntentSchema = z.object({
  sourceVersionId: VersionIdSchema,
  change: FreeTextSchema(300),
  keep: z.array(FreeTextSchema(120)).max(8),
  exactTypography: FreeTextSchema(80).nullable(),
  constraints: z.array(FreeTextSchema(120)).max(8),
}).strict();
export type RefinementIntent = z.infer<typeof RefinementIntentSchema>;

/** FinalAvailability proposal (doc 21 ST-14 and ST-15): what may be offered, never a grant. */
export const FinalAvailabilitySchema = z.object({
  schemaVersion: z.literal(MOCK_STUDIO_SCHEMA_VERSION),
  standard: z.enum(["available", "unavailable", "under_review"]),
  premium: z.enum(["available", "unavailable", "under_review"]),
  reasonClass: z.enum(["none", "no_standard_route", "rights_limited", "model_paused", "qualification_revoked"]),
  printQualification: z.literal("separate_and_not_decided_here"),
}).strict();
export type FinalAvailability = z.infer<typeof FinalAvailabilitySchema>;

// ---------- one command per doc-16 endpoint (F2) ----------

// The shape of a mock operation id (`op-` plus hex, `mock-op-concept-1`): letters, digits, "_" and "-", at most 96 characters. SM0 follow-up.
export const MOCK_OPERATION_ID_MAX_LENGTH = 96;
export const MOCK_OPERATION_ID_PATTERN = /^[A-Za-z0-9_-]+$/;
const idem = { idempotencyKey: IdempotencyKeySchema };
const rev = { expectedRevision: RevisionSchema };
const threeDirections = z.tuple([DirectionIdSchema, DirectionIdSchema, DirectionIdSchema])
  .refine(ids => new Set(ids).size === 3, "exactly three distinct direction IDs are required");

export const MockStudioCommandSchema = z.discriminatedUnion("kind", [
  // drafts and brief (SM3a: config, projects, drafts)
  z.object({ kind: z.literal("save_brief"), ...idem, ...rev, brief: BriefInputSchema }).strict(),
  // POST director-plans: bounded, non-billable, a stable job
  z.object({ kind: z.literal("start_director"), ...idem, ...rev, briefRevision: RevisionSchema }).strict(),
  // POST plan-approval
  z.object({ kind: z.literal("approve_plan"), ...idem, ...rev, approval: PlanApprovalSchema }).strict(),
  // POST promo/quote, promo/authorize
  z.object({ kind: z.literal("quote_promo"), ...idem, ...rev, directionId: DirectionIdSchema }).strict(),
  z.object({ kind: z.literal("authorize_promo"), ...idem, ...rev, quoteId: QuoteIdSchema, consentId: ConsentIdSchema }).strict(),
  // POST bundles/quote, bundles/authorize
  z.object({ kind: z.literal("quote_bundle"), ...idem, ...rev, approvedPlanVersionId: z.string().min(1), directionIds: threeDirections }).strict(),
  z.object({ kind: z.literal("authorize_bundle"), ...idem, ...rev, quoteId: QuoteIdSchema, consentId: ConsentIdSchema }).strict(),
  // POST refinements/:slot/{authorize,skip,restore}
  z.object({ kind: z.literal("authorize_refinement"), ...idem, ...rev, slot: SlotOrdinalSchema, intent: RefinementIntentSchema, consentId: ConsentIdSchema }).strict(),
  z.object({ kind: z.literal("skip_refinement"), ...idem, ...rev, slot: SlotOrdinalSchema }).strict(),
  z.object({ kind: z.literal("restore_refinement"), ...idem, ...rev, slot: SlotOrdinalSchema }).strict(),
  // POST versions/:version/select (a non-financial preference)
  z.object({ kind: z.literal("select_version"), ...idem, ...rev, versionId: VersionIdSchema }).strict(),
  // POST finals/quote, finals/authorize (a separate quote; the unused-slot disclosure comes before consent)
  z.object({ kind: z.literal("quote_final"), ...idem, ...rev, sourceVersionId: VersionIdSchema, tier: z.enum(["standard", "premium"]) }).strict(),
  z.object({ kind: z.literal("authorize_final"), ...idem, ...rev, quoteId: QuoteIdSchema, consentId: ConsentIdSchema }).strict(),
  // POST versions/:version/use, plus Save and Request quoted revision (all non-financial)
  z.object({ kind: z.literal("use_version"), ...idem, ...rev, versionId: VersionIdSchema }).strict(),
  z.object({ kind: z.literal("save_version"), ...idem, ...rev, versionId: VersionIdSchema }).strict(),
  z.object({ kind: z.literal("request_quoted_revision"), ...idem, ...rev, versionId: VersionIdSchema }).strict(),
  // POST cases: Report a quality problem or ask for support; never a refund or a credit
  z.object({
    kind: z.literal("open_case"), ...idem,
    caseKind: z.enum(["quality_issue", "financial_reconciliation", "lost_capability", "partial_bundle"]),
    versionId: VersionIdSchema.nullable(), description: FreeTextSchema(1000),
  }).strict(),
  // Mock only: moves one operation one step along its scenario script. There is no clock and no timer (constraint 6). The operation id is
  // bounded to the shape every mock id has (a prefix, then letters, digits, "_" or "-"): a format check on a mock id, not a business limit.
  z.object({ kind: z.literal("advance"), ...idem, operationId: z.string().min(1).max(MOCK_OPERATION_ID_MAX_LENGTH).regex(MOCK_OPERATION_ID_PATTERN) }).strict(),
]);
export type MockStudioCommand = z.infer<typeof MockStudioCommandSchema>;
export type MockStudioCommandKind = MockStudioCommand["kind"];
export const MOCK_STUDIO_COMMAND_KINDS: readonly MockStudioCommandKind[] = MockStudioCommandSchema.options.map(option => option.shape.kind.value);

/** Commands that never touch money, quotes or slots, so they can never change a receipt. */
export const NON_FINANCIAL_COMMAND_KINDS: readonly MockStudioCommandKind[] = Object.freeze([
  "save_brief", "start_director", "select_version", "use_version", "save_version", "request_quoted_revision", "open_case",
]);
