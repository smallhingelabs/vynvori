import "server-only";
import { randomUUID } from "node:crypto";
import { catalogProductResponse, parseCatalogConfig, unconfiguredPricePolicyPort, type CatalogPricePolicyPort } from "@vynvori/commerce/catalog";
import { assertNoRetiredOpeners, contextFromEnv, defaultFlagDeps, type FlagDeps, isOpen } from "@vynvori/shared/flags";
import { activeBrand } from "../brands";

type Env = Readonly<Record<string, string | undefined>>;

/**
 * The sandbox catalogue (M4 S5) opens only when the registry flag `commerce.sandbox` is open for this brand and deployment
 * (ADR-0028; it requires `identity.central_sso`, the pinned staging canary) and never on a production deployment
 * (ADR-0030 D14). The flag has no approved scope and no activation row, so it is closed everywhere today.
 */
export function catalogGateOpen(env: Env, flags: FlagDeps = defaultFlagDeps): boolean {
  assertNoRetiredOpeners(env);
  if (env.VERCEL_ENV === "production") return false;
  return isOpen("commerce.sandbox", contextFromEnv(env), flags).open;
}

export type CatalogRuntimeDeps = Readonly<{ flags?: FlagDeps; pricePolicy?: CatalogPricePolicyPort; fetcher?: typeof fetch; storefrontId?: string }>;

/** The price policy port is S4's; until then every deploy uses the unconfigured port (503 PRICE_POLICY_NOT_CONFIGURED). */
export async function invokeCatalogRoute(request: Request, handle: string, env: Env = process.env, deps: CatalogRuntimeDeps = {}): Promise<Response> {
  try {
    const gateOpen = catalogGateOpen(env, deps.flags);
    const storefrontId = deps.storefrontId ?? activeBrand().id;
    return await catalogProductResponse(request, handle, {
      gateOpen,
      config: gateOpen ? parseCatalogConfig(env, storefrontId) : { ok: false, keys: [] },
      pricePolicy: deps.pricePolicy ?? unconfiguredPricePolicyPort,
      ...(deps.fetcher ? { fetcher: deps.fetcher } : {}),
    });
  } catch {
    return Response.json(
      { error: { code: "CATALOG_UNAVAILABLE", message: "The catalogue is temporarily unavailable.", retryable: true, correlationId: randomUUID() } },
      { status: 503, headers: { "cache-control": "no-store, max-age=0", "referrer-policy": "no-referrer" } },
    );
  }
}
