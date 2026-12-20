import "server-only";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { crc32 } from "node:zlib";
import { S3Client, PutObjectCommand, GetObjectCommand, HeadObjectCommand } from "@aws-sdk/client-s3";
import { required, type InfraEnv } from "@vynvori/shared/infrastructure";
import {
  RenderResultV1Schema, type PreflightIssueV2, type PrintManifestV1, type RenderOutputVariant, type RenderResultV1,
} from "@vynvori/contracts/production-internal";
import { r2Target } from "./storage";

/**
 * Private, write-once, content-addressed print artifacts and their manifests (M5 S5; ADR-0031 D7 and the S5 addendum).
 *
 * What this module guarantees, and what it leaves to later steps:
 *  - KEYS. An object key is a pure function of the variant and the artifact's SHA-256 (`private/production/v1/master|proof/<sha256>`).
 *    It holds no user id, order id, job id or customer-chosen text, so there is nothing to guess and nothing to enumerate; masters and
 *    proofs sit under different prefixes so storage permissions can differ. No URL is ever issued: bytes go through the server.
 *  - WRITE-ONCE. `If-None-Match: *`; a lost acknowledgement is accepted on retry only when the stored object is verifiably the same bytes
 *    (hash, size and kind metadata). A foreign object at a key is never overwritten or trusted.
 *  - PNG ONLY, METADATA-FREE. Every artifact must be a structurally valid PNG whose chunk list is limited to the pixel-describing chunks
 *    below. EXIF, text, time and unknown chunks are refused on write and again before a proof is served, so a public derivative cannot
 *    carry location or camera data.
 *  - ONE MANIFEST PER (JOB, RENDER KEY). `createRenderManifestStore` implements the renderer's `store` port for one job: the object is
 *    written first (an orphan is harmless: same bytes, same key), then the immutable manifest. A replay under the same key with a
 *    different artifact hash is `REPLAY_HASH_MISMATCH` and nothing is written.
 *  - PROOF GRANTS. `createProofGrantService` mints an owner-bound, single-use, short-lived grant for a rendered QA proof and redeems
 *    it in the C6 order (validate, fetch and verify the bytes, then consume), so a storage failure never burns a grant. The customer
 *    path here can only name the `qa_proof` variant; there is no function in this file that serves a print master to a customer.
 *
 * Not decided here (founder values or later steps): the grant lifetime (`ttlSeconds`, unset closes minting), which bucket holds these
 * objects in a real deployment (this reuses the M2 R2 target resolution and adds no environment key), and WHEN a customer may see a
 * proof (job state is S6/S10's gate: it must be checked before `mint` is called).
 */
export type ProductionStorageErrorCode =
  | "ARTIFACT_INVALID" | "KEY_INVALID" | "STORAGE_UNAVAILABLE" | "RECORD_INVALID" | "REPLAY_HASH_MISMATCH" | "REPLAY_CONTENT_MISMATCH" | "BINDING_MISMATCH" | "JOB_NOT_FOUND"
  | "CLOSED" | "NOT_FOUND";
export class ProductionStorageError extends Error {
  constructor(readonly code: ProductionStorageErrorCode) { super(code); this.name = "ProductionStorageError"; }
}
const REPOSITORY_CODES: readonly string[] = ["REPLAY_HASH_MISMATCH", "REPLAY_CONTENT_MISMATCH", "BINDING_MISMATCH", "JOB_NOT_FOUND"];
/** A typed refusal from the repository keeps its meaning; anything else is passed on untouched. */
function rethrowTyped(error: unknown): never {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && REPOSITORY_CODES.includes(code)) throw new ProductionStorageError(code as ProductionStorageErrorCode);
  throw error;
}

const HASH = /^[a-f0-9]{64}$/;
const sha256Hex = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

// ---- keys ---------------------------------------------------------------------------------------------------------------------------

const SEGMENT: Readonly<Record<RenderOutputVariant, string>> = { print_master: "master", qa_proof: "proof" };
/** Opaque by construction: the variant and the content hash, nothing else. */
export function productionObjectKey(variant: RenderOutputVariant, sha256: string): string {
  if (!Object.hasOwn(SEGMENT, variant) || typeof sha256 !== "string" || !HASH.test(sha256)) throw new ProductionStorageError("KEY_INVALID");
  return `private/production/v1/${SEGMENT[variant]}/${sha256}`;
}

// ---- PNG inspection (pure) ----------------------------------------------------------------------------------------------------------

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** Pixel-describing chunks only. Anything else (eXIf, tEXt, zTXt, iTXt, tIME, sPLT, acTL, an unknown private chunk) is refused. */
const FIXED_CHUNK_LENGTH: Readonly<Record<string, number>> = Object.freeze({ sRGB: 1, gAMA: 4, cHRM: 32, pHYs: 9 });
/** Structural bound on an embedded colour profile name plus data; the PNG spec has no limit, this is a safety ceiling, not a product value. */
const MAX_ICCP_BYTES = 65_536;
const PNG_COLOUR_DEPTHS: Readonly<Record<number, readonly number[]>> = Object.freeze({ 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] });
export const PNG_ALLOWED_CHUNKS: readonly string[] = Object.freeze(["IHDR", "PLTE", "IDAT", "IEND", "tRNS", "sRGB", "gAMA", "cHRM", "pHYs", "iCCP"]);

/**
 * Structural PNG check: signature, every chunk's length and CRC, IHDR first and once, contiguous IDAT, IEND last with no trailing bytes,
 * and only allow-listed chunks. Returns the IHDR dimensions. It does not decode pixels and is not a virus scan.
 */
export function inspectPngArtifact(bytes: Uint8Array): { width: number; height: number; chunks: readonly string[] } {
  const bad = (): never => { throw new ProductionStorageError("ARTIFACT_INVALID"); };
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (data.length < PNG_SIGNATURE.length + 12 || !data.subarray(0, 8).equals(PNG_SIGNATURE)) return bad();
  let offset = 8, width = 0, height = 0, idatState: "none" | "open" | "closed" = "none", ended = false, sawPalette = false;
  const seenAncillary = new Set<string>();
  const chunks: string[] = [];
  while (offset < data.length) {
    if (ended || offset + 12 > data.length) return bad();
    const length = data.readUInt32BE(offset);
    const end = offset + 12 + length;
    if (length > 0x7fffffff || end > data.length) return bad();
    const type = data.toString("latin1", offset + 4, offset + 8);
    if (!/^[A-Za-z]{4}$/.test(type) || !PNG_ALLOWED_CHUNKS.includes(type)) return bad();
    if (crc32(data.subarray(offset + 4, offset + 8 + length)) !== data.readUInt32BE(offset + 8 + length)) return bad();
    if (chunks.length === 0) {
      if (type !== "IHDR" || length !== 13) return bad();
      width = data.readUInt32BE(offset + 8); height = data.readUInt32BE(offset + 12);
      if (width < 1 || height < 1 || width > 0x7fffffff || height > 0x7fffffff) return bad();
      const depth = data[offset + 16], colour = data[offset + 17];
      if (!(PNG_COLOUR_DEPTHS[colour ?? -1] ?? []).includes(depth ?? -1) || data[offset + 18] !== 0 || data[offset + 19] !== 0 || (data[offset + 20] ?? 2) > 1) return bad();
    } else if (type === "IHDR") return bad();
    // Allowed ancillary chunks carry only what their name says: fixed sizes, once each, before the pixel data (and before PLTE where PNG
    // requires it). So an allowed chunk name cannot smuggle a free-form payload (metadata, location text) past the allow-list.
    if (type !== "IDAT" && type !== "IEND" && type !== "IHDR" && idatState !== "none") return bad();
    if (type !== "IDAT" && type !== "PLTE" && type !== "IHDR" && type !== "IEND") {
      if (seenAncillary.has(type)) return bad();
      seenAncillary.add(type);
      if (type !== "tRNS" && sawPalette) return bad();
    }
    const fixed = FIXED_CHUNK_LENGTH[type];
    if (fixed !== undefined && length !== fixed) return bad();
    if (type === "PLTE" && (length === 0 || length % 3 !== 0 || length > 768)) return bad();
    if (type === "tRNS" && length > 256) return bad();
    if (type === "iCCP" && length > MAX_ICCP_BYTES) return bad();
    if (type === "IDAT") { if (idatState === "closed") return bad(); idatState = "open"; }
    else if (idatState === "open") idatState = "closed";
    if (type === "PLTE") { if (sawPalette || idatState !== "none") return bad(); sawPalette = true; }
    if (type === "IEND") { if (length !== 0 || idatState === "none") return bad(); ended = true; }
    chunks.push(type);
    offset = end;
  }
  if (!ended) return bad();
  return { width, height, chunks };
}

// ---- object storage -----------------------------------------------------------------------------------------------------------------

type Sender = Pick<S3Client, "send">;
const status = (error: unknown) => (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;

export interface ProductionArtifactStorage {
  /** Write-once. Verifies the hash and the PNG structure first; accepts a retry only when the stored object is the same bytes. */
  put(variant: RenderOutputVariant, sha256: string, bytes: Uint8Array): Promise<void>;
  /** Reads, bounds the read by the recorded size and verifies size, hash, kind metadata and PNG structure before returning. */
  get(variant: RenderOutputVariant, sha256: string, expectedBytes: number): Promise<Uint8Array>;
}

/** Reuses the M2 R2 target (pinned account, `vynvori-staging-*` bucket, jurisdiction endpoint). No delete exists on this adapter. */
export function productionArtifactStorage(env: InfraEnv, sender?: Sender): ProductionArtifactStorage & { close(): void } {
  const { bucket, endpoint } = r2Target(env);
  const client = sender ?? new S3Client({
    endpoint, region: "auto", maxAttempts: 1, requestChecksumCalculation: "WHEN_REQUIRED", responseChecksumValidation: "WHEN_REQUIRED",
    credentials: { accessKeyId: required(env, "M2_R2_ACCESS_KEY_ID"), secretAccessKey: required(env, "M2_R2_SECRET_ACCESS_KEY") },
  });
  const sameObject = (head: { ContentLength?: number | undefined; Metadata?: Record<string, string> | undefined }, variant: RenderOutputVariant, sha256: string, size: number) =>
    head.Metadata?.sha256 === sha256 && head.Metadata?.kind === variant && head.ContentLength === size;
  return {
    async put(variant, sha256, bytes) {
      const key = productionObjectKey(variant, sha256);
      if (sha256Hex(bytes) !== sha256) throw new ProductionStorageError("ARTIFACT_INVALID");
      inspectPngArtifact(bytes);
      try {
        await client.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: bytes, ContentLength: bytes.byteLength, ContentType: "image/png", IfNoneMatch: "*", Metadata: { sha256, kind: variant } }), { abortSignal: AbortSignal.timeout(20000) });
      } catch (error) {
        if (status(error) !== 412) throw new ProductionStorageError("STORAGE_UNAVAILABLE");
        // Present already (a retry after a lost acknowledgement). Accept ONLY if it is verifiably the same bytes.
        let head;
        try { head = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }), { abortSignal: AbortSignal.timeout(5000) }); }
        catch { throw new ProductionStorageError("STORAGE_UNAVAILABLE"); }
        if (!sameObject(head, variant, sha256, bytes.byteLength)) throw new ProductionStorageError("ARTIFACT_INVALID");
      }
    },
    async get(variant, sha256, expectedBytes) {
      const key = productionObjectKey(variant, sha256);
      if (!Number.isSafeInteger(expectedBytes) || expectedBytes < 1) throw new ProductionStorageError("ARTIFACT_INVALID");
      const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 20000);
      try {
        const result = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }), { abortSignal: controller.signal });
        if (!sameObject(result, variant, sha256, expectedBytes)) throw new ProductionStorageError("ARTIFACT_INVALID");
        const chunks: Uint8Array[] = []; let total = 0;
        for await (const chunk of result.Body as unknown as AsyncIterable<Uint8Array>) {
          total += chunk.byteLength; if (total > expectedBytes) throw new ProductionStorageError("ARTIFACT_INVALID"); chunks.push(chunk);
        }
        const bytes = Buffer.concat(chunks);
        if (bytes.byteLength !== expectedBytes || sha256Hex(bytes) !== sha256) throw new ProductionStorageError("ARTIFACT_INVALID");
        inspectPngArtifact(bytes);
        return bytes;
      } catch (error) {
        throw error instanceof ProductionStorageError ? error : new ProductionStorageError("STORAGE_UNAVAILABLE");
      } finally { clearTimeout(timer); controller.abort(); }
    },
    close() { if (!sender) (client as S3Client).destroy(); },
  };
}

// ---- manifest store (the renderer's `store` port, per job) --------------------------------------------------------------------------

/** What the persistence layer must answer (implemented by `@vynvori/db` render-manifests; a fake in unit tests). Typed refusals carry a `code`. */
export type RenderManifestRecordInput = Readonly<{
  manifest: Omit<PrintManifestV1, "manifestId" | "createdAt">;
  artifactBytes: number;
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
export interface RenderManifestRepository {
  record(input: RenderManifestRecordInput): Promise<{ manifestId: string; created: boolean }>;
  find(productionJobId: string, renderIdempotencyKey: string): Promise<StoredRenderManifest | null>;
}

/** The job's own identity, decided by the trusted caller (S7), never by the renderer. The database re-checks it against the job row. */
export type RenderJobContext = Readonly<{
  productionJobId: string; storefrontId: PrintManifestV1["storefrontId"]; profileDefinitionSha256: string; preflightReportSha256: string;
}>;

/** What the renderer hands to `putOnce` (services/image-processing, `store.putOnce(key, record)`). `artifact` is the PNG. */
export type RenderStoreWrite = Readonly<{
  result: RenderResultV1;
  manifest: Readonly<Omit<PrintManifestV1, "manifestId" | "createdAt" | "productionJobId" | "storefrontId" | "profileDefinitionSha256" | "preflightReportSha256">>;
  assetFacts: readonly Record<string, unknown>[];
  artifact: Uint8Array;
}>;
/** What `get` and `putOnce` return. The artifact bytes are not carried: replays need the result, not 20 MB of PNG. */
export type RenderStoreRecord = Readonly<{ result: RenderResultV1; manifest: PrintManifestV1; assetFacts: readonly Record<string, unknown>[] }>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function recordOf(stored: StoredRenderManifest): RenderStoreRecord {
  const m = stored.manifest;
  const result = RenderResultV1Schema.safeParse({
    schemaVersion: "render-result.v1", state: stored.renderState, artifactManifestId: m.manifestId, sha256: m.artifact.sha256, pxWidth: m.artifact.pxWidth,
    pxHeight: m.artifact.pxHeight, warnings: stored.warnings, hardErrors: stored.hardErrors, engineVersion: m.engineVersion,
  });
  if (!result.success) throw new ProductionStorageError("RECORD_INVALID");
  return { result: result.data, manifest: m, assetFacts: stored.assetFacts };
}

export function createRenderManifestStore(deps: { repository: RenderManifestRepository; storage: Pick<ProductionArtifactStorage, "put">; job: RenderJobContext }) {
  const { repository, storage, job } = deps;
  if (!UUID.test(job.productionJobId) || !HASH.test(job.profileDefinitionSha256) || !HASH.test(job.preflightReportSha256) || !/^[a-z][a-z0-9-]{1,30}$/.test(job.storefrontId)) throw new ProductionStorageError("RECORD_INVALID");
  return {
    async get(key: string): Promise<RenderStoreRecord | null> {
      if (typeof key !== "string" || !HASH.test(key)) return null;
      const stored = await repository.find(job.productionJobId, key);
      return stored ? recordOf(stored) : null;
    },
    async putOnce(key: string, write: RenderStoreWrite): Promise<{ kind: "stored" | "exists"; record: RenderStoreRecord }> {
      const parsed = RenderResultV1Schema.safeParse(write?.result);
      if (!parsed.success || typeof key !== "string" || !HASH.test(key) || !(write.artifact instanceof Uint8Array) || write.artifact.byteLength < 1) throw new ProductionStorageError("RECORD_INVALID");
      const result = parsed.data, measured = write.manifest, artifact = measured?.artifact;
      const sha = sha256Hex(write.artifact);
      // The three hashes of the same artifact (the result, the manifest, and the bytes themselves) and the key must agree.
      if (!artifact || measured.renderIdempotencyKey !== key || artifact.sha256 !== sha || result.sha256 !== sha || result.engineVersion !== measured.engineVersion
          || result.pxWidth !== artifact.pxWidth || result.pxHeight !== artifact.pxHeight || artifact.format !== "png") throw new ProductionStorageError("RECORD_INVALID");
      const png = inspectPngArtifact(write.artifact);
      if (png.width !== artifact.pxWidth || png.height !== artifact.pxHeight) throw new ProductionStorageError("ARTIFACT_INVALID");

      // A different artifact under a key this job already holds is refused BEFORE any object is written.
      const existing = await repository.find(job.productionJobId, key);
      if (existing && existing.manifest.artifact.sha256 !== sha) throw new ProductionStorageError("REPLAY_HASH_MISMATCH");

      await storage.put(measured.outputVariant, sha, write.artifact); // object first: an orphan object is the same bytes at the same key
      let recorded: { manifestId: string; created: boolean };
      try {
        recorded = await repository.record({
          manifest: { ...measured, productionJobId: job.productionJobId, storefrontId: job.storefrontId, profileDefinitionSha256: job.profileDefinitionSha256, preflightReportSha256: job.preflightReportSha256 },
          artifactBytes: write.artifact.byteLength, assetFacts: write.assetFacts, warnings: result.warnings, hardErrors: result.hardErrors,
        });
      } catch (error) { return rethrowTyped(error); }
      const stored = await repository.find(job.productionJobId, key);
      if (!stored) throw new ProductionStorageError("RECORD_INVALID");
      return { kind: recorded.created ? "stored" : "exists", record: recordOf(stored) };
    },
  };
}

// ---- proof grants -------------------------------------------------------------------------------------------------------------------

export interface ProofGrantRepository {
  issue(input: { grantId: string; tokenHash: string; manifestId: string; ownerUserId: string; ttlSeconds: number }): Promise<{ grantId: string; expiresAt: Date } | null>;
  validate(tokenHash: string, manifestId: string, ownerUserId: string): Promise<{ artifactSha256: string; artifactBytes: number } | null>;
  consume(tokenHash: string, manifestId: string, ownerUserId: string): Promise<{ artifactSha256: string; artifactBytes: number } | null>;
}
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const tokenHash = (token: string) => createHash("sha256").update(token).digest("hex");

export function createProofGrantService(deps: { repository: ProofGrantRepository; storage: Pick<ProductionArtifactStorage, "get">; ttlSeconds?: number | undefined; randomToken?: () => string }) {
  const { repository, storage } = deps;
  const newToken = deps.randomToken ?? (() => randomBytes(32).toString("base64url"));
  return {
    /** The raw token is returned exactly once and never stored or logged. A refused grant is `NOT_FOUND`, whatever the reason. */
    async mint(manifestId: string, ownerUserId: string): Promise<{ token: string; expiresAt: Date }> {
      if (deps.ttlSeconds === undefined) throw new ProductionStorageError("CLOSED"); // an unset lifetime closes minting, never "no expiry"
      if (!UUID.test(String(manifestId)) || !UUID.test(String(ownerUserId))) throw new ProductionStorageError("NOT_FOUND");
      const token = newToken();
      if (!TOKEN.test(token)) throw new ProductionStorageError("RECORD_INVALID");
      const issued = await repository.issue({ grantId: randomUUID(), tokenHash: tokenHash(token), manifestId, ownerUserId, ttlSeconds: deps.ttlSeconds });
      if (!issued) throw new ProductionStorageError("NOT_FOUND");
      return { token, expiresAt: issued.expiresAt };
    },
    /**
     * C6 order: (1) validate every condition read-only; (2) fetch the PROOF object and verify size, hash and PNG structure BEFORE anything
     * is consumed; (3) consume with one atomic statement that repeats the conditions, so exactly one concurrent caller wins and a leaked
     * token in another principal's hands gets nothing; (4) only then return the bytes. Every refusal is the same NOT_FOUND. The variant is
     * fixed to `qa_proof`: a master cannot be named here.
     */
    async redeem(manifestId: string, ownerUserId: string, token: string): Promise<{ bytes: Uint8Array; sha256: string }> {
      if (!UUID.test(String(manifestId)) || !UUID.test(String(ownerUserId)) || typeof token !== "string" || !TOKEN.test(token)) throw new ProductionStorageError("NOT_FOUND");
      const hash = tokenHash(token);
      const valid = await repository.validate(hash, manifestId, ownerUserId);
      if (!valid) throw new ProductionStorageError("NOT_FOUND");
      let bytes: Uint8Array;
      try { bytes = await storage.get("qa_proof", valid.artifactSha256, valid.artifactBytes); }
      catch { throw new ProductionStorageError("STORAGE_UNAVAILABLE"); }
      if (bytes.byteLength !== valid.artifactBytes || sha256Hex(bytes) !== valid.artifactSha256) throw new ProductionStorageError("STORAGE_UNAVAILABLE");
      const spent = await repository.consume(hash, manifestId, ownerUserId);
      if (!spent || spent.artifactSha256 !== valid.artifactSha256) throw new ProductionStorageError("NOT_FOUND");
      return { bytes, sha256: valid.artifactSha256 };
    },
  };
}
