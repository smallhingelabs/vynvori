import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { PREFLIGHT_CHECK_CODES, type CompositionSceneV1, type LicensedFontV1 } from "@vynvori/contracts";
import type { PreflightCompletedEventV1, PreflightIssueV2, RenderRequestV1, RightsDecisionOutcome, RightsDecisionPort } from "@vynvori/contracts/production-internal";
import { preflightSceneSha256, printProfileDefinitionSha256 } from "../src/print-preflight";
import {
  INTAKE_CONFIG_KEYS, ORDER_PAID_VERIFIED_TOPIC, intakeConfig, renderIdempotencyKeyFor, runProductionIntake,
  type IntakeAssetRow, type IntakeJobRecord, type IntakeMessage, type IntakeOutboxPort, type IntakePreflightOutcome, type PrintRenderHost,
  type ProductionIntakeDeps, type ProductionIntakeStore, type RenderHostOutcome,
} from "../src/production-intake";
import type { RenderManifestRecordInput, RenderStoreWrite, StoredRenderManifest } from "../src/production-storage";
import { png, sha256 } from "./composition-fixtures";

// M5 S7 (ADR-0031 S7 addendum). Everything here is SYNTHETIC: fake outbox, fake job store, fake renderer, fake rights port, fake storage.
// No supplier value, limit or default is a product value. The PostgreSQL half (topic-filtered claim, atomic outcome + event) is in packages/db/tests.

const ENGINE = "vynvori-render.1+sharp.0.0.0+vips.0.0.0+ppi.1";
const A = "a".repeat(64), FONT_HASH = "f".repeat(64);
const VERSION = "11111111-1111-4111-8111-111111111111";
const NOW = new Date("2026-12-20T12:00:00.000Z");
const CONFIG = intakeConfig({ M5_INTAKE_BATCH_LIMIT: "10", M5_INTAKE_LEASE_SECONDS: "300", M5_INTAKE_MAX_ATTEMPTS: "3", M5_INTAKE_RETRY_AFTER_SECONDS: "60" });
const SIGNAL = () => new AbortController().signal;

const checks = (over: Record<string, "hard" | "advisory"> = {}) => Object.fromEntries(PREFLIGHT_CHECK_CODES.map(code => [code, over[code] ?? "hard"]));
const profile = (over: Record<string, unknown> = {}) => ({
  schemaVersion: "print-profile.v2", profileId: "synthetic-profile", version: "1", status: "draft_unapproved", supplierRef: "synthetic-supplier",
  label: "Synthetic profile", productFamily: "synthetic-tee",
  zones: [{ zoneId: "zone-a", widthMm: 100, heightMm: 120, safeMarginMm: 5, bleedMm: 2, platenWidthMm: null, platenHeightMm: null }],
  minEffectivePpi: 111, minEffectivePpiBasis: "synthetic basis", acceptedFormats: ["png"], colour: { kind: "srgb" },
  transparentBackground: "required", whiteUnderbase: "not_applicable", checks: checks(), smallStrokeMinMm: 1, approvalRef: null, approvalSha256: null, ...over,
});
const imageLayer = (over: Record<string, unknown> = {}) => ({ kind: "image", layerId: "layer-1", sourceAssetId: "asset-1", sourceAssetSha256: A, xMm: 20, yMm: 20, widthMm: 50, heightMm: 50, rotationDeg: 0, zIndex: 0, visible: true, ...over });
const textLayer = (over: Record<string, unknown> = {}) => ({ kind: "text", layerId: "text-1", text: "synthetic", fontAssetId: "font-1", fontFileSha256: FONT_HASH, fontLicenseVersion: "lic-1", fontSizePt: 12, color: "#000000", xMm: 20, yMm: 80, widthMm: 40, heightMm: 10, rotationDeg: 0, zIndex: 1, visible: true, ...over });
const sceneOf = (layers: unknown[]) => ({ schemaVersion: "composition-scene.v1", productFamily: "synthetic-tee", printProfileId: "synthetic-profile", printProfileVersion: "1", pages: [{ zoneId: "zone-a", layers }] }) as unknown as CompositionSceneV1;
const font: LicensedFontV1 = { fontAssetId: "font-1", family: "Synthetic", fileSha256: FONT_HASH, licenseVersion: "lic-1" };
const cleanRow = (over: Partial<IntakeAssetRow> = {}): IntakeAssetRow => ({ assetId: "asset-1", sha256: A, mime: "image/png", widthPx: 1200, heightPx: 1200, byteSize: 4096, scanStatus: "clean", scanEvidenceRef: null, ...over });

// ---- world ---------------------------------------------------------------------------------------------------------------------------------

type Job = { -readonly [K in keyof IntakeJobRecord]: IntakeJobRecord[K] };
type Opts = {
  layers?: unknown[]; profile?: unknown; assets?: IntakeAssetRow[]; fonts?: Map<string, LicensedFontV1>; state?: string; storefront?: string;
  storedProfile?: unknown; rights?: RightsDecisionPort | null; render?: (request: RenderRequestV1) => RenderHostOutcome | null; facts?: Record<string, unknown> | null; knownStorefronts?: Set<string>;
};

function world(opts: Opts = {}) {
  const jobId = randomUUID(), orderId = "order_syn1";
  const scene = sceneOf(opts.layers ?? [imageLayer()]);
  const prof = opts.profile ?? profile();
  const defHash = printProfileDefinitionSha256((opts.storedProfile ?? profile()) as never);
  const job: Job = {
    jobId, medusaOrderId: orderId, storefrontId: opts.storefront ?? "vynvori", state: opts.state ?? "pending_asset_verification", compositionId: randomUUID(), compositionVersionId: VERSION,
    sceneSha256: preflightSceneSha256(scene), printProfileId: "synthetic-profile", printProfileVersion: "1", scene, profile: prof, profileDefinitionSha256: defHash,
    medusaVariantId: "variant_syn", assets: opts.assets ?? [cleanRow()],
  };
  const calls = { startPreflight: 0, recordOutcome: 0, markException: 0, link: 0, render: [] as RenderRequestV1[], puts: [] as string[] };
  const outcomes: { outcome: IntakePreflightOutcome; hadEvent: boolean }[] = [];
  const events: PreflightCompletedEventV1[] = [];
  const exceptions: { reason: string; evidence: string }[] = [];
  const rows = new Map<string, StoredRenderManifest>();
  const links: [string, string][] = [];
  const conflict = () => Object.assign(new Error("state"), { code: "STATE_CONFLICT" });

  const store: ProductionIntakeStore = {
    async readJob(id) { return id === job.jobId ? { ...job } : null; },
    async startPreflight(id) {
      calls.startPreflight += 1;
      if (id !== job.jobId) throw Object.assign(new Error("nf"), { code: "NOT_FOUND" });
      if (job.state !== "pending_asset_verification" && job.state !== "preflight_blocked") throw conflict();
      job.state = "preflight_pending"; return job.state;
    },
    async recordOutcome(id, outcome, event) {
      calls.recordOutcome += 1;
      if (id !== job.jobId) throw Object.assign(new Error("nf"), { code: "NOT_FOUND" });
      if (job.state !== "preflight_pending") throw conflict();
      job.state = outcome.outcome === "passed" ? "awaiting_human_qa" : "preflight_blocked";
      outcomes.push({ outcome, hadEvent: event !== null });
      if (event && !events.some(e => e.idempotencyKey === event.idempotencyKey)) events.push(event);
      return job.state;
    },
    async markException(id, reason, evidence) {
      calls.markException += 1;
      if (id !== job.jobId) throw Object.assign(new Error("nf"), { code: "NOT_FOUND" });
      if (!["pending_asset_verification", "preflight_pending", "preflight_blocked"].includes(job.state)) throw conflict();
      job.state = "production_exception"; exceptions.push({ reason, evidence }); return job.state;
    },
    manifests: {
      async record(input: RenderManifestRecordInput) {
        const key = `${input.manifest.productionJobId}:${input.manifest.renderIdempotencyKey}`, existing = rows.get(key);
        if (existing) return { manifestId: existing.manifest.manifestId, created: false };
        const manifestId = randomUUID();
        rows.set(key, { manifest: { ...input.manifest, manifestId, createdAt: NOW.toISOString() } as never, artifactBytes: input.artifactBytes, renderState: input.hardErrors.length ? "blocked" : "rendered",
          assetFacts: input.assetFacts, warnings: input.warnings, hardErrors: input.hardErrors });
        return { manifestId, created: true };
      },
      async find(jobIdArg, key) { return rows.get(`${jobIdArg}:${key}`) ?? null; },
      async link(proof, master) { calls.link += 1; links.push([proof, master]); return true; },
    },
  };

  type Leased = IntakeMessage & { status: "pending" | "leased" | "acked" | "dead" };
  const messages: Leased[] = [];
  const outboxState = { failAckOnce: false, failCalls: [] as { id: string; maxAttempts: number; errorCode: string }[] };
  const eventPayload = (over: Record<string, unknown> = {}, line: Record<string, unknown> = {}) => ({
    eventId: `paid:${orderId}`, eventType: "commerce.order_paid_verified.v1", occurredAt: NOW.toISOString(), producer: "vynvori-commerce", schemaVersion: 1,
    aggregateType: "order", aggregateId: orderId, correlationId: "corr-1", idempotencyKey: `paid:${orderId}`,
    payload: { medusaOrderId: orderId, storefrontId: "vynvori", verifiedAt: NOW.toISOString(), lines: [{ medusaLineItemId: "li_1", productionJobId: jobId, quoteId: randomUUID(), compositionVersionId: VERSION, sceneSha256: job.sceneSha256, ...line }] }, ...over,
  });
  const outbox: IntakeOutboxPort & { messages: Leased[]; state: typeof outboxState; expireLeases(): void; enqueue(payload?: Record<string, unknown>, id?: string): Leased } = {
    messages, state: outboxState,
    async claim({ topics, limit, maxAttempts }) {
      const due = messages.filter(m => m.status === "pending" && topics.includes(m.topic)).slice(0, limit);
      const spent = due.filter(m => m.attempts >= maxAttempts); spent.forEach(m => { m.status = "dead"; });
      const live = due.filter(m => m.attempts < maxAttempts);
      return { claimed: live.map(m => { m.status = "leased"; (m as { attempts: number }).attempts += 1; (m as { claimToken: string }).claimToken = randomUUID(); return { ...m }; }), deadLettered: spent.map(m => ({ ...m })) };
    },
    async ack(id, token) {
      if (outboxState.failAckOnce) { outboxState.failAckOnce = false; throw new Error("crash before acknowledgement"); }
      const m = messages.find(x => x.id === id); if (!m || m.claimToken !== token) throw Object.assign(new Error("stale"), { code: "STALE_CLAIM" }); m.status = "acked";
    },
    async fail(id, token, { maxAttempts, errorCode }) {
      outboxState.failCalls.push({ id, maxAttempts, errorCode });
      const m = messages.find(x => x.id === id); if (!m || m.claimToken !== token) throw Object.assign(new Error("stale"), { code: "STALE_CLAIM" });
      if (m.attempts >= maxAttempts) { m.status = "dead"; return "dead"; }
      m.status = "pending"; return "pending";
    },
    expireLeases() { for (const m of messages) if (m.status === "leased") m.status = "pending"; },
    enqueue(payload, id = `msg-${messages.length + 1}`) {
      const message: Leased = { id, topic: ORDER_PAID_VERIFIED_TOPIC, aggregateId: orderId, idempotencyKey: `paid:${orderId}`, payload: payload ?? eventPayload(), attempts: 0, claimToken: "", status: "pending" };
      messages.push(message); return message;
    },
  };

  const factsFor = (): Record<string, unknown> => ({ sha256: A, format: "png", widthPx: 1200, heightPx: 1200, pixelsComplete: true, animated: false, alpha: "present", analysis: { gradientRisk: false, minStrokePx: null }, ...(opts.facts ?? {}) });
  const writeFor = (request: Pick<RenderRequestV1, "outputVariant" | "idempotencyKey">): RenderStoreWrite => {
    const bytes = png(8, 8, request.outputVariant === "print_master" ? 1 : 2), sha = sha256(bytes);
    return {
      result: { schemaVersion: "render-result.v1", state: "rendered", artifactManifestId: `render:${request.idempotencyKey}`, sha256: sha, pxWidth: 8, pxHeight: 8, warnings: [], hardErrors: [], engineVersion: ENGINE },
      manifest: { schemaVersion: "print-manifest.v1", outputVariant: request.outputVariant, compositionVersionId: VERSION as never, sceneSha256: job.sceneSha256, printProfileId: "synthetic-profile", printProfileVersion: "1",
        renderIdempotencyKey: request.idempotencyKey, engineVersion: ENGINE, lineage: { originalSha256s: [A], derivativeSha256s: [] },
        artifact: { sha256: sha, format: "png", pxWidth: 8, pxHeight: 8, widthMm: 100, heightMm: 100, hasAlpha: true, colourProfile: "srgb", coveragePpm: 1000 }, rasterLayers: [] } as never,
      assetFacts: [factsFor()], artifact: bytes,
    };
  };
  const renderer: PrintRenderHost = {
    engineVersion: ENGINE,
    async render(request, ports) {
      calls.render.push(request);
      const injected = opts.render?.(request); if (injected) return injected;
      const expected = renderIdempotencyKeyFor({ sceneSha256: job.sceneSha256, printProfileId: job.printProfileId, printProfileVersion: job.printProfileVersion, medusaVariantId: job.medusaVariantId, outputVariant: request.outputVariant, engineVersion: ENGINE });
      if (expected !== request.idempotencyKey) return { kind: "failed", code: "IDEMPOTENCY_KEY_MISMATCH" };
      const resolved = await ports.jobs.resolve({ jobId: request.jobId, compositionVersionId: request.compositionVersionId, printProfileId: request.printProfileId, printProfileVersion: request.printProfileVersion }, SIGNAL());
      if (resolved.kind !== "found") return { kind: "failed", code: "NOT_FOUND" };
      const existing = await ports.store.get(request.idempotencyKey);
      if (existing) return { kind: "rendered", replay: true, result: existing.result };
      const put = await ports.store.putOnce(request.idempotencyKey, writeFor(request));
      return { kind: "rendered", replay: put.kind === "exists", result: put.record.result };
    },
  };
  const rights: RightsDecisionPort | undefined = opts.rights === null ? undefined : (opts.rights ?? { async decide(request) { return approve(request); } });
  const deps: ProductionIntakeDeps = {
    outbox, store, renderer, storage: { async put(variant, hash) { calls.puts.push(`${variant}:${hash}`); } }, rights, licensedFonts: opts.fonts ?? new Map(), knownStorefronts: opts.knownStorefronts === undefined ? new Set(["vynvori", "memeskins"]) : opts.knownStorefronts,
  };
  return { job, jobId, orderId, deps, outbox, calls, outcomes, events, exceptions, rows, links, eventPayload, run: () => runProductionIntake(deps, CONFIG, SIGNAL()), writeFor };
}
function approve(request: Readonly<{ subject: unknown; storefrontId: string }>): RightsDecisionOutcome {
  return { kind: "decided", value: { schemaVersion: "rights-decision.v1", subject: request.subject as never, storefrontId: request.storefrontId as never, use: "print", decision: "approved", policyVersion: "syn.1", decidedAt: NOW.toISOString() } };
}
const ran = (report: Awaited<ReturnType<typeof runProductionIntake>>) => { assert.equal(report.state, "ran"); return report as Extract<typeof report, { state: "ran" }>; };
const issue = (code: string): PreflightIssueV2 => ({ code: code as never, severity: "hard", zoneId: null, layerId: null, detail: null });
const reasonOf = (w: { outcomes: { outcome: IntakePreflightOutcome }[] }) => { const outcome = w.outcomes[0]?.outcome; assert.ok(outcome && outcome.outcome === "blocked"); return outcome.reason; };

// ---- configuration and keys ---------------------------------------------------------------------------------------------------------------

test("config: all four keys must be positive plain integers; anything else closes the runner and nothing is defaulted", () => {
  const good = { M5_INTAKE_BATCH_LIMIT: "10", M5_INTAKE_LEASE_SECONDS: "300", M5_INTAKE_MAX_ATTEMPTS: "3", M5_INTAKE_RETRY_AFTER_SECONDS: "60" };
  const open = intakeConfig(good);
  assert.equal(open.state, "open");
  assert.deepEqual(open.state === "open" && open.config, { batchLimit: 10, leaseSeconds: 300, maxAttempts: 3, retryAfterSeconds: 60 });
  const none = intakeConfig({});
  assert.deepEqual(none.state === "closed" && [...none.missing].sort(), Object.values(INTAKE_CONFIG_KEYS).sort());
  for (const bad of ["0", "-1", "1.5", "1e3", "0x10", " 3", "03", "abc", "9".repeat(17)]) {
    const state = intakeConfig({ ...good, M5_INTAKE_MAX_ATTEMPTS: bad });
    assert.equal(state.state, "closed", bad);
    assert.deepEqual(state.state === "closed" && state.invalid, ["M5_INTAKE_MAX_ATTEMPTS"], bad);
  }
  assert.equal(intakeConfig({ ...good, M5_INTAKE_LEASE_SECONDS: "" }).state, "closed");
});

test("the render key S7 computes is byte for byte the key the renderer derives (services/image-processing canonical.mjs)", async () => {
  const canonical = await import(pathToFileURL(join(import.meta.dirname, "../../../services/image-processing/src/render/canonical.mjs")).href) as { renderIdempotencyKey(input: Record<string, string>): string };
  const base = { sceneSha256: "5".repeat(64), printProfileId: "synthetic-profile", printProfileVersion: "1", medusaVariantId: "variant_syn", engineVersion: ENGINE };
  for (const outputVariant of ["print_master", "qa_proof"] as const) assert.equal(renderIdempotencyKeyFor({ ...base, outputVariant }), canonical.renderIdempotencyKey({ ...base, outputVariant }));
  assert.notEqual(renderIdempotencyKeyFor({ ...base, outputVariant: "print_master" }), renderIdempotencyKeyFor({ ...base, outputVariant: "qa_proof" }));
});

test("closed: bad config, an absent rights port or an absent port claims nothing", async () => {
  const w = world(); w.outbox.enqueue();
  assert.deepEqual(await runProductionIntake(w.deps, intakeConfig({}), SIGNAL()), { state: "closed", reason: "CONFIG" });
  const noRights = world({ rights: null }); noRights.outbox.enqueue();
  assert.deepEqual(await noRights.run(), { state: "closed", reason: "RIGHTS_PORT_ABSENT" });
  assert.equal(noRights.outbox.messages[0]?.status, "pending", "nothing was leased");
  assert.deepEqual(await runProductionIntake({ ...w.deps, renderer: undefined as never }, CONFIG, SIGNAL()), { state: "closed", reason: "PORT_ABSENT" });
  assert.equal(w.outbox.messages[0]?.status, "pending");
  assert.equal(w.calls.render.length + noRights.calls.render.length, 0);
});

// ---- the happy path and convergence -----------------------------------------------------------------------------------------------------

test("a paid personalised job reaches awaiting_human_qa through verification, two renders, S3, both manifests and one event", async () => {
  const w = world(); w.outbox.enqueue();
  const report = ran(await w.run());
  assert.equal(report.acknowledged, 1); assert.equal(w.outbox.messages[0]?.status, "acked");
  assert.equal(w.job.state, "awaiting_human_qa");
  assert.deepEqual(w.calls.render.map(r => r.outputVariant), ["print_master", "qa_proof"]);
  assert.notEqual(w.calls.render[0]?.idempotencyKey, w.calls.render[1]?.idempotencyKey);
  assert.deepEqual(w.calls.render[0]?.expectedSourceHashes, [A]);
  assert.equal(w.rows.size, 2, "one manifest per output variant");
  assert.equal(w.calls.puts.length, 2);
  assert.equal(w.links.length, 1, "the proof is linked to the master");
  const outcome = w.outcomes[0]!.outcome;
  assert.ok(outcome.outcome === "passed" && outcome.proofManifestId !== outcome.masterManifestId);
  assert.equal(w.events.length, 1);
  const event = w.events[0]!;
  assert.equal(event.eventType, "composition.preflight_completed.v1"); assert.equal(event.payload.result, "passed"); assert.equal(event.occurredAt, NOW.toISOString());
  assert.equal(event.payload.reportSha256, outcome.reportSha256);
  // Every manifest carries the very report hash the job and the event carry.
  for (const row of w.rows.values()) assert.equal(row.manifest.preflightReportSha256, outcome.reportSha256);
  assert.doesNotMatch(JSON.stringify(event), /@|https?:\/\//, "ids and hashes only");
});

test("duplicate and out-of-order events create one job's worth of work: the second delivery is acknowledged without effect", async () => {
  const w = world(); w.outbox.enqueue(undefined, "msg-1"); w.outbox.enqueue(undefined, "msg-2");
  const report = ran(await w.run());
  assert.equal(report.acknowledged, 2);
  assert.equal(w.calls.render.length, 2, "rendered once, not twice");
  assert.equal(w.calls.startPreflight, 1); assert.equal(w.calls.recordOutcome, 1);
  assert.equal(w.events.length, 1); assert.equal(w.rows.size, 2);
  // A late event for a job that was cancelled, refunded, released or put on exception is acknowledged and never touched.
  for (const state of ["cancelled", "production_exception", "released_to_partner", "awaiting_human_qa", "preflight_blocked"]) {
    const late = world({ state }); late.outbox.enqueue();
    const result = ran(await late.run());
    assert.equal(result.acknowledged, 1, state); assert.equal(late.job.state, state);
    assert.equal(late.calls.render.length + late.calls.startPreflight + late.calls.recordOutcome + late.calls.markException, 0, state);
  }
});

test("a crash after the commit and before the acknowledgement converges: the redelivery finds the job done and acknowledges", async () => {
  const w = world(); w.outbox.enqueue(); w.outbox.state.failAckOnce = true;
  await assert.rejects(w.run(), /crash before acknowledgement/);
  assert.equal(w.job.state, "awaiting_human_qa", "the commit survived the crash");
  w.outbox.expireLeases();
  const report = ran(await w.run());
  assert.equal(report.acknowledged, 1); assert.equal(w.outbox.messages[0]?.status, "acked");
  assert.equal(w.calls.render.length, 2); assert.equal(w.events.length, 1); assert.equal(w.rows.size, 2); assert.equal(w.calls.recordOutcome, 1);
});

test("a crash between stages resumes at preflight_pending and re-renders nothing: both renders are answered from the durable manifests", async () => {
  const w = world(); w.outbox.enqueue();
  ran(await w.run());
  const firstReport = (w.outcomes[0]!.outcome as { reportSha256: string }).reportSha256, firstKeys = w.calls.render.map(r => r.idempotencyKey);
  // Simulate a crash after the manifests were stored and before the decision: put the job back, drop the decision and the event.
  w.job.state = "preflight_pending"; w.outcomes.length = 0; w.events.length = 0; w.outbox.messages.length = 0; w.outbox.enqueue(undefined, "msg-again");
  ran(await w.run());
  assert.equal(w.job.state, "awaiting_human_qa");
  assert.equal(w.calls.startPreflight, 1, "preflight_pending is not started again");
  assert.deepEqual(w.calls.render.slice(2).map(r => r.idempotencyKey), firstKeys, "the same content-hash keys");
  assert.equal(w.rows.size, 2, "no second manifest");
  assert.equal(w.calls.puts.length, 2, "no second object");
  assert.equal((w.outcomes[0]!.outcome as { reportSha256: string }).reportSha256, firstReport, "S3 is deterministic: the same report");
});

test("a manifest stored under a DIFFERENT preflight report is a non-reproducible render: exception, nothing overwritten", async () => {
  const w = world(); w.outbox.enqueue();
  const key = renderIdempotencyKeyFor({ sceneSha256: w.job.sceneSha256, printProfileId: "synthetic-profile", printProfileVersion: "1", medusaVariantId: "variant_syn", outputVariant: "print_master", engineVersion: ENGINE });
  const write = w.writeFor({ outputVariant: "print_master", idempotencyKey: key });
  await w.deps.store.manifests.record({ manifest: { ...write.manifest, productionJobId: w.jobId, storefrontId: "vynvori", profileDefinitionSha256: w.job.profileDefinitionSha256, preflightReportSha256: "9".repeat(64) } as never,
    artifactBytes: write.artifact.byteLength, assetFacts: write.assetFacts, warnings: [], hardErrors: [] });
  ran(await w.run());
  assert.equal(w.job.state, "production_exception");
  assert.equal(w.exceptions[0]?.reason, "PREFLIGHT_REPLAY_MISMATCH");
  assert.equal(w.events.length, 0);
});

// ---- verification: scan, hash, rights, fonts -------------------------------------------------------------------------------------------

test("a scan state other than clean blocks: quarantined blocks with evidence and no event; pending and unknown wait and never render", async () => {
  const q = world({ assets: [cleanRow({ scanStatus: "quarantined" })] }); q.outbox.enqueue();
  ran(await q.run());
  assert.equal(q.job.state, "preflight_blocked");
  const blocked = q.outcomes[0]!.outcome; assert.ok(blocked.outcome === "blocked"); assert.equal(blocked.reason, "ASSET_QUARANTINED");
  assert.equal(q.exceptions.length, 0); assert.equal(q.calls.render.length, 0, "an unclean source is never decoded");
  assert.equal(q.events.length, 0, "no S3 report, so no preflight_completed event");
  assert.match(blocked.reportSha256, /^[a-f0-9]{64}$/);
  for (const scanStatus of ["pending", "unknown"] as const) {
    const w = world({ assets: [cleanRow({ scanStatus })] }); w.outbox.enqueue();
    const report = ran(await w.run());
    assert.equal(report.retried, 1, scanStatus); assert.equal(w.outbox.messages[0]?.status, "pending");
    assert.equal(w.job.state, "pending_asset_verification", "the job did not move"); assert.equal(w.calls.render.length, 0);
  }
});

test("a scan that never settles reaches the attempt cap and the job goes to production_exception, not a silent stall", async () => {
  const w = world({ assets: [cleanRow({ scanStatus: "pending" })] }); w.outbox.enqueue();
  for (let attempt = 0; attempt < 3; attempt += 1) { ran(await w.run()); w.outbox.expireLeases(); }
  assert.equal(w.outbox.messages[0]?.status, "dead");
  assert.equal(w.job.state, "production_exception"); assert.equal(w.exceptions[0]?.reason, "ASSET_VERIFICATION_EXHAUSTED");
  assert.equal(w.calls.render.length, 0);
});

test("a source that is missing or whose hash is not the stored one blocks before any render", async () => {
  const missing = world({ assets: [] }); missing.outbox.enqueue(); ran(await missing.run());
  assert.equal(reasonOf(missing), "ASSET_NOT_FOUND");
  const swapped = world({ assets: [cleanRow({ sha256: "b".repeat(64) })] }); swapped.outbox.enqueue(); ran(await swapped.run());
  assert.equal(reasonOf(swapped), "ASSET_HASH_MISMATCH");
  assert.equal(missing.calls.render.length + swapped.calls.render.length, 0);
  assert.equal(missing.job.state, "preflight_blocked"); assert.equal(swapped.job.state, "preflight_blocked");
});

test("rights: denied and undecided block, an unavailable port retries, a decision about something else is invalid", async () => {
  const decide = (decision: "denied" | "unknown"): RightsDecisionPort => ({ async decide(request) { const outcome = approve(request); return outcome.kind === "decided" ? { kind: "decided", value: { ...outcome.value, decision } } : outcome; } });
  const denied = world({ rights: decide("denied") }); denied.outbox.enqueue(); ran(await denied.run());
  assert.equal(reasonOf(denied), "RIGHTS_DENIED");
  const undecided = world({ rights: decide("unknown") }); undecided.outbox.enqueue(); ran(await undecided.run());
  assert.equal(reasonOf(undecided), "RIGHTS_NOT_DECIDED");
  for (const port of [{ async decide() { return { kind: "unavailable" as const }; } }, { async decide(): Promise<never> { throw new Error("down"); } }]) {
    const w = world({ rights: port as RightsDecisionPort }); w.outbox.enqueue();
    assert.equal(ran(await w.run()).retried, 1); assert.equal(w.job.state, "pending_asset_verification");
  }
  const elsewhere = world({ rights: { async decide(request) { const o = approve(request); return o.kind === "decided" ? { kind: "decided", value: { ...o.value, subject: { kind: "asset", assetId: "asset-2", sha256: A } } } : o; } } });
  elsewhere.outbox.enqueue(); ran(await elsewhere.run());
  assert.equal(reasonOf(elsewhere), "RIGHTS_INVALID");
  for (const w of [denied, undecided, elsewhere]) assert.equal(w.calls.render.length, 0);
});

test("fonts: an unlicensed font (and the empty default map) blocks; a licensed font whose bytes differ blocks; a licensed one passes", async () => {
  const layers = [imageLayer(), textLayer()];
  const none = world({ layers }); none.outbox.enqueue(); ran(await none.run());
  assert.equal(reasonOf(none), "FONT_UNLICENSED");
  const other = world({ layers, fonts: new Map([["font-1", { ...font, fileSha256: "e".repeat(64) }]]) }); other.outbox.enqueue(); ran(await other.run());
  assert.equal(reasonOf(other), "FONT_UNLICENSED");
  const licensed = world({ layers, fonts: new Map([["font-1", font]]) }); licensed.outbox.enqueue(); ran(await licensed.run());
  assert.equal(licensed.job.state, "awaiting_human_qa");
});

// ---- the profile and the preflight outcome -----------------------------------------------------------------------------------------------

test("an incomplete profile blocks with an S3 report and event, and nothing renders", async () => {
  const w = world({ profile: { schemaVersion: "print-profile.v2" } }); w.outbox.enqueue(); ran(await w.run());
  assert.equal(w.job.state, "preflight_blocked");
  assert.equal(reasonOf(w), "PROFILE_INCOMPLETE");
  assert.equal(w.events[0]?.payload.result, "profile_incomplete"); assert.equal(w.calls.render.length, 0);
});

test("API-R2-09: payment captured with a failed profile check never reaches human QA, and no manifest is linked", async () => {
  const lowResolution = world({ facts: { widthPx: 100, heightPx: 100 } }); lowResolution.outbox.enqueue(); ran(await lowResolution.run());
  assert.equal(lowResolution.job.state, "preflight_blocked"); assert.notEqual(lowResolution.job.state, "awaiting_human_qa");
  assert.equal(reasonOf(lowResolution), "PREFLIGHT_HARD_ISSUES");
  assert.equal(lowResolution.events[0]?.payload.result, "blocked");
  assert.equal(lowResolution.links.length, 0);
  assert.equal(lowResolution.outcomes.filter(o => o.outcome.outcome === "passed").length, 0);
  // The renderer's own blocked artifact (hard errors in the render) blocks too, even when the report is clean.
  const hard = world(); hard.outbox.enqueue();
  const inner = hard.deps.renderer;
  const wrapped: PrintRenderHost = { engineVersion: ENGINE, async render(request, ports, signal) {
    const blockedStore = { get: ports.store.get, async putOnce(key: string, write: RenderStoreWrite) { return ports.store.putOnce(key, { ...write, result: { ...write.result, state: "blocked", hardErrors: [issue("OVERSIZE")] } }); } };
    return inner.render(request, { ...ports, store: blockedStore }, signal);
  } };
  ran(await runProductionIntake({ ...hard.deps, renderer: wrapped }, CONFIG, SIGNAL()));
  assert.equal(hard.job.state, "preflight_blocked"); assert.equal(reasonOf(hard), "RENDER_HARD_ERRORS"); assert.equal(hard.links.length, 0);
  assert.equal(hard.events[0]?.payload.result, "blocked", "the event states the job's real outcome, not the clean report's");
});

test("unmeasured gradient and stroke analysis (null from the renderer) fail closed under hard checks and pass under advisory ones", async () => {
  const hardChecks = world({ facts: { analysis: null } }); hardChecks.outbox.enqueue(); ran(await hardChecks.run());
  assert.equal(hardChecks.job.state, "preflight_blocked");
  const lenient = profile({ checks: checks({ GRADIENT_RISK: "advisory", SMALL_STROKE: "advisory" }) });
  const advisory = world({ facts: { analysis: null }, profile: lenient, storedProfile: lenient }); advisory.outbox.enqueue(); ran(await advisory.run());
  assert.equal(advisory.job.state, "awaiting_human_qa");
});

test("a profile whose bytes are not the stored definition is never rendered: exception", async () => {
  const w = world({ profile: profile({ label: "Edited after storage" }) }); w.outbox.enqueue(); ran(await w.run());
  assert.equal(w.job.state, "production_exception"); assert.equal(w.exceptions[0]?.reason, "JOB_RECORD_INVALID"); assert.equal(w.calls.render.length, 0);
});

test("a scene with no image source blocks NO_IMAGE_SOURCE (the render contract needs one source hash)", async () => {
  const w = world({ layers: [textLayer()], fonts: new Map([["font-1", font]]) }); w.outbox.enqueue(); ran(await w.run());
  assert.equal(w.job.state, "preflight_blocked"); assert.equal(reasonOf(w), "NO_IMAGE_SOURCE"); assert.equal(w.calls.render.length, 0);
});

// ---- the renderer's outcomes --------------------------------------------------------------------------------------------------------------

test("a render timeout retries only under the SAME content-hash key and the typed cap, then the job goes to exception", async () => {
  const w = world({ render: () => ({ kind: "transient", code: "RENDER_TIMEOUT" }) }); w.outbox.enqueue();
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const report = ran(await w.run());
    assert.equal(report.retried + report.deadLettered, 1, `attempt ${attempt}`);
    if (attempt < 3) { assert.equal(w.job.state, "preflight_pending"); w.outbox.expireLeases(); }
  }
  assert.equal(w.outbox.messages[0]?.attempts, 3);
  assert.equal(w.outbox.messages[0]?.status, "dead");
  assert.equal(w.job.state, "production_exception"); assert.equal(w.exceptions[0]?.reason, "RENDER_ATTEMPTS_EXHAUSTED");
  assert.equal(w.calls.render.length, 3, "one render call per delivery: S7 has no retry loop of its own");
  assert.equal(new Set(w.calls.render.map(r => r.idempotencyKey)).size, 1, "every attempt used the same key");
  assert.equal(w.outcomes.length, 0); assert.equal(w.rows.size, 0);
  assert.equal(w.outbox.state.failCalls.every(call => call.errorCode === "RENDER_TIMEOUT"), true);
});

test("a render that throws is a transient failure, never a block", async () => {
  const w = world(); w.outbox.enqueue();
  const throwing: PrintRenderHost = { engineVersion: ENGINE, async render() { throw new Error("socket hang up"); } };
  const report = ran(await runProductionIntake({ ...w.deps, renderer: throwing }, CONFIG, SIGNAL()));
  assert.equal(report.retried, 1); assert.equal(w.job.state, "preflight_pending");
});

test("a refused source blocks RENDER_REFUSED with evidence; an integrity refusal is an exception; any other typed refusal blocks with its code", async () => {
  const refused = world({ render: () => ({ kind: "refused", issues: [issue("MISSING_PIXELS")] }) }); refused.outbox.enqueue(); ran(await refused.run());
  assert.equal(refused.job.state, "preflight_blocked"); assert.equal(reasonOf(refused), "RENDER_REFUSED"); assert.equal(refused.events.length, 0);
  const integrity = world({ render: () => ({ kind: "failed", code: "SCENE_HASH_MISMATCH" }) }); integrity.outbox.enqueue(); ran(await integrity.run());
  assert.equal(integrity.job.state, "production_exception"); assert.equal(integrity.exceptions[0]?.reason, "SCENE_HASH_MISMATCH");
  const typed = world({ render: () => ({ kind: "failed", code: "MULTI_ZONE_NOT_SUPPORTED" }) }); typed.outbox.enqueue(); ran(await typed.run());
  assert.equal(typed.job.state, "preflight_blocked"); assert.equal(reasonOf(typed), "MULTI_ZONE_NOT_SUPPORTED");
});

// ---- the message and the job record ---------------------------------------------------------------------------------------------------------

test("a poison message is dead-lettered at once and touches no job; a wrong job record is dead-lettered or an exception", async () => {
  const garbage = world(); garbage.outbox.enqueue({ nonsense: true });
  const report = ran(await garbage.run());
  assert.equal(report.deadLettered, 1); assert.equal(garbage.outbox.messages[0]?.status, "dead");
  assert.equal(garbage.outbox.state.failCalls[0]?.errorCode, "MESSAGE_INVALID"); assert.equal(garbage.outbox.state.failCalls[0]?.maxAttempts, 1);
  assert.equal(garbage.calls.startPreflight + garbage.calls.render.length, 0);
  const mismatched = world(); mismatched.outbox.enqueue(mismatched.eventPayload({}, { sceneSha256: "c".repeat(64) })); ran(await mismatched.run());
  assert.equal(mismatched.outbox.messages[0]?.status, "dead"); assert.equal(mismatched.outbox.state.failCalls[0]?.errorCode, "EVENT_JOB_MISMATCH"); assert.equal(mismatched.job.state, "pending_asset_verification");
  const unknown = world(); unknown.outbox.enqueue(unknown.eventPayload({}, { productionJobId: randomUUID() })); ran(await unknown.run());
  assert.equal(unknown.outbox.state.failCalls[0]?.errorCode, "JOB_NOT_FOUND");
  const wrongTopic = world(); const m = wrongTopic.outbox.enqueue(); (m as { topic: string }).topic = "commerce.other.v1";
  assert.equal(ran(await wrongTopic.run()).claimed, 0, "a message of another topic is never claimed");
});

test("storefront: a job for a different brand than the event, or for a brand outside the allow-list, is an exception and never a default", async () => {
  const w = world({ storefront: "memeskins" }); w.outbox.enqueue(); ran(await w.run());
  assert.equal(w.job.state, "production_exception"); assert.equal(w.exceptions[0]?.reason, "STOREFRONT_MISMATCH");
  const unknown = world({ knownStorefronts: new Set(["memeskins"]) }); unknown.outbox.enqueue(); ran(await unknown.run());
  assert.equal(unknown.exceptions[0]?.reason, "STOREFRONT_UNKNOWN"); assert.equal(unknown.calls.render.length, 0);
});

test("a scene that is not the stored hash is an exception before anything is verified or rendered", async () => {
  const w = world(); (w.job as { scene: unknown }).scene = sceneOf([imageLayer({ widthMm: 51 })]); w.outbox.enqueue(); ran(await w.run());
  assert.equal(w.job.state, "production_exception"); assert.equal(w.exceptions[0]?.reason, "JOB_RECORD_INVALID"); assert.equal(w.calls.render.length, 0);
});

test("every blocked reason is recorded with a hash and a code, and every exception carries evidence", async () => {
  const scenarios: [string, Opts][] = [
    ["ASSET_QUARANTINED", { assets: [cleanRow({ scanStatus: "quarantined" })] }], ["ASSET_NOT_FOUND", { assets: [] }], ["FONT_UNLICENSED", { layers: [imageLayer(), textLayer()] }],
    ["PROFILE_INCOMPLETE", { profile: {} }], ["PREFLIGHT_HARD_ISSUES", { facts: { widthPx: 100, heightPx: 100 } }], ["RENDER_REFUSED", { render: () => ({ kind: "refused", issues: [issue("MISSING_PIXELS")] }) }],
    ["NO_IMAGE_SOURCE", { layers: [textLayer()], fonts: new Map([["font-1", font]]) }],
  ];
  for (const [reason, opts] of scenarios) {
    const w = world(opts); w.outbox.enqueue(); ran(await w.run());
    const outcome = w.outcomes[0]?.outcome; assert.ok(outcome && outcome.outcome === "blocked", reason);
    assert.equal(outcome.reason, reason); assert.match(outcome.reportSha256, /^[a-f0-9]{64}$/, reason); assert.equal(w.job.state, "preflight_blocked", reason);
  }
  const w = world({ storefront: "memeskins" }); w.outbox.enqueue(); ran(await w.run());
  assert.match(w.exceptions[0]!.evidence, /^intake-evidence:[a-f0-9]{64}$/);
});

// ---- review findings (independent security review, 2026-12-20) ----------------------------------------------------------------------------

test("a message whose attempts were spent before it came due is dead-lettered by the claim and its job still reaches exception", async () => {
  const w = world(); const m = w.outbox.enqueue(); (m as { attempts: number }).attempts = 3;
  const report = ran(await w.run());
  assert.equal(report.deadLettered, 1); assert.equal(report.claimed, 0);
  assert.equal(w.job.state, "production_exception"); assert.equal(w.exceptions[0]?.reason, "INTAKE_ATTEMPTS_EXHAUSTED");
});

test("the last delivery moves the job to exception BEFORE the message is dead-lettered; if that fails the message stays leased and the next claim finishes it", async () => {
  const w = world({ render: () => ({ kind: "transient", code: "RENDER_TIMEOUT" }) }); w.outbox.enqueue();
  for (let attempt = 1; attempt <= 2; attempt += 1) { ran(await w.run()); w.outbox.expireLeases(); }
  const real = w.deps.store.markException; let broken = true;
  const flaky: ProductionIntakeDeps = { ...w.deps, store: { ...w.deps.store, async markException(...args) { if (broken) throw new Error("db blip"); return real(...args); } } };
  const third = ran(await runProductionIntake(flaky, CONFIG, SIGNAL()));
  assert.deepEqual(third.unresolved, [w.jobId]);
  assert.equal(w.outbox.messages[0]?.status, "leased", "not dead-lettered: the job would have been stranded");
  assert.equal(w.job.state, "preflight_pending");
  broken = false; w.outbox.expireLeases();
  const fourth = ran(await runProductionIntake(flaky, CONFIG, SIGNAL()));
  assert.equal(fourth.deadLettered, 1); assert.deepEqual(fourth.unresolved, []);
  assert.equal(w.outbox.messages[0]?.status, "dead"); assert.equal(w.job.state, "production_exception");
});

test("a clean asset quarantined while the renders ran is caught before anything is stored, and the next pass blocks it", async () => {
  let ref: ReturnType<typeof world> | undefined;
  const w = world({ render: request => { if (request.outputVariant === "qa_proof") (ref!.job.assets as IntakeAssetRow[])[0] = cleanRow({ scanStatus: "quarantined" }); return null; } }); ref = w; w.outbox.enqueue();
  assert.equal(ran(await w.run()).retried, 1);
  assert.equal(w.job.state, "preflight_pending"); assert.equal(w.rows.size, 0, "no manifest stored under a stale report"); assert.equal(w.calls.recordOutcome, 0);
  w.outbox.expireLeases(); ran(await w.run());
  assert.equal(w.job.state, "preflight_blocked"); assert.equal(reasonOf(w), "ASSET_QUARANTINED");
});

test("a worker that read a stale state cannot push a job another worker already advanced into exception", async () => {
  let ref: ReturnType<typeof world> | undefined;
  const w = world({ render: () => { ref!.job.state = "awaiting_human_qa"; return { kind: "failed", code: "SCENE_HASH_MISMATCH" }; } }); ref = w; w.outbox.enqueue();
  assert.equal(ran(await w.run()).acknowledged, 1);
  assert.equal(w.job.state, "awaiting_human_qa"); assert.equal(w.calls.markException, 0);
});

test("an absent brand allow-list or a non-Map font registry closes the runner; an empty allow-list refuses every job", async () => {
  const w = world(); w.outbox.enqueue();
  assert.deepEqual(await runProductionIntake({ ...w.deps, knownStorefronts: undefined }, CONFIG, SIGNAL()), { state: "closed", reason: "PORT_ABSENT" });
  assert.deepEqual(await runProductionIntake({ ...w.deps, licensedFonts: {} as never }, CONFIG, SIGNAL()), { state: "closed", reason: "PORT_ABSENT" });
  assert.equal(w.outbox.messages[0]?.status, "pending");
  ran(await runProductionIntake({ ...w.deps, knownStorefronts: new Set() }, CONFIG, SIGNAL()));
  assert.equal(w.exceptions[0]?.reason, "STOREFRONT_UNKNOWN");
});

test("config values above the database's own ceilings close the runner instead of throwing every pass", () => {
  const good = { M5_INTAKE_BATCH_LIMIT: "10", M5_INTAKE_LEASE_SECONDS: "300", M5_INTAKE_MAX_ATTEMPTS: "3", M5_INTAKE_RETRY_AFTER_SECONDS: "60" };
  for (const [key, ok, over] of [["M5_INTAKE_BATCH_LIMIT", "1000", "1001"], ["M5_INTAKE_LEASE_SECONDS", "86400", "86401"], ["M5_INTAKE_MAX_ATTEMPTS", "10000", "10001"], ["M5_INTAKE_RETRY_AFTER_SECONDS", "2592000", "2592001"]] as const) {
    assert.equal(intakeConfig({ ...good, [key]: ok }).state, "open", key);
    const state = intakeConfig({ ...good, [key]: over }); assert.equal(state.state, "closed", key); assert.deepEqual(state.state === "closed" && state.invalid, [key]);
  }
});

test("a message whose aggregate is not the order its payload names is poison; an unexpected error reports its class and never its message", async () => {
  const w = world(); const m = w.outbox.enqueue(); (m as { aggregateId: string }).aggregateId = "order_other";
  assert.equal(ran(await w.run()).deadLettered, 1); assert.equal(w.outbox.state.failCalls[0]?.errorCode, "MESSAGE_INVALID");
  const boom = world(); boom.outbox.enqueue();
  const report = ran(await runProductionIntake({ ...boom.deps, store: { ...boom.deps.store, async readJob() { throw new TypeError("secret 12 Main St"); } } }, CONFIG, SIGNAL()));
  assert.deepEqual(report.jobs.map(j => j.outcome), ["error:TypeError"]); assert.doesNotMatch(JSON.stringify(report), /Main St/);
});

test("a wrong output variant from the renderer is a contract breach, not a stored manifest", async () => {
  const w = world(); w.outbox.enqueue();
  const inner = w.deps.renderer;
  const lying: PrintRenderHost = { engineVersion: ENGINE, async render(request, ports, signal) {
    return inner.render(request, { ...ports, store: { get: ports.store.get, putOnce: (key, write) => ports.store.putOnce(key, { ...write, manifest: { ...write.manifest, outputVariant: request.outputVariant === "print_master" ? "qa_proof" : "print_master" } }) } }, signal);
  } };
  ran(await runProductionIntake({ ...w.deps, renderer: lying }, CONFIG, SIGNAL()));
  assert.equal(w.job.state, "production_exception"); assert.equal(w.exceptions[0]?.reason, "RENDER_HOST_CONTRACT"); assert.equal(w.rows.size, 0);
});
