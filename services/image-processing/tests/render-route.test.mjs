// M5 S4: POST /v1/render/print over a real local HTTP boundary. The route is closed in every configuration this repository can build
// (caps unset, no ports); an open renderer is injected here only to exercise the HTTP mapping.
import assert from "node:assert/strict";
import test from "node:test";
import { sha256Hex } from "../src/render/canonical.mjs";
import { createRenderService, memoryRenderStore } from "../src/render/service.mjs";
import { createWorker, workerConfig } from "../src/server.mjs";
import { imageLayer, memoryPorts, requestFor, SYNTHETIC_CAPS, SYNTHETIC_ENGINE, syntheticPng, syntheticScene } from "./render-fixtures.mjs";

const token = "synthetic-test-only-token-000000000000";

async function listen(t, renderer) {
  const logs = [];
  const server = createWorker(workerConfig({ M2_ENV: "local", M2_PROCESSING_TOKEN: token }), entry => logs.push(entry), renderer);
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const base = `http://127.0.0.1:${server.address().port}/v1/render/print`;
  const call = (body, headers = {}) => fetch(base, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });
  return { call, logs };
}

test("closed by default: authentication first, then the strict schema, then 503 RENDERER_CLOSED", async t => {
  const { call, logs } = await listen(t, null);
  const scene = syntheticScene([imageLayer("a".repeat(64))]);
  const request = requestFor(scene);
  assert.equal((await call(request, { authorization: "Bearer forged" })).status, 401);
  assert.equal((await call(request, { authorization: "" })).status, 401);
  const closed = await call(request);
  assert.equal(closed.status, 503);
  assert.deepEqual(await closed.json(), { code: "RENDERER_CLOSED" });
  assert.equal((await call({ ...request, url: "https://attacker.example/x.png" })).status, 400);
  assert.equal((await call(request, { "content-type": "text/plain" })).status, 415);
  assert.equal((await call({ ...request, padding: "x".repeat(9000) })).status, 413);
  assert.equal((await call("{not json")).status, 400);
  const text = JSON.stringify(logs);
  for (const secret of [token, request.idempotencyKey, "attacker.example", scene.pages[0].layers[0].sourceAssetSha256]) assert.ok(!text.includes(secret), "logs carry no token, key, hash or URL");
});

test("an arbitrary URL in a request is rejected without resolving or fetching anything", async t => {
  const art = await syntheticPng(64, 48);
  const sha = sha256Hex(art);
  const scene = syntheticScene([imageLayer(sha)]);
  const ports = memoryPorts({ scene, assets: new Map([[sha, { bytes: art }]]) });
  const renderer = createRenderService({ caps: SYNTHETIC_CAPS, engineVersion: SYNTHETIC_ENGINE, ports, fonts: new Map(), store: memoryRenderStore() });
  const { call } = await listen(t, renderer);
  const outbound = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (input, init) => { const url = String(input); if (!url.startsWith("http://127.0.0.1:")) outbound.push(url); return realFetch(input, init); };
  try {
    for (const key of ["url", "sourceUrl", "assetUrl", "callbackUrl"]) assert.equal((await call({ ...requestFor(scene), [key]: "https://attacker.example/art.png" })).status, 400);
  } finally { globalThis.fetch = realFetch; }
  assert.deepEqual(outbound, []);
  assert.deepEqual(ports.calls, { jobs: 0, resolve: 0, readBytes: 0 });
});

test("open renderer: 200 with a RenderResultV1, replay header on a repeat, typed refusals with issues", async t => {
  const art = await syntheticPng(120, 80);
  const sha = sha256Hex(art);
  const scene = syntheticScene([imageLayer(sha)]);
  const renderer = createRenderService({ caps: SYNTHETIC_CAPS, engineVersion: SYNTHETIC_ENGINE, ports: memoryPorts({ scene, assets: new Map([[sha, { bytes: art }]]) }), fonts: new Map(), store: memoryRenderStore() });
  const { call } = await listen(t, renderer);
  const request = requestFor(scene);
  const first = await call(request);
  assert.equal(first.status, 200);
  assert.equal(first.headers.get("x-vynvori-render-replay"), null);
  const result = await first.json();
  assert.deepEqual(Object.keys(result).sort(), ["artifactManifestId", "engineVersion", "hardErrors", "pxHeight", "pxWidth", "schemaVersion", "sha256", "state", "warnings"]);
  assert.equal(result.schemaVersion, "render-result.v1");
  const second = await call(request);
  assert.equal(second.headers.get("x-vynvori-render-replay"), "1");
  assert.deepEqual(await second.json(), result);
  const mismatch = await call({ ...request, idempotencyKey: "0".repeat(64) });
  assert.equal(mismatch.status, 409);
  assert.deepEqual(await mismatch.json(), { code: "IDEMPOTENCY_KEY_MISMATCH" });

  const quarantined = syntheticScene([imageLayer(sha)]);
  const refusing = createRenderService({ caps: SYNTHETIC_CAPS, engineVersion: SYNTHETIC_ENGINE, ports: memoryPorts({ scene: quarantined, assets: new Map([[sha, { bytes: art, scanStatus: "quarantined" }]]) }), fonts: new Map(), store: memoryRenderStore() });
  const other = await listen(t, refusing);
  const refused = await other.call(requestFor(quarantined));
  assert.equal(refused.status, 422);
  assert.deepEqual(await refused.json(), { code: "RENDER_REFUSED", issues: [{ code: "ASSET_HASH_MISSING", severity: "hard", zoneId: "front", layerId: "art", detail: "scan_quarantined" }] });
});
