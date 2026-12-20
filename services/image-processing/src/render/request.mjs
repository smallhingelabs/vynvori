// M5 S4 (ADR-0031 D6): strict validation of what reaches the renderer. The request mirrors `RenderRequestV1Schema`
// (packages/contracts/src/production-internal.ts) with no extra field allowed, so a URL, bytes or any unknown key is rejected before
// anything is resolved. The scene and profile come from the trusted job port, not from the caller, and are still re-validated here:
// the renderer trusts no input shape, including its own ports'.
import { RenderInputError } from "./canonical.mjs";

const HASH = /^[0-9a-f]{64}$/;
const ID = /^[A-Za-z0-9._:-]{1,128}$/;
const PROFILE_REF = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const PROFILE_VERSION = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;
const MEDUSA_ID = /^[A-Za-z0-9_]{1,128}$/;
export const OUTPUT_VARIANTS = Object.freeze(["print_master", "qa_proof"]);
/** contracts PREFLIGHT_CHECK_CODES; every one must carry a severity in a complete profile. */
export const CHECK_CODES = Object.freeze(["ALPHA_MISSING", "ASSET_HASH_MISSING", "FONT_UNLICENSED", "FORMAT_UNSUPPORTED", "GRADIENT_RISK", "LAYER_FORBIDDEN_OVERLAP",
  "LAYER_OUT_OF_BOUNDS", "LOW_EFFECTIVE_PPI", "MISSING_PIXELS", "OVERSIZE", "SMALL_STROKE", "UNDERBASE_NOTE"]);
/** contracts SCENE_LIMITS: structural ceilings independent of any profile. */
export const SCENE_LIMITS = Object.freeze({ maxAbsPositionMm: 5000, maxSizeMm: 5000, maxLayersPerScene: 64, maxTextChars: 2000, maxRotationAbsDeg: 360, maxPages: 8 });
/**
 * Body cap of the render route. Structural, not an operational value: the largest valid request (64 distinct source hashes, the scene
 * layer ceiling, plus the fixed fields) is under 6 KiB, so 8 KiB rejects nothing valid.
 */
export const RENDER_BODY_MAX_BYTES = 8192;

const plain = value => value !== null && typeof value === "object" && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
const exactKeys = (value, keys) => plain(value) && Object.keys(value).sort().join(",") === [...keys].sort().join(",");
const finite = value => typeof value === "number" && Number.isFinite(value);

/** @returns the request, frozen. Throws RenderInputError("INVALID_RENDER_REQUEST", 400) for anything not exactly a RenderRequestV1. */
export function validateRenderRequest(body) {
  const keys = ["schemaVersion", "jobId", "compositionVersionId", "printProfileId", "printProfileVersion", "expectedSourceHashes", "outputVariant", "idempotencyKey"];
  const ok = exactKeys(body, keys) && body.schemaVersion === "render-request.v1" &&
    typeof body.jobId === "string" && ID.test(body.jobId) &&
    typeof body.compositionVersionId === "string" && ID.test(body.compositionVersionId) &&
    typeof body.printProfileId === "string" && PROFILE_REF.test(body.printProfileId) &&
    typeof body.printProfileVersion === "string" && PROFILE_VERSION.test(body.printProfileVersion) &&
    Array.isArray(body.expectedSourceHashes) && body.expectedSourceHashes.length >= 1 && body.expectedSourceHashes.length <= SCENE_LIMITS.maxLayersPerScene &&
    body.expectedSourceHashes.every((hash, index, all) => typeof hash === "string" && HASH.test(hash) && (index === 0 || all[index - 1] < hash)) &&
    OUTPUT_VARIANTS.includes(body.outputVariant) &&
    typeof body.idempotencyKey === "string" && HASH.test(body.idempotencyKey);
  if (!ok) throw new RenderInputError("INVALID_RENDER_REQUEST", 400);
  return Object.freeze({ ...body, expectedSourceHashes: Object.freeze([...body.expectedSourceHashes]) });
}

export const isMedusaVariantId = value => typeof value === "string" && MEDUSA_ID.test(value);

function validLayer(layer) {
  const geometry = ["xMm", "yMm", "widthMm", "heightMm", "rotationDeg", "zIndex", "visible", "kind", "layerId"];
  if (!plain(layer) || typeof layer.layerId !== "string" || layer.layerId.length === 0) return false;
  if (![layer.xMm, layer.yMm, layer.widthMm, layer.heightMm, layer.rotationDeg].every(finite) || !Number.isInteger(layer.zIndex) || typeof layer.visible !== "boolean") return false;
  if (layer.widthMm <= 0 || layer.heightMm <= 0 || layer.widthMm > SCENE_LIMITS.maxSizeMm || layer.heightMm > SCENE_LIMITS.maxSizeMm) return false;
  if (Math.abs(layer.xMm) > SCENE_LIMITS.maxAbsPositionMm || Math.abs(layer.yMm) > SCENE_LIMITS.maxAbsPositionMm || Math.abs(layer.rotationDeg) > SCENE_LIMITS.maxRotationAbsDeg) return false;
  if (layer.kind === "image") {
    return exactKeys(layer, [...geometry, "sourceAssetId", "sourceAssetSha256"]) && typeof layer.sourceAssetId === "string" && ID.test(layer.sourceAssetId) &&
      typeof layer.sourceAssetSha256 === "string" && HASH.test(layer.sourceAssetSha256);
  }
  if (layer.kind === "text") {
    return exactKeys(layer, [...geometry, "text", "fontAssetId", "fontFileSha256", "fontLicenseVersion", "fontSizePt", "color"]) &&
      typeof layer.text === "string" && layer.text.length <= SCENE_LIMITS.maxTextChars && !/[\u0000-\u0009\u000b-\u001f\u007f]/.test(layer.text) && typeof layer.fontAssetId === "string" && ID.test(layer.fontAssetId) &&
      typeof layer.fontFileSha256 === "string" && HASH.test(layer.fontFileSha256) && typeof layer.fontLicenseVersion === "string" && layer.fontLicenseVersion.length > 0 &&
      finite(layer.fontSizePt) && layer.fontSizePt > 0 && typeof layer.color === "string" && /^#[0-9a-fA-F]{6}$/.test(layer.color);
  }
  return false;
}

/** A frozen composition scene (contracts `CompositionSceneV1`) with the contract's structural ceilings. Throws SCENE_INVALID. */
export function validateScene(scene) {
  const fail = () => { throw new RenderInputError("SCENE_INVALID", 422); };
  if (!exactKeys(scene, ["schemaVersion", "productFamily", "printProfileId", "printProfileVersion", "pages"]) || scene.schemaVersion !== "composition-scene.v1") fail();
  if (typeof scene.productFamily !== "string" || !scene.productFamily || typeof scene.printProfileId !== "string" || typeof scene.printProfileVersion !== "string") fail();
  if (!Array.isArray(scene.pages) || scene.pages.length < 1 || scene.pages.length > SCENE_LIMITS.maxPages) fail();
  const zones = new Set(), layers = new Set();
  let count = 0;
  for (const page of scene.pages) {
    if (!exactKeys(page, ["zoneId", "layers"]) || typeof page.zoneId !== "string" || !page.zoneId || zones.has(page.zoneId) || !Array.isArray(page.layers)) fail();
    zones.add(page.zoneId);
    for (const layer of page.layers) {
      if (!validLayer(layer) || layers.has(layer.layerId)) fail();
      layers.add(layer.layerId);
      count += 1;
    }
  }
  if (count > SCENE_LIMITS.maxLayersPerScene) fail();
  return scene;
}

/**
 * What the renderer needs from a print profile v2 (contracts `PrintProfileV2Schema`). The full schema is enforced by S2's store and S3's
 * preflight; here an incomplete profile is refused (PROFILE_INCOMPLETE), never defaulted. v1 renders PNG only (UNSUPPORTED_OUTPUT_FORMAT)
 * and sRGB only: an ICC profile is named by hash and its bytes are not in this repository (UNSUPPORTED_COLOUR_PROFILE).
 */
export function validateProfileForRender(profile, scene) {
  const zoneOk = zone => plain(zone) && typeof zone.zoneId === "string" && [zone.widthMm, zone.heightMm, zone.safeMarginMm, zone.bleedMm].every(finite) &&
    zone.widthMm > 0 && zone.heightMm > 0 && zone.safeMarginMm >= 0 && zone.bleedMm >= 0;
  const complete = plain(profile) && profile.schemaVersion === "print-profile.v2" && typeof profile.profileId === "string" && typeof profile.version === "string" &&
    Array.isArray(profile.zones) && profile.zones.length > 0 && profile.zones.every(zoneOk) && finite(profile.minEffectivePpi) && profile.minEffectivePpi > 0 &&
    Array.isArray(profile.acceptedFormats) && profile.acceptedFormats.length > 0 && plain(profile.colour) &&
    ["required", "allowed", "forbidden"].includes(profile.transparentBackground) && plain(profile.checks) &&
    CHECK_CODES.every(code => profile.checks[code] === "hard" || profile.checks[code] === "advisory");
  if (!complete) throw new RenderInputError("PROFILE_INCOMPLETE", 422);
  if (profile.profileId !== scene.printProfileId || profile.version !== scene.printProfileVersion || profile.productFamily !== scene.productFamily) throw new RenderInputError("PROFILE_MISMATCH", 409);
  if (!profile.acceptedFormats.includes("png")) throw new RenderInputError("UNSUPPORTED_OUTPUT_FORMAT", 422);
  if (profile.colour.kind !== "srgb") throw new RenderInputError("UNSUPPORTED_COLOUR_PROFILE", 422);
  return profile;
}
