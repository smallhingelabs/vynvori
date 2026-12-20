// M5 S4: canonical hashes, typed caps and the strict request schema. No sharp here.
import assert from "node:assert/strict";
import test from "node:test";
import { canonicalJson, renderIdempotencyKey, sceneSha256 } from "../src/render/canonical.mjs";
import { RENDER_CAP_KEYS, renderConfig } from "../src/render/config.mjs";
import { RENDER_BODY_MAX_BYTES, SCENE_LIMITS, validateProfileForRender, validateRenderRequest, validateScene } from "../src/render/request.mjs";
import { requestFor, syntheticProfile, syntheticScene } from "./render-fixtures.mjs";

test("scene hash and idempotency key match the TypeScript originals byte for byte", () => {
  // Vectors computed with packages/contracts canonicalSceneJson and packages/commerce canonicalJson (tsx, 2026-12-20). A drift here would
  // make the renderer's scene hash or key differ from the one S3, S5 and S7 compute.
  const scene = { schemaVersion: "composition-scene.v1", productFamily: "synthetic-tee", printProfileId: "synthetic-profile", printProfileVersion: "1",
    pages: [{ zoneId: "zb", layers: [] }, { zoneId: "za", layers: [
      { kind: "text", layerId: "t1", text: "Synthetic", fontAssetId: "font-synthetic", fontFileSha256: "a".repeat(64), fontLicenseVersion: "lic-1", fontSizePt: 12, color: "#102030", xMm: 1.23456, yMm: 2, widthMm: 40, heightMm: 10, rotationDeg: 0, zIndex: 2, visible: true },
      { kind: "image", layerId: "i1", sourceAssetId: "asset-1", sourceAssetSha256: "b".repeat(64), xMm: 10.0004, yMm: 20, widthMm: 90.1, heightMm: 60, rotationDeg: 17.00001, zIndex: 0, visible: true }] }] };
  assert.equal(sceneSha256(scene), "b1e01677b778e4a9eb1afc093f67569ac4387add9f58787e4b431794484333df");
  assert.equal(renderIdempotencyKey({ sceneSha256: "c".repeat(64), printProfileId: "synthetic-profile", printProfileVersion: "1", medusaVariantId: "variant_01SYNTH", outputVariant: "print_master", engineVersion: "vynvori-render.1+sharp.0.35.5+vips.8.18.7" }),
    "3b7334f814d02a80701ba97c40264d744fec984942d7950a7fd1864e7ed13817");
  assert.throws(() => canonicalJson({ a: Number.NaN }));
  assert.throws(() => canonicalJson({ a: -0 }));
});

test("every renderer cap is required: unset or malformed closes the renderer, nothing is defaulted", () => {
  const full = Object.fromEntries(Object.values(RENDER_CAP_KEYS).map(key => [key, "7"]));
  assert.equal(renderConfig({}).state, "closed");
  assert.deepEqual(renderConfig({}).missing, Object.values(RENDER_CAP_KEYS));
  assert.equal(renderConfig(full).state, "open");
  for (const key of Object.values(RENDER_CAP_KEYS)) {
    assert.equal(renderConfig({ ...full, [key]: undefined }).state, "closed", `${key} unset`);
    for (const bad of ["0", "-1", "1.5", "1e6", " 7", "0x10", "99999999999999999"]) assert.equal(renderConfig({ ...full, [key]: bad }).state, "closed", `${key}=${bad}`);
  }
});

test("the render request is exactly RenderRequestV1: a URL, bytes, extra keys or unsorted hashes are rejected", () => {
  const request = requestFor(syntheticScene([{ kind: "image", layerId: "a", sourceAssetId: "x", sourceAssetSha256: "d".repeat(64), xMm: 0, yMm: 0, widthMm: 1, heightMm: 1, rotationDeg: 0, zIndex: 0, visible: true }]));
  assert.deepEqual(validateRenderRequest(request), request);
  const invalid = [
    { ...request, url: "https://attacker.example/art.png" }, { ...request, sourceUrl: "file:///etc/passwd" }, { ...request, bytes: "iVBORw0KGgo=" },
    { ...request, expectedSourceHashes: ["f".repeat(64), "e".repeat(64)] }, { ...request, expectedSourceHashes: ["e".repeat(64), "e".repeat(64)] },
    { ...request, expectedSourceHashes: [] }, { ...request, outputVariant: "ui_preview" }, { ...request, idempotencyKey: "A".repeat(64) },
    { ...request, schemaVersion: "render-request.v2" }, { ...request, jobId: "../../etc" }, null, [], "x",
  ];
  for (const body of invalid) assert.throws(() => validateRenderRequest(body), error => error.code === "INVALID_RENDER_REQUEST" && error.status === 400);
  const largest = { ...request, expectedSourceHashes: Array.from({ length: SCENE_LIMITS.maxLayersPerScene }, (_, i) => i.toString(16).padStart(64, "0")) };
  assert.ok(JSON.stringify(largest).length < RENDER_BODY_MAX_BYTES, "the body cap rejects nothing valid");
});

test("scene and profile shapes are re-validated even though they come from a trusted port", () => {
  const layer = { kind: "image", layerId: "a", sourceAssetId: "x", sourceAssetSha256: "d".repeat(64), xMm: 0, yMm: 0, widthMm: 1, heightMm: 1, rotationDeg: 0, zIndex: 0, visible: true };
  assert.ok(validateScene(syntheticScene([layer])));
  for (const bad of [{ ...layer, widthMm: 0 }, { ...layer, xMm: Number.POSITIVE_INFINITY }, { ...layer, url: "https://x" }, { ...layer, kind: "svg" }, { ...layer, widthMm: 9999 }]) {
    assert.throws(() => validateScene(syntheticScene([bad])), error => error.code === "SCENE_INVALID");
  }
  const text = { kind: "text", layerId: "t", text: "x", fontAssetId: "f", fontFileSha256: "a".repeat(64), fontLicenseVersion: "l", fontSizePt: 9, color: "red", xMm: 0, yMm: 0, widthMm: 1, heightMm: 1, rotationDeg: 0, zIndex: 0, visible: true };
  assert.throws(() => validateScene(syntheticScene([text])), error => error.code === "SCENE_INVALID", "colour must be #rrggbb");
  const scene = syntheticScene([layer]);
  assert.ok(validateProfileForRender(syntheticProfile(), scene));
  const { checks, ...noChecks } = syntheticProfile();
  assert.throws(() => validateProfileForRender(noChecks, scene), error => error.code === "PROFILE_INCOMPLETE");
  assert.throws(() => validateProfileForRender(syntheticProfile({ checks: { ...checks, SMALL_STROKE: undefined } }), scene), error => error.code === "PROFILE_INCOMPLETE");
  assert.throws(() => validateProfileForRender(syntheticProfile({ minEffectivePpi: undefined }), scene), error => error.code === "PROFILE_INCOMPLETE");
  assert.throws(() => validateProfileForRender(syntheticProfile({ acceptedFormats: ["tiff"] }), scene), error => error.code === "UNSUPPORTED_OUTPUT_FORMAT");
  assert.throws(() => validateProfileForRender(syntheticProfile({ colour: { kind: "icc", iccProfileSha256: "e".repeat(64) } }), scene), error => error.code === "UNSUPPORTED_COLOUR_PROFILE");
  assert.throws(() => validateProfileForRender(syntheticProfile({ version: "2" }), scene), error => error.code === "PROFILE_MISMATCH");
});
