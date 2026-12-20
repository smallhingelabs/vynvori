import "server-only";
import {
  PreflightIssueV2Schema, PrintManifestV1Schema, type PreflightIssueV2, type PrintManifestV1,
} from "@vynvori/contracts/production-internal";

/**
 * Render artifact manifests, lineage and proof grants (M5 S5; ADR-0031 S5 addendum). It talks to production 0003
 * (`vynvori_production.render_artifact_manifests`, `render_artifact_lineage`, `render_manifest_pairs`, `render_proof_grants`).
 *
 * Rules this module cannot loosen:
 *  - A manifest is immutable and has ONE writer, the definer `record_render_manifest`. It is idempotent on (job, render key): identical
 *    content returns the stored manifest, the same key with a different artifact hash is `REPLAY_HASH_MISMATCH`, any other difference
 *    is `REPLAY_CONTENT_MISMATCH`. The database, not the caller, decides the storefront, version, scene and profile of a manifest (they
 *    must equal the job's own) and checks the lineage originals against the frozen version's source assets.
 *  - The bytes are not here. Only the SHA-256 and size are; the private object is written first by `production-storage.ts`.
 *  - A proof grant is issued only for a rendered QA proof of a job the caller owns and is single use. Every refusal (wrong owner, a
 *    print master, a blocked render, unknown id, expired, spent, wrong token) is the same `null`: there is no oracle and a print
 *    master can never be granted.
 *
 * No value has a default: the grant TTL is a founder value the caller passes in (unset closes there). The caller supplies a `query`
 * (a pg Pool or PoolClient); this module opens no connection and reads no environment.
 */
type Query = { query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }> };

export type RenderManifestErrorCode =
  | "MANIFEST_INVALID" | "JOB_NOT_FOUND" | "REPLAY_HASH_MISMATCH" | "REPLAY_CONTENT_MISMATCH" | "BINDING_MISMATCH" | "GRANT_INVALID";
export class RenderManifestError extends Error {
  constructor(readonly code: RenderManifestErrorCode) { super(code); this.name = "RenderManifestError"; }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HASH = /^[0-9a-f]{64}$/;
const isHash = (value: unknown): value is string => typeof value === "string" && HASH.test(value);
const sortedUnique = (hashes: readonly string[]) => hashes.every((hash, index) => index === 0 || (hashes[index - 1] as string) < hash);
const PLACEHOLDER_ID = "00000000-0000-4000-8000-000000000000", PLACEHOLDER_AT = "1970-01-01T00:00:00.000Z";
const IssueListSchema = PreflightIssueV2Schema.array();

/** What a render produced, ready to persist. `manifest` is `PrintManifestV1` without the two database-assigned fields. */
export type RenderManifestInput = Readonly<{
  manifest: Omit<PrintManifestV1, "manifestId" | "createdAt">;
  /** Size of the stored PNG, bytes. */
  artifactBytes: number;
  /** Decoder facts per source asset, as the renderer returned them (each carries its `sha256`). */
  assetFacts: readonly Record<string, unknown>[];
  warnings: readonly PreflightIssueV2[];
  hardErrors: readonly PreflightIssueV2[];
}>;

export type StoredRenderManifest = Readonly<{
  manifest: PrintManifestV1;
  artifactBytes: number;
  renderState: "rendered" | "blocked";
  assetFacts: readonly Record<string, unknown>[];
  warnings: readonly PreflightIssueV2[];
  hardErrors: readonly PreflightIssueV2[];
}>;

function validate(input: unknown): { value: RenderManifestInput; manifest: PrintManifestV1 } {
  const candidate = input as Partial<RenderManifestInput> | null;
  if (!candidate || typeof candidate !== "object") throw new RenderManifestError("MANIFEST_INVALID");
  const parsed = PrintManifestV1Schema.safeParse({ ...(candidate.manifest as object), manifestId: PLACEHOLDER_ID, createdAt: PLACEHOLDER_AT });
  const warnings = IssueListSchema.safeParse(candidate.warnings), hardErrors = IssueListSchema.safeParse(candidate.hardErrors);
  if (!parsed.success || !warnings.success || !hardErrors.success) throw new RenderManifestError("MANIFEST_INVALID");
  const manifest = parsed.data;
  const facts = candidate.assetFacts;
  if (!Number.isSafeInteger(candidate.artifactBytes) || (candidate.artifactBytes as number) < 1) throw new RenderManifestError("MANIFEST_INVALID");
  if (!Array.isArray(facts) || !facts.every(fact => fact !== null && typeof fact === "object" && !Array.isArray(fact) && isHash((fact as { sha256?: unknown }).sha256))) throw new RenderManifestError("MANIFEST_INVALID");
  if (!sortedUnique(manifest.lineage.derivativeSha256s)) throw new RenderManifestError("MANIFEST_INVALID");
  if (warnings.data.some(item => item.severity !== "advisory") || hardErrors.data.some(item => item.severity !== "hard")) throw new RenderManifestError("MANIFEST_INVALID");
  return { value: candidate as RenderManifestInput, manifest };
}

/** Maps the definer's deliberate refusals to typed errors; anything else (a dropped connection, a deadlock) is the caller's to see unchanged. */
function mapDatabaseError(error: unknown): never {
  const { code, message } = (error ?? {}) as { code?: string; message?: string };
  if (code === "23505" && typeof message === "string") {
    if (message.startsWith("REPLAY_HASH_MISMATCH")) throw new RenderManifestError("REPLAY_HASH_MISMATCH");
    if (message.startsWith("REPLAY_CONTENT_MISMATCH")) throw new RenderManifestError("REPLAY_CONTENT_MISMATCH");
  }
  if (code === "23503") throw new RenderManifestError("JOB_NOT_FOUND");
  if (code === "23514") throw new RenderManifestError("BINDING_MISMATCH");
  throw error;
}

export type RecordedManifest = Readonly<{ manifestId: string; created: boolean }>;

/** The one write path. Validates the shape strictly, then calls the definer; the database re-checks every binding against the job. */
export async function recordRenderManifest(db: Query, input: unknown): Promise<RecordedManifest> {
  const { value, manifest } = validate(input);
  const a = manifest.artifact;
  try {
    const result = await db.query(
      "SELECT manifest_id, created FROM vynvori_production.record_render_manifest($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21::jsonb,$22::jsonb,$23::jsonb,$24::jsonb,$25::text[],$26::text[])",
      [manifest.productionJobId, manifest.outputVariant, manifest.storefrontId, manifest.compositionVersionId, manifest.sceneSha256, manifest.printProfileId,
        manifest.printProfileVersion, manifest.profileDefinitionSha256, manifest.preflightReportSha256, manifest.renderIdempotencyKey, manifest.engineVersion,
        a.sha256, value.artifactBytes, a.pxWidth, a.pxHeight, a.widthMm, a.heightMm, a.hasAlpha, a.colourProfile, a.coveragePpm,
        JSON.stringify(manifest.rasterLayers), JSON.stringify(value.assetFacts), JSON.stringify(value.warnings), JSON.stringify(value.hardErrors),
        [...manifest.lineage.originalSha256s], [...manifest.lineage.derivativeSha256s]]);
    const row = result.rows[0];
    if (!row || typeof row.manifest_id !== "string") throw new RenderManifestError("MANIFEST_INVALID");
    return { manifestId: row.manifest_id, created: row.created === true };
  } catch (error) { return mapDatabaseError(error); }
}

/** Links a QA proof to the print master rendered beside it (same job, scene, profile, engine). Idempotent. */
export async function linkProofToMaster(db: Query, proofManifestId: string, masterManifestId: string): Promise<boolean> {
  if (!UUID.test(String(proofManifestId)) || !UUID.test(String(masterManifestId))) throw new RenderManifestError("MANIFEST_INVALID");
  try {
    const result = await db.query("SELECT vynvori_production.link_render_manifests($1,$2) AS created", [proofManifestId, masterManifestId]);
    return result.rows[0]?.created === true;
  } catch (error) { return mapDatabaseError(error); }
}

const SELECT = `SELECT m.*, COALESCE((SELECT array_agg(l.ref_sha256 ORDER BY l.ref_sha256 COLLATE "C") FROM vynvori_production.render_artifact_lineage l WHERE l.manifest_id = m.id AND l.relation = 'original'), ARRAY[]::text[]) AS originals,
  COALESCE((SELECT array_agg(l.ref_sha256 ORDER BY l.ref_sha256 COLLATE "C") FROM vynvori_production.render_artifact_lineage l WHERE l.manifest_id = m.id AND l.relation = 'derivative'), ARRAY[]::text[]) AS derivatives
  FROM vynvori_production.render_artifact_manifests m`;

function fromRow(row: Record<string, unknown>): StoredRenderManifest {
  const created = row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at);
  const manifest = PrintManifestV1Schema.parse({
    schemaVersion: "print-manifest.v1", manifestId: row.id, productionJobId: row.production_job_id, storefrontId: row.storefront_id, outputVariant: row.output_variant,
    compositionVersionId: row.composition_version_id, sceneSha256: row.scene_sha256, printProfileId: row.print_profile_id, printProfileVersion: row.print_profile_version,
    profileDefinitionSha256: row.profile_definition_sha256, preflightReportSha256: row.preflight_report_sha256, renderIdempotencyKey: row.render_idempotency_key,
    engineVersion: row.engine_version, lineage: { originalSha256s: row.originals, derivativeSha256s: row.derivatives },
    artifact: { sha256: row.artifact_sha256, format: "png", pxWidth: row.px_width, pxHeight: row.px_height, widthMm: row.width_mm, heightMm: row.height_mm, hasAlpha: row.has_alpha, colourProfile: row.colour_profile, coveragePpm: row.coverage_ppm },
    rasterLayers: row.raster_layers, createdAt: created,
  });
  return {
    manifest, artifactBytes: Number(row.artifact_bytes), renderState: row.render_state === "blocked" ? "blocked" : "rendered",
    assetFacts: row.asset_facts as Record<string, unknown>[], warnings: IssueListSchema.parse(row.warnings), hardErrors: IssueListSchema.parse(row.hard_errors),
  };
}

export async function getRenderManifest(db: Query, manifestId: string): Promise<StoredRenderManifest | null> {
  if (!UUID.test(String(manifestId))) return null;
  const result = await db.query(`${SELECT} WHERE m.id = $1`, [manifestId]);
  return result.rows[0] ? fromRow(result.rows[0]) : null;
}
export async function findRenderManifest(db: Query, productionJobId: string, renderIdempotencyKey: string): Promise<StoredRenderManifest | null> {
  if (!UUID.test(String(productionJobId)) || !isHash(renderIdempotencyKey)) return null;
  const result = await db.query(`${SELECT} WHERE m.production_job_id = $1 AND m.render_idempotency_key = $2`, [productionJobId, renderIdempotencyKey]);
  return result.rows[0] ? fromRow(result.rows[0]) : null;
}
/** The QA proof paired with a print master, or the master paired with a proof; `null` when not linked. */
export async function getPairedManifestId(db: Query, manifestId: string): Promise<string | null> {
  if (!UUID.test(String(manifestId))) return null;
  const result = await db.query(
    "SELECT proof_manifest_id, master_manifest_id FROM vynvori_production.render_manifest_pairs WHERE proof_manifest_id = $1 OR master_manifest_id = $1", [manifestId]);
  const row = result.rows[0];
  if (!row) return null;
  return String(row.proof_manifest_id === manifestId ? row.master_manifest_id : row.proof_manifest_id);
}

// ---- proof grants ------------------------------------------------------------------------------------------------------------------

export type IssuedGrant = Readonly<{ grantId: string; expiresAt: Date }>;
export type GrantedArtifact = Readonly<{ artifactSha256: string; artifactBytes: number }>;

/**
 * Stores only the token's SHA-256. `null` for every refusal. The TTL is whole seconds and a founder value: an unset or non-positive TTL
 * is the caller's closed state and never reaches here as "no expiry" (the definer rejects it too).
 */
export async function issueProofGrant(db: Query, input: { grantId: string; tokenHash: string; manifestId: string; ownerUserId: string; ttlSeconds: number }): Promise<IssuedGrant | null> {
  if (!UUID.test(String(input?.grantId)) || !isHash(input?.tokenHash) || !UUID.test(String(input?.manifestId)) || !UUID.test(String(input?.ownerUserId))
      || !Number.isSafeInteger(input?.ttlSeconds) || input.ttlSeconds < 1) throw new RenderManifestError("GRANT_INVALID");
  const result = await db.query("SELECT grant_id, expires_at FROM vynvori_production.issue_render_proof_grant($1,$2,$3,$4,$5)",
    [input.grantId, input.tokenHash, input.manifestId, input.ownerUserId, input.ttlSeconds]);
  const row = result.rows[0];
  return row ? { grantId: String(row.grant_id), expiresAt: row.expires_at as Date } : null;
}

const grantArgs = (tokenHash: string, manifestId: string, ownerUserId: string) => isHash(tokenHash) && UUID.test(String(manifestId)) && UUID.test(String(ownerUserId));
const asGranted = (row: Record<string, unknown> | undefined): GrantedArtifact | null => row ? { artifactSha256: String(row.artifact_sha256), artifactBytes: Number(row.artifact_bytes) } : null;

/** Read-only: true to the same conditions `consumeProofGrant` repeats atomically. Spends nothing. */
export async function validateProofGrant(db: Query, tokenHash: string, manifestId: string, ownerUserId: string): Promise<GrantedArtifact | null> {
  if (!grantArgs(tokenHash, manifestId, ownerUserId)) return null;
  return asGranted((await db.query("SELECT artifact_sha256, artifact_bytes FROM vynvori_production.validate_render_proof_grant($1,$2,$3)", [tokenHash, manifestId, ownerUserId])).rows[0]);
}
/** One atomic UPDATE: exactly one concurrent caller wins; a different owner or a wrong token gets `null` and leaves the grant spendable. */
export async function consumeProofGrant(db: Query, tokenHash: string, manifestId: string, ownerUserId: string): Promise<GrantedArtifact | null> {
  if (!grantArgs(tokenHash, manifestId, ownerUserId)) return null;
  return asGranted((await db.query("SELECT artifact_sha256, artifact_bytes FROM vynvori_production.consume_render_proof_grant($1,$2,$3)", [tokenHash, manifestId, ownerUserId])).rows[0]);
}
