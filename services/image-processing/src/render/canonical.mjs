// M5 S4 (ADR-0031 D6). Canonical encodings the renderer shares with the rest of VYNVORI. This worker is plain JavaScript with one
// dependency (sharp), so it cannot import the TypeScript contracts; these functions repeat them byte for byte, and
// tests/render-canonical.test.mjs pins vectors computed with the TypeScript originals (packages/commerce `canonicalJson`,
// packages/contracts `canonicalSceneJson`) so a drift fails a test instead of silently changing a hash.
import { createHash } from "node:crypto";

export class RenderInputError extends Error {
  /** @param {string} code a typed, public-safe code @param {number} status HTTP status the route answers with */
  constructor(code, status = 422, issues = []) { super(code); this.name = "RenderInputError"; this.code = code; this.status = status; this.issues = issues; }
}

export const sha256Hex = data => createHash("sha256").update(data).digest("hex");

/** Same encoding as `canonicalJson` in packages/commerce and packages/db: sorted keys at every depth, plain values only, no -0 or non-finite number. */
export function canonicalJson(value) {
  if (value === null || typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value) || Object.is(value, -0)) throw new RenderInputError("NON_CANONICAL_NUMBER", 400);
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) throw new RenderInputError("NON_CANONICAL_VALUE", 400);
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
}

// ---- composition scene (packages/contracts/src/composition-scene.ts) ------------------------------------------------------------------

export const MM_QUANTUM = 1000;
export const quantizeMm = value => Math.round(value * MM_QUANTUM) / MM_QUANTUM;
const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

export function normalizeScene(scene) {
  const pages = [...scene.pages].sort((a, b) => byText(a.zoneId, b.zoneId)).map(page => ({
    zoneId: page.zoneId,
    layers: page.layers
      .map(layer => ({ ...layer, xMm: quantizeMm(layer.xMm), yMm: quantizeMm(layer.yMm), widthMm: quantizeMm(layer.widthMm), heightMm: quantizeMm(layer.heightMm), rotationDeg: quantizeMm(layer.rotationDeg) }))
      .sort((a, b) => a.zIndex - b.zIndex || byText(a.layerId, b.layerId)),
  }));
  return { ...scene, pages };
}
function sortKeys(value) {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map(key => [key, sortKeys(value[key])]));
  return value;
}
/** Canonical JSON over the normalised scene; the sole input to the scene hash (contracts `canonicalSceneJson`). */
export const canonicalSceneJson = scene => JSON.stringify(sortKeys(normalizeScene(scene)));
export const sceneSha256 = scene => sha256Hex(canonicalSceneJson(scene));

/** Inputs of the content-hash idempotency key (contracts `RenderIdempotencyInputV1`). */
export function renderIdempotencyKey({ sceneSha256: scene, printProfileId, printProfileVersion, medusaVariantId, outputVariant, engineVersion }) {
  return sha256Hex(canonicalJson({ schemaVersion: "render-idempotency.v1", sceneSha256: scene, printProfileId, printProfileVersion, medusaVariantId, outputVariant, engineVersion }));
}
