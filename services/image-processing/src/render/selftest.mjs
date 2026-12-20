// M5 S4 (ADR-0031 D6): determinism self-test. Renders one built-in SYNTHETIC scene twice in the same process through the real decode
// policy (pre-check, loader allow-list, caps) and composition, and prints one JSON line with the artifact SHA-256. It serves nothing,
// reads no environment value and no file, and uses only SYNTHETIC_* constants, which are test values and never production caps.
//   in process:  tests/render-service.test.mjs compares it with SYNTHETIC_SELFTEST_SHA256;
//   in the image: scripts/test-worker-container.mjs runs `node src/render/selftest.mjs` inside the built container (container CI job) and
//                 compares the same constant, which proves byte-identical output in and out of the image.
import { pathToFileURL } from "node:url";
import sharp from "sharp";
import { sha256Hex } from "./canonical.mjs";
import { composeZone, configureSharp, decodeSource } from "./compose.mjs";

const SYNTHETIC_CAPS = Object.freeze({ maxInputBytes: 1_000_000, maxInputPixels: 1_000_000, maxInputDimensionPx: 4096, maxOutputPixels: 4_000_000, outputPpi: 150, timeoutMs: 30_000, childHeapMb: 256 });
const SYNTHETIC_CHECKS = Object.freeze(Object.fromEntries(["ALPHA_MISSING", "ASSET_HASH_MISSING", "FONT_UNLICENSED", "FORMAT_UNSUPPORTED", "GRADIENT_RISK", "LAYER_FORBIDDEN_OVERLAP",
  "LAYER_OUT_OF_BOUNDS", "LOW_EFFECTIVE_PPI", "MISSING_PIXELS", "OVERSIZE", "SMALL_STROKE", "UNDERBASE_NOTE"].map(code => [code, "advisory"])));
const SYNTHETIC_ZONE = Object.freeze({ zoneId: "synthetic-front", widthMm: 120, heightMm: 160, safeMarginMm: 5, bleedMm: 3, platenWidthMm: null, platenHeightMm: null });

/** Deterministic synthetic raster (seeded LCG), RGBA with a transparent border. */
export function syntheticRaster(width, height, seed = 123456789) {
  const raw = Buffer.alloc(width * height * 4);
  let state = seed;
  for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const i = (y * width + x) * 4, edge = x < 8 || y < 8 || x >= width - 8 || y >= height - 8;
    raw[i] = Math.floor((x * 255) / width); raw[i + 1] = Math.floor((y * 255) / height); raw[i + 2] = state >>> 24; raw[i + 3] = edge ? 0 : 255;
  }
  return raw;
}

export async function selftest() {
  configureSharp(sharp);
  const source = await sharp(syntheticRaster(300, 200), { raw: { width: 300, height: 200, channels: 4 } }).png({ compressionLevel: 9 }).toBuffer();
  const decoded = await decodeSource(sharp, source, SYNTHETIC_CAPS);
  const sha = sha256Hex(source);
  const page = { zoneId: SYNTHETIC_ZONE.zoneId, layers: [
    { kind: "image", layerId: "synthetic-art", sourceAssetId: "synthetic-asset", sourceAssetSha256: sha, xMm: 10, yMm: 20, widthMm: 90, heightMm: 60, rotationDeg: 17, zIndex: 0, visible: true },
    { kind: "image", layerId: "synthetic-art-clipped", sourceAssetId: "synthetic-asset", sourceAssetSha256: sha, xMm: 80, yMm: 120, widthMm: 60, heightMm: 40, rotationDeg: 0, zIndex: 1, visible: true },
  ] };
  const job = { page, zone: SYNTHETIC_ZONE, caps: SYNTHETIC_CAPS, outputVariant: "print_master", sources: new Map([[sha, decoded]]), fonts: new Map(),
    profile: { checks: SYNTHETIC_CHECKS, minEffectivePpi: 1, transparentBackground: "allowed" } };
  const first = await composeZone(sharp, job), second = await composeZone(sharp, job);
  const hashes = [sha256Hex(first.png), sha256Hex(second.png)];
  return { sha256: hashes[0], repeatIdentical: hashes[0] === hashes[1], pxWidth: first.pxWidth, pxHeight: first.pxHeight, sharp: sharp.versions.sharp, vips: sharp.versions.vips };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  selftest().then(result => { console.log(JSON.stringify(result)); process.exit(result.repeatIdentical ? 0 : 1); },
    () => { console.log(JSON.stringify({ error: "SELFTEST_FAILED" })); process.exit(1); });
}
