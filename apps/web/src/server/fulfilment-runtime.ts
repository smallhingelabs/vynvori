import "server-only";
import { fulfilmentKeyRing, fulfilmentSkewSeconds } from "@vynvori/commerce/fulfilment-signature";
import type { HintHandler } from "@vynvori/commerce/commerce-events-http";
import { fulfilmentMedusaClient, receiveFulfilmentUpdate, reverseOrder, type FulfilmentStorePort, type SyncDeps, type UpdateReceiverDeps } from "@vynvori/commerce/fulfilment-sync";
import type { PrivateServiceIdentity } from "@vynvori/commerce/identity";
import type { CommercePool } from "@vynvori/db/commerce-intake";
import { getFulfilmentRelease, openFulfilmentReleases, recordShipmentEvidence, reverseReleasedJobs } from "@vynvori/db/fulfilment-store";
import { contextFromEnv, defaultFlagDeps, isOpen, type FlagDeps } from "@vynvori/shared/flags";
import { activeBrand } from "../brands";
import type { CommerceEventsSetup } from "./commerce-events-runtime";
import { identitySettings } from "./identity-settings";
import { privateMedusaSettings } from "./medusa-settings";

/**
 * M5 S12 composition root for the fulfilment sync (ADR-0031 S12 addendum): the fulfilment half of M4 S9's one signed receiver (there is
 * no second route) and the pull pass. Closed by default behind M4's commerce gate (`commerce.sandbox`, never production, staging identity on) plus the two M5_FULFILMENT_* key rings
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

type Inject = Readonly<{ serviceIdentity: PrivateServiceIdentity; deployment: "local" | "staging" }>;
/** What the pull pass needs, or null while any value is missing. `setup` is M4 S9's: it exists only while the commerce gate is open. */
export function fulfilmentSyncDeps(env: Env, setup: CommerceEventsSetup | null, flags: FlagDeps = defaultFlagDeps, inject?: Inject): SyncDeps | null {
  const keyRing = fulfilmentKeyRing(env, "command"), origin = env.M1B_MEDUSA_ORIGIN, projectId = env.M1B_MEDUSA_PROJECT_ID;
  if (!setup || !keyRing || !origin || !projectId) return null;
  const transport = inject ?? privateMedusaSettings(env, identitySettings(env) as Parameters<typeof privateMedusaSettings>[1]);
  if (!transport) return null;
  const medusa = fulfilmentMedusaClient({ deployment: inject?.deployment ?? "staging", origin, projectId, keyRing }, transport.serviceIdentity);
  const releaseEnabled = () => isOpen("production.print_release", contextFromEnv(env), flags).open;
  return Object.freeze({ payments: setup.medusa, medusa, store: fulfilmentStore(setup.pool, activeBrand().id), releaseEnabled });
}
/** The fulfilment half of the one signed receiver (plan S12, C-10 b), or null while closed. */
export function fulfilmentUpdateHandler(env: Env, setup: CommerceEventsSetup | null, flags: FlagDeps = defaultFlagDeps, inject?: Inject): ((request: Request) => Promise<Response>) | null {
  const keyRing = fulfilmentKeyRing(env, "update"), skewSeconds = fulfilmentSkewSeconds(env);
  if (!keyRing || skewSeconds === undefined) return null;
  const sync = fulfilmentSyncDeps(env, setup, flags, inject);
  if (!sync) return null;
  const deps: UpdateReceiverDeps = Object.freeze({ keyRing, skewSeconds, storefrontId: activeBrand().id, now: Date.now, sync });
  return request => receiveFulfilmentUpdate(deps, request);
}

const REVERSAL_HINTS: ReadonlySet<string> = new Set(["payment.refund.created", "order.canceled"]);
/**
 * D9 after release: M4's handler cancels the jobs that were not released yet; this then stops the released ones of the same order. It needs
 * no fulfilment key, because it reads Medusa through M4's client, so it runs wherever M4's receiver is open. It runs even when M4 could
 * not record the hint, and it never changes M4's answer or error: Medusa's publisher does not retry, so a failure here is logged and the pull pass, which reads every open release again, is the guarantee.
 */
export function withReleasedJobReversal(setup: Pick<CommerceEventsSetup, "medusa" | "pool">, handle: HintHandler, log: (line: string) => void = line => console.error(line)): HintHandler {
  const store = fulfilmentStore(setup.pool, activeBrand().id);
  return async (event, hint, signal) => {
    try { return await handle(event, hint, signal); }
    finally {
      if (REVERSAL_HINTS.has(hint.eventName)) {
        try { await reverseOrder({ payments: setup.medusa, store }, hint.orderId, signal); }
        catch { log(JSON.stringify({ event: "fulfilment_reversal_deferred", hintEventId: hint.eventId })); }
      }
    }
  };
}
