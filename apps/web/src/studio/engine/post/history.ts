// The version timeline and the non-financial choices over it: Use, Save (ADR-0026 D5 item 11; CF-24 to CF-27, PE6-19).
//
// Versions are read, never written, from the operations that stored them: the promo preview, the three concepts, and then every refinement and
// final in the order it was stored. A version exists only after a verified persisted delivery, so an unknown or unsaved result is never listed.
// Looking at the history changes nothing: it is a read-only view, and only an explicit `use_version` changes the active version. Use and Save
// touch no receipt, slot, hold or package state; the only thing either may do is mark the customer's own choice of a stored final.
import type { StudioVersionHistoryItemV1 } from "@vynvori/contracts";
import { FIXTURE_INSTANT, HOUSE_PREVIEWS, RIGHTS_PLACEHOLDER } from "../../fixtures/screens";
import { moveStage, ok, reject, type EngineContext, type Outcome, type ProjectRecord } from "../store";
import { operationsOf } from "./slots";

export type KnownVersion = Readonly<{
  versionId: string; parentVersionId: string | null; kind: StudioVersionHistoryItemV1["kind"]; label: string; previewIndex: number | null; isFinal: boolean;
}>;

/** Every stored version of this project, oldest first. Pure. */
export function versionsOf(record: ProjectRecord): readonly KnownVersion[] {
  const list: KnownVersion[] = [];
  const promo = record.promo.operationId ? record.operations[record.promo.operationId] : undefined;
  if (promo?.publicState === "delivered" && promo.persistedVersionId) {
    const index = record.approved ? record.approved.directions.findIndex(direction => direction.directionId === record.promo.chosenDirectionId) : -1;
    list.push({ versionId: promo.persistedVersionId, parentVersionId: null, kind: "promo_preview", label: "Free preview (house art sample)", previewIndex: index < 0 ? 0 : index, isFinal: false });
  }
  const roots = new Map<string, number>();
  operationsOf(record).forEach((operation, index) => {
    if (operation.publicState !== "delivered" || !operation.persistedVersionId) return;
    roots.set(operation.persistedVersionId, index);
    list.push({ versionId: operation.persistedVersionId, parentVersionId: null, kind: "concept", label: `Concept ${index + 1} (house art sample)`, previewIndex: index, isFinal: false });
  });
  let finals = 0;
  for (const stored of record.finish.versions) {
    const root = roots.get(stored.versionId) ?? roots.get(stored.parentVersionId) ?? 0;
    roots.set(stored.versionId, root);
    if (stored.kind === "final") finals += 1;
    list.push({
      versionId: stored.versionId, parentVersionId: stored.parentVersionId, kind: stored.kind, previewIndex: root, isFinal: stored.kind === "final",
      label: stored.kind === "final" ? (finals === 1 ? "Final (house art sample)" : `Revised final ${finals - 1} (house art sample)`) : `Refinement ${stored.ordinal ?? 1} (house art sample)`,
    });
  }
  return list;
}

export const findVersion = (record: ProjectRecord, versionId: string): KnownVersion | null => versionsOf(record).find(item => item.versionId === versionId) ?? null;

/** The latest stored final, or null. */
export const latestFinalVersionId = (record: ProjectRecord): string | null => {
  const finals = record.finish.versions.filter(item => item.kind === "final");
  return finals.length ? (finals[finals.length - 1] as { versionId: string }).versionId : null;
};

/** The public timeline (ST-17 and the history carried by ST-12 to ST-16). Created-at is one fixed marker, not a clock: order is the order stored. */
export function historyItems(record: ProjectRecord): StudioVersionHistoryItemV1[] {
  const { savedVersionIds, usedVersionId } = record.finish;
  return versionsOf(record).map(version => ({
    versionId: version.versionId, parentVersionId: version.parentVersionId, kind: version.kind, label: version.label, createdAt: FIXTURE_INSTANT,
    saved: savedVersionIds.includes(version.versionId) || usedVersionId === version.versionId, rightsSummary: RIGHTS_PLACEHOLDER,
    previewUrl: version.previewIndex === null ? null : (HOUSE_PREVIEWS[version.previewIndex] ?? null),
  })) as StudioVersionHistoryItemV1[];
}

/** Choosing a stored final is the customer's "next action": the project is done with its paid work, and history stays readable. */
function afterChoice(record: ProjectRecord, version: KnownVersion): ProjectRecord {
  return version.isFinal && record.stage === "final_delivered" ? moveStage(record, "project_next_action") : record;
}

/** Use: make one stored version the customer's active version. A non-financial choice; the active version is never a refund, an export or a print approval. */
export function chooseVersion(_ctx: EngineContext, record: ProjectRecord, command: Readonly<{ versionId: string }>): Outcome {
  const version = findVersion(record, command.versionId);
  if (!version) return reject("NOT_FOUND", "Unknown version.");
  const { finish } = record;
  const saved = finish.savedVersionIds.includes(version.versionId) ? finish.savedVersionIds : [...finish.savedVersionIds, version.versionId];
  if (finish.usedVersionId === version.versionId && saved === finish.savedVersionIds) return ok(afterChoice(record, version));
  return ok(afterChoice({ ...record, finish: { ...finish, usedVersionId: version.versionId, savedVersionIds: saved } }, version));
}

/** Save without using: keep one stored version in the project. Idempotent. */
export function saveVersion(_ctx: EngineContext, record: ProjectRecord, command: Readonly<{ versionId: string }>): Outcome {
  const version = findVersion(record, command.versionId);
  if (!version) return reject("NOT_FOUND", "Unknown version.");
  const { finish } = record;
  if (finish.savedVersionIds.includes(version.versionId)) return ok(afterChoice(record, version));
  return ok(afterChoice({ ...record, finish: { ...finish, savedVersionIds: [...finish.savedVersionIds, version.versionId] } }, version));
}
