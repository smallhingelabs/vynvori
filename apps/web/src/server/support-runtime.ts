import "server-only";
import { randomUUID } from "node:crypto";
import { addCustomerEvidence, addStaffEvidence, assignCase, getCaseForStaff, getCustomerCase, listCasesForStaff, listCustomerCases, openCustomerCase, parseCaseEvidenceLimits, transitionCase } from "@vynvori/db/support-cases";
import { decideQuarantine } from "@vynvori/db/support-quarantine";
import { approveReconciliation, customerHoldView, escalateReconciliation, proposeReconciliation, readReconciliationCase, readVendorCost, reconciliationOverview } from "@vynvori/db/support-reconciliation";
import { authorizeRemedy, dryRunRemedy, readRemedyForStaff } from "@vynvori/db/support-remedies";
import { parseStaffStepUpMaxAge } from "@vynvori/db/support-staff";
import { getNoticeLogForStaff, listCustomerNotices, type BrandNoticeMap } from "@vynvori/db/support-notifications";
import { consumeSupportRate } from "@vynvori/db/support-rate";
import { assertNoRetiredOpeners, contextFromEnv, defaultFlagDeps, type FlagDeps, isOpen } from "@vynvori/shared/flags";
import { activeBrand, BRANDS } from "../brands";
import { supportHttpHandlers, type SupportHttpConfig, type SupportHttpDeps, type SupportRateOperation, type RatePolicy } from "../support/support-http";
import { getIdentityRuntime } from "./auth-runtime";
import { identitySettings } from "./identity-settings";
import { supportLedgerPorts } from "./support-ledger-ports";

/**
 * M8a SA10a composition root for the customer support routes (ADR-0027 D11; founder-delegated Root grant 2026-12-06 20:36Z). THE ONLY non-test module under apps/
 * that imports `@vynvori/db/support*` (a static test in packages/db enforces that). Closed by default:
 * - the gate is the `support.routes` registry flag (closed everywhere, no activation row), never a production deployment, and the staging identity canary must be
 *   on (the routes need a verified M1b session; there is no guest support). A closed gate builds the handlers WITHOUT a database connection or a session service,
 *   so a closed deployment makes no database call at all;
 * - every value below is per-deployment configuration with no default. Unset or invalid closes only what needs it, and the route answers 503 SUPPORT_NOT_CONFIGURED to
 *   an authenticated caller. No limit, window, page size or message length is in the repository (founder values 8 and 9).
 * The database side is separately closed until the founder-run rollout (SA13 proposal): the migrations grant nothing, so a real database answers UNAVAILABLE until a
 * runtime role exists.
 */
type Env = Readonly<Record<string, string | undefined>>;

/** Structural ceilings, not chosen values: a JSON body cap of 1 MiB, a rate window of one day, a count within integer range, a page of at most one thousand. */
const JSON_BYTES_CEILING = 1_048_576, RATE_WINDOW_CEILING = 86_400, RATE_MAX_CEILING = 1_000_000, PAGE_SIZE_CEILING = 1_000;
function wholeNumber(env: Env, key: string, ceiling: number): number | undefined {
  const raw = env[key];
  if (raw === undefined || !/^[1-9][0-9]{0,9}$/.test(raw)) return undefined;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value <= ceiling ? value : undefined;
}

/** `M8A_LIMIT_RATE_<OPERATION>_WINDOW_SECONDS` and `_MAX`: both must be set and valid, else that operation has no policy and its routes answer NOT_CONFIGURED. */
export function parseSupportRates(env: Env): Partial<Record<SupportRateOperation, RatePolicy>> {
  const out: Partial<Record<SupportRateOperation, RatePolicy>> = {};
  for (const operation of ["CASE_OPEN", "CASE_READ", "STAFF_READ", "STAFF_WRITE"] as const) {
    const windowSeconds = wholeNumber(env, `M8A_LIMIT_RATE_${operation}_WINDOW_SECONDS`, RATE_WINDOW_CEILING), max = wholeNumber(env, `M8A_LIMIT_RATE_${operation}_MAX`, RATE_MAX_CEILING);
    if (windowSeconds !== undefined && max !== undefined) out[operation] = Object.freeze({ windowSeconds, max });
  }
  return out;
}

/** The flag, never production, and the staging identity canary. Any invalid identity configuration also closes it. */
export function supportGateOpen(env: Env, flags: FlagDeps = defaultFlagDeps): boolean {
  assertNoRetiredOpeners(env);
  if (env.VERCEL_ENV === "production") return false;
  if (!isOpen("support.routes", contextFromEnv(env), flags).open) return false;
  try { return identitySettings(env).enabled; } catch { return false; }
}

/** The brand name of every registered brand (the legal-entity line is a founder value that is unset, so it is omitted). */
const noticeBrands = (): BrandNoticeMap => Object.freeze(Object.fromEntries(Object.entries(BRANDS).map(([id, brand]) => [id, Object.freeze({ brandName: brand.name })])));

export function createSupportRuntime(env: Env, flags: FlagDeps = defaultFlagDeps) {
  const gateOpen = supportGateOpen(env, flags), storefrontId = activeBrand().id;
  const config: SupportHttpConfig = Object.freeze({
    gateOpen, appOrigin: gateOpen ? (identitySettings(env) as { appOrigin: string }).appOrigin : "", storefrontId,
    maxJsonBytes: wholeNumber(env, "M8A_LIMIT_JSON_MAX_BYTES", JSON_BYTES_CEILING), pageSizeMax: wholeNumber(env, "M8A_LIMIT_PAGE_SIZE", PAGE_SIZE_CEILING),
    rates: parseSupportRates(env), evidenceLimits: parseCaseEvidenceLimits(env),
  });
  if (!gateOpen) return supportHttpHandlers(config);
  const identity = getIdentityRuntime();
  if (!identity.enabled || !identity.sessions || !identity.pool) throw new Error("Support requires the identity runtime");
  const sessions = identity.sessions, pool = identity.pool, brands = noticeBrands(), stepUpMaxAgeSeconds = parseStaffStepUpMaxAge(env);
  // SA10d (D13 option A): the ledger is reached only through these read-only ports, each over its own database role, built only when the gate is open. An unset key leaves its route NOT_CONFIGURED.
  const ledger = supportLedgerPorts(env), { finder, cost, amounts, providerEvidence } = ledger;
  const deps: SupportHttpDeps = {
    sessions: { async verify(secret) { return { userId: (await sessions.verify(secret)).userId }; } },
    cases: {
      openCase: input => openCustomerCase(pool, input),
      addMessage: (input, limits) => addCustomerEvidence(pool, input, limits),
      getCase: (owner, caseId) => getCustomerCase(pool, owner, caseId),
      listCases: (owner, page) => listCustomerCases(pool, owner, page),
      listNotices: (owner, page) => listCustomerNotices(pool, owner, page, brands),
      ...(amounts === undefined ? {} : { holdView: (owner: string, caseId: string) => customerHoldView(pool, amounts, owner, caseId) }),
    },
    limiter: { consume: input => consumeSupportRate(pool, input) },
    // SA10b: every staff command carries the verified session profile as the actor and the database decides (grant, storefront, step-up, self-dealing), writing its own audit row.
    // The step-up window is the founder's value (unset: every step-up permission is denied). No step-up marker source exists in M1b yet, so none is wired: `stepUp` is absent and
    // every step-up command is sent with `stepUpAt: null`, which the database denies.
    staff: {
      inbox: input => listCasesForStaff(pool, input),
      readCase: input => getCaseForStaff(pool, input),
      assign: input => assignCase(pool, input),
      transition: input => transitionCase(pool, input),
      addNote: (input, limits) => addStaffEvidence(pool, input, limits),
      notices: input => getNoticeLogForStaff(pool, input),
      readRemedy: input => readRemedyForStaff(pool, input),
      authorizeRemedy: input => authorizeRemedy(pool, input, { stepUpMaxAgeSeconds }),
      dryRunRemedy: input => dryRunRemedy(pool, input, { stepUpMaxAgeSeconds }),
      decideQuarantine: input => decideQuarantine(pool, input, { stepUpMaxAgeSeconds }),
      // Reconciliation. There is NO provider-outcome evidence port: no store of provider-outcome truth exists in the repository, so `providerEvidence` is undefined and propose and approve
      // answer EVIDENCE_REQUIRED (the database also denies first without a step-up marker, which has no source in M1b). Read and escalate need no ledger.
      readReconciliation: input => readReconciliationCase(pool, input),
      proposeReconciliation: input => proposeReconciliation(pool, input, { providerEvidence }, { stepUpMaxAgeSeconds }),
      approveReconciliation: input => approveReconciliation(pool, input, { providerEvidence }, { stepUpMaxAgeSeconds }),
      // SA10d: the overview and the vendor-cost read run the database's permission check first (audited), then the ledger read over the finder's or the cost reader's own role.
      ...(finder === undefined ? {} : { overview: (input: Omit<Parameters<typeof reconciliationOverview>[2], "olderThan"> & { olderThan: string }) => reconciliationOverview(pool, finder, { ...input, olderThan: new Date(input.olderThan) }) }),
      ...(cost === undefined ? {} : { vendorCost: (input: Parameters<typeof readVendorCost>[2]) => readVendorCost(pool, cost, input) }),
      escalateReconciliation: input => escalateReconciliation(pool, input),
    },
  };
  return supportHttpHandlers(config, deps);
}

let current: ReturnType<typeof createSupportRuntime> | undefined;
export type SupportOperation = keyof ReturnType<typeof createSupportRuntime>;
export async function invokeSupportRoute(operation: SupportOperation, request: Request, params: Record<string, string> = {}): Promise<Response> {
  try { return await (current ??= createSupportRuntime(process.env))[operation](request, params); }
  catch {
    const correlationId = randomUUID();
    console.error(JSON.stringify({ event: "support_route_unavailable", correlationId }));
    return Response.json({ error: { code: "SUPPORT_UNAVAILABLE", message: "Support is temporarily unavailable.", retryable: true, correlationId } },
      { status: 503, headers: { "cache-control": "private, no-store, max-age=0", pragma: "no-cache", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff", vary: "Cookie" } });
  }
}
