import "server-only";
import type { CompositionStore, ObjectRemovalOutcome } from "@vynvori/contracts/composition-port";
import { AssetRemovalRefused, type CompositionAssetRemover } from "./composition-storage";
import { SECONDS_STRUCTURAL_CEILING } from "./composition-limits";

/**
 * Garbage collection of the private OBJECTS of expired guest drafts (M3-F3b, ADR-0022 section "M3-F3b"). Library only: nothing
 * schedules it, no route reaches it and `apps/web` does not import it (a static test keeps it that way). The caller is a future
 * operator-run job that passes the per-deployment grace period.
 *
 * What it removes: the stored original of an asset whose composition is an UNOWNED guest draft that is unclaimed and expired at least
 * the grace period ago. Nothing else: not an owned composition, not a claimed draft, not a live draft, not a draft still inside the
 * grace period, and never a database row (assets, scan events and scan attempts are append-only). After the object is gone (or
 * refused) an append-only marker is written, so the next run lists the next batch instead of the same one.
 *
 * No default exists. The grace key is `M3_GC_GUEST_OBJECT_GRACE_SECONDS`; unset or invalid keeps the collector OFF
 * (`status: "disabled"`, nothing listed, nothing deleted).
 */
export const GUEST_OBJECT_GC_GRACE_KEY = "M3_GC_GUEST_OBJECT_GRACE_SECONDS";

const canonicalPositiveInteger = /^[1-9][0-9]*$/;
/**
 * The grace period in milliseconds, or `undefined` while the key is unset or invalid (the collector is then OFF). Values are never
 * echoed. A canonical positive decimal integer within the same structural ceiling as every other "seconds" limit; no default.
 */
export function resolveGuestObjectGcGraceMs(env: Readonly<Record<string, string | undefined>>): number | undefined {
  const raw = env[GUEST_OBJECT_GC_GRACE_KEY];
  if (raw === undefined || !canonicalPositiveInteger.test(raw)) return undefined;
  const seconds = Number(raw);
  return Number.isSafeInteger(seconds) && seconds <= SECONDS_STRUCTURAL_CEILING ? seconds * 1000 : undefined;
}

export type GuestObjectGcDeps = Readonly<{
  store: Pick<CompositionStore, "listExpiredGuestAssets" | "recordObjectRemoval">;
  /** Delete-only storage (`compositionAssetRemover`). The request-path storage has no delete and is never passed here. */
  storage: CompositionAssetRemover;
  now?: () => Date;
}>;
export type GuestObjectGcInput = Readonly<{
  /** From `resolveGuestObjectGcGraceMs`. `undefined` means the key is unset: the collector is OFF. */
  graceMs: number | undefined;
  /** The most assets one run handles (required, no default). A run longer than the caller can afford is the caller's to size. */
  maxObjects: number;
  /** Checked between assets; an aborted run stops cleanly and reports what it finished. */
  signal?: AbortSignal;
}>;
export type GuestObjectGcReport =
  | Readonly<{ status: "disabled" }>
  | Readonly<{
    status: "ran";
    /** Assets the store listed for this run. */
    listed: number;
    deleted: number;
    absent: number;
    /** Asset ids left in place for a human: the stored key is not the derived key, or the stored object is not the asset's original. Marked, never retried. */
    refused: readonly string[];
    /** Asset ids whose removal or marker failed (storage or database error). Not marked, so a later run tries them again. */
    failed: readonly string[];
    /** Asset ids that stopped being eligible between the listing and the marker, AFTER their object was removed. Should never happen; needs a human. */
    ineligibleAfterRemoval: readonly string[];
    /** True only when this run saw the end of the eligible assets: fewer than `maxObjects` were listed, none failed and the run was not aborted. */
    drained: boolean;
    aborted: boolean;
  }>;

const invalid = (what: string): never => { throw new RangeError(`guest object gc: invalid ${what}`); };

/** One run: list, remove each stored original, then mark it. Sequential on purpose; one attempt per object, no retry inside a run. */
export async function collectExpiredGuestObjects(deps: GuestObjectGcDeps, input: GuestObjectGcInput): Promise<GuestObjectGcReport> {
  if (input?.graceMs === undefined) return { status: "disabled" };
  if (!Number.isSafeInteger(input.graceMs) || input.graceMs <= 0) invalid("grace period");
  if (!Number.isSafeInteger(input.maxObjects) || input.maxObjects <= 0) invalid("object limit");
  const now = (deps.now ?? (() => new Date()))(), expiredBefore = new Date(now.getTime() - input.graceMs);
  if (!Number.isFinite(now.getTime()) || !Number.isFinite(expiredBefore.getTime())) invalid("clock");

  const batch = await deps.store.listExpiredGuestAssets({ now, expiredBefore, limit: input.maxObjects });
  // A wrong or missing bucket answers 404 for every key, which would mark every asset 'absent' forever. Storage must answer first;
  // if it does not, the run throws before anything is marked.
  if (batch.length > 0) await deps.storage.ready();
  let deleted = 0, absent = 0, aborted = false;
  const refused: string[] = [], failed: string[] = [], ineligibleAfterRemoval: string[] = [];
  for (const asset of batch) {
    if (input.signal?.aborted) { aborted = true; break; }
    let outcome: ObjectRemovalOutcome;
    // The key is derived from the row's own ids and hash, never trusted from the row: a mismatch is refused before storage is called.
    if (asset.objectKey !== `private/composition/v1/${asset.compositionId}/${asset.sha256}`) outcome = "refused";
    else {
      try { outcome = await deps.storage.remove(asset.objectKey, asset.sha256, asset.byteSize); }
      catch (error) {
        if (error instanceof AssetRemovalRefused) outcome = "refused"; // deterministic: retrying cannot change the answer
        else { failed.push(asset.assetId); continue; } // storage unavailable, timeout, access denied: unknown, so not marked and retried by a later run
      }
    }
    let marked: "recorded" | "existing" | "not_eligible";
    try { marked = await deps.store.recordObjectRemoval({ assetId: asset.assetId, compositionId: asset.compositionId, outcome, now, expiredBefore }); }
    catch { failed.push(asset.assetId); continue; } // the object is already gone; the next run finds the asset again and the removal is a no-op
    if (marked === "not_eligible") { ineligibleAfterRemoval.push(asset.assetId); continue; }
    if (outcome === "deleted") deleted += 1; else if (outcome === "absent") absent += 1; else refused.push(asset.assetId);
  }
  return Object.freeze({
    status: "ran" as const, listed: batch.length, deleted, absent, refused: Object.freeze(refused), failed: Object.freeze(failed),
    ineligibleAfterRemoval: Object.freeze(ineligibleAfterRemoval), aborted,
    drained: batch.length < input.maxObjects && !aborted && failed.length === 0 && ineligibleAfterRemoval.length === 0,
  });
}
