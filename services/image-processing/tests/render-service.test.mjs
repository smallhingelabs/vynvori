// M5 S4: the render service end to end with the REAL isolated child process and synthetic in-memory ports.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import sharp from "sharp";
import { sha256Hex } from "../src/render/canonical.mjs";
import { createRenderService, engineVersion, loadFontRegistry, memoryRenderStore, PINNED_FONTCONFIG_FILE, runIsolated } from "../src/render/service.mjs";
import { selftest } from "../src/render/selftest.mjs";
import {
  checkerboardPng, imageLayer, memoryPorts, requestFor, SYNTHETIC_CAPS, SYNTHETIC_ENGINE, syntheticPng, syntheticProfile, syntheticScene, testFontRegistry, testFontSha256, textLayer,
} from "./render-fixtures.mjs";
import { GOLDEN_TEXT_SCENE_SHA256, SYNTHETIC_SELFTEST_SHA256 } from "./render-golden.mjs";

const CHILD = path.join(path.dirname(fileURLToPath(import.meta.url)), "../src/render/child.mjs");

async function setup({ layers, profile, assets, caps = SYNTHETIC_CAPS, fonts, isolate, store = memoryRenderStore(), portsOver = {} } = {}) {
  const scene = syntheticScene(layers);
  const ports = { ...memoryPorts({ scene, profile, assets, ...portsOver }) };
  let renders = 0;
  const service = createRenderService({ caps, engineVersion: SYNTHETIC_ENGINE, ports, fonts: fonts ?? new Map(), store,
    isolate: isolate ?? ((message, c) => { renders += 1; return runIsolated(message, c); }) });
  return { scene, ports, service, store, renders: () => renders };
}
const rejectsWith = (code, status) => error => error.code === code && (status === undefined || error.status === status);

test("in-process golden: the self-test scene hashes to the pinned value and repeats byte-identically", async () => {
  const result = await selftest();
  assert.equal(result.repeatIdentical, true);
  assert.equal(result.sha256, SYNTHETIC_SELFTEST_SHA256);
});

test("renders a transparent print master in its own process; physical size and effective PPI are measured; replay returns the stored manifest", async () => {
  const art = await syntheticPng(300, 200);
  const sha = sha256Hex(art);
  const fonts = loadFontRegistry(testFontRegistry().registryFile);
  const layers = [imageLayer(sha, { rotationDeg: 12 }), textLayer(testFontSha256())];
  const first = await setup({ layers, assets: new Map([[sha, { bytes: art }]]), fonts });
  const request = requestFor(first.scene);
  const { replay, result } = await first.service.render(request);
  assert.equal(replay, false);
  assert.equal(result.state, "rendered");
  // Zone 100 x 120 mm plus 3 mm bleed each side = 106 x 126 mm at the synthetic 150 PPI.
  assert.equal(result.pxWidth, Math.round((106 * 150) / 25.4));
  assert.equal(result.pxHeight, Math.round((126 * 150) / 25.4));
  const record = await first.store.get(request.idempotencyKey);
  assert.equal(record.manifest.artifact.widthMm, 106);
  assert.equal(record.manifest.artifact.heightMm, 126);
  assert.equal(record.manifest.artifact.hasAlpha, true);
  assert.ok(record.manifest.artifact.coveragePpm > 0 && record.manifest.artifact.coveragePpm < 1_000_000, "transparent background around the art");
  assert.deepEqual(record.manifest.lineage.originalSha256s, [sha]);
  // Effective PPI = source pixels over printed inches, never DPI metadata: min(300 / (50 / 25.4), 200 / (40 / 25.4)) = 127.
  assert.equal(record.manifest.rasterLayers[0].effectivePpi, 127);
  assert.deepEqual(result.warnings.map(item => [item.code, item.layerId, item.severity]), [["LOW_EFFECTIVE_PPI", "art", "advisory"]]);
  assert.equal(record.assetFacts[0].format, "png");
  assert.equal(record.assetFacts[0].alpha, "present");
  const decoded = await sharp(record.artifact).metadata();
  assert.equal(decoded.format, "png");
  assert.equal(decoded.hasAlpha, true);
  assert.equal(sha256Hex(record.artifact), result.sha256);
  assert.equal(result.sha256, GOLDEN_TEXT_SCENE_SHA256, "golden: image + text scene");

  const again = await first.service.render(request);
  assert.equal(again.replay, true);
  assert.deepEqual(again.result, result);
  assert.equal(first.renders(), 1, "a replay never renders twice");

  // A fresh service, store and process: byte-identical artifact.
  const second = await setup({ layers, assets: new Map([[sha, { bytes: art }]]), fonts });
  assert.equal((await second.service.render(request)).result.sha256, result.sha256);
});

test("a hard severity blocks the result but still returns the measured artifact; real alpha versus checkerboard illusion", async () => {
  const art = await syntheticPng(300, 200), checker = await checkerboardPng();
  const [realSha, fakeSha] = [sha256Hex(art), sha256Hex(checker)];
  const profile = syntheticProfile({ transparentBackground: "required", checks: { ...syntheticProfile().checks, LOW_EFFECTIVE_PPI: "hard" } });
  const layers = [imageLayer(realSha), imageLayer(fakeSha, { layerId: "fake", sourceAssetId: "asset-fake", xMm: 40, yMm: 60, widthMm: 20, heightMm: 20, zIndex: 1 })];
  const { scene, service } = await setup({ layers, profile, assets: new Map([[realSha, { bytes: art }], [fakeSha, { bytes: checker }]]) });
  const { result } = await service.render(requestFor(scene));
  assert.equal(result.state, "blocked");
  assert.deepEqual(result.hardErrors.map(item => [item.code, item.layerId]), [["LOW_EFFECTIVE_PPI", "art"]]);
  assert.deepEqual(result.warnings.map(item => [item.code, item.layerId, item.detail]), [["ALPHA_MISSING", "fake", "checkerboard_baked"]], "real alpha raises nothing; the illusion is named");
  assert.ok(result.sha256 && result.pxWidth > 0);
});

test("the QA proof carries a SEPARATE overlay; the master never does; neither is a UI screenshot", async () => {
  const art = await syntheticPng(300, 200);
  const sha = sha256Hex(art);
  const { scene, service, store } = await setup({ layers: [imageLayer(sha)], assets: new Map([[sha, { bytes: art }]]) });
  const masterRequest = requestFor(scene), proofRequest = requestFor(scene, { outputVariant: "qa_proof" });
  const master = (await service.render(masterRequest)).result, proof = (await service.render(proofRequest)).result;
  assert.notEqual(master.sha256, proof.sha256);
  assert.notEqual(masterRequest.idempotencyKey, proofRequest.idempotencyKey);
  const pixel = async (bytes, x, y) => { const { data, info } = await sharp(bytes).ensureAlpha().raw().toBuffer({ resolveWithObject: true }); return [...data.subarray((y * info.width + x) * 4, (y * info.width + x) * 4 + 4)]; };
  const trimX = Math.round((3 * 150) / 25.4), midY = Math.round((63 * 150) / 25.4);
  const masterBytes = (await store.get(masterRequest.idempotencyKey)).artifact, proofBytes = (await store.get(proofRequest.idempotencyKey)).artifact;
  assert.deepEqual(await pixel(masterBytes, trimX, midY), [0, 0, 0, 0], "master is transparent on the trim line");
  assert.deepEqual(await pixel(proofBytes, trimX, midY), [255, 0, 0, 255], "proof draws the trim line");
  // A UI screenshot fixture: the same scene flattened on white at screen density. The print artifact must not be it.
  const screenshot = await sharp(masterBytes).resize({ width: Math.round((106 * 96) / 25.4) }).flatten({ background: "#ffffff" }).png().toBuffer();
  const screenshotMeta = await sharp(screenshot).metadata();
  assert.notEqual(sha256Hex(screenshot), master.sha256);
  assert.notEqual(screenshotMeta.width, master.pxWidth);
  assert.equal(screenshotMeta.hasAlpha, false);
});

test("sources come only through the resolver by id and hash, scan-clean, re-hashed", async () => {
  const art = await syntheticPng(120, 80);
  const sha = sha256Hex(art), other = await syntheticPng(120, 80, 99);
  const cases = [
    [{ bytes: art, served: other }, "hash_mismatch"],
    [{ bytes: art, scanStatus: "quarantined" }, "scan_quarantined"],
    [{ bytes: art, scanStatus: "pending" }, "scan_pending"],
    [{ bytes: art, reportedSha: "f".repeat(64) }, "hash_mismatch"],
  ];
  for (const [entry, detail] of cases) {
    const { scene, service } = await setup({ layers: [imageLayer(sha)], assets: new Map([[sha, entry]]) });
    await assert.rejects(service.render(requestFor(scene)), error => error.code === "RENDER_REFUSED" && error.issues[0].code === "ASSET_HASH_MISSING" && error.issues[0].detail === detail, detail);
  }
  const missing = await setup({ layers: [imageLayer(sha)], assets: new Map() });
  await assert.rejects(missing.service.render(requestFor(missing.scene)), error => error.issues?.[0]?.detail === "not_found");
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"/>');
  const hostile = await setup({ layers: [imageLayer(sha256Hex(svg))], assets: new Map([[sha256Hex(svg), { bytes: svg }]]) });
  await assert.rejects(hostile.service.render(requestFor(hostile.scene)), error => error.issues?.[0]?.code === "FORMAT_UNSUPPORTED", "refused inside the isolated process");
});

test("the caller cannot choose the key, the scene hash or the source set", async () => {
  const art = await syntheticPng(120, 80);
  const sha = sha256Hex(art);
  const { scene, service, ports } = await setup({ layers: [imageLayer(sha)], assets: new Map([[sha, { bytes: art }]]) });
  await assert.rejects(service.render(requestFor(scene, { idempotencyKey: "0".repeat(64) })), rejectsWith("IDEMPOTENCY_KEY_MISMATCH", 409));
  await assert.rejects(service.render(requestFor(scene, { engine: "vynvori-render.0+old" })), rejectsWith("IDEMPOTENCY_KEY_MISMATCH", 409), "a different engine is a different key");
  await assert.rejects(service.render(requestFor(scene, { expectedSourceHashes: ["0".repeat(64)] })), rejectsWith("SOURCE_SET_MISMATCH", 409));
  assert.equal(ports.calls.resolve, 0, "nothing was resolved for a refused request");
  const forged = await setup({ layers: [imageLayer(sha)], assets: new Map([[sha, { bytes: art }]]), portsOver: { sceneHashOverride: "1".repeat(64) } });
  await assert.rejects(forged.service.render(requestFor(forged.scene)), rejectsWith("SCENE_HASH_MISMATCH", 409));
  const gone = createRenderService({ caps: SYNTHETIC_CAPS, engineVersion: SYNTHETIC_ENGINE, fonts: new Map(), store: memoryRenderStore(),
    ports: { jobs: { resolve: async () => ({ kind: "not_found" }) }, assets: {} } });
  await assert.rejects(gone.render(requestFor(scene)), rejectsWith("NOT_FOUND", 404));
});

test("a replay that would produce different bytes is refused, not overwritten", async () => {
  const art = await syntheticPng(120, 80);
  const sha = sha256Hex(art);
  const racing = { async get() { return null; }, async putOnce() { return { kind: "exists", record: { result: { sha256: "0".repeat(64) } } }; } };
  const { scene, service } = await setup({ layers: [imageLayer(sha)], assets: new Map([[sha, { bytes: art }]]), store: racing });
  await assert.rejects(service.render(requestFor(scene)), rejectsWith("REPLAY_HASH_MISMATCH", 409));
});

test("fonts: only a bundled, hash-pinned font is rasterised; a changed file is refused inside the render process", async () => {
  assert.equal(loadFontRegistry().size, 0, "the committed registry is empty: no print font is licensed yet");
  const fontSha = testFontSha256();
  const unregistered = await setup({ layers: [textLayer(fontSha)] });
  await assert.rejects(unregistered.service.render(requestFor(unregistered.scene)), error => error.issues?.[0]?.code === "FONT_UNLICENSED" && error.issues[0].detail === "font_not_bundled");
  const wrongPin = await setup({ layers: [textLayer(fontSha)], fonts: loadFontRegistry(testFontRegistry({ registeredSha: "e".repeat(64) }).registryFile) });
  await assert.rejects(wrongPin.service.render(requestFor(wrongPin.scene)), error => error.issues?.[0]?.detail === "font_not_bundled");
  const registry = testFontRegistry();
  const fonts = loadFontRegistry(registry.registryFile);
  writeFileSync(registry.fontFile, Buffer.from("not the pinned font"));
  const tampered = await setup({ layers: [textLayer(fontSha)], fonts });
  await assert.rejects(tampered.service.render(requestFor(tampered.scene)), error => error.issues?.[0]?.code === "FONT_UNLICENSED" && error.issues[0].detail === "font_hash_mismatch");
});

test("the render process ignores the host's fontconfig; the pin is what makes text bytes stable", async () => {
  const fonts = loadFontRegistry(testFontRegistry().registryFile);
  const layers = [textLayer(testFontSha256(), { text: "Hinting probe 0123 AaBbGg", fontSizePt: 11 })];
  const pinned = await setup({ layers, fonts });
  const baseline = (await pinned.service.render(requestFor(pinned.scene))).result.sha256;
  // A deliberately different configuration: full hinting and the autohinter.
  const dir = mkdtempSync(path.join(tmpdir(), "vynvori-fc-"));
  const hostile = path.join(dir, "hostile.conf");
  writeFileSync(hostile, `<?xml version="1.0"?><!DOCTYPE fontconfig SYSTEM "fonts.dtd"><fontconfig><match target="font"><edit name="antialias" mode="assign"><bool>true</bool></edit><edit name="hinting" mode="assign"><bool>true</bool></edit><edit name="hintstyle" mode="assign"><const>hintfull</const></edit><edit name="autohint" mode="assign"><bool>true</bool></edit></match></fontconfig>`);
  const previous = process.env.FONTCONFIG_FILE;
  process.env.FONTCONFIG_FILE = hostile;
  try {
    const again = await setup({ layers, fonts });
    assert.equal((await again.service.render(requestFor(again.scene))).result.sha256, baseline, "the parent's FONTCONFIG_FILE never reaches the child");
  } finally { if (previous === undefined) delete process.env.FONTCONFIG_FILE; else process.env.FONTCONFIG_FILE = previous; }
  // Control: the same job in a child that IS given the hostile file renders different bytes, so the pin is load-bearing.
  const message = { page: pinned.scene.pages[0], zone: syntheticProfile().zones[0], profile: syntheticProfile(), caps: SYNTHETIC_CAPS, outputVariant: "print_master", sources: [],
    fonts: [...fonts.entries()].map(([fontAssetId, font]) => ({ fontAssetId, family: font.family, path: font.path, sha256: font.fileSha256 })) };
  const run = file => new Promise((resolve, reject) => {
    const child = fork(CHILD, [], { env: { FONTCONFIG_FILE: file, XDG_CACHE_HOME: dir, HOME: dir, LANG: "C" }, serialization: "advanced", stdio: ["ignore", "ignore", "ignore", "ipc"] });
    child.once("message", reply => resolve(sha256Hex(Buffer.from(reply.png)))); child.once("error", reject); child.send(message);
  });
  assert.equal(await run(PINNED_FONTCONFIG_FILE), baseline);
  assert.notEqual(await run(hostile), baseline);
});

test("isolation limits: wall-clock kill, one render at a time, unsupported shapes are typed refusals", async () => {
  const art = await syntheticPng(300, 200);
  const sha = sha256Hex(art);
  const slow = await setup({ layers: [imageLayer(sha)], assets: new Map([[sha, { bytes: art }]]), caps: { ...SYNTHETIC_CAPS, timeoutMs: 1 } });
  await assert.rejects(slow.service.render(requestFor(slow.scene)), rejectsWith("RENDER_TIMEOUT", 504));

  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const busy = await setup({ layers: [imageLayer(sha)], assets: new Map([[sha, { bytes: art }]]), isolate: async (message, caps) => { await gate; return runIsolated(message, caps); } });
  const first = busy.service.render(requestFor(busy.scene));
  const duplicate = busy.service.render(requestFor(busy.scene));
  await assert.rejects(busy.service.render(requestFor(busy.scene, { outputVariant: "qa_proof" })), rejectsWith("RENDER_BUSY", 503));
  release();
  assert.equal((await first).result.sha256, (await duplicate).result.sha256, "the same key joins the running render");

  const big = await setup({ layers: [imageLayer(sha)], assets: new Map([[sha, { bytes: art }]]), caps: { ...SYNTHETIC_CAPS, maxOutputPixels: 1000 } });
  await assert.rejects(big.service.render(requestFor(big.scene)), rejectsWith("OUTPUT_LIMIT_EXCEEDED"));
  const twoZones = syntheticScene([imageLayer(sha)]);
  twoZones.pages.push({ zoneId: "back", layers: [imageLayer(sha, { layerId: "art-back" })] });
  const multi = createRenderService({ caps: SYNTHETIC_CAPS, engineVersion: SYNTHETIC_ENGINE, fonts: new Map(), store: memoryRenderStore(),
    ports: memoryPorts({ scene: twoZones, assets: new Map([[sha, { bytes: art }]]) }) });
  await assert.rejects(multi.render(requestFor(twoZones)), rejectsWith("MULTI_ZONE_NOT_SUPPORTED"));
  const icc = await setup({ layers: [imageLayer(sha)], assets: new Map([[sha, { bytes: art }]]), profile: syntheticProfile({ colour: { kind: "icc", iccProfileSha256: "e".repeat(64) } }) });
  await assert.rejects(icc.service.render(requestFor(icc.scene)), rejectsWith("UNSUPPORTED_COLOUR_PROFILE"));
  const tiffOnly = await setup({ layers: [imageLayer(sha)], assets: new Map([[sha, { bytes: art }]]), profile: syntheticProfile({ acceptedFormats: ["tiff"] }) });
  await assert.rejects(tiffOnly.service.render(requestFor(tiffOnly.scene)), rejectsWith("UNSUPPORTED_OUTPUT_FORMAT"));
});

test("review fixes: text is bounded before rasterising, control characters are refused, identical-only joins, hung ports time out, PPI is in the engine", async () => {
  const fonts = loadFontRegistry(testFontRegistry().registryFile);
  const fontSha = testFontSha256();
  // 2000 newlines at a huge size in a short box: refused before pango allocates (the review's 90 GB probe).
  for (const over of [{ text: "\n".repeat(1999), fontSizePt: 2000 }, { text: "x".repeat(2000), fontSizePt: 18, heightMm: 20 }, { fontSizePt: 1e-7 }, { fontSizePt: 1e21 }]) {
    const { scene, service } = await setup({ layers: [textLayer(fontSha, over)], fonts, caps: { ...SYNTHETIC_CAPS, maxOutputPixels: 1_000_000 } });
    await assert.rejects(service.render(requestFor(scene)), rejectsWith("TEXT_LIMIT_EXCEEDED"), JSON.stringify(over).slice(0, 40));
  }
  for (const text of ["a\u0000b", "tab\there", "bell\u0007", "del\u007f"]) {
    const { scene, service } = await setup({ layers: [textLayer(fontSha, { text })], fonts });
    await assert.rejects(service.render(requestFor(scene)), rejectsWith("SCENE_INVALID"));
  }
  const multiline = await setup({ layers: [textLayer(fontSha, { text: "two\nlines", heightMm: 30 })], fonts });
  assert.equal((await multiline.service.render(requestFor(multiline.scene))).result.state, "rendered", "a newline is allowed");

  const art = await syntheticPng(120, 80);
  const sha = sha256Hex(art);
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const busy = await setup({ layers: [imageLayer(sha)], assets: new Map([[sha, { bytes: art }]]), isolate: async (message, caps) => { await gate; return runIsolated(message, caps); } });
  const running = busy.service.render(requestFor(busy.scene));
  await assert.rejects(busy.service.render(requestFor(busy.scene, { jobId: "job-other" })), rejectsWith("RENDER_BUSY"), "same key, other job: not joined");
  release();
  await running;

  const hung = await setup({ layers: [imageLayer(sha)], assets: new Map([[sha, { bytes: art }]]), caps: { ...SYNTHETIC_CAPS, timeoutMs: 50 } });
  hung.ports.jobs.resolve = () => new Promise(() => {});
  await assert.rejects(hung.service.render(requestFor(hung.scene)), rejectsWith("DEPENDENCY_TIMEOUT", 504));
  hung.ports.jobs.resolve = memoryPorts({ scene: hung.scene, assets: new Map([[sha, { bytes: art }]]) }).jobs.resolve;
  const after = createRenderService({ caps: SYNTHETIC_CAPS, engineVersion: SYNTHETIC_ENGINE, fonts: new Map(), store: memoryRenderStore(), ports: memoryPorts({ scene: hung.scene, assets: new Map([[sha, { bytes: art }]]) }) });
  assert.equal((await after.render(requestFor(hung.scene))).result.state, "rendered");
  await assert.rejects(hung.service.render(requestFor(hung.scene, { jobId: "job-again" })), error => error.code !== "RENDER_BUSY", "the hung call released the worker");

  assert.match(await engineVersion(300), /^vynvori-render\.1\+sharp\.[0-9.]+\+vips\.[0-9.]+\+ppi\.300$/);
  await assert.rejects(engineVersion(undefined));
});

test("the artifact is rendered from the quantised scene the hash covers: sub-micrometre differences cannot give two artifacts for one key", async () => {
  const art = await syntheticPng(120, 80);
  const sha = sha256Hex(art);
  const a = await setup({ layers: [imageLayer(sha, { xMm: 10.0001, rotationDeg: 7.00004 })], assets: new Map([[sha, { bytes: art }]]) });
  const b = await setup({ layers: [imageLayer(sha, { xMm: 10.0004, rotationDeg: 7.0 })], assets: new Map([[sha, { bytes: art }]]) });
  const [ra, rb] = [requestFor(a.scene), requestFor(b.scene)];
  assert.equal(ra.idempotencyKey, rb.idempotencyKey);
  assert.equal((await a.service.render(ra)).result.sha256, (await b.service.render(rb)).result.sha256);
});
