// The Studio store port and the record types of the M6a mock engine (ADR-0026 D2 and D3).
//
// A store keeps projects, idempotency entries and promo claims, all keyed by StudioScope (storefront + owner). It has ONE write: `commit`,
// which applies a project change, an idempotency entry and an optional promo-claim change atomically, or none of them (the shape of a
// database transaction), so two interleaved commands can never leave a half-written state. Revisions are compare-and-swap. The store reads
// no clock and generates no id.
//
// Types here are JSON-serializable on purpose: a durable adapter (deferred, Q4) would store them as they are. SM2a and SM2b APPEND fields
// and union members to these types; they do not rewrite them.
import {
  canTransitionPlaneA, type PlaneAStage, type PlaneBStatus, type PlaneCBundleState, type PlaneCCommandState, type PlaneCPromoState, type StudioScreenV1,
} from "@vynvori/contracts";
import type { StudioScope } from "../scope";
import type { NormalizedBrief } from "../types";
import type { ProviderOutcome, Scenario } from "../fixtures/scenarios";
import type { SampleWalletKind } from "../fixtures/sample-quotes";

/** The injected clock (constraint 6). Engine code never reads a real clock; a caller supplies one. */
export type Clock = Readonly<{ nowIso: () => string }>;

export type Capability = "available" | "unavailable" | "under_review";
export const CAPABILITY_FIELDS = ["concept", "director", "promo", "qualifiedStandardFinal", "qualifiedPremiumFinal", "digitalArtExportLicensed", "garmentProductionQualified"] as const;
export type CapabilityField = (typeof CAPABILITY_FIELDS)[number];

export type DraftDirection = Readonly<{ directionId: string; title: string; rationale: string; visualIntent: string; risks: readonly string[] }>;
export type ThreeDirections = readonly [DraftDirection, DraftDirection, DraftDirection];

/** The Director's plan for one brief revision. It has no approval hash and no version, and it cannot authorize anything. */
export type DraftPlan = Readonly<{ draftPlanId: string; planRevision: number; briefRevision: number; directions: ThreeDirections }>;
/** The frozen plan. Exactly three distinct directions, tied to the brief revision the customer read. */
export type ApprovedPlan = Readonly<{
  planVersionId: string; approvalHash: string; approvedPlanRevision: number; briefRevision: number; draftPlanId: string; approvedAt: string; directions: ThreeDirections;
}>;

export type DirectorState = "planning" | "plan_saved" | "quota_reached";
export type DirectorRecord = Readonly<{ jobId: string; briefRevision: number; state: DirectorState }>;

/** A quote the customer was shown. Identity is its id; everything else is re-derived from the project when the screen is built. */
export type StoredQuote = Readonly<{
  quoteId: string; quoteVersionId: string; approvedPlanVersionId: string; directionIds: readonly string[]; capabilitySnapshotId: string; pricePolicyVersion: string;
  /** Set for the promo quote only. */
  directionId?: string;
}>;

export type PromoOffer = Readonly<{ chosenDirectionId: string | null; quote: StoredQuote | null; claimId: string | null; operationId: string | null; versionId: string | null }>;

/** One scripted operation: the promo (before authorization) or one of the three concept slots (SM2a). */
export type OperationRecord = Readonly<{
  operationId: string; kind: "promo" | "concept"; outcome: ProviderOutcome; step: number;
  /** Plane B status, moved only through canTransitionPlaneB. */
  planeB: PlaneBStatus; publicState: string; caseId: string | null; persistedVersionId: string | null; claimId: string | null;
  /** SM2a, concept operations only: the slot (1 to 3) and the Plane C command state of its hold (moved only through canTransitionPlaneCCommand). */
  slot?: 1 | 2 | 3; ledger?: PlaneCCommandState;
}>;

/**
 * SM2a: the authorized 3+2 package. Exactly one slot per approved direction, allocated atomically on authorization. `state` is the internal
 * Plane C bundle state (`open_for_refinements`, never the customer name); the projection maps it through toCustomerPackageState.
 */
export type PackageRecord = Readonly<{
  packageId: string; quoteId: string; planVersionId: string; state: PlaneCBundleState;
  /** Slot 1 to 3, in order: the direction each slot serves and the operation that runs it. */
  slots: readonly [PackageSlot, PackageSlot, PackageSlot];
  /** A delivered concept version the customer prefers. A non-financial preference: it changes no receipt, slot or package state. */
  selectedVersionId: string | null;
}>;
export type PackageSlot = Readonly<{ slot: 1 | 2 | 3; directionId: string; operationId: string }>;

export type CaseRecord = Readonly<{
  caseId: string; kind: "financial_reconciliation" | "quality_issue" | "lost_capability" | "partial_bundle"; state: "open" | "under_review" | "remedy_pending" | "resolved";
  publicMessage: string; operationId: string | null;
}>;

/** What a mock-only simulation control changed (revocation, price policy, top-up). Never reachable from a customer command. */
export type SimulationPatch = Readonly<{ capability: Readonly<Partial<Record<CapabilityField, Capability>>>; rightsEligible: boolean | null; pricePolicyVersion: string | null; wallet: SampleWalletKind | null }>;

export type ProjectRecord = Readonly<{
  schemaVersion: 1; projectId: string; revision: number; scenarioId: string | null; stage: PlaneAStage;
  brief: NormalizedBrief | null;
  /** At most one Director job per brief revision. */
  director: DirectorRecord | null;
  draft: DraftPlan | null; approved: ApprovedPlan | null; planRevision: number;
  /** Plan versions a brief edit retired. A quote or a request that names one is stale, not unknown. */
  retiredPlanVersionIds: readonly string[];
  promo: PromoOffer; bundleQuote: StoredQuote | null;
  operations: Readonly<Record<string, OperationRecord>>; cases: readonly CaseRecord[];
  simulation: SimulationPatch;
  /** SM2a: the authorized package, or null until a bundle is authorized. */
  bundle: PackageRecord | null;
}>;

/** One identity-bound promo entitlement claim (Plane C promo machine). A claim in `verified_uncharged_failure` is dead and does not count. */
export type PromoClaimRecord = Readonly<{ claimId: string; projectId: string; operationId: string | null; state: PlaneCPromoState }>;

export type EngineFailureCode =
  | "INVALID_COMMAND" | "NOT_FOUND" | "IDEMPOTENCY_CONFLICT" | "STALE_REVISION" | "WRONG_STAGE" | "RIGHTS_ACK_REQUIRED" | "DIRECTOR_UNAVAILABLE" | "PROMO_UNAVAILABLE"
  | "AUTH_REQUIRED" | "PLAN_NOT_APPROVED" | "PLAN_STALE" | "QUOTE_STALE" | "QUOTE_EXPIRED" | "INSUFFICIENT_CREDITS" | "CONCEPT_MODEL_UNQUALIFIED" | "STANDARD_FINAL_UNQUALIFIED"
  | "DOWNSTREAM_USE_UNAVAILABLE" | "RIGHTS_INELIGIBLE" | "PROMO_ALREADY_USED" | "CLAIM_CONFLICT";

/** What the engine returns for every command. A screen is always a parsed StudioScreenV1 and never carries an internal field. */
export type StudioResult =
  | Readonly<{ ok: true; replayed: boolean; projectId: string; revision: number; screen: StudioScreenV1 }>
  | Readonly<{ ok: false; replayed: boolean; code: EngineFailureCode; message: string; projectId: string | null; revision: number | null; screen: StudioScreenV1 | null }>;

export type IdempotencyEntry = Readonly<{ requestHash: string; result: StudioResult }>;

export type ClaimWrite =
  | Readonly<{ kind: "insert"; claim: PromoClaimRecord }>
  | Readonly<{ kind: "update"; claim: PromoClaimRecord; expectedState: PlaneCPromoState }>;

export type ProjectWrite =
  | Readonly<{ kind: "create"; record: ProjectRecord }>
  | Readonly<{ kind: "swap"; record: ProjectRecord; expectedRevision: number }>
  /** No change to the project, but the commit fails if someone else changed it since it was read (a stored rejection). */
  | Readonly<{ kind: "assert"; projectId: string; expectedRevision: number }>
  /** The command touches no project (a rejection before one exists). */
  | Readonly<{ kind: "none" }>;

export type CommitInput = Readonly<{
  scope: StudioScope; commandKind: string; idempotencyKey: string; entry: IdempotencyEntry; project: ProjectWrite; claim?: ClaimWrite;
}>;
export type CommitFailure = "project_exists" | "project_missing" | "revision_changed" | "idempotency_exists" | "claim_conflict";
export type CommitResult = Readonly<{ ok: true }> | Readonly<{ ok: false; reason: CommitFailure }>;

export interface StudioStorePort {
  getProject(scope: StudioScope, projectId: string): Promise<ProjectRecord | null>;
  getIdempotency(scope: StudioScope, commandKind: string, idempotencyKey: string): Promise<IdempotencyEntry | null>;
  listClaims(scope: StudioScope): Promise<readonly PromoClaimRecord[]>;
  /** Atomic: every part applies, or none does. */
  commit(input: CommitInput): Promise<CommitResult>;
}

// ---------- handler plumbing shared by the engine modules ----------

/** An optional read-only view of an earlier screen of the same project (doc 21 `?stage`). It never changes state. */
export type ScreenView = "brief_review" | "director_review";

/** What a handler sees. `claims` are this owner's promo claims, read once per command. */
export type EngineContext = Readonly<{ scope: StudioScope; signedIn: boolean; scenario: Scenario | null; clock: Clock; claims: readonly PromoClaimRecord[] }>;

export type Outcome =
  | Readonly<{ kind: "ok"; record: ProjectRecord; claim?: ClaimWrite; view?: ScreenView }>
  | Readonly<{ kind: "reject"; code: EngineFailureCode; message: string }>;

export const ok = (record: ProjectRecord, extra: Readonly<{ claim?: ClaimWrite; view?: ScreenView }> = {}): Outcome => ({ kind: "ok", record, ...extra });
export const reject = (code: EngineFailureCode, message: string): Outcome => ({ kind: "reject", code, message });

/**
 * Move a project to another Plane A stage through the canonical graph. A move the graph does not allow is a programming error, not a
 * customer error: it throws, so a test fails instead of the engine silently skipping a state.
 */
export function moveStage(record: ProjectRecord, ...path: readonly PlaneAStage[]): ProjectRecord {
  let current = record.stage;
  for (const next of path) {
    if (!canTransitionPlaneA(current, next)) throw new Error(`Plane A does not allow ${current} -> ${next}`);
    current = next;
  }
  return { ...record, stage: current };
}

const NO_SIMULATION: SimulationPatch = Object.freeze({ capability: Object.freeze({}), rightsEligible: null, pricePolicyVersion: null, wallet: null });

/** A new project before its first brief is saved. The only seed; every other record is derived from it by a handler. */
export const newProjectRecord = (projectId: string, scenarioId: string | null): ProjectRecord => ({
  schemaVersion: 1, projectId, revision: 0, scenarioId, stage: "brief_draft", brief: null, director: null, draft: null, approved: null, planRevision: 0,
  retiredPlanVersionIds: [], promo: { chosenDirectionId: null, quote: null, claimId: null, operationId: null, versionId: null }, bundleQuote: null,
  operations: {}, cases: [], simulation: NO_SIMULATION, bundle: null,
});
