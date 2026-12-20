import "server-only";
import { createHash, randomUUID } from "node:crypto";
import { productionStaffHttpHandlers, type ProductionStaffHttpConfig, type ProductionStaffHttpDeps, type ProductionStaffStore, type RatePolicy } from "@vynvori/commerce/production-http";
import { productionArtifactStorage } from "@vynvori/commerce/production-storage";
import { releaseToPartner } from "@vynvori/db/production-jobs";
import { placeHold, liftHold } from "@vynvori/db/production-holds";
import { recordQaDecision, setQaPolicy } from "@vynvori/db/production-qa";
import { consumeStaffAssertionNonce, getHoldForStaff, getJobForStaff, getLineItemForStaff, isProductionJobState, listQaQueue } from "@vynvori/db/production-staff";
import { getRenderManifest } from "@vynvori/db/render-manifests";
import { consumeSupportRate } from "@vynvori/db/support-rate";
import { createStaffDirectory, parseStaffStepUpMaxAge, verifyStaffAssertion } from "@vynvori/db/support-staff";
import { assertNoRetiredOpeners, contextFromEnv, defaultFlagDeps, type FlagDeps, isOpen } from "@vynvori/shared/flags";
import { getIdentityRuntime } from "./auth-runtime";
import { identitySettings } from "./identity-settings";

/**
 * M5 S8 composition root for the staff QA API (ADR-0031 D11 and the S8 addendum; Root grants 2026-12-20). The ONLY non-test module under
 * apps/ that imports `@vynvori/db/production-staff`, `production-qa`, `production-holds` and, for staff, `support-staff` (static tests
 * enforce the allow-lists). The customer side is S10's `production-runtime.ts`.
 *
 * Closed by default, three ways:
 *  - the `production.qa_routes` registry flag (closed everywhere, no activation row), never a production deployment, and the staging
 *    identity canary (the production schema lives in the identity database). A closed gate builds the handlers WITHOUT a database
 *    connection, so a closed deployment makes no database call at all;
 *  - every value below is per-deployment founder configuration with no default; unset or invalid answers 503 NOT_CONFIGURED;
 *  - the database grants nothing until the founder-run rollout, so a real database answers UNAVAILABLE until a runtime role exists.
 *
 * Deliberately absent ports, each of which denies: the step-up marker source (none exists in M1b; every QA decision and every release is
 * denied), the rights decision port (founder's rights process; approvals are refused as RIGHTS_NOT_APPROVED), and the payment
 * verification port for release (PAYMENT_UNVERIFIED). `production.print_release` is evaluated per release and is closed.
 */
type Env = Readonly<Record<string, string | undefined>>;

/** Structural ceilings, not chosen values: 1 MiB, one day, a Postgres integer, one thousand rows. */
const JSON_BYTES_CEILING = 1_048_576, LIFETIME_CEILING = 86_400, RATE_WINDOW_CEILING = 86_400, RATE_MAX_CEILING = 1_000_000, PAGE_SIZE_CEILING = 1_000, AGE_CEILING = 2_147_483_647;
function wholeNumber(env: Env, key: string, ceiling: number): number | undefined {
  const raw = env[key];
  if (raw === undefined || !/^[1-9][0-9]{0,9}$/.test(raw)) return undefined;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value <= ceiling ? value : undefined;
}

/** `M5_QA_SERVICE_TOKEN`: at least 32 printable characters, kept only as its SHA-256. */
export function parseServiceToken(env: Env): Uint8Array | undefined {
  const raw = env.M5_QA_SERVICE_TOKEN;
  if (raw === undefined || !/^[\x21-\x7e]{32,512}$/.test(raw)) return undefined;
  return createHash("sha256").update(raw).digest();
}

/** `M5_QA_STAFF_ASSERTION_KEYS`: `keyId:base64url` pairs separated by commas; every key at least 32 bytes; any malformed entry unsets the whole map. */
export function parseAssertionKeys(env: Env): ReadonlyMap<string, Uint8Array> | undefined {
  const raw = env.M5_QA_STAFF_ASSERTION_KEYS;
  if (raw === undefined || raw.length > 4096) return undefined;
  const keys = new Map<string, Uint8Array>();
  for (const entry of raw.split(",")) {
    const match = /^([A-Za-z0-9._:-]{1,64}):([A-Za-z0-9_-]{43,172})$/.exec(entry.trim());
    if (!match || keys.has(match[1]!)) return undefined;
    const key = Buffer.from(match[2]!, "base64url");
    if (key.byteLength < 32 || key.toString("base64url") !== match[2]) return undefined;
    keys.set(match[1]!, new Uint8Array(key));
  }
  return keys.size > 0 ? keys : undefined;
}

/** Staff rates reuse the M8a staff budget (`M8A_LIMIT_RATE_STAFF_READ_*`, `_STAFF_WRITE_*`) and its store: one budget per staff member. */
export function parseStaffRates(env: Env): Partial<Record<"STAFF_READ" | "STAFF_WRITE", RatePolicy>> {
  const out: Partial<Record<"STAFF_READ" | "STAFF_WRITE", RatePolicy>> = {};
  for (const operation of ["STAFF_READ", "STAFF_WRITE"] as const) {
    const windowSeconds = wholeNumber(env, `M8A_LIMIT_RATE_${operation}_WINDOW_SECONDS`, RATE_WINDOW_CEILING), max = wholeNumber(env, `M8A_LIMIT_RATE_${operation}_MAX`, RATE_MAX_CEILING);
    if (windowSeconds !== undefined && max !== undefined) out[operation] = Object.freeze({ windowSeconds, max });
  }
  return out;
}

export function productionStaffConfig(env: Env, gateOpen: boolean): ProductionStaffHttpConfig {
  const approvals = env.M5_QA_REQUIRED_APPROVALS;
  return Object.freeze({
    gateOpen,
    serviceTokenSha256: parseServiceToken(env),
    assertionKeys: parseAssertionKeys(env),
    assertionMaxLifetimeSeconds: wholeNumber(env, "M5_QA_STAFF_ASSERTION_MAX_LIFETIME_SECONDS", LIFETIME_CEILING),
    maxJsonBytes: wholeNumber(env, "M5_QA_JSON_MAX_BYTES", JSON_BYTES_CEILING),
    pageSizeMax: wholeNumber(env, "M5_QA_PAGE_SIZE", PAGE_SIZE_CEILING),
    requiredApprovals: approvals === "1" ? 1 : approvals === "2" ? 2 : undefined,
    rates: parseStaffRates(env),
  });
}

/** The flag, never production, and the staging identity canary. Any invalid identity configuration also closes it. */
export function productionStaffGateOpen(env: Env, flags: FlagDeps = defaultFlagDeps): boolean {
  assertNoRetiredOpeners(env);
  if (env.VERCEL_ENV === "production") return false;
  if (!isOpen("production.qa_routes", contextFromEnv(env), flags).open) return false;
  try { return identitySettings(env).enabled; } catch { return false; }
}

const log: ProductionStaffHttpDeps["log"] = entry => console.error(JSON.stringify(entry));
const closedDeps = (): ProductionStaffHttpDeps => Object.freeze({
  now: () => Date.now(), correlationId: () => randomUUID(), verifyAssertion: () => null, staff: undefined, nonces: undefined, limiter: undefined, store: undefined, log,
});
const invalidInput = () => Object.assign(new Error("INPUT_INVALID"), { name: "ProductionJobError", code: "INPUT_INVALID" });

export function createProductionStaffRuntime(env: Env, flags: FlagDeps = defaultFlagDeps) {
  const gateOpen = productionStaffGateOpen(env, flags), config = productionStaffConfig(env, gateOpen);
  if (!gateOpen) return productionStaffHttpHandlers(config, closedDeps());
  const identity = getIdentityRuntime();
  if (!identity.enabled || !identity.pool) throw new Error("The staff QA API requires the identity runtime");
  const pool = identity.pool, stepUpMaxAgeSeconds = parseStaffStepUpMaxAge(env), paymentMaxAgeSeconds = wholeNumber(env, "M5_PAYMENT_MAX_AGE_SECONDS", AGE_CEILING);
  const store: ProductionStaffStore = {
    getJob: jobId => getJobForStaff(pool, jobId),
    async listQueue(query) {
      if (query.state !== null && !isProductionJobState(query.state)) throw invalidInput();
      return listQaQueue(pool, { storefrontId: query.storefrontId, state: query.state as Parameters<typeof listQaQueue>[1]["state"], after: query.after, limit: query.limit });
    },
    getHold: holdId => getHoldForStaff(pool, holdId),
    getLineItem: (orderId, lineItemId) => getLineItemForStaff(pool, orderId, lineItemId),
    setQaPolicy: (jobId, requiredApprovals, actorUserId) => setQaPolicy(pool, jobId, requiredApprovals, actorUserId),
    recordQaDecision: command => recordQaDecision(pool, stepUpMaxAgeSeconds === undefined ? {} : { stepUpMaxAgeSeconds }, command),
    placeHold: command => placeHold(pool, command),
    liftHold: command => liftHold(pool, command),
    async release(command, signal) {
      const client = await pool.connect();
      // Any failure destroys the connection: a failed ROLLBACK must never return a client mid-transaction, holding the job lock, to the pool.
      let broken = true;
      try {
        const result = await releaseToPartner(client, {
          // No payment verification port and no rights port are wired yet: release is refused (PAYMENT_UNVERIFIED) before anything else.
          printReleaseEnabled: () => isOpen("production.print_release", contextFromEnv(env), flags).open === true,
          ...(paymentMaxAgeSeconds === undefined ? {} : { paymentMaxAgeSeconds }),
          ...(stepUpMaxAgeSeconds === undefined ? {} : { stepUpMaxAgeSeconds }),
          signal,
        }, command);
        broken = false;
        return result;
      } finally { client.release(broken); }
    },
  };
  // The proof image: read by content hash and recorded size from the private production prefix. Without storage configuration it stays absent.
  let proofs: ProductionStaffHttpDeps["proofs"];
  try {
    const storage = productionArtifactStorage(env);
    proofs = {
      async read(proof) {
        const manifest = await getRenderManifest(pool, proof.manifestId);
        if (!manifest || manifest.manifest.outputVariant !== "qa_proof" || manifest.manifest.artifact.sha256 !== proof.sha256) return null;
        return storage.get("qa_proof", proof.sha256, manifest.artifactBytes);
      },
    };
  } catch { proofs = undefined; }
  const deps: ProductionStaffHttpDeps = {
    now: () => Date.now(), correlationId: () => randomUUID(), verifyAssertion: verifyStaffAssertion,
    staff: createStaffDirectory(pool, { stepUpMaxAgeSeconds }),
    nonces: { consume: input => consumeStaffAssertionNonce(pool, input) },
    limiter: { consume: input => consumeSupportRate(pool, { operation: input.operation, ownerProfileId: input.ownerId, windowSeconds: input.windowSeconds, max: input.max }) },
    store, proofs, log,
  };
  return productionStaffHttpHandlers(config, deps);
}

let current: ReturnType<typeof createProductionStaffRuntime> | undefined;
export type ProductionStaffOperation = keyof ReturnType<typeof createProductionStaffRuntime>;
export async function invokeProductionStaffRoute(operation: ProductionStaffOperation, request: Request, params: Record<string, string> = {}): Promise<Response> {
  try { return await (current ??= createProductionStaffRuntime(process.env))[operation](request, params); }
  catch {
    const correlationId = randomUUID();
    console.error(JSON.stringify({ event: "production_staff_route_unavailable", correlationId }));
    return Response.json({ error: { code: "UNAVAILABLE", correlationId } },
      { status: 503, headers: { "cache-control": "private, no-store, max-age=0", pragma: "no-cache", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff" } });
  }
}
