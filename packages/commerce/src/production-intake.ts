import "server-only";
import { createHash } from "node:crypto";
import { CompositionSceneV1Schema, type CompositionSceneV1, type LicensedFontV1 } from "@vynvori/contracts";
import { OrderPaidVerifiedEventV1Schema } from "@vynvori/contracts/commerce-events";
import {
  PreflightCompletedEventV1Schema, RenderIdempotencyInputV1Schema, RenderRequestV1Schema, RightsDecisionV1Schema,
  type PreflightCompletedEventV1, type PreflightIssueV2, type PreflightReportV2, type RenderOutputVariant, type RenderRequestV1, type RenderResultV1,
  type RightsDecisionPort, type RightsSubjectV1,
} from "@vynvori/contracts/production-internal";
import {
  PreflightInputError, canonicalJson, preflightSceneSha256, runPrintPreflight, type PreflightAssetFacts,
} from "./print-preflight";
import { ProductionStorageError, createRenderManifestStore, type ProductionArtifactStorage, type RenderManifestRepository, type RenderStoreWrite } from "./production-storage";

/**
 * M5 S7 intake and preflight-to-proof orchestration (ADR-0031 S7 addendum). It drives ONE paid, personalised job from
 * `pending_asset_verification` to `awaiting_human_qa` or `preflight_blocked`, and never further: a paid order is not permission to
 * print, and nothing here approves, releases or reaches a partner.
 *
 *   outbox `commerce.order_paid_verified.v1` -> verify every source (stored hash, scan `clean`, rights decision, font licence)
 *   -> profile completeness -> render the print master and the QA proof through the trusted renderer port -> run the deterministic
 *   preflight (S3) over the decoder's facts -> persist both manifests (S5) -> move the job through the guarded definers (S6) in the
 *   same transaction that enqueues `composition.preflight_completed.v1`.
 *
 * Rules this module cannot loosen:
 *  - FAIL CLOSED, NO DEFAULTS. Every number (batch limit, lease, attempt cap, retry delay) is typed configuration that `intakeConfig`
 *    reads; unset or malformed closes the runner and nothing is claimed. An absent rights port closes it too (release is impossible
 *    without one, so rendering for QA would only queue unreleasable work). A rights decision that is absent never reads as "approved".
 *    This module reads no environment itself and no clock but the injected one.
 *  - EVERY STATE CHANGE GOES THROUGH A S6 DEFINER. This module never writes a table. The database re-checks each edge and its evidence.
 *  - CONVERGENT, NOT EXACTLY-ONCE. The outbox is at-least-once. A duplicate or out-of-order event finds the job already past the stage
 *    it handles and is acknowledged without effect; a crash after the commit and before the acknowledgement converges the same way; a
 *    crash between two stages resumes at `preflight_pending` and repeats only idempotent work (verification, a render under the same
 *    content-hash key, a manifest recorded once per job and key). Cancelled, refunded or exception jobs are never touched.
 *  - NO UNCONTROLLED RETRY. A transient failure (renderer busy or timed out, a port unavailable, a scan still pending) is retried only
 *    through the outbox, under the SAME render key, and only up to the typed attempt cap. At the cap the job goes to
 *    `production_exception` with a coarse reason, so it never waits invisibly. A render is never retried by a loop in here.
 *  - ONE FACT SOURCE FOR PIXELS. Alpha, completeness, animation and format come from the renderer's decode, never from here, and the
 *    S3 report is computed from them AFTER the render (the report hash then binds both manifests). Verification that needs no pixels
 *    (hash, scan, rights, font) runs BEFORE any render so an unclean or unlicensed source is never decoded.
 *  - PRIVATE. Reasons are coarse codes; events and evidence carry ids and hashes only (no address, payment detail, artwork or prompt).
 */

// ---- typed configuration (founder values: none is supplied, so none exists here) ---------------------------------------------------------

export const INTAKE_CONFIG_KEYS = Object.freeze({
  batchLimit: "M5_INTAKE_BATCH_LIMIT", // messages leased per pass
  leaseSeconds: "M5_INTAKE_LEASE_SECONDS", // how long one pass owns a message before another worker may take it (must exceed batchLimit x one job's render time: all leased messages are processed in turn, and a message whose lease lapses is reclaimed by another pass, spends an attempt and renders again)
  maxAttempts: "M5_INTAKE_MAX_ATTEMPTS", // deliveries of one message before it is dead-lettered and its jobs go to production_exception
  retryAfterSeconds: "M5_INTAKE_RETRY_AFTER_SECONDS", // delay before a failed delivery is due again
});
export type IntakeConfig = Readonly<Record<keyof typeof INTAKE_CONFIG_KEYS, number>>;
export type IntakeConfigState =
  | Readonly<{ state: "open"; config: IntakeConfig }>
  | Readonly<{ state: "closed"; missing: string[]; invalid: string[] }>;

/** The database's own ceilings for these arguments (claim and fail validate them): a value above one closes the runner instead of throwing every pass. */
const CONFIG_CEILING: Readonly<Record<keyof IntakeConfig, number>> = Object.freeze({ batchLimit: 1000, leaseSeconds: 86_400, maxAttempts: 10_000, retryAfterSeconds: 86_400 * 30 });
/** Positive plain-decimal integers within the ceilings. Anything else closes the runner; nothing is guessed. */
export function intakeConfig(env: Readonly<Record<string, string | undefined>>): IntakeConfigState {
  const values: Record<string, number> = {}, missing: string[] = [], invalid: string[] = [];
  for (const [field, key] of Object.entries(INTAKE_CONFIG_KEYS)) {
    const raw = env[key];
    if (raw === undefined || raw === "") { missing.push(key); continue; }
    const value = /^[1-9][0-9]{0,15}$/.test(raw) ? Number(raw) : Number.NaN;
    if (!Number.isSafeInteger(value) || value > CONFIG_CEILING[field as keyof IntakeConfig]) { invalid.push(key); continue; }
    values[field] = value;
  }
  if (missing.length > 0 || invalid.length > 0) return Object.freeze({ state: "closed" as const, missing, invalid });
  return Object.freeze({ state: "open" as const, config: Object.freeze(values) as IntakeConfig });
}

// ---- ports ---------------------------------------------------------------------------------------------------------------------------------

export const ORDER_PAID_VERIFIED_TOPIC = "commerce.order_paid_verified.v1";
/** Source containers the renderer's decode allow-list accepts (png, jpeg, webp). A capability of the decoder, not a founder value. */
export const INTAKE_SOURCE_FORMATS: ReadonlySet<string> = new Set(["png", "jpeg", "webp"]);

export type IntakeMessage = Readonly<{ id: string; topic: string; aggregateId: string; idempotencyKey: string; payload: Record<string, unknown>; attempts: number; claimToken: string }>;
/** Implemented over M4's `ackOutbox` and `failOutbox` plus a topic-filtered claim (`@vynvori/db/production-intake-store`). */
export interface IntakeOutboxPort {
  /** `deadLettered` are messages whose attempts were already spent when they came due: the claim dead-letters them and hands them back so their jobs are not stranded. */
  claim(options: Readonly<{ topics: readonly string[]; limit: number; leaseSeconds: number; maxAttempts: number }>): Promise<{ claimed: IntakeMessage[]; deadLettered: IntakeMessage[] }>;
  ack(id: string, claimToken: string): Promise<void>;
  fail(id: string, claimToken: string, options: Readonly<{ retryAfterSeconds: number; maxAttempts: number; errorCode: string }>): Promise<"pending" | "dead">;
}

export type IntakeAssetRow = Readonly<{
  assetId: string; sha256: string; mime: string; widthPx: number; heightPx: number; byteSize: number;
  scanStatus: "pending" | "clean" | "quarantined" | "unknown"; scanEvidenceRef: string | null;
}>;
/** One job as the database stores it. `scene` and `profile` are untrusted JSON and are parsed here. */
export type IntakeJobRecord = Readonly<{
  jobId: string; medusaOrderId: string; storefrontId: string; state: string; compositionId: string; compositionVersionId: string; sceneSha256: string;
  printProfileId: string; printProfileVersion: string; scene: unknown; profile: unknown; profileDefinitionSha256: string; medusaVariantId: string;
  assets: readonly IntakeAssetRow[];
}>;
export type IntakePreflightOutcome =
  | Readonly<{ outcome: "passed"; reportSha256: string; proofManifestId: string; masterManifestId: string; evidenceRef: string | null }>
  | Readonly<{ outcome: "blocked"; reportSha256: string; reason: string }>;
export interface ProductionIntakeStore {
  readJob(jobId: string): Promise<IntakeJobRecord | null>;
  /** pending_asset_verification | preflight_blocked -> preflight_pending (S6 definer). */
  startPreflight(jobId: string, evidenceRef: string): Promise<string>;
  /** The S6 definer and the outbox row of `event` (when given) in ONE transaction. */
  recordOutcome(jobId: string, outcome: IntakePreflightOutcome, event: PreflightCompletedEventV1 | null): Promise<string>;
  markException(jobId: string, reason: string, evidenceRef: string): Promise<string>;
  manifests: RenderManifestRepository & { link(proofManifestId: string, masterManifestId: string): Promise<boolean> };
}

/** What the renderer reads about the job (ADR-0031 S4 addendum). Closed over the job S7 already loaded and verified. */
export interface RenderJobPort {
  resolve(ref: Readonly<{ jobId: string; compositionVersionId: string; printProfileId: string; printProfileVersion: string }>, signal: AbortSignal):
    Promise<{ kind: "found"; scene: unknown; sceneSha256: string; profile: unknown; medusaVariantId: string } | { kind: "not_found" } | { kind: "unavailable" }>;
}
export type RenderStoreView = Readonly<{ result: RenderResultV1; assetFacts: readonly Record<string, unknown>[] }>;
/** The renderer's durable-store port as S7 supplies it: only `result` is read from what these return. */
export interface RenderStorePort {
  get(key: string): Promise<RenderStoreView | null>;
  putOnce(key: string, write: RenderStoreWrite): Promise<{ kind: "stored" | "exists"; record: RenderStoreView }>;
}
export type RenderHostOutcome =
  | Readonly<{ kind: "rendered"; replay: boolean; result: RenderResultV1 }>
  /** 422 RENDER_REFUSED: the source could not be decoded or drawn safely. No artifact exists. */
  | Readonly<{ kind: "refused"; issues: readonly PreflightIssueV2[] }>
  /** Busy, timed out, crashed, closed or a dependency unavailable: nothing was decided. */
  | Readonly<{ kind: "transient"; code: string }>
  /** A typed terminal refusal of the request or the job record (for example MULTI_ZONE_NOT_SUPPORTED, SCENE_HASH_MISMATCH). */
  | Readonly<{ kind: "failed"; code: string }>;
/**
 * The trusted renderer. In-process it wraps `createRenderService({ ports: { jobs, assets }, store })` of services/image-processing, with
 * S7's `jobs` and `store` handed in per call; elsewhere it is a service client. `engineVersion` is the exact string the renderer puts in
 * its idempotency key (`vynvori-render.1+sharp.X+vips.Y+ppi.N`), so the key S7 computes is the one the renderer re-derives.
 */
export interface PrintRenderHost {
  readonly engineVersion: string;
  render(request: RenderRequestV1, ports: Readonly<{ jobs: RenderJobPort; store: RenderStorePort }>, signal: AbortSignal): Promise<RenderHostOutcome>;
}

export type ProductionIntakeDeps = Readonly<{
  outbox: IntakeOutboxPort;
  store: ProductionIntakeStore;
  renderer: PrintRenderHost;
  storage: Pick<ProductionArtifactStorage, "put">;
  /** Absent means the runner is CLOSED (D10). */
  rights: RightsDecisionPort | undefined;
  /** The licensed font files, by font asset id. An empty map blocks every text layer (nothing is licensed until the founder decides). */
  licensedFonts: ReadonlyMap<string, LicensedFontV1>;
  /** The brands this deployment may print for. A job for another brand is an exception, never a default (D13). Absent closes the runner; an empty set refuses every job. */
  knownStorefronts: ReadonlySet<string> | undefined;
}>;
type LiveDeps = ProductionIntakeDeps & { rights: RightsDecisionPort; knownStorefronts: ReadonlySet<string> };

// ---- helpers --------------------------------------------------------------------------------------------------------------------------------

const sha256Hex = (text: string) => createHash("sha256").update(text).digest("hex");
const HASH = /^[a-f0-9]{64}$/;
const CODE = /^[A-Z][A-Z0-9_]{1,63}$/;
const codeOf = (error: unknown): string | null => { const code = (error as { code?: unknown } | null)?.code; return typeof code === "string" ? code : null; };
const isDefiner = (error: unknown, ...codes: string[]) => { const code = codeOf(error); return code !== null && codes.includes(code); };
const compareText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const safeCode = (code: string, fallback: string) => (CODE.test(code) ? code : fallback);

/** Same key the renderer re-derives: SHA-256 of the canonical `RenderIdempotencyInputV1`. */
export function renderIdempotencyKeyFor(input: Readonly<{ sceneSha256: string; printProfileId: string; printProfileVersion: string; medusaVariantId: string; outputVariant: RenderOutputVariant; engineVersion: string }>): string {
  return sha256Hex(canonicalJson(RenderIdempotencyInputV1Schema.parse({ schemaVersion: "render-idempotency.v1", ...input })));
}

// ---- verification (no pixels) ----------------------------------------------------------------------------------------------------------

type Verdict = Readonly<{ subject: "asset" | "font"; id: string; sha256: string; verdict: string }>;
const BLOCK_CODE: Readonly<Record<string, string>> = Object.freeze({
  asset_not_found: "ASSET_NOT_FOUND", hash_mismatch: "ASSET_HASH_MISMATCH", scan_quarantined: "ASSET_QUARANTINED", font_unlicensed: "FONT_UNLICENSED",
  rights_denied: "RIGHTS_DENIED", rights_not_decided: "RIGHTS_NOT_DECIDED", rights_invalid: "RIGHTS_INVALID",
});
const BLOCK_ORDER = Object.freeze(["ASSET_NOT_FOUND", "ASSET_HASH_MISMATCH", "ASSET_QUARANTINED", "FONT_UNLICENSED", "RIGHTS_DENIED", "RIGHTS_NOT_DECIDED", "RIGHTS_INVALID"]);
const TRANSIENT_VERDICTS: Readonly<Record<string, { code: string; exhausted: string }>> = Object.freeze({
  scan_pending: { code: "ASSET_SCAN_PENDING", exhausted: "ASSET_VERIFICATION_EXHAUSTED" },
  rights_unavailable: { code: "RIGHTS_UNAVAILABLE", exhausted: "RIGHTS_UNAVAILABLE_EXHAUSTED" },
});

type VisibleSubjects = {
  images: Map<string, { assetId: string; sha256: string }>;
  fonts: Map<string, { fontAssetId: string; fileSha256: string; licenseVersion: string }>;
};
function visibleSubjects(scene: CompositionSceneV1): VisibleSubjects {
  const images: VisibleSubjects["images"] = new Map(), fonts: VisibleSubjects["fonts"] = new Map();
  for (const page of scene.pages) for (const layer of page.layers) {
    if (!layer.visible) continue;
    if (layer.kind === "image") images.set(`${layer.sourceAssetId}\u0000${layer.sourceAssetSha256}`, { assetId: layer.sourceAssetId, sha256: layer.sourceAssetSha256 });
    else fonts.set(`${layer.fontAssetId}\u0000${layer.fontFileSha256}\u0000${layer.fontLicenseVersion}`, { fontAssetId: layer.fontAssetId, fileSha256: layer.fontFileSha256, licenseVersion: layer.fontLicenseVersion });
  }
  return { images, fonts };
}

async function askRights(port: RightsDecisionPort, subject: RightsSubjectV1, storefrontId: string, signal: AbortSignal): Promise<string> {
  let outcome;
  try { outcome = await port.decide({ subject, storefrontId, use: "print" }, signal); } catch { return "rights_unavailable"; }
  if (outcome?.kind !== "decided") return "rights_unavailable";
  const parsed = RightsDecisionV1Schema.safeParse(outcome.value);
  if (!parsed.success) return "rights_invalid";
  const decision = parsed.data;
  const sameSubject = subject.kind === "asset"
    ? decision.subject.kind === "asset" && decision.subject.assetId === subject.assetId && decision.subject.sha256 === subject.sha256
    : decision.subject.kind === "font" && decision.subject.fontId === subject.fontId && decision.subject.fontSha256 === subject.fontSha256;
  if (!sameSubject || decision.storefrontId !== storefrontId || decision.use !== "print") return "rights_invalid";
  if (decision.decision === "approved") return "ok";
  return decision.decision === "denied" ? "rights_denied" : "rights_not_decided";
}

async function verifySources(deps: LiveDeps, job: IntakeJobRecord, scene: CompositionSceneV1, signal: AbortSignal): Promise<Verdict[]> {
  const verdicts: Verdict[] = [];
  const subjects = visibleSubjects(scene);
  for (const image of [...subjects.images.values()].sort((a, b) => compareText(a.assetId + a.sha256, b.assetId + b.sha256))) {
    const row = job.assets.find(asset => asset.assetId === image.assetId);
    let verdict: string;
    if (!row) verdict = "asset_not_found";
    else if (row.sha256 !== image.sha256) verdict = "hash_mismatch";
    else if (row.scanStatus === "quarantined") verdict = "scan_quarantined";
    else if (row.scanStatus !== "clean") verdict = "scan_pending";
    else verdict = await askRights(deps.rights, { kind: "asset", assetId: image.assetId, sha256: image.sha256 }, job.storefrontId, signal);
    verdicts.push({ subject: "asset", id: image.assetId, sha256: image.sha256, verdict });
  }
  for (const font of [...subjects.fonts.values()].sort((a, b) => compareText(a.fontAssetId + a.fileSha256, b.fontAssetId + b.fileSha256))) {
    const licensed = deps.licensedFonts.get(font.fontAssetId);
    let verdict: string;
    if (!licensed || licensed.fileSha256 !== font.fileSha256 || licensed.licenseVersion !== font.licenseVersion) verdict = "font_unlicensed";
    else verdict = await askRights(deps.rights, { kind: "font", fontId: font.fontAssetId, fontSha256: font.fileSha256 }, job.storefrontId, signal);
    verdicts.push({ subject: "font", id: font.fontAssetId, sha256: font.fileSha256, verdict });
  }
  return verdicts;
}

/** Evidence for outcomes that have no S3 report (a source failed verification, or a render was refused). Canonical, no clock, no free text. */
function intakeEvidenceSha256(job: IntakeJobRecord, stage: "verification" | "render", findings: readonly unknown[]): string {
  return sha256Hex(canonicalJson({ schemaVersion: "intake-evidence.v1", stage, jobId: job.jobId, sceneSha256: job.sceneSha256, printProfileId: job.printProfileId, printProfileVersion: job.printProfileVersion, findings }));
}
const evidenceRef = (hash: string) => `intake-evidence:${hash}`;

// ---- rendering ---------------------------------------------------------------------------------------------------------------------------------

/** Typed refusals that mean the job record or the renderer disagree with what S7 verified: a human looks, nothing is "fixed". */
const INTEGRITY_CODES: ReadonlySet<string> = new Set([
  "SCENE_HASH_MISMATCH", "IDEMPOTENCY_KEY_MISMATCH", "SOURCE_SET_MISMATCH", "REPLAY_HASH_MISMATCH", "PROFILE_MISMATCH", "JOB_RECORD_INVALID", "NOT_FOUND",
  "INVALID_RENDER_REQUEST", "SCENE_INVALID",
]);

function allImageHashes(scene: CompositionSceneV1): string[] {
  // Exactly the renderer's own set: every image layer of every page, hidden or not.
  const hashes = new Set<string>();
  for (const page of scene.pages) for (const layer of page.layers) if (layer.kind === "image") hashes.add(layer.sourceAssetSha256);
  return [...hashes].sort();
}

function jobPortFor(job: IntakeJobRecord): RenderJobPort {
  return {
    async resolve(ref) {
      if (ref.jobId !== job.jobId || ref.compositionVersionId !== job.compositionVersionId || ref.printProfileId !== job.printProfileId || ref.printProfileVersion !== job.printProfileVersion) return { kind: "not_found" };
      return { kind: "found", scene: job.scene, sceneSha256: job.sceneSha256, profile: job.profile, medusaVariantId: job.medusaVariantId };
    },
  };
}

/**
 * The store handed to the renderer. It persists NOTHING: the S3 report hash, which both manifests must carry, depends on the decoder's
 * facts that only the render produces. A replay is answered from the durable manifest (so a resumed job never renders twice); a fresh
 * render is held in memory until the report exists, then persisted through `createRenderManifestStore` (object first, manifest second).
 */
function capturingStore(job: IntakeJobRecord, repository: RenderManifestRepository) {
  const views = new Map<string, RenderStoreView>(), held = new Map<string, RenderStoreWrite>();
  const store: RenderStorePort = {
    async get(key) {
      const seen = views.get(key);
      if (seen) return seen;
      const stored = await repository.find(job.jobId, key);
      if (!stored) return null;
      const m = stored.manifest;
      const view: RenderStoreView = {
        result: { schemaVersion: "render-result.v1", state: stored.renderState, artifactManifestId: m.manifestId, sha256: m.artifact.sha256, pxWidth: m.artifact.pxWidth,
          pxHeight: m.artifact.pxHeight, warnings: [...stored.warnings], hardErrors: [...stored.hardErrors], engineVersion: m.engineVersion },
        assetFacts: stored.assetFacts,
      };
      views.set(key, view);
      return view;
    },
    async putOnce(key, write) {
      const existing = views.get(key);
      if (existing) return { kind: "exists", record: existing };
      const view: RenderStoreView = { result: write.result, assetFacts: write.assetFacts };
      views.set(key, view); held.set(key, write);
      return { kind: "stored", record: view };
    },
  };
  return { store, views, held };
}

const ALPHA = new Set(["none", "present", "checkerboard_baked"]);
/** The decoder is trusted to measure and still checked: anything that is not exactly the S3 fact shape is a refusal, never a guess. */
function toPreflightFacts(raw: Record<string, unknown>, scanStatus: PreflightAssetFacts["scanStatus"]): PreflightAssetFacts | null {
  const analysis = raw.analysis as { gradientRisk?: unknown; minStrokePx?: unknown } | null | undefined;
  const analysisOk = analysis === null || (typeof analysis === "object" && typeof analysis.gradientRisk === "boolean"
    && (analysis.minStrokePx === null || (typeof analysis.minStrokePx === "number" && Number.isFinite(analysis.minStrokePx))));
  if (typeof raw.sha256 !== "string" || !HASH.test(raw.sha256) || typeof raw.format !== "string" || !/^[a-z0-9]{1,16}$/.test(raw.format)
    || typeof raw.widthPx !== "number" || !Number.isInteger(raw.widthPx) || typeof raw.heightPx !== "number" || !Number.isInteger(raw.heightPx)
    || typeof raw.pixelsComplete !== "boolean" || typeof raw.animated !== "boolean" || typeof raw.alpha !== "string" || !ALPHA.has(raw.alpha) || !analysisOk) return null;
  return {
    sha256: raw.sha256, format: raw.format, widthPx: raw.widthPx, heightPx: raw.heightPx, scanStatus, pixelsComplete: raw.pixelsComplete, animated: raw.animated,
    alpha: raw.alpha as PreflightAssetFacts["alpha"],
    analysis: analysis === null || analysis === undefined ? null : { gradientRisk: analysis.gradientRisk as boolean, minStrokePx: analysis.minStrokePx as number | null },
  };
}
const factList = (view: RenderStoreView) => [...view.assetFacts].sort((a, b) => compareText(String(a.sha256), String(b.sha256)));

// ---- one job -----------------------------------------------------------------------------------------------------------------------------------------

type LineResult =
  /** The job is at, or was moved to, a state this stage does not own (QA, blocked, cancelled, exception, ...). Acknowledge. */
  | Readonly<{ kind: "done"; state: string }>
  /** Nothing was decided; deliver again later under the attempt cap. `exhausted` is the exception reason used when the cap is reached. */
  | Readonly<{ kind: "retry"; code: string; exhausted: string }>
  /** The MESSAGE is wrong (not the job): dead-letter it, touch no job. */
  | Readonly<{ kind: "poison"; code: string }>;

const RESUMABLE = new Set(["pending_asset_verification", "preflight_pending"]);
const done = (state: string): LineResult => ({ kind: "done", state });

/** Another worker, a cancel or a refund moved the job under us: converge on whatever the job now is. */
async function settle(deps: ProductionIntakeDeps, jobId: string): Promise<LineResult> {
  const now = await deps.store.readJob(jobId);
  if (!now) return { kind: "poison", code: "JOB_NOT_FOUND" };
  return RESUMABLE.has(now.state) ? { kind: "retry", code: "STATE_RACE", exhausted: "INTAKE_ATTEMPTS_EXHAUSTED" } : done(now.state);
}

async function moveToException(deps: ProductionIntakeDeps, jobId: string, reason: string, evidence: string): Promise<LineResult> {
  // Re-read first: a worker that started from a stale read must not push a job another worker has already advanced.
  const current = await deps.store.readJob(jobId);
  if (!current) return { kind: "poison", code: "JOB_NOT_FOUND" };
  if (!RESUMABLE.has(current.state)) return done(current.state);
  try { return done(await deps.store.markException(jobId, reason, evidence)); }
  catch (error) { if (isDefiner(error, "STATE_CONFLICT", "NOT_FOUND")) return settle(deps, jobId); throw error; }
}

/**
 * `occurredAt` is the paid event's `verifiedAt`, not the clock: the body is part of the outbox row's payload hash, so a replay of the same
 * report must be byte-identical (a different timestamp would be an EVENT_CONFLICT that rolls the state change back). The wall-clock time of
 * the decision is the outbox row's own `created_at`. `result` is the job's real outcome, never the report's alone.
 */
function preflightEvent(job: IntakeJobRecord, report: PreflightReportV2, occurredAt: string, correlation: string, result: PreflightReportV2["result"] = report.result): PreflightCompletedEventV1 {
  const key = `preflight_completed:${job.jobId}:${report.reportSha256}`;
  return PreflightCompletedEventV1Schema.parse({
    eventId: key, eventType: "composition.preflight_completed.v1", occurredAt, producer: "vynvori-production", schemaVersion: 1,
    aggregateType: "production_job", aggregateId: job.jobId, correlationId: `intake:${correlation}`.slice(0, 160).replace(/[^A-Za-z0-9._:-]/g, "_"), idempotencyKey: key,
    payload: { productionJobId: job.jobId, storefrontId: job.storefrontId, compositionVersionId: job.compositionVersionId, sceneSha256: job.sceneSha256,
      printProfileId: job.printProfileId, printProfileVersion: job.printProfileVersion, result, reportSha256: report.reportSha256 },
  });
}

/** Records the outcome (and its event) once; a state race converges on the job's current state. */
async function recordOutcome(deps: ProductionIntakeDeps, job: IntakeJobRecord, outcome: IntakePreflightOutcome, event: PreflightCompletedEventV1 | null): Promise<LineResult> {
  try { return done(await deps.store.recordOutcome(job.jobId, outcome, event)); }
  catch (error) { if (isDefiner(error, "STATE_CONFLICT", "NOT_FOUND")) return settle(deps, job.jobId); throw error; }
}

async function ensurePreflightStarted(deps: ProductionIntakeDeps, job: IntakeJobRecord, evidence: string): Promise<"started" | LineResult> {
  if (job.state === "preflight_pending") return "started";
  try { await deps.store.startPreflight(job.jobId, evidence); return "started"; }
  catch (error) { if (isDefiner(error, "STATE_CONFLICT", "NOT_FOUND")) return settle(deps, job.jobId); throw error; }
}

/** A blocked outcome that has no S3 report: the job is moved to `preflight_pending` (the only edge to `preflight_blocked`), then blocked. */
async function blockWithoutReport(deps: ProductionIntakeDeps, job: IntakeJobRecord, reason: string, stage: "verification" | "render", findings: readonly unknown[]): Promise<LineResult> {
  const hash = intakeEvidenceSha256(job, stage, findings);
  const started = await ensurePreflightStarted(deps, job, evidenceRef(hash));
  if (started !== "started") return started;
  return recordOutcome(deps, job, { outcome: "blocked", reportSha256: hash, reason }, null);
}

const factsOf = (issues: readonly PreflightIssueV2[]) => [...issues].map(issue => ({ code: issue.code, zoneId: issue.zoneId, layerId: issue.layerId, detail: issue.detail }))
  .sort((a, b) => compareText(canonicalJson(a), canonicalJson(b)));

async function processJob(deps: LiveDeps, message: IntakeMessage, line: { jobId: string; medusaOrderId: string; storefrontId: string; compositionVersionId: string; sceneSha256: string; verifiedAt: string }, signal: AbortSignal): Promise<LineResult> {
  const loaded = await deps.store.readJob(line.jobId);
  if (!loaded) return { kind: "poison", code: "JOB_NOT_FOUND" };
  let job: IntakeJobRecord = loaded;
  // The event is a pointer; the job is the record. A job that is not the one the event names means the MESSAGE is wrong.
  if (job.medusaOrderId !== line.medusaOrderId || job.compositionVersionId !== line.compositionVersionId || job.sceneSha256 !== line.sceneSha256) return { kind: "poison", code: "EVENT_JOB_MISMATCH" };
  if (!RESUMABLE.has(job.state)) return done(job.state); // duplicate, out-of-order or late: already past this stage, or cancelled, refunded or exception

  const except = (reason: string) => moveToException(deps, job.jobId, reason, evidenceRef(intakeEvidenceSha256(job, "verification", [reason])));
  // D13: a missing or unknown brand is an exception, never a default.
  if (job.storefrontId !== line.storefrontId) return except("STOREFRONT_MISMATCH");
  if (!deps.knownStorefronts.has(job.storefrontId)) return except("STOREFRONT_UNKNOWN");

  const sceneParsed = CompositionSceneV1Schema.safeParse(job.scene);
  if (!sceneParsed.success) return except("JOB_RECORD_INVALID");
  const scene = sceneParsed.data;
  if (preflightSceneSha256(scene) !== job.sceneSha256 || scene.printProfileId !== job.printProfileId || scene.printProfileVersion !== job.printProfileVersion) return except("JOB_RECORD_INVALID");

  // 1. Sources: stored hash, scan state, rights, font licence. Before any render, and without decoding a pixel.
  const verdicts = await verifySources(deps, job, scene, signal);
  const blocker = BLOCK_ORDER.find(code => verdicts.some(verdict => BLOCK_CODE[verdict.verdict] === code));
  if (blocker) return blockWithoutReport(deps, job, blocker, "verification", verdicts.filter(verdict => verdict.verdict !== "ok"));
  const waiting = verdicts.map(verdict => TRANSIENT_VERDICTS[verdict.verdict]).find(entry => entry !== undefined);
  if (waiting) return { kind: "retry", code: waiting.code, exhausted: waiting.exhausted };
  const verificationEvidence = evidenceRef(intakeEvidenceSha256(job, "verification", verdicts));
  const started = await ensurePreflightStarted(deps, job, verificationEvidence);
  if (started !== "started") return started;
  job = { ...job, state: "preflight_pending" }; // the definer moved it; later stages must not start it a second time
  const exceptionNow = (reason: string) => moveToException(deps, job.jobId, reason, verificationEvidence);

  // 2. The profile, before any render: an incomplete one blocks with a real S3 report (it needs no pixel facts).
  let early: PreflightReportV2;
  try { early = runPrintPreflight({ compositionVersionId: job.compositionVersionId, scene, profile: job.profile, assets: new Map(), fonts: deps.licensedFonts, supportedSourceFormats: INTAKE_SOURCE_FORMATS }); }
  catch (error) { if (error instanceof PreflightInputError) return exceptionNow("JOB_RECORD_INVALID"); throw error; }
  if (early.result === "profile_incomplete") {
    return recordOutcome(deps, job, { outcome: "blocked", reportSha256: early.reportSha256, reason: "PROFILE_INCOMPLETE" }, preflightEvent(job, early, line.verifiedAt, message.idempotencyKey));
  }
  // The stored definition hash is the one every manifest binds: a profile whose bytes are not the stored ones is never rendered.
  if (early.profileDefinitionSha256 !== job.profileDefinitionSha256) return exceptionNow("JOB_RECORD_INVALID");
  const sources = allImageHashes(scene);
  if (sources.length === 0) return blockWithoutReport(deps, job, "NO_IMAGE_SOURCE", "render", ["renderer_requires_image_source"]);

  // 3. Render the print master and the QA proof. Same content-hash key on every attempt; a transient outcome decides nothing.
  const capture = capturingStore(job, deps.store.manifests);
  const keys = new Map<RenderOutputVariant, string>();
  for (const variant of ["print_master", "qa_proof"] as const) {
    const key = renderIdempotencyKeyFor({ sceneSha256: job.sceneSha256, printProfileId: job.printProfileId, printProfileVersion: job.printProfileVersion, medusaVariantId: job.medusaVariantId, outputVariant: variant, engineVersion: deps.renderer.engineVersion });
    keys.set(variant, key);
    const request = RenderRequestV1Schema.parse({ schemaVersion: "render-request.v1", jobId: job.jobId, compositionVersionId: job.compositionVersionId, printProfileId: job.printProfileId,
      printProfileVersion: job.printProfileVersion, expectedSourceHashes: sources, outputVariant: variant, idempotencyKey: key });
    let outcome: RenderHostOutcome;
    try { outcome = await deps.renderer.render(request, { jobs: jobPortFor(job), store: capture.store }, signal); }
    catch { return { kind: "retry", code: "RENDER_UNAVAILABLE", exhausted: "RENDER_ATTEMPTS_EXHAUSTED" }; }
    if (outcome.kind === "transient") return { kind: "retry", code: safeCode(outcome.code, "RENDER_UNAVAILABLE"), exhausted: "RENDER_ATTEMPTS_EXHAUSTED" };
    if (outcome.kind === "failed") {
      if (INTEGRITY_CODES.has(outcome.code)) return exceptionNow(safeCode(outcome.code, "RENDER_FAILED"));
      return blockWithoutReport(deps, job, safeCode(outcome.code, "RENDER_FAILED"), "render", [outcome.code]);
    }
    if (outcome.kind === "refused") return blockWithoutReport(deps, job, "RENDER_REFUSED", "render", factsOf(outcome.issues));
    const view = capture.views.get(key);
    if (!view || view.result.sha256 !== outcome.result.sha256) return exceptionNow("RENDER_HOST_CONTRACT");
  }
  const masterKey = keys.get("print_master") as string, proofKey = keys.get("qa_proof") as string;
  const masterView = capture.views.get(masterKey) as RenderStoreView, proofView = capture.views.get(proofKey) as RenderStoreView;

  // 4. The deterministic preflight over what the decoder measured. Both renders saw the same sources, so their facts must agree.
  if (canonicalJson(factList(masterView)) !== canonicalJson(factList(proofView))) return exceptionNow("RENDER_FACTS_MISMATCH");
  const byHash = new Map<string, Record<string, unknown>>();
  for (const fact of masterView.assetFacts) byHash.set(String(fact.sha256), fact);
  const assets = new Map<string, PreflightAssetFacts>();
  for (const image of visibleSubjects(scene).images.values()) {
    const row = job.assets.find(asset => asset.assetId === image.assetId);
    const raw = byHash.get(image.sha256);
    const facts = row && raw ? toPreflightFacts(raw, row.scanStatus) : null;
    if (facts) assets.set(image.assetId, facts);
  }
  let report: PreflightReportV2;
  try { report = runPrintPreflight({ compositionVersionId: job.compositionVersionId, scene, profile: job.profile, assets, fonts: deps.licensedFonts, supportedSourceFormats: INTAKE_SOURCE_FORMATS }); }
  catch (error) { if (error instanceof PreflightInputError) return exceptionNow("JOB_RECORD_INVALID"); throw error; }
  if (report.profileDefinitionSha256 === null) return exceptionNow("JOB_RECORD_INVALID");

  // 4b. The scan state was read at the start and a clean asset can still be quarantined (clean -> quarantined is a legal edge) while the
  //     renders ran. Re-read it before anything is stored; a change is a retry, and the next pass blocks at verification.
  const reread = await deps.store.readJob(job.jobId);
  if (!reread) return { kind: "poison", code: "JOB_NOT_FOUND" };
  if (!RESUMABLE.has(reread.state)) return done(reread.state);
  for (const image of visibleSubjects(scene).images.values()) {
    const row = reread.assets.find(asset => asset.assetId === image.assetId);
    if (!row || row.sha256 !== image.sha256 || row.scanStatus !== "clean") return { kind: "retry", code: "ASSET_SCAN_CHANGED", exhausted: "ASSET_VERIFICATION_EXHAUSTED" };
  }

  // 5. Persist both manifests (object first, then the immutable row), bound to this report. A manifest that already exists under a
  //    DIFFERENT report is a non-reproducible render: a human looks, nothing is overwritten.
  const manifestStore = createRenderManifestStore({ repository: deps.store.manifests, storage: deps.storage,
    job: { productionJobId: job.jobId, storefrontId: job.storefrontId as never, profileDefinitionSha256: report.profileDefinitionSha256, preflightReportSha256: report.reportSha256 } });
  const manifests = new Map<RenderOutputVariant, { id: string; state: "rendered" | "blocked" }>();
  try {
    for (const [variant, key] of [["print_master", masterKey], ["qa_proof", proofKey]] as const) {
      const existing = await deps.store.manifests.find(job.jobId, key);
      if (existing) {
        if (existing.manifest.preflightReportSha256 !== report.reportSha256 || existing.manifest.profileDefinitionSha256 !== report.profileDefinitionSha256) return await exceptionNow("PREFLIGHT_REPLAY_MISMATCH");
        manifests.set(variant, { id: existing.manifest.manifestId, state: existing.renderState });
        continue;
      }
      const held = capture.held.get(key);
      if (!held || held.manifest.outputVariant !== variant) return await exceptionNow("RENDER_HOST_CONTRACT");
      const put = await manifestStore.putOnce(key, held);
      manifests.set(variant, { id: put.record.manifest.manifestId, state: put.record.result.state });
    }
  } catch (error) {
    if (error instanceof ProductionStorageError) {
      if (error.code === "STORAGE_UNAVAILABLE") return { kind: "retry", code: "STORAGE_UNAVAILABLE", exhausted: "RENDER_ATTEMPTS_EXHAUSTED" };
      if (error.code === "JOB_NOT_FOUND") return settle(deps, job.jobId);
      return exceptionNow(error.code === "REPLAY_HASH_MISMATCH" || error.code === "REPLAY_CONTENT_MISMATCH" ? "RENDER_NOT_REPRODUCIBLE" : "JOB_RECORD_INVALID");
    }
    throw error;
  }
  const master = manifests.get("print_master") as { id: string; state: string }, proof = manifests.get("qa_proof") as { id: string; state: string };
  const decisionEvent = (result?: PreflightReportV2["result"]) => preflightEvent(job, report, line.verifiedAt, message.idempotencyKey, result);

  // 6. The decision. Anything but a clean report AND two clean renders is blocked, with the report hash as evidence.
  if (report.result !== "passed") return recordOutcome(deps, job, { outcome: "blocked", reportSha256: report.reportSha256, reason: "PREFLIGHT_HARD_ISSUES" }, decisionEvent());
  if (master.state !== "rendered" || proof.state !== "rendered") return recordOutcome(deps, job, { outcome: "blocked", reportSha256: report.reportSha256, reason: "RENDER_HARD_ERRORS" }, decisionEvent("blocked"));
  try { await deps.store.manifests.link(proof.id, master.id); }
  catch (error) { return exceptionNow(isDefiner(error, "REPLAY_CONTENT_MISMATCH", "BINDING_MISMATCH") ? "RENDER_NOT_REPRODUCIBLE" : "JOB_RECORD_INVALID"); }
  return recordOutcome(deps, job, { outcome: "passed", reportSha256: report.reportSha256, proofManifestId: proof.id, masterManifestId: master.id, evidenceRef: verificationEvidence }, decisionEvent());
}

// ---- the runner --------------------------------------------------------------------------------------------------------------------------------

export type IntakeRunReport =
  | Readonly<{ state: "closed"; reason: "CONFIG" | "RIGHTS_PORT_ABSENT" | "PORT_ABSENT" }>
  | Readonly<{
    state: "ran"; claimed: number; acknowledged: number; retried: number; deadLettered: number; staleClaims: number;
    /** Jobs whose message is spent but whose move to production_exception failed this pass. A message left leased is dead-lettered and tried again at the next claim; one already dead needs an operator (S14 stuck-job detection also finds it). */
    unresolved: readonly string[];
    jobs: readonly Readonly<{ jobId: string; outcome: string }>[];
  }>;

type Settled =
  | Readonly<{ kind: "ack" }>
  | Readonly<{ kind: "retry"; code: string; lines: readonly { jobId: string; exhausted: string }[] }>
  | Readonly<{ kind: "poison"; code: string }>;

async function handleMessage(deps: LiveDeps, message: IntakeMessage, signal: AbortSignal, jobs: { jobId: string; outcome: string }[]): Promise<Settled> {
  const parsed = OrderPaidVerifiedEventV1Schema.safeParse(message.payload);
  if (message.topic !== ORDER_PAID_VERIFIED_TOPIC || !parsed.success || parsed.data.idempotencyKey !== message.idempotencyKey
    || message.aggregateId !== parsed.data.payload.medusaOrderId) return { kind: "poison", code: "MESSAGE_INVALID" };
  const event = parsed.data;
  const retries: { jobId: string; code: string; exhausted: string }[] = [];
  let poison: string | null = null;
  for (const line of event.payload.lines) {
    let result: LineResult, note: string | null = null;
    try {
      result = await processJob(deps, message, { jobId: line.productionJobId, medusaOrderId: event.payload.medusaOrderId, storefrontId: event.payload.storefrontId,
        compositionVersionId: line.compositionVersionId, sceneSha256: line.sceneSha256, verifiedAt: event.payload.verifiedAt }, signal);
    } catch (error) {
      // The class name only (never the message, which may carry ids or query text) so an operator can tell a bug from an outage.
      const name = error instanceof Error && /^[A-Za-z0-9]{1,40}$/.test(error.name) ? error.name : "unknown";
      result = { kind: "retry", code: "INTAKE_UNEXPECTED", exhausted: "INTAKE_ATTEMPTS_EXHAUSTED" };
      note = `error:${name}`;
    }
    jobs.push({ jobId: line.productionJobId, outcome: note ?? (result.kind === "done" ? result.state : `${result.kind}:${result.code}`) });
    if (result.kind === "retry") retries.push({ jobId: line.productionJobId, code: result.code, exhausted: result.exhausted });
    else if (result.kind === "poison") poison ??= result.code;
  }
  // Precedence: a line that may still succeed keeps the message alive; only then does a wrong message die.
  if (retries.length > 0) return { kind: "retry", code: (retries[0] as { code: string }).code, lines: retries };
  if (poison !== null) return { kind: "poison", code: poison };
  return { kind: "ack" };
}

/** The attempt cap was reached: the job stops waiting and a human sees it (never a silent stall). A job that moved on meanwhile is left alone. */
async function exhaust(deps: ProductionIntakeDeps, jobId: string, reason: string): Promise<void> {
  const job = await deps.store.readJob(jobId);
  if (!job || !RESUMABLE.has(job.state)) return;
  await moveToException(deps, jobId, safeCode(reason, "INTAKE_ATTEMPTS_EXHAUSTED"), evidenceRef(intakeEvidenceSha256(job, "verification", [reason])));
}

/** Tries to exhaust every job; the ones that could not be moved are returned (never thrown, so one failure does not hide the others). */
async function exhaustAll(deps: ProductionIntakeDeps, lines: readonly { jobId: string; exhausted: string }[]): Promise<string[]> {
  const failed: string[] = [];
  for (const line of lines) { try { await exhaust(deps, line.jobId, line.exhausted); } catch { failed.push(line.jobId); } }
  return failed;
}

/**
 * ONE pass of the in-process claim-and-ack runner (G-08): claim up to `batchLimit` due `commerce.order_paid_verified.v1` messages
 * (topic-filtered, so another consumer's messages are never leased or failed by this one), process every line of each, and acknowledge
 * only when every line has converged. The operator reconciler command calls it repeatedly; there is no network dispatcher and no loop here.
 */
export async function runProductionIntake(deps: ProductionIntakeDeps, configState: IntakeConfigState, signal: AbortSignal): Promise<IntakeRunReport> {
  if (configState.state !== "open") return { state: "closed", reason: "CONFIG" };
  if (!deps.rights) return { state: "closed", reason: "RIGHTS_PORT_ABSENT" };
  if (!deps.renderer || !deps.store || !deps.storage || !deps.outbox || !deps.knownStorefronts || !(deps.licensedFonts instanceof Map)) return { state: "closed", reason: "PORT_ABSENT" };
  if (!(signal instanceof AbortSignal)) throw new TypeError("production intake needs an AbortSignal");
  const config = configState.config, live = deps as LiveDeps;
  const { claimed, deadLettered: spent } = await deps.outbox.claim({ topics: [ORDER_PAID_VERIFIED_TOPIC], limit: config.batchLimit, leaseSeconds: config.leaseSeconds, maxAttempts: config.maxAttempts });
  const jobs: { jobId: string; outcome: string }[] = [];
  const unresolved: string[] = [];
  let acknowledged = 0, retried = 0, deadLettered = 0, staleClaims = 0;
  // Messages whose attempts were spent before this pass: already dead-lettered by the claim, so their jobs are moved to exception now.
  for (const message of spent) {
    deadLettered += 1;
    const parsed = OrderPaidVerifiedEventV1Schema.safeParse(message.payload);
    if (parsed.success) unresolved.push(...await exhaustAll(live, parsed.data.payload.lines.map(line => ({ jobId: line.productionJobId, exhausted: "INTAKE_ATTEMPTS_EXHAUSTED" }))));
  }
  for (const message of claimed) {
    const settled = await handleMessage(live, message, signal, jobs);
    try {
      if (settled.kind === "ack") { await deps.outbox.ack(message.id, message.claimToken); acknowledged += 1; continue; }
      if (settled.kind === "retry" && message.attempts >= config.maxAttempts) {
        // This delivery is the last one: stop the jobs waiting BEFORE the message is dead-lettered. If a job cannot be moved now, the message is
        // left leased: its lease lapses, the next claim dead-letters it and hands it back, and the move is tried again.
        const failed = await exhaustAll(live, settled.lines);
        if (failed.length > 0) { unresolved.push(...failed); continue; }
      }
      const failed = await deps.outbox.fail(message.id, message.claimToken, {
        retryAfterSeconds: config.retryAfterSeconds, errorCode: settled.code,
        // A poison message is dead-lettered at once by naming the attempts it has already used as the cap.
        maxAttempts: settled.kind === "poison" ? message.attempts : config.maxAttempts,
      });
      if (failed === "dead") deadLettered += 1; else retried += 1;
    } catch (error) {
      if (codeOf(error) === "STALE_CLAIM") { staleClaims += 1; continue; } // the lease expired and another worker owns the message now
      throw error;
    }
  }
  return { state: "ran", claimed: claimed.length, acknowledged, retried, deadLettered, staleClaims, unresolved, jobs };
}
