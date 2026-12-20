// M5 S4 (ADR-0031 D6): the render orchestration behind POST /v1/render/print. It runs in the HTTP process and never decodes a pixel:
//   1. resolves the job (frozen scene, stored profile, Medusa variant) through the trusted job port and re-derives the scene hash and the
//      content-hash idempotency key itself; a caller cannot choose either;
//   2. answers a replay of a known key with the stored result (no second render);
//   3. resolves every source through `AssetResolverPort` by id and expected hash (never a URL, never request bytes), requires scan
//      `clean`, re-hashes the bytes it receives, and checks every font against the bundled, hash-pinned registry;
//   4. renders in a forked, isolated process (child.mjs) with a scrubbed environment, the pinned fontconfig file, a heap cap and a
//      wall-clock kill;
//   5. stores the artifact write-once under its key; a replay that produced different bytes is refused (REPLAY_HASH_MISMATCH).
// Every cap comes from config.mjs; this module is constructed only when all of them are set. Absent ports mean the route stays closed.
import { fork } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { RenderInputError, renderIdempotencyKey, sceneSha256, sha256Hex } from "./canonical.mjs";
import { isMedusaVariantId, validateProfileForRender, validateScene } from "./request.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
export const PINNED_FONTCONFIG_FILE = path.join(here, "fontconfig", "fonts.conf");
export const BUNDLED_FONT_DIR = path.join(here, "fonts");
const CHILD = path.join(here, "child.mjs");
export const RENDERER_REVISION = "vynvori-render.1";

/** `vynvori-render.1+sharp.<x>+vips.<y>`: a new library build is a new engine version, so it never replays an old key. */
export async function engineVersion() {
  const { default: sharp } = await import("sharp");
  return `${RENDERER_REVISION}+sharp.${sharp.versions.sharp}+vips.${sharp.versions.vips}`;
}

/**
 * The bundled font registry: fonts shipped inside the image, each pinned by SHA-256. The committed registry is EMPTY: which fonts may be
 * printed is a licensing decision (D10) nobody has made, so a text layer is refused (FONT_UNLICENSED, `font_not_bundled`) until one is.
 */
export function loadFontRegistry(registryFile = path.join(BUNDLED_FONT_DIR, "registry.json")) {
  const parsed = JSON.parse(readFileSync(registryFile, "utf8"));
  if (parsed?.schemaVersion !== "render-font-registry.v1" || !Array.isArray(parsed.fonts)) throw new Error("Invalid font registry");
  const fonts = new Map();
  for (const font of parsed.fonts) {
    if (!/^[A-Za-z0-9._:-]{1,128}$/.test(font?.fontAssetId) || !/^[A-Za-z0-9 ]{1,64}$/.test(font?.family) || !/^[0-9a-f]{64}$/.test(font?.fileSha256) ||
        !/^[A-Za-z0-9._-]{1,64}\.(?:ttf|otf)$/.test(font?.file) || fonts.has(font.fontAssetId)) throw new Error("Invalid font registry entry");
    fonts.set(font.fontAssetId, Object.freeze({ family: font.family, fileSha256: font.fileSha256, path: path.join(path.dirname(registryFile), font.file) }));
  }
  return fonts;
}

/** In-memory write-once store for tests and the self-test. S5 supplies the durable store (render_artifact_manifests + private objects). */
export function memoryRenderStore() {
  const records = new Map();
  return {
    async get(key) { return records.get(key) ?? null; },
    async putOnce(key, record) {
      const existing = records.get(key);
      if (existing) return { kind: "exists", record: existing };
      records.set(key, record);
      return { kind: "stored", record };
    },
  };
}

const issueKey = issue => [issue.code, issue.zoneId ?? "", issue.layerId ?? ""].join("\u0000");
const sortIssues = issues => [...issues].sort((a, b) => (issueKey(a) < issueKey(b) ? -1 : issueKey(a) > issueKey(b) ? 1 : 0));
const refused = issues => new RenderInputError("RENDER_REFUSED", 422, sortIssues(issues));

/** Runs one render in an isolated process. Resolves with the child's single reply; kills it at the deadline. */
export function runIsolated(message, caps) {
  return new Promise((resolve, reject) => {
    const scratch = mkdtempSync(path.join(tmpdir(), "vynvori-render-"));
    const child = fork(CHILD, [], {
      // Scrubbed environment: no token, no credentials, no host fontconfig. Only the pinned fontconfig file and a private cache.
      env: { FONTCONFIG_FILE: PINNED_FONTCONFIG_FILE, XDG_CACHE_HOME: scratch, HOME: scratch, LANG: "C", LC_ALL: "C" },
      execArgv: [`--max-old-space-size=${caps.childHeapMb}`],
      serialization: "advanced",
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      rmSync(scratch, { recursive: true, force: true });
      if (error) reject(error); else resolve(value);
    };
    const timer = setTimeout(() => finish(new RenderInputError("RENDER_TIMEOUT", 504)), caps.timeoutMs);
    child.once("message", reply => finish(null, reply));
    child.once("error", () => finish(new RenderInputError("RENDER_CRASHED", 502)));
    child.once("exit", () => finish(new RenderInputError("RENDER_CRASHED", 502)));
    child.send(message);
  });
}

/**
 * @param {{ caps: object, engineVersion: string, ports: { jobs: object, assets: object }, fonts: Map<string, {family: string, fileSha256: string, path: string}>,
 *           store: ReturnType<typeof memoryRenderStore>, isolate?: typeof runIsolated }} options
 * `ports.assets` is the contracts `AssetResolverPort`; `ports.jobs.resolve({ jobId, compositionVersionId, printProfileId, printProfileVersion }, signal)`
 * answers `{ kind: "found", scene, sceneSha256, profile, medusaVariantId } | { kind: "not_found" } | { kind: "unavailable" }` (S7 implements it).
 */
export function createRenderService({ caps, engineVersion: engine, ports, fonts, store, isolate = runIsolated }) {
  const inflight = new Map();

  async function renderOnce(request) {
    const signal = AbortSignal.timeout(caps.timeoutMs);
    const job = await ports.jobs.resolve({ jobId: request.jobId, compositionVersionId: request.compositionVersionId, printProfileId: request.printProfileId, printProfileVersion: request.printProfileVersion }, signal);
    if (job?.kind === "not_found") throw new RenderInputError("NOT_FOUND", 404);
    if (job?.kind !== "found") throw new RenderInputError("DEPENDENCY_UNAVAILABLE", 503);
    const scene = validateScene(job.scene);
    const hash = sceneSha256(scene);
    if (hash !== job.sceneSha256) throw new RenderInputError("SCENE_HASH_MISMATCH", 409);
    if (scene.printProfileId !== request.printProfileId || scene.printProfileVersion !== request.printProfileVersion) throw new RenderInputError("PROFILE_MISMATCH", 409);
    if (!isMedusaVariantId(job.medusaVariantId)) throw new RenderInputError("JOB_RECORD_INVALID", 422);
    const key = renderIdempotencyKey({ sceneSha256: hash, printProfileId: request.printProfileId, printProfileVersion: request.printProfileVersion, medusaVariantId: job.medusaVariantId, outputVariant: request.outputVariant, engineVersion: engine });
    if (key !== request.idempotencyKey) throw new RenderInputError("IDEMPOTENCY_KEY_MISMATCH", 409);

    const stored = await store.get(key);
    if (stored) return { replay: true, result: stored.result };

    const sceneHashes = [...new Set(scene.pages.flatMap(page => page.layers.filter(layer => layer.kind === "image").map(layer => layer.sourceAssetSha256)))].sort();
    if (sceneHashes.join(",") !== request.expectedSourceHashes.join(",")) throw new RenderInputError("SOURCE_SET_MISMATCH", 409);
    const profile = validateProfileForRender(job.profile, scene);
    const printed = scene.pages.filter(page => page.layers.some(layer => layer.visible));
    if (printed.length === 0) throw new RenderInputError("NOTHING_TO_RENDER", 422);
    // v1 renders one print zone per job. A multi-zone garment needs a zone on the request contract first (open question in the ADR).
    if (printed.length > 1) throw new RenderInputError("MULTI_ZONE_NOT_SUPPORTED", 422);
    const page = printed[0];
    const zone = profile.zones.find(candidate => candidate.zoneId === page.zoneId);
    if (!zone) throw new RenderInputError("ZONE_UNKNOWN", 422);

    const issues = [], fontMessages = new Map();
    const layers = page.layers.filter(layer => layer.visible);
    for (const layer of layers.filter(candidate => candidate.kind === "text")) {
      const font = fonts.get(layer.fontAssetId);
      if (!font || font.fileSha256 !== layer.fontFileSha256) { issues.push({ code: "FONT_UNLICENSED", severity: "hard", zoneId: zone.zoneId, layerId: layer.layerId, detail: "font_not_bundled" }); continue; }
      fontMessages.set(layer.fontAssetId, { fontAssetId: layer.fontAssetId, family: font.family, path: font.path, sha256: font.fileSha256 });
    }
    const sources = [];
    const imageLayers = layers.filter(candidate => candidate.kind === "image");
    for (const sha256 of [...new Set(imageLayers.map(layer => layer.sourceAssetSha256))].sort()) {
      const users = imageLayers.filter(layer => layer.sourceAssetSha256 === sha256);
      const fail = detail => { for (const layer of users) issues.push({ code: detail === "bytes" ? "INPUT_LIMIT_EXCEEDED" : "ASSET_HASH_MISSING", severity: "hard", zoneId: zone.zoneId, layerId: layer.layerId, detail }); };
      const assetId = users[0].sourceAssetId;
      if (users.some(layer => layer.sourceAssetId !== assetId)) { fail("asset_id_conflict"); continue; }
      const resolved = await ports.assets.resolve(assetId, sha256, signal);
      if (resolved?.kind === "unavailable") throw new RenderInputError("DEPENDENCY_UNAVAILABLE", 503);
      if (resolved?.kind !== "found") { fail(resolved?.kind === "hash_mismatch" ? "hash_mismatch" : "not_found"); continue; }
      if (resolved.facts.sha256 !== sha256 || resolved.facts.assetId !== assetId) { fail("hash_mismatch"); continue; }
      if (resolved.facts.scanStatus !== "clean") { fail(`scan_${resolved.facts.scanStatus}`); continue; }
      if (!(resolved.facts.byteLength <= caps.maxInputBytes)) { fail("bytes"); continue; }
      const read = await ports.assets.readBytes(assetId, sha256, signal);
      if (read?.kind === "unavailable") throw new RenderInputError("DEPENDENCY_UNAVAILABLE", 503);
      if (read?.kind !== "found") { fail(read?.kind === "hash_mismatch" ? "hash_mismatch" : "not_found"); continue; }
      const bytes = Buffer.from(read.bytes);
      if (bytes.length > caps.maxInputBytes) { fail("bytes"); continue; }
      if (sha256Hex(bytes) !== sha256) { fail("hash_mismatch"); continue; } // the port is trusted, and still checked
      sources.push({ sha256, bytes });
    }
    if (issues.length) throw refused(issues);

    const reply = await isolate({ page, zone, profile, caps, outputVariant: request.outputVariant, sources, fonts: [...fontMessages.values()] }, caps);
    if (reply?.kind === "refused") throw refused(reply.issues);
    if (reply?.kind !== "rendered") throw new RenderInputError(typeof reply?.code === "string" && /^[A-Z_]{1,64}$/.test(reply.code) ? reply.code : "RENDER_FAILED", 422);

    const png = Buffer.from(reply.png);
    const artifactSha256 = sha256Hex(png);
    const warnings = reply.issues.filter(item => item.severity === "advisory"), hardErrors = reply.issues.filter(item => item.severity === "hard");
    const result = {
      schemaVersion: "render-result.v1", state: hardErrors.length ? "blocked" : "rendered", artifactManifestId: `render:${key}`, sha256: artifactSha256,
      pxWidth: reply.pxWidth, pxHeight: reply.pxHeight, warnings, hardErrors, engineVersion: engine,
    };
    // The measured half of PrintManifestV1. S5 adds the job, storefront, profile definition and preflight hashes and persists it.
    const manifest = {
      outputVariant: request.outputVariant, compositionVersionId: request.compositionVersionId, sceneSha256: hash, printProfileId: request.printProfileId,
      printProfileVersion: request.printProfileVersion, renderIdempotencyKey: key, engineVersion: engine, lineage: { originalSha256s: sources.map(source => source.sha256), derivativeSha256s: [] },
      artifact: { sha256: artifactSha256, format: "png", pxWidth: reply.pxWidth, pxHeight: reply.pxHeight, widthMm: reply.widthMm, heightMm: reply.heightMm, hasAlpha: reply.hasAlpha, colourProfile: reply.colourProfile, coveragePpm: reply.coveragePpm },
      rasterLayers: reply.rasterLayers,
    };
    const put = await store.putOnce(key, { result, manifest, assetFacts: reply.assetFacts, artifact: png });
    if (put.kind === "exists" && put.record.result.sha256 !== artifactSha256) throw new RenderInputError("REPLAY_HASH_MISMATCH", 409);
    return { replay: put.kind === "exists", result: put.record.result };
  }

  return {
    /** @returns {Promise<{ replay: boolean, result: object }>} or throws RenderInputError with a typed code and HTTP status */
    async render(request) {
      const running = inflight.get(request.idempotencyKey);
      if (running) return running;
      // One isolated render at a time per worker process; a second, different render is refused, never queued without bound.
      if (inflight.size > 0) throw new RenderInputError("RENDER_BUSY", 503);
      const promise = renderOnce(request).finally(() => inflight.delete(request.idempotencyKey));
      inflight.set(request.idempotencyKey, promise);
      return promise;
    },
  };
}
