import "server-only";
import { assertEventKeyRing, type EventKeyRing } from "@vynvori/commerce/commerce-event-signature";
import { receiveCommerceEvent, type ReceiverConfig } from "@vynvori/commerce/commerce-events-http";
import type { IngestConfig, IntakeStorePort, ReversalDeps, ReversalStorePort } from "@vynvori/commerce/commerce-ingest";
import { hintDispatcher, type ReconcileDeps, type ReconcileStorePort } from "@vynvori/commerce/commerce-reconcile";
import { FULFILMENT_SIGNATURE_HEADER } from "@vynvori/commerce/fulfilment-signature";
import { serviceMedusaClient, type PrivateServiceIdentity, type ServiceMedusaClient } from "@vynvori/commerce/identity";
import {
  advanceReconcileCursor, claimReconcileCursor, eventsToRecheck, getQuoteForOwner, ownerForMedusaCustomer, recordParked, recordQuarantine,
  recordReversal, recordVerifiedIntake, releaseReconcileCursor, sceneOfVersion, type CommercePool,
} from "@vynvori/db/commerce-intake";
import { defaultFlagDeps, type FlagDeps } from "@vynvori/shared/flags";
import { activeBrand } from "../brands";
import { getIdentityRuntime } from "./auth-runtime";
import { commerceGateOpen, parseQuoteKeyRing } from "./commerce-runtime";
import { fulfilmentUpdateHandler, withReleasedJobReversal } from "./fulfilment-runtime";
import { identitySettings } from "./identity-settings";
import { privateMedusaSettings } from "./medusa-settings";

/**
 * M4 S9 composition root for the signed event receiver and the pull reconciler (ADR-0030 D8, S9 addendum). Closed by default:
 * the same D14 gate as the S7 routes (`commerce.sandbox`, never production, staging identity on), plus every value below. The
 * service-read key ring (M4_MEDUSA_SERVICE_PROOF_*) is read ONLY here: the customer routes never construct it (Root condition
 * 2026-12-06). No key, skew, size, page or channel value is in the repository; unset or invalid closes the receiver (404) and
 * stops the reconciler before it touches anything.
 */
type Env = Readonly<Record<string, string | undefined>>;
const KEY_ID = /^[A-Za-z0-9_-]{1,64}$/;
const MEDUSA_ID = /^[A-Za-z0-9_]{1,128}$/;
/** Structural ceilings, not chosen values: one hour of clock skew, a 64 KiB body, the Medusa route's own page bound. */
const SKEW_CEILING = 3_600, BODY_CEILING = 65_536, PAGE_CEILING = 500;

function wholeNumber(env: Env, key: string, ceiling: number): number | undefined {
  const raw = env[key];
  if (raw === undefined || !/^[1-9][0-9]{0,9}$/.test(raw)) return undefined;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value <= ceiling ? value : undefined;
}
const record = (raw: string | undefined): Record<string, unknown> | undefined => {
  if (raw === undefined || raw === "" || raw.length > 4096) return undefined;
  try { const value: unknown = JSON.parse(raw); return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined; } catch { return undefined; }
};

/** `M4_EVENT_SIGNING_KEYS_JSON`: `{"signingKeyId": "<id>", "keys": {"<id>": "<base64url, >= 32 bytes>"}}`, Medusa's format. */
export function parseEventKeyRing(env: Env): EventKeyRing | undefined {
  const ring = record(env.M4_EVENT_SIGNING_KEYS_JSON);
  if (!ring || Object.keys(ring).sort().join(",") !== "keys,signingKeyId" || typeof ring.signingKeyId !== "string") return undefined;
  const supplied = ring.keys;
  if (!supplied || typeof supplied !== "object" || Array.isArray(supplied)) return undefined;
  const keys = new Map<string, Uint8Array>();
  for (const [id, encoded] of Object.entries(supplied as Record<string, unknown>)) {
    if (!KEY_ID.test(id) || typeof encoded !== "string" || !/^[A-Za-z0-9_-]{43,512}$/.test(encoded)) return undefined;
    const bytes = Buffer.from(encoded, "base64url");
    if (bytes.toString("base64url") !== encoded) return undefined;
    keys.set(id, new Uint8Array(bytes));
  }
  const keyRing: EventKeyRing = { signingKeyId: ring.signingKeyId, keys };
  try { assertEventKeyRing(keyRing); } catch { return undefined; }
  return keyRing;
}

export function parseReceiverConfig(env: Env): ReceiverConfig | undefined {
  const keyRing = parseEventKeyRing(env), skewSeconds = wholeNumber(env, "M4_EVENT_TIMESTAMP_SKEW_SECONDS", SKEW_CEILING), maxBytes = wholeNumber(env, "M4_EVENT_MAX_BYTES", BODY_CEILING);
  return keyRing && skewSeconds !== undefined && maxBytes !== undefined ? Object.freeze({ keyRing, skewSeconds, maxBytes }) : undefined;
}

/**
 * `M4_MEDUSA_SERVICE_PROOF_KEYS_JSON` (`{"<id>": "<base64, 32 bytes>"}`, one or two keys, the bridge's encoding) and
 * `M4_MEDUSA_SERVICE_PROOF_KEY_ID`. A service key equal to any user-bridge or event-signing key is refused: a leaked key must not read orders.
 */
export function parseServiceProofKeys(env: Env): { proofKeyId: string; proofKeys: Record<string, Uint8Array> } | undefined {
  const supplied = record(env.M4_MEDUSA_SERVICE_PROOF_KEYS_JSON), proofKeyId = env.M4_MEDUSA_SERVICE_PROOF_KEY_ID;
  if (!supplied || !proofKeyId || !KEY_ID.test(proofKeyId) || Object.keys(supplied).length < 1 || Object.keys(supplied).length > 2) return undefined;
  // Security review MEDIUM-3: compared as decoded bytes (both base64 alphabets), against the bridge ring AND the event ring.
  // A ring that is set but does not parse refuses the service keys: the overlap check never passes on a ring it could not read.
  const otherKeys = new Set<string>();
  const addKeys = (values: unknown): boolean => {
    if (!values || typeof values !== "object" || Array.isArray(values)) return false;
    for (const value of Object.values(values as Record<string, unknown>)) if (typeof value === "string") otherKeys.add(Buffer.from(value, "base64").toString("hex"));
    return true;
  };
  if (env.M1B_BRIDGE_PROOF_KEYS_JSON && !addKeys(record(env.M1B_BRIDGE_PROOF_KEYS_JSON))) return undefined;
  if (env.M4_EVENT_SIGNING_KEYS_JSON && !addKeys(record(env.M4_EVENT_SIGNING_KEYS_JSON)?.keys)) return undefined;
  const proofKeys: Record<string, Uint8Array> = Object.create(null);
  for (const [id, value] of Object.entries(supplied)) {
    if (!KEY_ID.test(id) || typeof value !== "string") return undefined;
    const key = Buffer.from(value, "base64");
    if (key.length !== 32 || key.toString("base64") !== value || otherKeys.has(key.toString("hex"))) return undefined;
    proofKeys[id] = key;
  }
  return Object.hasOwn(proofKeys, proofKeyId) ? { proofKeyId, proofKeys } : undefined;
}

export function parseIngestConfig(env: Env, storefrontId: string): IngestConfig | undefined {
  const medusaSalesChannelId = env.M4_MEDUSA_SALES_CHANNEL_ID, keyRing = parseQuoteKeyRing(env);
  if (!medusaSalesChannelId || !MEDUSA_ID.test(medusaSalesChannelId) || !keyRing) return undefined;
  // Only a sandbox deployment reaches here (D14 gate), so only sandbox quotes can ever be ingested (D3).
  return Object.freeze({ storefrontId, medusaSalesChannelId, sandboxDeployment: true, keyRing });
}

/** The S8 intake store over the identity pool (the M1b owner mapping lives in the same database). */
export function intakeStore(pool: CommercePool, medusaProjectId: string): IntakeStorePort & ReversalStorePort {
  const db = async <T>(work: (conn: Awaited<ReturnType<CommercePool["connect"]>>) => Promise<T>): Promise<T> => {
    const conn = await pool.connect();
    try { return await work(conn); } finally { conn.release(); }
  };
  const store: IntakeStorePort & ReversalStorePort = {
    ownerForCustomer: (customerId: string) => db(conn => ownerForMedusaCustomer(conn, medusaProjectId, customerId)),
    quoteForOwner: (quoteId: string, owner: string) => db(conn => getQuoteForOwner(conn, quoteId, owner)),
    sceneOfVersion: (compositionId: string, versionId: string) => db(conn => sceneOfVersion(conn, compositionId, versionId)),
    recordVerified: (event, order, lines) => recordVerifiedIntake(pool, event, order, lines),
    quarantine: (event, input) => recordQuarantine(pool, event, input),
    park: (event, input) => recordParked(pool, event, input),
    recordReversal: (event, reversal) => recordReversal(pool, event, reversal),
  };
  return Object.freeze(store);
}
export function reconcileStore(pool: CommercePool): ReconcileStorePort {
  const store: ReconcileStorePort = {
    claim: (stream: string, leaseSeconds: number) => claimReconcileCursor(pool, stream, leaseSeconds),
    advance: (lease, to) => advanceReconcileCursor(pool, lease, to),
    release: lease => releaseReconcileCursor(pool, lease),
    eventsToRecheck: (limit: number, afterInboxId: string | null) => eventsToRecheck(pool, limit, afterInboxId),
  };
  return Object.freeze(store);
}

export type CommerceEventsSetup = Readonly<{ ingest: ReversalDeps; medusa: ServiceMedusaClient; pool: CommercePool; receiver: ReceiverConfig | undefined; pageSize: number | undefined }>;
/**
 * Everything the receiver and the reconciler share, or null while the gate is closed or any shared value is missing. Testable:
 * the pool and the service identity are injected; the defaults are the identity runtime's pool and the M1b staging token.
 */
export function commerceEventsSetup(env: Env, inject?: { pool: CommercePool; serviceIdentity: PrivateServiceIdentity; deployment: "local" | "staging" }, flags: FlagDeps = defaultFlagDeps): CommerceEventsSetup | null {
  if (!inject && !commerceGateOpen(env, flags)) return null;
  const keys = parseServiceProofKeys(env), ingestConfig = parseIngestConfig(env, activeBrand().id);
  const origin = env.M1B_MEDUSA_ORIGIN, projectId = env.M1B_MEDUSA_PROJECT_ID;
  if (!keys || !ingestConfig || !origin || !projectId) return null;
  let pool: CommercePool, serviceIdentity: PrivateServiceIdentity, deployment: "local" | "staging";
  if (inject) ({ pool, serviceIdentity, deployment } = inject);
  else {
    const identity = getIdentityRuntime();
    const transport = privateMedusaSettings(env, identitySettings(env) as Parameters<typeof privateMedusaSettings>[1]);
    if (!identity.enabled || !identity.pool || !transport) return null;
    pool = identity.pool as unknown as CommercePool; serviceIdentity = transport.serviceIdentity; deployment = "staging";
  }
  const pageSize = wholeNumber(env, "M4_RECONCILE_PAGE_SIZE", PAGE_CEILING);
  const medusa = serviceMedusaClient({ deployment, origin, projectId, ...keys, pageSize: pageSize ?? null, salesChannelId: ingestConfig.medusaSalesChannelId }, serviceIdentity);
  const ingest: ReversalDeps = Object.freeze({ medusa, store: intakeStore(pool, projectId), config: ingestConfig, now: () => new Date() });
  return Object.freeze({ ingest, medusa, pool, receiver: parseReceiverConfig(env), pageSize });
}

export function reconcileDeps(setup: CommerceEventsSetup): ReconcileDeps {
  const deps: ReconcileDeps = { ingest: setup.ingest, changedOrders: (after, signal) => setup.medusa.changedOrders(after, signal), store: reconcileStore(setup.pool) };
  return Object.freeze(deps);
}

const absent = () => new Response('{"code":"NOT_FOUND"}', { status: 404, headers: { "content-type": "application/json", "cache-control": "no-store" } });
type Handle = (request: Request) => Promise<Response>;
/**
 * The one signed receiver (C-10 b): two producers, two key rings, no fallback. The header a request carries chooses the ring; a request
 * that carries both is refused, and a half whose configuration is missing is absent whatever the other half is.
 */
export function commerceEventsHandler(env: Env, inject?: Parameters<typeof commerceEventsSetup>[1], flags: FlagDeps = defaultFlagDeps): Handle {
  const setup = commerceEventsSetup(env, inject, flags), receiver = setup?.receiver;
  let hints: Handle | null = null, fulfilment: Handle | null = null;
  if (setup && receiver) {
    const handle = withReleasedJobReversal(setup, hintDispatcher(setup.ingest));
    hints = request => receiveCommerceEvent({ config: receiver, now: Date.now, handle }, request);
  }
  try { fulfilment = fulfilmentUpdateHandler(env, setup, flags, inject); } catch { /* invalid fulfilment configuration closes only this half */ }
  return async request => {
    if (!request.headers.has(FULFILMENT_SIGNATURE_HEADER)) return hints ? hints(request) : absent();
    return fulfilment && !request.headers.has("x-vynvori-event-signature") ? fulfilment(request) : absent();
  };
}
let current: { handle: Handle } | undefined;
/** The route's entry. Closed (gate, configuration or a startup error) answers a bare 404, like an absent route. */
export async function invokeCommerceEventsRoute(request: Request): Promise<Response> {
  if (!current) {
    let handle: Handle = async () => absent();
    try { handle = commerceEventsHandler(process.env); } catch { /* invalid configuration stays closed */ }
    current = { handle };
  }
  try { return await current.handle(request); }
  catch { return new Response('{"code":"UNAVAILABLE"}', { status: 503, headers: { "content-type": "application/json", "cache-control": "no-store" } }); }
}
