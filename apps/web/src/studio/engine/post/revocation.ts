// A capability revoked AFTER purchase (ADR-0026 D5 item 12; CF-03, D-02, doc 22).
//
// Once a package exists, losing the concept route or the qualified final is not the customer's fault and is never a silent loss: the assets and
// entitlements stay, the operations and holds stay, no expiry runs (there is no clock-based expiry anywhere in the engine), no slot is forfeited
// and nothing is retried. The only thing that happens is that one case opens for a person to look at, once. The screens already show the
// route as unavailable from the capability snapshot; this file only adds the case.
import { deterministicId } from "../idempotency";
import { CAPABILITY_FIELDS, type Capability, type CapabilityField, type ProjectRecord } from "../store";
import type { Environment } from "../quote";

/** The routes a purchased package depends on. Rights and downstream-use changes are handled by the quote and the final's own refusal. */
const ROUTE_FIELDS: readonly CapabilityField[] = ["concept", "qualifiedStandardFinal"];

const lost = (before: Capability, after: Capability): boolean => before === "available" && after !== "available";

/** The case id is the one the concept slots and the final already use for a lost route, so a loss is never opened twice. */
export function applyRevocation(record: ProjectRecord, before: Environment, after: Environment): ProjectRecord {
  const bundle = record.bundle;
  if (!bundle) return record;
  const revoked = CAPABILITY_FIELDS.filter(field => ROUTE_FIELDS.includes(field) && lost(before.capabilities[field], after.capabilities[field]));
  if (revoked.length === 0) return record;
  const caseId = deterministicId("case", bundle.packageId, "lost_capability");
  if (record.cases.some(item => item.caseId === caseId)) return record;
  return {
    ...record,
    cases: [...record.cases, {
      caseId, kind: "lost_capability", state: "open", operationId: null,
      publicMessage: "A route your package uses is no longer available. Your saved work, entitlements and holds are kept, nothing expires or is forfeited while this is open, and nothing is retried.",
    }],
  };
}
