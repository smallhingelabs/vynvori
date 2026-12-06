import "server-only";
import { createHash } from "node:crypto";
import type { Pool } from "pg";
import type { RemedyExecutorPort } from "@vynvori/contracts/support-internal";
import { dryRunRemedy, type RemedyCode, type RemedyConfig } from "./support-remedies";

/**
 * M8a SA8 dry-run remedy executor and the linked-idempotency design (ADR-0027 D7). This file holds the ONLY implementation of
 * `RemedyExecutorPort` in the repository, and that implementation can only dry-run: it asks the database to record the effect a live executor
 * would have (support 0007 `support_remedy_dry_run`), which writes one `remedy_dry_runs` row and changes no ledger, entitlement, package,
 * case or Medusa state. There is no `execute`: a live executor is absent (SUPPORT_DEFERRED_CAPABILITIES `live_remedy_executor`), and so is the
 * Medusa refund adapter (M4) and the registered ledger grant source `remedy_adjustment` (registry hard gate).
 *
 * LINKED IDEMPOTENCY (design, tested against fakes only). A monetary refund lives in Medusa and a credit adjustment or replacement
 * entitlement lives in Neon, so one remedy can leave the two systems apart after a crash or an unknown outcome. Both sides are keyed from the
 * ONE `remedyDecisionId` (`linkedRemedyKeys`), so a later run finds what an earlier run did instead of doing it twice, and `classifyLinkedRemedy`
 * answers what is missing. It NEVER retries a provider or Medusa call and treats an unknown lookup as a case for a human.
 */

export class RemedyDryRunError extends Error {
  readonly code: Exclude<RemedyCode, "OK">;
  constructor(code: Exclude<RemedyCode, "OK">) { super(code); this.name = "RemedyDryRunError"; this.code = code; }
}

/** The request-scoped context a dry run needs: who asks, for which storefront, under which idempotency key and step-up. Bound at construction, never taken from the port input. */
export interface DryRunExecutorContext {
  readonly db: Pool;
  readonly actorProfileId: string;
  readonly storefrontId: string;
  readonly commandKey: string;
  readonly stepUpAt: string | null;
  readonly config: RemedyConfig;
  readonly correlationId?: string | null;
}

/**
 * The dry-run-only executor. The returned object has exactly one method; a failure of any kind is thrown as `RemedyDryRunError` carrying a
 * code (`DENIED`, `TERMS_NOT_APPROVED`-class refusals never reach here because a decision cannot exist without terms; `REMEDY_NOT_FOUND` when
 * the decision is not the case's). `intendedEffect` is the JSON text the database computed.
 */
export function createDryRunRemedyExecutor(context: DryRunExecutorContext): RemedyExecutorPort {
  return Object.freeze({
    async dryRun(input: { readonly caseId: string; readonly remedyDecisionId: string }) {
      const result = await dryRunRemedy(context.db, {
        actorProfileId: context.actorProfileId, caseId: input.caseId, storefrontId: context.storefrontId, remedyDecisionId: input.remedyDecisionId,
        commandKey: context.commandKey, stepUpAt: context.stepUpAt, correlationId: context.correlationId ?? null,
      }, context.config);
      if (!result.ok) throw new RemedyDryRunError(result.code);
      return { dryRunId: result.dryRunId, intendedEffect: result.intendedEffect };
    },
  });
}

// ---- linked idempotency (fakes only) -------------------------------------------------------------------------------------------------
export interface LinkedRemedyKeys { readonly medusaRefundKey: string; readonly neonRecordKey: string }
/** Both keys derive from the decision id alone, with a domain per side, so they are stable across retries and cannot collide with each other. */
export function linkedRemedyKeys(remedyDecisionId: string): LinkedRemedyKeys {
  const derive = (side: "medusa" | "neon") => `remedy-${side}-` + createHash("sha256").update(`vynvori-remedy-linked-v1|${side}|${remedyDecisionId}`).digest("hex").slice(0, 40);
  return Object.freeze({ medusaRefundKey: derive("medusa"), neonRecordKey: derive("neon") });
}

/** What a side knows about a key: nothing, or the reference it recorded. A lookup that cannot answer THROWS (an unknown outcome is never "not found"). */
export interface LinkedRemedyLookup { find(key: string): Promise<{ readonly found: true; readonly reference: string } | { readonly found: false }> }

export type LinkedRemedyState = "nothing_done" | "medusa_only" | "neon_only" | "both_done" | "unknown";
export type LinkedRemedyNext = "execute_medusa_then_neon" | "complete_neon_only" | "human_review" | "none";
/**
 * Classifies one remedy across the two systems. The order of a live run would be Medusa first, then Neon: so `medusa_only` is the normal
 * crash window (finish Neon under its key), while `neon_only` should be impossible and goes to a human, as does any unknown lookup. The
 * function only reads; it is not an executor.
 */
export async function classifyLinkedRemedy(keys: LinkedRemedyKeys, medusa: LinkedRemedyLookup, neon: LinkedRemedyLookup): Promise<{ readonly state: LinkedRemedyState; readonly next: LinkedRemedyNext }> {
  let m: Awaited<ReturnType<LinkedRemedyLookup["find"]>>, n: Awaited<ReturnType<LinkedRemedyLookup["find"]>>;
  try { [m, n] = await Promise.all([medusa.find(keys.medusaRefundKey), neon.find(keys.neonRecordKey)]); } catch { return Object.freeze({ state: "unknown" as const, next: "human_review" as const }); }
  if (m.found && n.found) return Object.freeze({ state: "both_done" as const, next: "none" as const });
  if (m.found) return Object.freeze({ state: "medusa_only" as const, next: "complete_neon_only" as const });
  if (n.found) return Object.freeze({ state: "neon_only" as const, next: "human_review" as const });
  return Object.freeze({ state: "nothing_done" as const, next: "execute_medusa_then_neon" as const });
}

/** In-memory side with the idempotency every live side must have: the same key and payload returns the recorded reference, another payload throws. */
export class FakeLinkedRemedySide implements LinkedRemedyLookup {
  private readonly recorded = new Map<string, { payload: string; reference: string }>();
  public applyCount = 0;
  constructor(private readonly prefix: string) {}
  async apply(key: string, payload: string): Promise<{ readonly reference: string; readonly replayed: boolean }> {
    const prior = this.recorded.get(key);
    if (prior) {
      if (prior.payload !== payload) throw new Error("IDEMPOTENCY_CONFLICT");
      return { reference: prior.reference, replayed: true };
    }
    this.applyCount += 1;
    const reference = `${this.prefix}-${this.recorded.size + 1}`;
    this.recorded.set(key, { payload, reference });
    return { reference, replayed: false };
  }
  async find(key: string) { const prior = this.recorded.get(key); return prior ? { found: true as const, reference: prior.reference } : { found: false as const }; }
}
