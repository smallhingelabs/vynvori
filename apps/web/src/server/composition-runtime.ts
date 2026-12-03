import "server-only";
import { randomUUID } from "node:crypto";
import { compositionHttpHandlers, compositionService, compositionAssetStorage, isScanPortConfigured, parseCompositionLimits, type CompositionConfig, resolveApiLimits, resolveDownloadGrantTtlMs, resolveGuestCreateLimits, resolveLiveGuestDraftsMax, resolveRatePolicies, resolveScanLimits, resolveUploadLimits, structuralInspectScanPort, STRUCTURAL_ADAPTER_NAME, unconfiguredScanPort } from "@vynvori/commerce/composition";
import { compositionStore } from "@vynvori/db/composition";
import { activeBrand } from "../brands";
import { getIdentityRuntime } from "./auth-runtime";
import { identitySettings } from "./identity-settings";

type Env = Readonly<Record<string, string | undefined>>;
export type CompositionSettings = Readonly<{ enabled: false }> | Readonly<{ enabled: true; appOrigin: string; uploads: boolean }>;
/**
 * Closed by default. The composition API needs (1) the isolated staging identity canary (it shares the verified-session and
 * guest-capability tables), (2) an explicit M3_COMPOSITION_ENABLED=true, and (3) never a production deployment. Uploads need a
 * further explicit staging opt-in plus pinned R2 configuration; `assets.production_uploads` itself stays OFF and unsettable.
 */
export function compositionSettings(env: Env): CompositionSettings {
  if (env.M3_COMPOSITION_ENABLED !== "true") return Object.freeze({ enabled: false });
  const identity = identitySettings(env); // throws on invalid private config; returns disabled outside the canary
  if (!identity.enabled || env.VERCEL_ENV === "production") return Object.freeze({ enabled: false });
  return Object.freeze({ enabled: true, appOrigin: identity.appOrigin, uploads: env.M3_COMPOSITION_UPLOADS === "true" });
}

/**
 * The scan port for this deployment (ADR-0022 C5, M3-F2b). The default is `unconfiguredScanPort`, which keeps uploads
 * (`UPLOADS_DISABLED`) and rescans (`SCAN_UNAVAILABLE`) closed. The ONLY other port is the interim stage-1 structural inspection,
 * which is NOT malware scanning (founder decision 2026-11-28). It is wired only when ALL of these hold: `M3_SCAN_ADAPTER` is exactly
 * `structural-inspect` (a second, explicit opt-in on top of `M3_COMPOSITION_UPLOADS`), the composition API is enabled on the
 * isolated staging canary, uploads are opted in, the deployment is not Production, and every upload limit is configured. Anything
 * else, including an invalid private configuration, leaves it closed. No scanner is chosen for real customers.
 */
export function scanPortFor(env: Env) {
  if (env.M3_SCAN_ADAPTER !== STRUCTURAL_ADAPTER_NAME || env.VERCEL_ENV === "production") return unconfiguredScanPort;
  try {
    const settings = compositionSettings(env), limits = resolveUploadLimits(parseCompositionLimits(env));
    return settings.enabled && settings.uploads && limits ? structuralInspectScanPort(limits.imageLimits) : unconfiguredScanPort;
  } catch { return unconfiguredScanPort; }
}

/** Upload limits for the editor, from the SAME parsed `M3_LIMIT_*` configuration the API enforces; null while any needed key is unset. */
export function uploadLimitsFor(env: Env): Readonly<{ maxBytes: number; maxPixels: number; maxSidePx: number }> | null {
  const limits = resolveUploadLimits(parseCompositionLimits(env));
  return limits ? Object.freeze({ maxBytes: limits.imageLimits.maxBytes, maxPixels: limits.imageLimits.maxPixels, maxSidePx: limits.imageLimits.maxSide }) : null;
}

/**
 * What the editor UI may offer. Derived from the SAME settings the API routes gate on, never from a separate client default:
 * with any flag OFF (the default) artwork upload is unavailable, and an invalid private configuration also fails closed.
 * `uploadLimits` is the only source of the editor's client-side pre-check numbers; it is null unless uploads are enabled AND
 * every needed limit is configured. The server stays authoritative.
 */
export function editorCapabilities(env: Env): Readonly<{ artworkUpload: boolean; uploadLimits: Readonly<{ maxBytes: number; maxPixels: number; maxSidePx: number }> | null }> {
  try {
    // Uploads also need a wired scanner and the scan limits (ADR-0022 D7): never looser than the API's own gate.
    const settings = compositionSettings(env), artworkUpload = settings.enabled && settings.uploads && isScanPortConfigured(scanPortFor(env)) && resolveScanLimits(parseCompositionLimits(env)) !== null;
    return Object.freeze({ artworkUpload, uploadLimits: artworkUpload ? uploadLimitsFor(env) : null });
  } catch { return Object.freeze({ artworkUpload: false, uploadLimits: null }); }
}

/**
 * The service configuration, from the SAME parsed `M3_LIMIT_*` values that configure the HTTP boundary (ADR-0022 D1). Every value is
 * `undefined` or absent unless it is fully configured and valid; each missing piece closes only the capability that needs it
 * (`COMPOSITION_LIMITS_NOT_CONFIGURED`). There is no default for any of them. `storefrontId` is the active brand's id (ADR-0025):
 * the composition root is the one place that may read the web-app brand registry, so it supplies the tag the service stamps.
 */
export function serviceConfigFor(env: Env, uploadsEnabled: boolean, storefrontId: string = activeBrand().id): CompositionConfig {
  const parsed = parseCompositionLimits(env), guest = resolveGuestCreateLimits(parsed), uploads = resolveUploadLimits(parsed), scan = resolveScanLimits(parsed);
  return Object.freeze({
    uploadsEnabled, guestTtlMs: guest ? guest.guestTtlSeconds * 1000 : undefined, imageLimits: uploads?.imageLimits,
    maxAssetsPerComposition: uploads?.maxAssetsPerComposition, maxBytesPerComposition: uploads?.maxBytesPerComposition,
    rate: resolveRatePolicies(parsed), liveGuestDraftsMax: resolveLiveGuestDraftsMax(parsed),
    scanPort: scanPortFor(env), scanTimeoutMs: scan?.timeoutMs, scanLeaseMs: scan?.leaseMs,
    downloadGrantTtlMs: resolveDownloadGrantTtlMs(parsed),
    // ADR-0025: the registered brand of this deploy (BRAND, resolved fail-closed by the brand registry). A QA label, not an access input.
    storefrontId,
  });
}

export function createCompositionRuntime(env: Env) {
  const settings = compositionSettings(env);
  const parsed = parseCompositionLimits(env), api = resolveApiLimits(parsed), guest = resolveGuestCreateLimits(parsed), uploads = resolveUploadLimits(parsed);
  // Unset or invalid keys leave the field undefined, which closes the capability (COMPOSITION_LIMITS_NOT_CONFIGURED). No fallback.
  const config = { enabled: settings.enabled, appOrigin: settings.enabled ? settings.appOrigin : "", guestTtlSeconds: guest?.guestTtlSeconds, maxJsonBytes: api?.jsonMaxBytes, maxUploadBytes: uploads?.imageLimits.maxBytes };
  if (!settings.enabled) return compositionHttpHandlers(config);
  const identity = getIdentityRuntime();
  if (!identity.enabled || !identity.sessions || !identity.pool) throw new Error("Composition requires the identity runtime");
  const sessions = identity.sessions;
  const storage = settings.uploads ? compositionAssetStorage({ ...env, M2_ENV: "staging" } as never) : null;
  const service = compositionService(compositionStore(identity.pool), storage, serviceConfigFor(env, settings.uploads));
  return compositionHttpHandlers(config, service, {
    async verify(secret) { const session = await sessions.verify(secret); return { userId: session.userId }; },
    claimGuest: (secret, draftId, capability) => sessions.claimGuest(secret, draftId, capability),
  });
}
let current: ReturnType<typeof createCompositionRuntime> | undefined;
export type CompositionOperation = keyof ReturnType<typeof createCompositionRuntime>;
export async function invokeCompositionRoute(operation: CompositionOperation, request: Request, params: Record<string, string> = {}): Promise<Response> {
  try { return await (current ??= createCompositionRuntime(process.env))[operation](request, params); }
  catch { return Response.json({ error: { code: "COMPOSITION_UNAVAILABLE", message: "The editor service is temporarily unavailable.", retryable: true, correlationId: randomUUID() } }, { status: 503, headers: { "cache-control": "no-store, max-age=0", "referrer-policy": "no-referrer" } }); }
}
