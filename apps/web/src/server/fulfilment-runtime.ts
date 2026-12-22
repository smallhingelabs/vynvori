import "server-only";
import { fulfilmentKeyRing, fulfilmentSkewSeconds } from "@vynvori/commerce/fulfilment-signature";
import { fulfilmentMedusaClient, receiveFulfilmentUpdate, type FulfilmentStorePort, type SyncDeps, type UpdateReceiverDeps } from "@vynvori/commerce/fulfilment-sync";
import type { CommercePool } from "@vynvori/db/commerce-intake";
import { getFulfilmentRelease, openFulfilmentReleases, recordShipmentEvidence, reverseReleasedJobs } from "@vynvori/db/fulfilment-store";
import { contextFromEnv, defaultFlagDeps, isOpen, type FlagDeps } from "@vynvori/shared/flags";
import { activeBrand } from "../brands";
import { commerceEventsSetup } from "./commerce-events-runtime";
import { identitySettings } from "./identity-settings";
import { privateMedusaSettings } from "./medusa-settings";

/**
 * M5 S12 composition root for the fulfilment sync (ADR-0031 S12 addendum): the signed update receiver and the pull pass. Closed by
 * default behind M4's commerce gate (`commerce.sandbox`, never production, staging identity on) plus the two M5_FULFILMENT_* key rings
 * and the time window, none of which has a value in the repository. Creating a Medusa fulfilment needs `production.print_release` as
 * well. Nothing schedules the pull pass here: an operator command or a schedule is a later step.
 */
type Env = Readonly<Record<string, string | undefined>>;

export function fulfilmentStore(pool: CommercePool, storefrontId: string): FulfilmentStorePort {
  const db = async <T>(work: (conn: Awaited<ReturnType<CommercePool["connect"]>>) => Promise<T>): Promise<T> => {
    const conn = await pool.connect();
    try { return await work(conn); } finally { conn.release(); }
  };
  const store: FulfilmentStorePort = {
    release: releaseId => db(conn => getFulfilmentRelease(conn, storefrontId, releaseId)),
    openReleases: (limit, after) => db(conn => openFulfilmentReleases(conn, storefrontId, limit, after)),
    recordEvidence: evidence => db(conn => recordShipmentEvidence(conn, evidence)),
    reverse: input => db(conn => reverseReleasedJobs(conn, input)),
  };
  return Object.freeze(store);
}

/** What the pull pass needs, or null while the gate is closed or any value is missing. */
export function fulfilmentSyncDeps(env: Env, flags: FlagDeps = defaultFlagDeps): SyncDeps | null {
  const keyRing = fulfilmentKeyRing(env, "command");
  if (!keyRing) return null;
  const setup = commerceEventsSetup(env, undefined, flags);
  if (!setup) return null;
  const transport = privateMedusaSettings(env, identitySettings(env) as Parameters<typeof privateMedusaSettings>[1]);
  if (!transport) return null;
  const medusa = fulfilmentMedusaClient({ deployment: "staging", origin: transport.config.origin, projectId: transport.config.projectId, keyRing }, transport.serviceIdentity);
  const releaseEnabled = () => isOpen("production.print_release", contextFromEnv(env), flags).open;
  return Object.freeze({ payments: setup.medusa, medusa, store: fulfilmentStore(setup.pool, activeBrand().id), releaseEnabled });
}
export function fulfilmentReceiver(env: Env, flags: FlagDeps = defaultFlagDeps): UpdateReceiverDeps | null {
  const keyRing = fulfilmentKeyRing(env, "update"), skewSeconds = fulfilmentSkewSeconds(env);
  if (!keyRing || skewSeconds === undefined) return null;
  const sync = fulfilmentSyncDeps(env, flags);
  return sync ? Object.freeze({ keyRing, skewSeconds, storefrontId: activeBrand().id, now: Date.now, sync }) : null;
}

let current: { deps: UpdateReceiverDeps | null } | undefined;
/** The route's entry. Closed (gate, configuration or a startup error) answers a bare 404, like an absent route. */
export async function invokeFulfilmentUpdateRoute(request: Request): Promise<Response> {
  if (!current) { try { current = { deps: fulfilmentReceiver(process.env) }; } catch { current = { deps: null }; } }
  if (!current.deps) return new Response('{"code":"NOT_FOUND"}', { status: 404, headers: { "content-type": "application/json", "cache-control": "no-store" } });
  return receiveFulfilmentUpdate(current.deps, request);
}
