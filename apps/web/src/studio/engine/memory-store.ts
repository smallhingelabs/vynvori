// The in-memory adapter of StudioStorePort (ADR-0026 D2). One process, no clock, no randomness.
//
// Every record is keyed through the scope builders of ../scope, so a project made under one storefront (or by one owner) is NOT_FOUND
// under another and an idempotency entry never crosses a scope. Records are deep-copied and frozen on the way in and out, so a caller can
// never mutate stored state by holding a reference. `commit` checks every precondition before it writes anything, which makes it atomic
// inside one process: JavaScript runs the whole function without interleaving.
//
// This adapter is NOT enough for a hosted demo: instances do not share memory (F10 of the plan). The mock stays off every deployment.
import { idempotencyScope, recordKey, type StudioScope } from "../scope";
import type { CommitInput, CommitResult, IdempotencyEntry, ProjectRecord, PromoClaimRecord, StudioStorePort } from "./store";

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const nested of Object.values(value as Record<string, unknown>)) deepFreeze(nested);
    Object.freeze(value);
  }
  return value;
}
const copy = <T>(value: T): T => deepFreeze(structuredClone(value));

const ownerKeyOf = (scope: StudioScope): string => recordKey(scope, "claims", "all");
const idempotencyKey = (scope: StudioScope, commandKind: string, key: string): string => `${idempotencyScope(scope, commandKind)}:${key}`;

export function createMemoryStudioStore(): StudioStorePort {
  const projects = new Map<string, ProjectRecord>();
  const idempotency = new Map<string, IdempotencyEntry>();
  const claims = new Map<string, PromoClaimRecord[]>();
  const projectKey = (scope: StudioScope, projectId: string): string => recordKey(scope, "project", projectId);

  const live = (list: readonly PromoClaimRecord[]) => list.filter(claim => claim.state !== "verified_uncharged_failure");

  return {
    async getProject(scope, projectId) {
      let key: string;
      try { key = projectKey(scope, projectId); } catch { return null; }
      const found = projects.get(key);
      return found ? copy(found) : null;
    },
    async getIdempotency(scope, commandKind, key) {
      const found = idempotency.get(idempotencyKey(scope, commandKind, key));
      return found ? copy(found) : null;
    },
    async listClaims(scope) {
      return copy(claims.get(ownerKeyOf(scope)) ?? []);
    },
    async commit(input: CommitInput): Promise<CommitResult> {
      const { scope } = input, entryKey = idempotencyKey(scope, input.commandKind, input.idempotencyKey);
      if (idempotency.has(entryKey)) return { ok: false, reason: "idempotency_exists" };

      // 1. Check every precondition first.
      const write = input.project;
      if (write.kind === "create") {
        if (projects.has(projectKey(scope, write.record.projectId))) return { ok: false, reason: "project_exists" };
      } else if (write.kind === "swap") {
        const current = projects.get(projectKey(scope, write.record.projectId));
        if (!current) return { ok: false, reason: "project_missing" };
        if (current.revision !== write.expectedRevision) return { ok: false, reason: "revision_changed" };
      } else if (write.kind === "assert") {
        const current = projects.get(projectKey(scope, write.projectId));
        if (!current) return { ok: false, reason: "project_missing" };
        if (current.revision !== write.expectedRevision) return { ok: false, reason: "revision_changed" };
      }
      const owned = claims.get(ownerKeyOf(scope)) ?? [];
      if (input.claim?.kind === "insert" && live(owned).length > 0) return { ok: false, reason: "claim_conflict" };
      if (input.claim?.kind === "update") {
        const target = owned.find(claim => claim.claimId === input.claim?.claim.claimId);
        if (!target || target.state !== input.claim.expectedState) return { ok: false, reason: "claim_conflict" };
      }

      // 2. Then write everything.
      if (write.kind === "create" || write.kind === "swap") projects.set(projectKey(scope, write.record.projectId), copy(write.record));
      if (input.claim?.kind === "insert") claims.set(ownerKeyOf(scope), [...owned, copy(input.claim.claim)]);
      if (input.claim?.kind === "update") {
        const next = input.claim.claim;
        claims.set(ownerKeyOf(scope), owned.map(claim => (claim.claimId === next.claimId ? copy(next) : claim)));
      }
      idempotency.set(entryKey, copy(input.entry));
      return { ok: true };
    },
  };
}
