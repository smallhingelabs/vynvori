import test from "node:test";
import assert from "node:assert/strict";
import { crc32 } from "node:zlib";
import { readFileSync } from "node:fs";
import {
  PNG_ALLOWED_CHUNKS, ProductionStorageError, createProofGrantService, createRenderManifestStore, inspectPngArtifact, productionArtifactStorage, productionObjectKey,
  type RenderManifestRecordInput, type RenderManifestRepository, type RenderStoreWrite, type StoredRenderManifest,
} from "../src/production-storage";
import { png, sha256 } from "./composition-fixtures";

// M5 S5 (ADR-0031 S5 addendum): private artifact storage, manifest store and proof grants. Everything here is SYNTHETIC: fake object
// storage, fake repositories, hand-built PNG bytes. The PostgreSQL half (immutability, ownership, single use) is in packages/db/tests.
const be32 = (n: number) => Buffer.from([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);
const chunk = (type: string, data: Buffer) => { const body = Buffer.concat([Buffer.from(type, "latin1"), data]); return Buffer.concat([be32(data.length), body, be32(crc32(body))]); };
/** Recomputes the IHDR CRC after a test edits an IHDR field, so the check under test is the field and not the checksum. */
const refreshIhdrCrc = (buffer: Buffer) => { const out = Buffer.from(buffer); out.writeUInt32BE(crc32(out.subarray(12, 29)), 29); return out; };
/** Inserts a chunk right before IEND (the last 12 bytes). */
const withChunk = (base: Buffer, type: string, data = Buffer.from("x")) => Buffer.concat([base.subarray(0, base.length - 12), chunk(type, data), base.subarray(base.length - 12)]);
const rejects = (fn: () => unknown, code: string) => assert.throws(fn, (error: unknown) => error instanceof ProductionStorageError && error.code === code, code);
const rejectsAsync = (promise: Promise<unknown>, code: string) => assert.rejects(promise, (error: unknown) => error instanceof ProductionStorageError && error.code === code, code);

const JOB = "0b7f4a52-8d1f-4c8e-9e15-0a3f2f5b7c11", OWNER = "1c8a5b63-9e20-4d9f-8f26-1b4a3a6c8d22", MANIFEST = "2d9b6c74-af31-4eaf-9a37-2c5b4b7d9e33";
const H = (c: string) => c.repeat(64);

test("keys are opaque: a variant and a content hash, never an id, and a bad hash or variant never forms a key", () => {
  const hash = sha256(png());
  assert.equal(productionObjectKey("print_master", hash), `private/production/v1/master/${hash}`);
  assert.equal(productionObjectKey("qa_proof", hash), `private/production/v1/proof/${hash}`);
  assert.notEqual(productionObjectKey("print_master", hash), productionObjectKey("qa_proof", hash), "masters and proofs live under different prefixes");
  for (const key of [productionObjectKey("print_master", hash), productionObjectKey("qa_proof", hash)]) assert.doesNotMatch(key, /[0-9a-f]{8}-[0-9a-f]{4}-/, "no uuid (user, order, job, manifest) in a key");
  for (const bad of ["", "A".repeat(64), "a".repeat(63), "a".repeat(64) + "/../x", "../" + "a".repeat(61)]) rejects(() => productionObjectKey("qa_proof", bad), "KEY_INVALID");
  rejects(() => productionObjectKey("customer_original" as never, hash), "KEY_INVALID");
  rejects(() => productionObjectKey("constructor" as never, hash), "KEY_INVALID");
});

test("PNG inspection accepts pixel chunks and refuses EXIF, text, time and unknown chunks, damage, trailing bytes and truncation", () => {
  const base = png(6, 5);
  assert.deepEqual(inspectPngArtifact(base), { width: 6, height: 5, chunks: ["IHDR", "IDAT", "IEND"] });
  // Allowed ancillary chunks: exact sizes, once each, before the pixel data. A name on the allow-list is not a free payload.
  const early = (type: string, data: Buffer) => Buffer.concat([base.subarray(0, 33), chunk(type, data), base.subarray(33)]);
  for (const [type, size] of [["pHYs", 9], ["sRGB", 1], ["gAMA", 4], ["cHRM", 32], ["tRNS", 6]] as const) {
    assert.ok(inspectPngArtifact(early(type, Buffer.alloc(size))).chunks.includes(type), type);
    rejects(() => inspectPngArtifact(early(type, Buffer.alloc(size === 6 ? 257 : size + 1))), "ARTIFACT_INVALID");
    rejects(() => inspectPngArtifact(withChunk(base, type, Buffer.alloc(size))), "ARTIFACT_INVALID");
  }
  rejects(() => inspectPngArtifact(Buffer.concat([base.subarray(0, 33), chunk("pHYs", Buffer.alloc(9)), chunk("pHYs", Buffer.alloc(9)), base.subarray(33)])), "ARTIFACT_INVALID");
  assert.ok(inspectPngArtifact(early("iCCP", Buffer.from("srgb\0\0data"))).chunks.includes("iCCP"));
  rejects(() => inspectPngArtifact(early("iCCP", Buffer.alloc(65_537))), "ARTIFACT_INVALID");
  rejects(() => inspectPngArtifact(early("PLTE", Buffer.alloc(4))), "ARTIFACT_INVALID");
  rejects(() => inspectPngArtifact(early("PLTE", Buffer.alloc(771))), "ARTIFACT_INVALID");
  const badIhdr = Buffer.from(base); badIhdr[24] = 7; rejects(() => inspectPngArtifact(refreshIhdrCrc(badIhdr)), "ARTIFACT_INVALID");
  assert.ok(!PNG_ALLOWED_CHUNKS.some(type => ["eXIf", "tEXt", "zTXt", "iTXt", "tIME", "sPLT", "acTL", "fcTL", "fdAT"].includes(type)), "no metadata or animation chunk is ever allowed");
  for (const type of ["eXIf", "tEXt", "zTXt", "iTXt", "tIME", "acTL", "abCd", "prVt"]) rejects(() => inspectPngArtifact(withChunk(base, type)), "ARTIFACT_INVALID");
  const damaged = Buffer.from(base); damaged[20] = damaged[20]! ^ 0xff; rejects(() => inspectPngArtifact(damaged), "ARTIFACT_INVALID");
  rejects(() => inspectPngArtifact(Buffer.concat([base, Buffer.from([0])])), "ARTIFACT_INVALID");
  rejects(() => inspectPngArtifact(base.subarray(0, base.length - 5)), "ARTIFACT_INVALID");
  rejects(() => inspectPngArtifact(base.subarray(0, base.length - 12)), "ARTIFACT_INVALID");
  rejects(() => inspectPngArtifact(Buffer.concat([base, chunk("IDAT", Buffer.from("x"))])), "ARTIFACT_INVALID");
  rejects(() => inspectPngArtifact(Buffer.alloc(0)), "ARTIFACT_INVALID");
  rejects(() => inspectPngArtifact(Buffer.from("not a png at all, just text")), "ARTIFACT_INVALID");
  const doubleHeader = Buffer.concat([base.subarray(0, 8), base.subarray(8, 33), base.subarray(8, 33), base.subarray(33)]); rejects(() => inspectPngArtifact(doubleHeader), "ARTIFACT_INVALID");
  const idatGap = Buffer.concat([base.subarray(0, base.length - 12), chunk("pHYs", Buffer.alloc(9)), chunk("IDAT", Buffer.from("x")), base.subarray(base.length - 12)]); rejects(() => inspectPngArtifact(idatGap), "ARTIFACT_INVALID");
  const noIdat = Buffer.concat([base.subarray(0, 33), base.subarray(base.length - 12)]); rejects(() => inspectPngArtifact(noIdat), "ARTIFACT_INVALID");
});

// ---- object storage over a fake S3 -------------------------------------------------------------------------------------------------------
function fakeS3() {
  const objects = new Map<string, { body: Buffer; metadata: Record<string, string>; contentType: string }>();
  const calls: { name: string; key: string }[] = [];
  const err = (statusCode: number) => Object.assign(new Error("s3"), { $metadata: { httpStatusCode: statusCode } });
  const sender = {
    async send(command: { constructor: { name: string }; input: Record<string, unknown> }) {
      const name = command.constructor.name, input = command.input, key = String(input.Key);
      calls.push({ name, key });
      if (name === "PutObjectCommand") {
        if (input.IfNoneMatch === "*" && objects.has(key)) throw err(412);
        objects.set(key, { body: Buffer.from(input.Body as Uint8Array), metadata: input.Metadata as Record<string, string>, contentType: String(input.ContentType) });
        return {};
      }
      const object = objects.get(key);
      if (!object) throw err(404);
      if (name === "HeadObjectCommand") return { ContentLength: object.body.length, Metadata: object.metadata };
      if (name === "GetObjectCommand") return { ContentLength: object.body.length, Metadata: object.metadata, Body: (async function* () { yield object.body; })() };
      throw new Error("unexpected command " + name);
    },
  };
  return { sender, objects, calls };
}
const env = { M2_ENV: "local", M2_R2_ACCOUNT_ID: "a".repeat(32), M2_R2_BUCKET: "vynvori-staging-test" } as never;

test("storage is write-once and content-addressed: IfNoneMatch, hash and kind metadata, same-bytes retry accepted, anything else refused", async () => {
  const s3 = fakeS3(), storage = productionArtifactStorage(env, s3.sender as never);
  const bytes = png(8, 8), hash = sha256(bytes), key = productionObjectKey("qa_proof", hash);
  await storage.put("qa_proof", hash, bytes);
  const stored = s3.objects.get(key)!;
  assert.equal(stored.contentType, "image/png");
  assert.deepEqual(stored.metadata, { sha256: hash, kind: "qa_proof" });
  await storage.put("qa_proof", hash, bytes); // a retry after a lost acknowledgement: 412, then verified as the same bytes
  assert.equal(s3.calls.filter(call => call.name === "PutObjectCommand").length, 2);
  assert.ok(s3.calls.every(call => call.key === key), "only one key is ever touched");
  // A foreign object at the key (other bytes, other kind) is preserved and the write is refused, never accepted as ours.
  const foreign = fakeS3(); foreign.objects.set(key, { body: Buffer.from("other"), metadata: { sha256: hash, kind: "qa_proof" }, contentType: "image/png" });
  await rejectsAsync(productionArtifactStorage(env, foreign.sender as never).put("qa_proof", hash, bytes), "ARTIFACT_INVALID");
  assert.equal(foreign.objects.get(key)!.body.toString(), "other");
  const kindClash = fakeS3(); kindClash.objects.set(key, { body: bytes, metadata: { sha256: hash, kind: "print_master" }, contentType: "image/png" });
  await rejectsAsync(productionArtifactStorage(env, kindClash.sender as never).put("qa_proof", hash, bytes), "ARTIFACT_INVALID");
  // Nothing invalid is written at all.
  const none = fakeS3(), guarded = productionArtifactStorage(env, none.sender as never);
  await rejectsAsync(guarded.put("qa_proof", H("a"), bytes), "ARTIFACT_INVALID");
  const withExif = withChunk(bytes, "eXIf"); await rejectsAsync(guarded.put("qa_proof", sha256(withExif), withExif), "ARTIFACT_INVALID");
  await rejectsAsync(guarded.put("qa_proof", "../x", bytes), "KEY_INVALID");
  assert.equal(none.calls.length, 0, "no storage call for an invalid write");
});

test("storage reads verify size, hash, kind and PNG structure; a proof key cannot read a master and a swapped body is refused", async () => {
  const s3 = fakeS3(), storage = productionArtifactStorage(env, s3.sender as never);
  const bytes = png(8, 8), hash = sha256(bytes);
  await storage.put("print_master", hash, bytes);
  assert.deepEqual(Buffer.from(await storage.get("print_master", hash, bytes.length)), bytes);
  await rejectsAsync(storage.get("qa_proof", hash, bytes.length), "STORAGE_UNAVAILABLE"); // the proof prefix holds nothing: 404 is "unavailable", never a master
  await rejectsAsync(storage.get("print_master", hash, bytes.length + 1), "ARTIFACT_INVALID");
  const key = productionObjectKey("print_master", hash);
  s3.objects.get(key)!.body = Buffer.from(png(8, 8, 9)); // same size class, different bytes
  await rejectsAsync(storage.get("print_master", hash, s3.objects.get(key)!.body.length), "ARTIFACT_INVALID");
  s3.objects.get(key)!.body = bytes; s3.objects.get(key)!.metadata = { sha256: hash, kind: "qa_proof" };
  await rejectsAsync(storage.get("print_master", hash, bytes.length), "ARTIFACT_INVALID");
});

// ---- the per-job manifest store -------------------------------------------------------------------------------------------------------------
function memoryRepository() {
  const rows = new Map<string, StoredRenderManifest>(), log: string[] = [];
  let nextFailure: unknown;
  const repository: RenderManifestRepository = {
    async record(input: RenderManifestRecordInput) {
      log.push("record");
      if (nextFailure) { const error = nextFailure; nextFailure = undefined; throw error; }
      const key = input.manifest.productionJobId + ":" + input.manifest.renderIdempotencyKey, existing = rows.get(key);
      if (existing) return { manifestId: existing.manifest.manifestId, created: false };
      const manifestId = "3e0c7d85-b042-4fb0-8b48-3d6c5c8e0f44";
      rows.set(key, { manifest: { ...input.manifest, manifestId, createdAt: "2026-12-20T09:00:00.000Z" }, artifactBytes: input.artifactBytes, renderState: input.hardErrors.length ? "blocked" : "rendered", assetFacts: input.assetFacts, warnings: input.warnings, hardErrors: input.hardErrors });
      return { manifestId, created: true };
    },
    async find(jobId, renderKey) { log.push("find"); return rows.get(jobId + ":" + renderKey) ?? null; },
  };
  return { repository, rows, log, failNext(error: unknown) { nextFailure = error; } };
}
const KEY = H("c");
function measured(bytes: Buffer, key = KEY, over: Record<string, unknown> = {}): RenderStoreWrite {
  const sha = sha256(bytes);
  return {
    result: { schemaVersion: "render-result.v1", state: "rendered", artifactManifestId: `render:${key}`, sha256: sha, pxWidth: 8, pxHeight: 8, warnings: [], hardErrors: [], engineVersion: "vynvori-render.1+sharp.0.0.0+vips.0.0.0+ppi.1" },
    manifest: {
      schemaVersion: "print-manifest.v1", outputVariant: "qa_proof", compositionVersionId: "version-1" as never, sceneSha256: H("5"), printProfileId: "synthetic-tee", printProfileVersion: "1",
      renderIdempotencyKey: key, engineVersion: "vynvori-render.1+sharp.0.0.0+vips.0.0.0+ppi.1", lineage: { originalSha256s: [H("6")], derivativeSha256s: [] },
      artifact: { sha256: sha, format: "png", pxWidth: 8, pxHeight: 8, widthMm: 100, heightMm: 100, hasAlpha: true, colourProfile: "srgb", coveragePpm: 1000 }, rasterLayers: [], ...over,
    } as never,
    assetFacts: [{ sha256: H("6"), format: "png" }], artifact: bytes,
  };
}
const context = { productionJobId: JOB, storefrontId: "vynvori" as never, profileDefinitionSha256: H("7"), preflightReportSha256: H("8") };

test("manifest store: object first, then the immutable manifest; a replay returns the stored record and never writes twice", async () => {
  const s3 = fakeS3(), storage = productionArtifactStorage(env, s3.sender as never), repo = memoryRepository();
  const store = createRenderManifestStore({ repository: repo.repository, storage, job: context });
  const bytes = png(8, 8), write = measured(bytes);
  assert.equal(await store.get(KEY), null);
  const first = await store.putOnce(KEY, write);
  assert.equal(first.kind, "stored");
  assert.equal(first.record.result.artifactManifestId, "3e0c7d85-b042-4fb0-8b48-3d6c5c8e0f44", "the stored manifest id replaces the render identity");
  assert.equal(first.record.manifest.storefrontId, "vynvori"); assert.equal(first.record.manifest.productionJobId, JOB);
  assert.equal(first.record.manifest.profileDefinitionSha256, H("7"), "the job's own bindings, not the renderer's");
  assert.deepEqual(first.record.manifest.lineage.originalSha256s, [H("6")]);
  assert.ok(s3.objects.has(productionObjectKey("qa_proof", sha256(bytes))));
  assert.ok(repo.log.indexOf("record") > -1);
  const replay = await store.putOnce(KEY, write);
  assert.equal(replay.kind, "exists"); assert.equal(replay.record.result.sha256, first.record.result.sha256);
  assert.deepEqual((await store.get(KEY))!.result, first.record.result);
  assert.equal(await store.get("not-a-hash"), null);
});

test("manifest store: the same key with a different artifact is REPLAY_HASH_MISMATCH and nothing is written; bad records never reach storage", async () => {
  const s3 = fakeS3(), storage = productionArtifactStorage(env, s3.sender as never), repo = memoryRepository();
  const store = createRenderManifestStore({ repository: repo.repository, storage, job: context });
  await store.putOnce(KEY, measured(png(8, 8)));
  const putsBefore = s3.calls.filter(call => call.name === "PutObjectCommand").length;
  await rejectsAsync(store.putOnce(KEY, measured(png(8, 8, 7))), "REPLAY_HASH_MISMATCH");
  assert.equal(s3.calls.filter(call => call.name === "PutObjectCommand").length, putsBefore, "refused before any object is written");
  // The three statements of one artifact's hash (result, manifest, bytes) and the key must agree.
  const fresh = fakeS3(), guarded = createRenderManifestStore({ repository: memoryRepository().repository, storage: productionArtifactStorage(env, fresh.sender as never), job: context });
  const bytes = png(8, 8), good = measured(bytes);
  await rejectsAsync(guarded.putOnce(KEY, { ...good, result: { ...good.result, sha256: H("a") } }), "RECORD_INVALID");
  await rejectsAsync(guarded.putOnce(KEY, measured(bytes, H("d"))), "RECORD_INVALID"); // manifest key is not the store key
  await rejectsAsync(guarded.putOnce(H("d"), measured(bytes, H("d"), { engineVersion: "other.1" })), "RECORD_INVALID");
  await rejectsAsync(guarded.putOnce("short", good), "RECORD_INVALID");
  await rejectsAsync(guarded.putOnce(KEY, { ...good, artifact: Buffer.alloc(0) }), "RECORD_INVALID");
  const withExif = withChunk(bytes, "eXIf"), exifWrite = measured(withExif); await rejectsAsync(guarded.putOnce(KEY, exifWrite), "ARTIFACT_INVALID");
  // The PNG header says 9x9 while the result and the manifest both claim 8x8: the bytes are the authority.
  await rejectsAsync(guarded.putOnce(KEY, measured(png(9, 9))), "ARTIFACT_INVALID");
  // A result that disagrees with its own manifest about the size is a bad record, caught before the bytes are read.
  const base = measured(bytes), split = { ...base, result: { ...base.result, pxWidth: 9 } };
  await rejectsAsync(guarded.putOnce(KEY, split), "RECORD_INVALID");
  assert.equal(fresh.calls.length, 0, "nothing invalid reached storage");
  assert.throws(() => createRenderManifestStore({ repository: repo.repository, storage, job: { ...context, productionJobId: "not-a-uuid" } }), (e: unknown) => e instanceof ProductionStorageError && e.code === "RECORD_INVALID");
});

test("manifest store: a typed refusal from the persistence layer keeps its meaning, and anything else is not disguised", async () => {
  const s3 = fakeS3(), repo = memoryRepository();
  const store = createRenderManifestStore({ repository: repo.repository, storage: productionArtifactStorage(env, s3.sender as never), job: context });
  repo.failNext(Object.assign(new Error("x"), { code: "BINDING_MISMATCH" }));
  await rejectsAsync(store.putOnce(KEY, measured(png(8, 8))), "BINDING_MISMATCH");
  const boom = new Error("connection reset");
  repo.failNext(boom);
  await assert.rejects(store.putOnce(KEY, measured(png(8, 8))), (e: unknown) => e === boom);
});

// ---- proof grants ----------------------------------------------------------------------------------------------------------------------------
function grantRig(over: { ttlSeconds?: number | undefined; granted?: { artifactSha256: string; artifactBytes: number } | null; getFails?: boolean; consumed?: boolean } = {}) {
  const bytes = png(8, 8), sha = sha256(bytes), log: string[] = [], variants: string[] = [];
  const granted = over.granted === undefined ? { artifactSha256: sha, artifactBytes: bytes.length } : over.granted;
  const issued: { tokenHash: string; ttlSeconds: number }[] = [];
  const service = createProofGrantService({
    ttlSeconds: "ttlSeconds" in over ? over.ttlSeconds : 600,
    repository: {
      async issue(input) { log.push("issue"); issued.push({ tokenHash: input.tokenHash, ttlSeconds: input.ttlSeconds }); return granted ? { grantId: input.grantId, expiresAt: new Date(0) } : null; },
      async validate() { log.push("validate"); return granted; },
      async consume() { log.push("consume"); return over.consumed === false ? null : granted; },
    },
    storage: { async get(variant, _sha, _bytes) { log.push("get"); variants.push(variant); if (over.getFails) throw new ProductionStorageError("STORAGE_UNAVAILABLE"); return bytes; } },
  });
  return { service, log, variants, issued, bytes, sha };
}

test("grants: an unset lifetime closes minting; the token is shown once and only its hash is stored; a refused issue is NOT_FOUND", async () => {
  await rejectsAsync(grantRig({ ttlSeconds: undefined }).service.mint(MANIFEST, OWNER), "CLOSED");
  const rig = grantRig(), minted = await rig.service.mint(MANIFEST, OWNER);
  assert.match(minted.token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(rig.issued[0]!.tokenHash, sha256(Buffer.from(minted.token)));
  assert.notEqual(rig.issued[0]!.tokenHash, minted.token); assert.equal(rig.issued[0]!.ttlSeconds, 600);
  await rejectsAsync(grantRig({ granted: null }).service.mint(MANIFEST, OWNER), "NOT_FOUND");
  await rejectsAsync(rig.service.mint("nope", OWNER), "NOT_FOUND");
  await rejectsAsync(rig.service.mint(MANIFEST, "nope"), "NOT_FOUND");
});

test("grants: redeem validates, fetches and verifies the PROOF bytes, and only then consumes; a failure before consume spends nothing", async () => {
  const rig = grantRig(), { token } = await rig.service.mint(MANIFEST, OWNER);
  const served = await rig.service.redeem(MANIFEST, OWNER, token);
  assert.deepEqual(Buffer.from(served.bytes), rig.bytes); assert.equal(served.sha256, rig.sha);
  assert.deepEqual(rig.log.slice(1), ["validate", "get", "consume"], "C6 order");
  assert.deepEqual(rig.variants, ["qa_proof"], "the customer path can only ever read the proof variant");
  const failing = grantRig({ getFails: true }); await rejectsAsync(failing.service.redeem(MANIFEST, OWNER, token), "STORAGE_UNAVAILABLE");
  assert.deepEqual(failing.log, ["validate", "get"], "a storage failure never burns a grant");
  const refused = grantRig({ granted: null }); await rejectsAsync(refused.service.redeem(MANIFEST, OWNER, token), "NOT_FOUND");
  assert.deepEqual(refused.log, ["validate"], "an invalid grant never reaches storage");
  const lost = grantRig({ consumed: false }); await rejectsAsync(lost.service.redeem(MANIFEST, OWNER, token), "NOT_FOUND");
  const wrongSize = grantRig({ granted: { artifactSha256: rig.sha, artifactBytes: rig.bytes.length + 1 } }); await rejectsAsync(wrongSize.service.redeem(MANIFEST, OWNER, token), "STORAGE_UNAVAILABLE");
  assert.deepEqual(wrongSize.log, ["validate", "get"]);
  const malformed = grantRig();
  for (const bad of ["", "short", token + "x", token.replace(/.$/, "!"), 5 as never]) await rejectsAsync(malformed.service.redeem(MANIFEST, OWNER, bad), "NOT_FOUND");
  await rejectsAsync(malformed.service.redeem("nope", OWNER, token), "NOT_FOUND");
  assert.deepEqual(malformed.log, [], "a malformed request touches neither the database nor storage");
});

test("static: no customer-facing function takes a print master, and the module reads no environment key of its own", () => {
  const source = readFileSync(new URL("../src/production-storage.ts", import.meta.url), "utf8");
  const grantBlock = source.slice(source.indexOf("export function createProofGrantService"));
  assert.doesNotMatch(grantBlock, /print_master/, "the grant service never names a master");
  assert.equal([...grantBlock.matchAll(/storage\.get\(([^)]*)\)/g)].every(match => match[1]!.startsWith('"qa_proof"')), true);
  assert.doesNotMatch(source, /process\.env/, "no environment read; a TTL or bucket is a caller's value");
  assert.doesNotMatch(source, /getSignedUrl|createPresignedPost|presign/i, "no presigned or public URL is ever issued");
  assert.doesNotMatch(source, /DeleteObject/, "no delete on the request path");
});
