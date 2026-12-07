import { Pool } from "pg";
import { readVendorCostByOperation } from "./ledger-evidence";
import { orphanFinderPort, ownerReservationAmounts } from "./ledger-invariants";

/**
 * M8a SA10d (ADR-0027 "SA10d"; founder decision D13 option A, 2026-12-07). The ONE module through which the web runtime reaches the ledger, and only for
 * three READ-ONLY questions: the orphan finder (staff overview), the vendor-cost lines of one operation (finance permission only) and the owner's own
 * reservation amounts (customer hold view). It composes the SA10 production adapters (`orphanFinderPort`, `readVendorCostByOperation`,
 * `ownerReservationAmounts`) over THREE separate connections, one per dedicated database read role of the SA13 grants proposal, and exports nothing else:
 * no ledger command, no wallet read, no write, no provider evidence.
 *
 * - Each connection string is its own key. A key that is unset leaves ONLY its port absent (the route that needs it answers NOT_CONFIGURED); a key that is
 *   set but invalid, or two keys that name the same database role, make the whole call throw, so nothing is half-wired.
 * - Distinct roles are the point of the three reads (a customer-path bug must not reach vendor cost or every wallet), so reusing one login for two of them is refused.
 *   The roles' grants are the founder-executed proposal; this module creates and grants nothing.
 * - Pools are tiny, read-only by session setting (defence in depth next to the role's own grants), bounded in time, and never log a connection string.
 * - NO provider-outcome evidence port exists here or anywhere in the repository: Plane B truth (a persisted delivery with a verified manifest hash, or a
 *   verified zero-charge failure) has no store yet. Reconciliation propose and approve therefore keep answering EVIDENCE_REQUIRED until one is built.
 */
export interface LedgerReadConnectionUrls { readonly finder?: string | undefined; readonly cost?: string | undefined; readonly amounts?: string | undefined }
export interface LedgerReadPorts {
  readonly finder: ReturnType<typeof orphanFinderPort> | undefined;
  readonly cost: { costFor(operationId: string): ReturnType<typeof readVendorCostByOperation> } | undefined;
  readonly amounts: { amountsFor(ownerProfileId: string, operationId: string): ReturnType<typeof ownerReservationAmounts> } | undefined;
  close(): Promise<void>;
}

const KINDS = ["finder", "cost", "amounts"] as const;
type Kind = (typeof KINDS)[number];

function roleOf(raw: string): string {
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error("A ledger read connection string is not a URL"); }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") throw new Error("A ledger read connection string must be a postgres URL");
  const role = decodeURIComponent(url.username);
  if (role === "" || url.hostname === "") throw new Error("A ledger read connection string needs a host and a database role");
  return role;
}

export function connectLedgerReadPorts(urls: LedgerReadConnectionUrls): LedgerReadPorts {
  const configured = KINDS.filter(kind => urls[kind] !== undefined && urls[kind] !== "");
  const roles = new Map<string, Kind>();
  for (const kind of configured) {
    const role = roleOf(urls[kind] as string);
    const clash = roles.get(role);
    if (clash !== undefined) throw new Error(`The ledger read ports "${clash}" and "${kind}" must use different database roles`);
    roles.set(role, kind);
  }
  const pools = new Map<Kind, Pool>();
  const poolFor = (kind: Kind): Pool | undefined => {
    if (!configured.includes(kind)) return undefined;
    const pool = new Pool({
      connectionString: urls[kind] as string, max: 2, connectionTimeoutMillis: 4000, idleTimeoutMillis: 10000, statement_timeout: 5000, query_timeout: 6000,
      application_name: `vynvori-support-ledger-read-${kind}`, options: "-c default_transaction_read_only=on",
    });
    // An idle-client error must never crash the process or print a connection string.
    pool.on("error", () => undefined);
    pools.set(kind, pool);
    return pool;
  };
  const finderPool = poolFor("finder"), costPool = poolFor("cost"), amountsPool = poolFor("amounts");
  return Object.freeze({
    finder: finderPool === undefined ? undefined : orphanFinderPort(finderPool),
    cost: costPool === undefined ? undefined : Object.freeze({ costFor: (operationId: string) => readVendorCostByOperation(costPool, operationId) }),
    amounts: amountsPool === undefined ? undefined : Object.freeze({ amountsFor: (ownerProfileId: string, operationId: string) => ownerReservationAmounts(amountsPool, ownerProfileId, operationId) }),
    close: async () => { await Promise.all([...pools.values()].map(pool => pool.end())); },
  });
}
