// SYNTHETIC fixtures for the M5 S4 renderer tests. Every image is generated here from code; no customer art, no real profile, no real cap.
// SYNTHETIC_* numbers are test values only and say nothing about production caps (those stay unset; ADR-0031).
import { copyFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";
import sharp from "sharp";
import { renderIdempotencyKey, sceneSha256, sha256Hex } from "../src/render/canonical.mjs";
import { CHECK_CODES } from "../src/render/request.mjs";
import { syntheticRaster } from "../src/render/selftest.mjs";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
/** An OFL font already in the repository (apps/web), used ONLY as a synthetic test font; the committed render registry stays empty. */
export const TEST_FONT_FILE = path.join(repo, "apps/web/src/fonts/archivo.ttf");
export const testFontSha256 = () => sha256Hex(readFileSync(TEST_FONT_FILE));

export const SYNTHETIC_CAPS = Object.freeze({ maxInputBytes: 2_000_000, maxInputPixels: 1_000_000, maxInputDimensionPx: 2000, maxOutputPixels: 4_000_000, outputPpi: 150, timeoutMs: 30_000, childHeapMb: 256 });
export const SYNTHETIC_ENGINE = "vynvori-render.1+sharp.test+vips.test";
export const SYNTHETIC_VARIANT = "variant_01SYNTHETIC";

export function syntheticProfile(over = {}) {
  return {
    schemaVersion: "print-profile.v2", profileId: "synthetic-profile", version: "1", status: "draft_unapproved", supplierRef: "synthetic-supplier",
    label: "SYNTHETIC", productFamily: "synthetic-tee",
    zones: [{ zoneId: "front", widthMm: 100, heightMm: 120, safeMarginMm: 5, bleedMm: 3, platenWidthMm: null, platenHeightMm: null }],
    minEffectivePpi: 150, minEffectivePpiBasis: "SYNTHETIC", acceptedFormats: ["png"], colour: { kind: "srgb" }, transparentBackground: "allowed",
    whiteUnderbase: "not_applicable", checks: Object.fromEntries(CHECK_CODES.map(code => [code, "advisory"])), smallStrokeMinMm: 1,
    approvalRef: null, approvalSha256: null, ...over,
  };
}

export const imageLayer = (sha, over = {}) => ({ kind: "image", layerId: "art", sourceAssetId: "asset-art", sourceAssetSha256: sha, xMm: 10, yMm: 10, widthMm: 50, heightMm: 40, rotationDeg: 0, zIndex: 0, visible: true, ...over });
export const textLayer = (fontSha, over = {}) => ({ kind: "text", layerId: "words", text: "SYNTHETIC & <Text>", fontAssetId: "font-test", fontFileSha256: fontSha, fontLicenseVersion: "lic-test",
  fontSizePt: 18, color: "#102030", xMm: 10, yMm: 70, widthMm: 80, heightMm: 20, rotationDeg: 0, zIndex: 1, visible: true, ...over });
export const syntheticScene = layers => ({ schemaVersion: "composition-scene.v1", productFamily: "synthetic-tee", printProfileId: "synthetic-profile", printProfileVersion: "1", pages: [{ zoneId: "front", layers }] });

export const pngFromRaw = (raw, width, height, channels = 4) => sharp(raw, { raw: { width, height, channels } }).png({ compressionLevel: 9 }).toBuffer();
export const syntheticPng = (width = 300, height = 200, seed = undefined) => pngFromRaw(syntheticRaster(width, height, seed), width, height);
/** Opaque art on a baked two-tone checkerboard: the transparency illusion doc 08 names. */
export function checkerboardPng(width = 160, height = 160, cell = 8) {
  const raw = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) {
    const i = (y * width + x) * 3, inner = x > 40 && x < 120 && y > 40 && y < 120;
    const tone = (Math.floor(x / cell) + Math.floor(y / cell)) % 2 === 0 ? 255 : 204;
    raw[i] = inner ? 200 : tone; raw[i + 1] = inner ? 30 : tone; raw[i + 2] = inner ? 60 : tone;
  }
  return pngFromRaw(raw, width, height, 3);
}

// ---- hand-built PNG containers for hostile cases ----
const SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
export function pngChunk(type, data) {
  const length = Buffer.alloc(4); length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}
export function rawPng(width, height, rows, extraChunks = []) {
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([SIG, pngChunk("IHDR", ihdr), ...extraChunks, pngChunk("IDAT", deflateSync(rows)), pngChunk("IEND", Buffer.alloc(0))]);
}

/** Temporary font registry holding a copy of the test font, registered under `registeredSha` (default: its real hash). */
export function testFontRegistry({ registeredSha } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "vynvori-font-"));
  copyFileSync(TEST_FONT_FILE, path.join(dir, "test-font.ttf"));
  const fileSha256 = registeredSha ?? testFontSha256();
  writeFileSync(path.join(dir, "registry.json"), JSON.stringify({ schemaVersion: "render-font-registry.v1", fonts: [{ fontAssetId: "font-test", family: "Archivo", fileSha256, file: "test-font.ttf" }] }));
  return { dir, registryFile: path.join(dir, "registry.json"), fontFile: path.join(dir, "test-font.ttf"), fileSha256 };
}

/** In-memory ports for one scene. `assets` maps sha -> { bytes, scanStatus?, assetId?, reportedSha?, served? }. `calls` counts every port call. */
export function memoryPorts({ scene, profile = syntheticProfile(), assets = new Map(), variant = SYNTHETIC_VARIANT, sceneHashOverride }) {
  const calls = { jobs: 0, resolve: 0, readBytes: 0 };
  return {
    calls,
    jobs: { async resolve() { calls.jobs += 1; return { kind: "found", scene, sceneSha256: sceneHashOverride ?? sceneSha256(scene), profile, medusaVariantId: variant }; } },
    assets: {
      async resolve(assetId, expected) {
        calls.resolve += 1;
        const entry = assets.get(expected);
        if (!entry) return { kind: "not_found" };
        return { kind: "found", facts: { assetId: entry.assetId ?? assetId, sha256: entry.reportedSha ?? expected, mime: "image/png", widthPx: 1, heightPx: 1, byteLength: entry.bytes.length, scanStatus: entry.scanStatus ?? "clean", scanAdapter: "synthetic", scanEvidenceRef: null } };
      },
      async readBytes(_assetId, expected) { calls.readBytes += 1; const entry = assets.get(expected); return entry ? { kind: "found", bytes: entry.served ?? entry.bytes } : { kind: "not_found" }; },
    },
  };
}

export function requestFor(scene, { outputVariant = "print_master", engine = SYNTHETIC_ENGINE, variant = SYNTHETIC_VARIANT, ...over } = {}) {
  const hashes = [...new Set(scene.pages.flatMap(page => page.layers.filter(layer => layer.kind === "image").map(layer => layer.sourceAssetSha256)))].sort();
  return {
    schemaVersion: "render-request.v1", jobId: "job-synthetic-1", compositionVersionId: "cv-synthetic-1", printProfileId: scene.printProfileId, printProfileVersion: scene.printProfileVersion,
    expectedSourceHashes: hashes, outputVariant,
    idempotencyKey: renderIdempotencyKey({ sceneSha256: sceneSha256(scene), printProfileId: scene.printProfileId, printProfileVersion: scene.printProfileVersion, medusaVariantId: variant, outputVariant, engineVersion: engine }),
    ...over,
  };
}
