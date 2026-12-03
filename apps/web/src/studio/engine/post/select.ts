// select_version: the customer's preferred concept (ADR-0026 D5 item 8; D-04). A non-financial preference: it changes no receipt, slot, hold or
// package state, so it can never move money. It opens only when all three concepts are stored (or an approved remedy, which is M8a): until
// then delivered concepts can be viewed and compared, and choosing one is refused. Choosing is idempotent, and the guards of the pipeline give
// it the revision check; a version of another project, an unstored one or a promo preview is not a concept of this package.
import { moveStage, ok, reject, type EngineContext, type Outcome, type ProjectRecord } from "../store";
import { operationsOf, reconcile } from "./slots";

const OPEN_STAGES: readonly string[] = ["concepts_ready", "selected_concept", "refinements_open"];

export function selectVersion(_ctx: EngineContext, record: ProjectRecord, command: Readonly<{ versionId: string }>): Outcome {
  const bundle = record.bundle;
  if (!bundle) return reject("WRONG_STAGE", "Choosing opens once a package is confirmed and its concepts are stored.");
  if (!OPEN_STAGES.includes(record.stage)) return reject("WRONG_STAGE", "Choosing opens when all three concepts are stored. You can look at the stored ones now.");
  const target = operationsOf(record).find(operation => operation.publicState === "delivered" && operation.persistedVersionId === command.versionId);
  if (!target) return reject("NOT_FOUND", "Unknown version.");
  if (bundle.selectedVersionId === command.versionId) return ok(record);
  const chosen = { ...record, bundle: { ...bundle, selectedVersionId: command.versionId } };
  return ok(reconcile(chosen.stage === "concepts_ready" ? moveStage(chosen, "selected_concept") : chosen));
}
