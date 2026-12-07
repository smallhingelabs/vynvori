import "server-only";
import { connectLedgerReadPorts, type LedgerReadPorts } from "@vynvori/db/ledger-read-ports";

/**
 * M8a SA10d composition of the support routes' LEDGER reads (ADR-0027 "SA10d"; founder decision D13 option A, 2026-12-07). THE ONLY non-test module under apps/ that
 * may import a ledger module (a static test in packages/db pins the exemption to exactly this path, and pins that it imports exactly one ledger module, the read-only
 * `@vynvori/db/ledger-read-ports`, which exports no command and no write).
 *
 * Closed by default and per port. Each read has its OWN database connection string (its own dedicated read role of the SA13 grants proposal); an unset key leaves only that
 * route answering NOT_CONFIGURED. Invalid configuration, or two keys naming one database role, leave ALL three absent (a fixed, detail-free log line). There is deliberately
 * no provider-outcome evidence port: no store of provider-outcome truth exists in the repository, so `providerEvidence` is `undefined` and reconciliation propose and approve
 * keep answering EVIDENCE_REQUIRED (they are also step-up gated, and step-up has no source yet).
 */
type Env = Readonly<Record<string, string | undefined>>;
export interface SupportLedgerPorts {
  readonly finder: LedgerReadPorts["finder"];
  readonly cost: LedgerReadPorts["cost"];
  readonly amounts: LedgerReadPorts["amounts"];
  readonly providerEvidence: undefined;
}
export const NO_LEDGER_PORTS: SupportLedgerPorts = Object.freeze({ finder: undefined, cost: undefined, amounts: undefined, providerEvidence: undefined });

export function supportLedgerPorts(env: Env): SupportLedgerPorts {
  const url = (key: string) => (env[key] === undefined || env[key] === "" ? undefined : env[key]);
  const urls = { finder: url("M8A_LEDGER_FINDER_DATABASE_URL"), cost: url("M8A_LEDGER_COST_DATABASE_URL"), amounts: url("M8A_LEDGER_AMOUNTS_DATABASE_URL") };
  if (urls.finder === undefined && urls.cost === undefined && urls.amounts === undefined) return NO_LEDGER_PORTS;
  try {
    const ports = connectLedgerReadPorts(urls);
    return Object.freeze({ finder: ports.finder, cost: ports.cost, amounts: ports.amounts, providerEvidence: undefined });
  } catch {
    console.error(JSON.stringify({ event: "support_ledger_ports_not_configured" }));
    return NO_LEDGER_PORTS;
  }
}
