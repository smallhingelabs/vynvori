import "server-only";
import { randomUUID } from "node:crypto";
import { createProofGrantService, productionArtifactStorage } from "@vynvori/commerce/production-storage";
import { approveCustomerProof, consumeProofGrant, issueProofGrant, readCustomerOrderJobs, validateProofGrant } from "@vynvori/db/production-customer";
import { assertNoRetiredOpeners, contextFromEnv, defaultFlagDeps, type FlagDeps, isOpen } from "@vynvori/shared/flags";
import { activeBrand } from "../brands";
import { orderHttpHandlers, type OrderHttpConfig, type OrderHttpDeps } from "../production/production-http";
import { getIdentityRuntime } from "./auth-runtime";
import { identitySettings } from "./identity-settings";

/**
 * M5 S10 composition root for the customer order status and proof reapproval routes (ADR-0031; Root grant 2026-12-20). THE ONLY non-test module under apps/ that
 * imports `@vynvori/db/production-customer` (a static test in packages/db enforces that). Closed by default:
 * - the gate is the `production.customer_routes` registry flag (closed everywhere, no activation row), never a production deployment, and the staging identity canary
 *   must be on (the routes need a verified M1b session; there is no guest order view). A closed gate builds the handlers WITHOUT a database connection, a session
 *   service or a storage client, so a closed deployment makes no database call and no storage call at all;
 * - the proof grant lifetime is a founder value (`M5_PROOF_GRANT_TTL_SECONDS`, no default). Unset or invalid closes proof viewing and approval only (status still
 *   answers); an unreachable storage configuration closes the same two.
 * The database side is separately closed until the founder-run rollout (the M5 runtime grants proposal): the migrations grant nothing, so a real database answers
 * UNAVAILABLE until a runtime role exists. No Medusa payment or fulfilment evidence is wired in S10 (S12 owns that), so every label after release reads `Support review`.
 */
type Env = Readonly<Record<string, string | undefined>>;

/** Structural ceiling, not a chosen value: a proof grant outliving a day is treated as a misconfiguration and closes proof viewing. */
const GRANT_TTL_CEILING_SECONDS = 86_400;
export function parseProofGrantTtl(env: Env): number | undefined {
  const raw = env.M5_PROOF_GRANT_TTL_SECONDS;
  if (raw === undefined || !/^[1-9][0-9]{0,9}$/.test(raw)) return undefined;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value <= GRANT_TTL_CEILING_SECONDS ? value : undefined;
}

/** The flag, never production, and the staging identity canary. Any invalid identity configuration also closes it. */
export function productionGateOpen(env: Env, flags: FlagDeps = defaultFlagDeps): boolean {
  assertNoRetiredOpeners(env);
  if (env.VERCEL_ENV === "production") return false;
  if (!isOpen("production.customer_routes", contextFromEnv(env), flags).open) return false;
  try { return identitySettings(env).enabled; } catch { return false; }
}

export function createProductionRuntime(env: Env, flags: FlagDeps = defaultFlagDeps) {
  const gateOpen = productionGateOpen(env, flags), storefrontId = activeBrand().id, ttlSeconds = parseProofGrantTtl(env);
  const closed: OrderHttpConfig = Object.freeze({ gateOpen: false, appOrigin: "", storefrontId, proofGrantsOpen: false });
  if (!gateOpen) return orderHttpHandlers(closed);
  const identity = getIdentityRuntime();
  if (!identity.enabled || !identity.sessions || !identity.pool) throw new Error("Order status requires the identity runtime");
  const sessions = identity.sessions, pool = identity.pool;
  // The proof bytes come from the private production objects (S5). A storage target that cannot be resolved closes proof viewing, never the status read.
  let storage: ReturnType<typeof productionArtifactStorage> | undefined;
  if (ttlSeconds !== undefined) { try { storage = productionArtifactStorage({ ...env, M2_ENV: "staging" } as never); } catch { storage = undefined; } }
  const grants = createProofGrantService({
    repository: {
      issue: input => issueProofGrant(pool, input),
      validate: (tokenHash, manifestId, owner) => validateProofGrant(pool, tokenHash, manifestId, owner),
      consume: (tokenHash, manifestId, owner) => consumeProofGrant(pool, tokenHash, manifestId, owner),
    },
    storage: storage ?? { async get() { throw new Error("proof storage is not configured"); } },
    ttlSeconds: storage === undefined ? undefined : ttlSeconds,
  });
  const config: OrderHttpConfig = Object.freeze({ gateOpen: true, appOrigin: (identitySettings(env) as { appOrigin: string }).appOrigin, storefrontId, proofGrantsOpen: storage !== undefined && ttlSeconds !== undefined });
  const deps: OrderHttpDeps = {
    sessions: { async verify(secret) { return { userId: (await sessions.verify(secret)).userId }; } },
    production: { jobs: input => readCustomerOrderJobs(pool, input), approve: input => approveCustomerProof(pool, input) },
    grants,
    evidence: null,
  };
  return orderHttpHandlers(config, deps);
}

let current: ReturnType<typeof createProductionRuntime> | undefined;
export type OrderOperation = keyof ReturnType<typeof createProductionRuntime>;
export async function invokeOrderRoute(operation: OrderOperation, request: Request, params: Record<string, string> = {}): Promise<Response> {
  try { return await (current ??= createProductionRuntime(process.env))[operation](request, params); }
  catch {
    const correlationId = randomUUID();
    console.error(JSON.stringify({ event: "order_route_unavailable", correlationId }));
    return Response.json({ error: { code: "ORDER_UNAVAILABLE", message: "Order status is temporarily unavailable.", retryable: true, correlationId } },
      { status: 503, headers: { "cache-control": "private, no-store, max-age=0", pragma: "no-cache", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff", vary: "Cookie" } });
  }
}
