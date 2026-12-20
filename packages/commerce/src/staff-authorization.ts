import "server-only";
import {
  StaffAuthorizationRequestV1Schema, type StaffDirectoryPort, type StaffPermissionV1,
} from "@vynvori/contracts/support-internal";

/**
 * The M5 staff adapter (ADR-0031 D11 and the S8 addendum). A thin layer over the ONE staff foundation (M8a SA2): it builds no staff table,
 * role map, step-up rule or audit store of its own. Each production action names the SA2 permissions it needs; every one of them is asked
 * of `StaffDirectoryPort.require` afresh on every request (the database reads the grant, its storefront scope, its window, its
 * revocation and the step-up marker, and writes one audit row per question). An absent port, a thrown port, an unavailable answer and a
 * malformed question all deny. Nothing is cached.
 *
 * Self-dealing: the resource owner (the order's customer) is passed to SA2, which denies a staff member acting on their own job. For a
 * hold that covers many jobs the owners of every covered job are checked here as well, since SA2 takes one owner per question.
 *
 * The role snapshot. SA2's answer carries the grant id, not the role, and production 0004 stores a role snapshot on QA decisions and
 * releases. The snapshot is therefore the CAPACITY in which the permission was exercised: `qa:approve` exists only in the qa_reviewer and
 * administrator ceilings, so a QA decision is recorded as `qa_reviewer`; `production:release` only in fulfilment_operator and administrator,
 * so a release is recorded as `fulfilment_operator`. An administrator acting is recorded in that capacity, and the exact grant is kept as
 * an evidence reference (`staff-grant:<id>`), so the audit trail stays exact. Returning the role from SA2 would need a contracts change
 * (an open question for Root, listed in the PR).
 */
export type ProductionStaffAction = "queue_read" | "job_read" | "proof_read" | "qa_decide" | "hold" | "release";

/**
 * Permissions per action. Every QA decision kind (approve, reject, request reapproval, hold) needs `qa:approve`, which carries the step-up
 * requirement (Root decision 2026-12-20 on omor's deferral: rejection needs step-up as approval does). Reading the proof image also needs
 * `asset:view_private`.
 */
export const PRODUCTION_ACTION_PERMISSIONS: Readonly<Record<ProductionStaffAction, readonly StaffPermissionV1[]>> = Object.freeze({
  queue_read: Object.freeze(["qa:review"] as const),
  job_read: Object.freeze(["qa:review"] as const),
  proof_read: Object.freeze(["qa:review", "asset:view_private"] as const),
  qa_decide: Object.freeze(["qa:approve"] as const),
  hold: Object.freeze(["production:hold"] as const),
  release: Object.freeze(["production:release"] as const),
});

/** The capacity recorded in production 0004 for the actions that store or check one (see the module note). */
export const PRODUCTION_ACTION_CAPACITY = Object.freeze({ qa_decide: "qa_reviewer", hold: "qa_reviewer", release: "fulfilment_operator" } as const);
export type ProductionCapacity = (typeof PRODUCTION_ACTION_CAPACITY)[keyof typeof PRODUCTION_ACTION_CAPACITY];

export type StaffGrantUse = Readonly<{ permission: StaffPermissionV1; storefrontId: string; staffGrantId: string; policyVersion: string; auditId: string }>;
export type ProductionStaffAuthorization =
  | Readonly<{ ok: true; profileId: string; action: ProductionStaffAction; stepUpAt: string | null; grants: readonly StaffGrantUse[] }>
  | Readonly<{ ok: false; code: "STAFF_DENIED" | "STAFF_UNAVAILABLE" }>;

export type ProductionStaffQuestion = Readonly<{
  profileId: string;
  action: ProductionStaffAction;
  /** Every storefront the action touches. Each is asked separately; an empty list denies. */
  storefrontIds: readonly string[];
  resource: Readonly<{ kind: string; id: string }>;
  /** The owners of every job the action touches. A staff member who owns any of them is denied. */
  ownerProfileIds: readonly string[];
  stepUpAt: string | null;
  correlationId: string | null;
}>;

const DENIED = Object.freeze({ ok: false as const, code: "STAFF_DENIED" as const });
const UNAVAILABLE = Object.freeze({ ok: false as const, code: "STAFF_UNAVAILABLE" as const });

/**
 * Asks SA2 every (permission, storefront) pair the action needs, stopping at the first denial so a denied caller leaves exactly one denial
 * audit row. Allowed only when every answer allowed.
 */
export async function authorizeProductionStaff(port: StaffDirectoryPort | undefined, question: ProductionStaffQuestion): Promise<ProductionStaffAuthorization> {
  if (!port) return DENIED;
  const permissions = PRODUCTION_ACTION_PERMISSIONS[question.action];
  if (!permissions || question.storefrontIds.length === 0 || question.storefrontIds.length > 64) return DENIED;
  if (question.ownerProfileIds.includes(question.profileId)) return DENIED;
  const singleOwner = question.ownerProfileIds.length === 1 ? question.ownerProfileIds[0]! : null;
  const grants: StaffGrantUse[] = [];
  for (const storefrontId of [...new Set(question.storefrontIds)].sort()) {
    for (const permission of permissions) {
      const request = StaffAuthorizationRequestV1Schema.safeParse({
        profileId: question.profileId, permission, storefrontId,
        resource: { kind: question.resource.kind, id: question.resource.id, ownerProfileId: singleOwner },
        stepUpAt: question.stepUpAt, correlationId: question.correlationId,
      });
      if (!request.success) return DENIED;
      let outcome;
      try { outcome = await port.require(request.data); } catch { return UNAVAILABLE; }
      if (!outcome || outcome.ok !== true) return outcome?.ok === false && outcome.code === "STAFF_UNAVAILABLE" ? UNAVAILABLE : DENIED;
      grants.push(Object.freeze({ permission, storefrontId, staffGrantId: outcome.staffGrantId, policyVersion: outcome.policyVersion, auditId: outcome.auditId }));
    }
  }
  return Object.freeze({ ok: true as const, profileId: question.profileId, action: question.action, stepUpAt: question.stepUpAt, grants: Object.freeze(grants) });
}
