// Customer-safe cases: Report a quality problem and ask for support (ADR-0026 D5 item 11; CF-18, CF-25 to CF-27, PE6-17, customer half of PE6-25).
//
// A case is a record that a person will look at, and nothing more. Opening one never refunds, credits, replaces, reopens or forfeits anything: it
// touches `cases` and no other field of the project, so no receipt, slot, hold or package state can move because of it. The wording is fixed by code
// and says so. The customer's own words are not stored or echoed, so there is nothing to leak or to inject into markup. Remedies are a staff action
// (M8a); the customer view carries only the case id, kind, state and a fixed public message.
import { deterministicId } from "../idempotency";
import { ok, reject, type CaseRecord, type EngineContext, type Outcome, type ProjectRecord } from "../store";
import { findVersion } from "./history";

type CaseKind = CaseRecord["kind"];

const GENERIC: Readonly<Record<CaseKind, string>> = Object.freeze({
  quality_issue: "Your note is recorded. This does not change your slots or your balance.",
  financial_reconciliation: "Your request is recorded. A person will check the amount held. Nothing changes automatically.",
  lost_capability: "Your request about an unavailable route is recorded. Your saved work and holds are kept.",
  partial_bundle: "Your request about an incomplete package is recorded. Nothing is retried automatically.",
});
const FOR_FINAL = "Your report is recorded and under review. It does not change your balance or reopen the package.";

/** Open a case. The same unresolved customer case for the same kind and version is returned instead of a second one, so a repeated press adds nothing. */
export function openCase(_ctx: EngineContext, record: ProjectRecord, command: Readonly<{ caseKind: CaseKind; versionId: string | null }>): Outcome {
  if (!record.brief) return reject("WRONG_STAGE", "There is nothing to report yet.");
  let isFinal = false;
  if (command.versionId !== null) {
    const version = findVersion(record, command.versionId);
    if (!version) return reject("NOT_FOUND", "Unknown version.");
    isFinal = version.isFinal;
  }
  const mine = record.cases.filter(item => item.origin === "customer");
  if (mine.some(item => item.kind === command.caseKind && item.versionId === command.versionId && item.state !== "resolved")) return ok(record);
  const caseId = deterministicId("case", record.projectId, "customer", command.caseKind, command.versionId ?? "project", String(mine.length));
  const underReview = isFinal && command.caseKind === "quality_issue";
  const created: CaseRecord = {
    caseId, kind: command.caseKind, state: underReview ? "under_review" : "open", operationId: null, origin: "customer", versionId: command.versionId,
    publicMessage: underReview ? FOR_FINAL : GENERIC[command.caseKind],
  };
  return ok({ ...record, cases: [...record.cases, created] });
}
