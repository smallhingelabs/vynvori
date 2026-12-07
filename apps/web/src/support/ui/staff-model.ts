/**
 * M8a SA11 (staff): the staff support screens' model. Pure and framework-free, like support-model.ts. It reads what the SA10b/SA10c staff routes answer
 * (`/api/v1/support/staff/**`) into screen states and fixed wording, and decides nothing: authority, the state graph, step-up and every refusal belong to
 * the database and the routes. A shape the routes do not produce is read as "unavailable", never repaired. A refusal reason is shown only as the fixed phrase of
 * a code the routes are allowed to send; the server's message text is never read. No money, evidence file, grant or staff-only reference is invented here.
 */
import { formatInstant, isCaseId } from "./support-model";
export { formatInstant, isCaseId };

export const CASE_KINDS = ["provider_unknown", "persistence_failure", "route_revoked", "bundle_partial", "quality_issue", "quarantine_review"] as const;
export const CASE_STATES = ["open", "triaged", "assigned", "under_review", "awaiting_customer", "reconciling", "remedy_pending", "resolved_upheld", "resolved_not_upheld", "resolved_no_action"] as const;
export type StaffKind = (typeof CASE_KINDS)[number];
export type StaffState = (typeof CASE_STATES)[number];
/** The states a staff member may move a case to by `transition`. `assigned` only through assign (the route answers USE_ASSIGN). */
export const TRANSITION_TARGETS: readonly StaffState[] = Object.freeze(CASE_STATES.filter(state => state !== "assigned"));

export const STAFF_KIND_LABEL: Readonly<Record<StaffKind, string>> = Object.freeze({
  provider_unknown: "Provider result unknown", persistence_failure: "Result could not be saved", route_revoked: "Capability revoked",
  bundle_partial: "Package partly complete", quality_issue: "Quality report", quarantine_review: "Upload held in quarantine",
});
export const STAFF_STATE_LABEL: Readonly<Record<StaffState, string>> = Object.freeze({
  open: "Open", triaged: "Triaged", assigned: "Assigned", under_review: "Under review", awaiting_customer: "Waiting for the customer", reconciling: "Reconciling",
  remedy_pending: "Remedy pending", resolved_upheld: "Resolved, upheld", resolved_not_upheld: "Resolved, not upheld", resolved_no_action: "Resolved, no action",
});
export const isResolved = (state: StaffState) => state.startsWith("resolved_");

export type InboxRow = Readonly<{ caseId: string; kind: StaffKind; state: StaffState; revision: number; assigneeProfileId: string | null; createdAt: string; updatedAt: string }>;
export type StaffCase = Readonly<InboxRow & {
  ownerProfileId: string; storefrontId: string; subjectRef: string; projectId: string | null; packageId: string | null; sourceKind: string; sourceRef: string | null; previousCaseId: string | null;
}>;
export type StaffEvent = Readonly<{ seq: number; eventKind: string; fromState: StaffState | null; toState: StaffState; actorKind: string; actorRef: string | null; reasonCode: string; at: string }>;
export type StaffEvidence = Readonly<{ evidenceId: string; eventSeq: number; kind: string; visibility: string; body: string | null; sha256: string | null; addedByKind: string; addedByRef: string | null; at: string }>;
export type StaffNotice = Readonly<{
  noticeId: string; eventSeq: number; templateKey: string; templateVersion: number; noticeClass: string | null; heldUnits: number | null; settledUnits: number | null; releasedUnits: number | null;
  enqueuedByKind: string; createdAt: string; deliveryState: string; attempts: readonly Readonly<{ attemptNo: number; state: string; reasonCode: string; at: string }>[];
}>;
export type RemedyDecision = Readonly<{
  remedyDecisionId: string; remedyKind: string; status: string; originalPackageId: string; originalFinalVersionId: string; noticePlanId: string; consentId: string | null; creditUnits: number | null;
  orderLineId: string | null; refundMinorUnits: number | null; refundCurrency: string | null; replacementSourceVersionId: string | null; replacementSourceSha256: string | null; policyVersion: string; termsVersion: string; authorizedAt: string;
}>;
export type RemedyView = Readonly<{ caseId: string; caseState: StaffState; caseRevision: number; termsInForce: boolean; decision: RemedyDecision | null; dryRuns: readonly Readonly<{ dryRunId: string; intendedEffect: string; recordedAt: string }>[] }>;
export type Proposal = Readonly<{ proposalId: string; subjectKind: string; subjectId: string; outcome: string; evidenceKind: string; evidenceRef: string; createdAt: string }>;
export type ReconciliationView = Readonly<{
  caseId: string; state: StaffState; revision: number; operationId: string; ownerProfileId: string; proposals: readonly Proposal[];
  decision: Readonly<Proposal & { decisionId: string }> | null; escalation: Readonly<{ escalationId: string; reasonCode: string; createdAt: string }> | null;
}>;
export type CommandResult = Readonly<{ caseId: string; state: StaffState; revision: number; replayed: boolean }>;
export type Page<T> = Readonly<{ items: readonly T[]; next: string | null }>;

/** Why a staff screen cannot show its data or take a command. `no_access` is the closed state of a caller without the grant (403) or a closed gate. */
export type StaffProblemKind = "closed" | "no_access" | "sign_in" | "not_found" | "not_configured" | "rate_limited" | "unavailable" | "invalid" | "conflict" | "refused" | "case_closed" | "too_long" | "send_unconfirmed";
export type StaffProblem = Readonly<{ kind: StaffProblemKind; retryable: boolean; reason?: string | undefined; currentRevision?: number | undefined }>;
export type StaffScreen<T> =
  | Readonly<{ status: "idle" }>
  | Readonly<{ status: "loading" }>
  | Readonly<{ status: "ready"; data: T }>
  | Readonly<{ status: "empty" }>
  | Readonly<{ status: "problem"; problem: StaffProblem }>;

export const STAFF_PROBLEM_TEXT: Readonly<Record<StaffProblemKind, Readonly<{ title: string; body: string }>>> = Object.freeze({
  closed: { title: "Support is not available", body: "Support is not open here yet. Nothing was lost." },
  no_access: { title: "This area is not open to your account", body: "You do not have access to this part of support. Nothing was changed." },
  sign_in: { title: "Sign in to continue", body: "This area needs a staff sign-in. Sign in, then come back to this page." },
  not_found: { title: "We could not find that case", body: "It may not exist, or it may belong to another brand." },
  not_configured: { title: "This is not set up yet", body: "This part of support is not ready. Nothing was changed." },
  rate_limited: { title: "Too many requests", body: "Wait a moment, then try again." },
  unavailable: { title: "Support is temporarily unavailable", body: "We could not load this just now. Nothing was changed. Try again in a moment." },
  invalid: { title: "That could not be sent", body: "Check what you entered and try again." },
  conflict: { title: "The case changed", body: "Someone else changed this case. It has been reloaded; check it, then try again." },
  refused: { title: "That is not allowed in the current state", body: "The case was not changed." },
  case_closed: { title: "This case is closed", body: "A closed case cannot take this command." },
  too_long: { title: "That is too long", body: "Shorten it and send it again." },
  send_unconfirmed: { title: "We could not confirm that was recorded", body: "It may have been recorded. Send it again: the same command will not be applied twice." },
});

/** The fixed phrase for each refusal code the routes may send. A code not listed here is shown as the generic text only; the code itself is never echoed. */
export const REFUSAL_TEXT: Readonly<Record<string, string>> = Object.freeze({
  ILLEGAL_TRANSITION: "The case cannot move to that state from where it is.", INVALID_TRANSITION: "The case cannot move to that state from where it is.", USE_ASSIGN: "Use Assign to set the assignee.",
  USE_RECONCILIATION: "A reconciling case is resolved through reconciliation.", INVALID_ASSIGNEE: "That person cannot be assigned to this case.", ALREADY_ASSIGNED: "That person is already assigned.",
  ALREADY_ESCALATED: "This case is already escalated.", NOT_RECONCILIATION_CASE: "This case is not a reconciliation case.", NOT_RECONCILING: "This case is not being reconciled.",
  NOT_REMEDY_PENDING: "This case is not waiting for a remedy.", NOT_REMEDIABLE_CASE: "This kind of case cannot take a remedy.", NOT_QUARANTINE_CASE: "This case is not a quarantine case.",
  NOT_QUARANTINED: "That upload is not in quarantine.", ALREADY_DECIDED: "A decision has already been recorded.", DUPLICATE_CAUSE: "That has already been recorded.",
  TERMS_NOT_APPROVED: "The terms for this are not approved yet.", EVIDENCE_REQUIRED: "The evidence this needs is not available.", CONSENT_REQUIRED: "The customer's consent is needed first.",
});
const textOf = (reason: string | undefined) => (reason !== undefined && Object.hasOwn(REFUSAL_TEXT, reason) ? REFUSAL_TEXT[reason] : undefined);
/** The words under a problem's title: a known refusal reason's phrase when there is one, else the fixed body. */
export const problemBody = (problem: StaffProblem) => (problem.kind === "refused" ? textOf(problem.reason) ?? STAFF_PROBLEM_TEXT.refused.body : STAFF_PROBLEM_TEXT[problem.kind].body);

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const str = (value: unknown, max = 4000): value is string => typeof value === "string" && value.length > 0 && value.length <= max;
const nstr = (value: unknown, max = 4000): value is string | null => value === null || str(value, max);
const uuid = (value: unknown): value is string => typeof value === "string" && UUID.test(value);
const nuuid = (value: unknown): value is string | null => value === null || uuid(value);
const int = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const nint = (value: unknown): value is number | null => value === null || int(value);
const kindOf = (value: unknown): value is StaffKind => typeof value === "string" && (CASE_KINDS as readonly string[]).includes(value);
const stateOf = (value: unknown): value is StaffState => typeof value === "string" && (CASE_STATES as readonly string[]).includes(value);
const list = <T,>(value: unknown, read: (item: unknown) => T | null): readonly T[] | null => {
  if (!Array.isArray(value)) return null;
  const out: T[] = [];
  for (const item of value) { const read1 = read(item); if (read1 === null) return null; out.push(read1); }
  return Object.freeze(out);
};

export function readInboxRow(value: unknown): InboxRow | null {
  if (!isRecord(value)) return null;
  const { caseId, kind, state, revision, assigneeProfileId, createdAt, updatedAt } = value;
  if (!uuid(caseId) || !kindOf(kind) || !stateOf(state) || !int(revision) || !nuuid(assigneeProfileId) || !str(createdAt, 64) || !str(updatedAt, 64)) return null;
  return Object.freeze({ caseId, kind, state, revision, assigneeProfileId, createdAt, updatedAt });
}
export function readStaffCase(value: unknown): StaffCase | null {
  const row = readInboxRow(value);
  if (!row || !isRecord(value)) return null;
  const { ownerProfileId, storefrontId, subjectRef, projectId, packageId, sourceKind, sourceRef, previousCaseId } = value;
  if (!uuid(ownerProfileId) || !str(storefrontId, 64) || !str(subjectRef, 256) || !nstr(projectId, 128) || !nstr(packageId, 128) || !str(sourceKind, 64) || !nstr(sourceRef, 256) || !nuuid(previousCaseId)) return null;
  return Object.freeze({ ...row, ownerProfileId, storefrontId, subjectRef, projectId, packageId, sourceKind, sourceRef, previousCaseId });
}
function readEvent(value: unknown): StaffEvent | null {
  if (!isRecord(value)) return null;
  const { seq, eventKind, fromState, toState, actorKind, actorRef, reasonCode, at } = value;
  if (!int(seq) || !str(eventKind, 64) || !(fromState === null || stateOf(fromState)) || !stateOf(toState) || !str(actorKind, 32) || !nstr(actorRef, 256) || !str(reasonCode, 64) || !str(at, 64)) return null;
  return Object.freeze({ seq, eventKind, fromState: fromState as StaffState | null, toState, actorKind, actorRef, reasonCode, at });
}
function readEvidence(value: unknown): StaffEvidence | null {
  if (!isRecord(value)) return null;
  const { evidenceId, eventSeq, kind, visibility, body, sha256, addedByKind, addedByRef, at } = value;
  if (!uuid(evidenceId) || !int(eventSeq) || !str(kind, 64) || !str(visibility, 32) || !nstr(body, 20000) || !nstr(sha256, 64) || !str(addedByKind, 32) || !nstr(addedByRef, 256) || !str(at, 64)) return null;
  return Object.freeze({ evidenceId, eventSeq, kind, visibility, body, sha256, addedByKind, addedByRef, at });
}
export type CaseDetail = Readonly<{ case: StaffCase; events: readonly StaffEvent[]; evidence: readonly StaffEvidence[] | null }>;
export function readCaseDetail(body: unknown): CaseDetail | null {
  if (!isRecord(body)) return null;
  const staffCase = readStaffCase(body.case), events = list(body.events, readEvent), evidence = body.evidence === null ? null : list(body.evidence, readEvidence);
  return staffCase && events && (body.evidence === null || evidence !== null) ? Object.freeze({ case: staffCase, events, evidence }) : null;
}
function readNotice(value: unknown): StaffNotice | null {
  if (!isRecord(value)) return null;
  const v = value;
  const attempts = list(v.attempts, item => (isRecord(item) && int(item.attemptNo) && str(item.state, 32) && str(item.reasonCode, 64) && str(item.at, 64) ? Object.freeze({ attemptNo: item.attemptNo, state: item.state, reasonCode: item.reasonCode, at: item.at }) : null));
  if (!uuid(v.noticeId) || !int(v.eventSeq) || !str(v.templateKey, 128) || !int(v.templateVersion) || !nstr(v.noticeClass, 64) || !nint(v.heldUnits) || !nint(v.settledUnits) || !nint(v.releasedUnits)
    || !str(v.enqueuedByKind, 32) || !str(v.createdAt, 64) || !str(v.deliveryState, 32) || !attempts) return null;
  return Object.freeze({ noticeId: v.noticeId, eventSeq: v.eventSeq, templateKey: v.templateKey, templateVersion: v.templateVersion, noticeClass: v.noticeClass, heldUnits: v.heldUnits, settledUnits: v.settledUnits,
    releasedUnits: v.releasedUnits, enqueuedByKind: v.enqueuedByKind, createdAt: v.createdAt, deliveryState: v.deliveryState, attempts });
}
export const readNotices = (body: unknown) => (isRecord(body) ? list(body.notices, readNotice) : null);
function readDecision(value: unknown): RemedyDecision | null {
  if (!isRecord(value)) return null;
  const v = value;
  if (!uuid(v.remedyDecisionId) || !str(v.remedyKind, 64) || !str(v.status, 64) || !str(v.originalPackageId, 128) || !str(v.originalFinalVersionId, 128) || !str(v.noticePlanId, 128) || !nstr(v.consentId, 128)
    || !nint(v.creditUnits) || !nstr(v.orderLineId, 128) || !nint(v.refundMinorUnits) || !nstr(v.refundCurrency, 8) || !nstr(v.replacementSourceVersionId, 128) || !nstr(v.replacementSourceSha256, 64)
    || !str(v.policyVersion, 64) || !str(v.termsVersion, 64) || !str(v.authorizedAt, 64)) return null;
  return Object.freeze({ remedyDecisionId: v.remedyDecisionId, remedyKind: v.remedyKind, status: v.status, originalPackageId: v.originalPackageId, originalFinalVersionId: v.originalFinalVersionId, noticePlanId: v.noticePlanId,
    consentId: v.consentId, creditUnits: v.creditUnits, orderLineId: v.orderLineId, refundMinorUnits: v.refundMinorUnits, refundCurrency: v.refundCurrency, replacementSourceVersionId: v.replacementSourceVersionId,
    replacementSourceSha256: v.replacementSourceSha256, policyVersion: v.policyVersion, termsVersion: v.termsVersion, authorizedAt: v.authorizedAt });
}
export function readRemedy(body: unknown): RemedyView | null {
  if (!isRecord(body) || !isRecord(body.remedy)) return null;
  const r = body.remedy;
  const decision = r.decision === null ? null : readDecision(r.decision);
  const dryRuns = list(r.dryRuns, item => (isRecord(item) && uuid(item.dryRunId) && str(item.intendedEffect, 2000) && str(item.recordedAt, 64) ? Object.freeze({ dryRunId: item.dryRunId, intendedEffect: item.intendedEffect, recordedAt: item.recordedAt }) : null));
  if (!uuid(r.caseId) || !stateOf(r.caseState) || !int(r.caseRevision) || typeof r.termsInForce !== "boolean" || (r.decision !== null && decision === null) || !dryRuns) return null;
  return Object.freeze({ caseId: r.caseId, caseState: r.caseState, caseRevision: r.caseRevision, termsInForce: r.termsInForce, decision, dryRuns });
}
const readProposal = (item: unknown): Proposal | null =>
  isRecord(item) && uuid(item.proposalId) && str(item.subjectKind, 32) && str(item.subjectId, 128) && str(item.outcome, 64) && str(item.evidenceKind, 64) && str(item.evidenceRef, 256) && str(item.createdAt, 64)
    ? Object.freeze({ proposalId: item.proposalId, subjectKind: item.subjectKind, subjectId: item.subjectId, outcome: item.outcome, evidenceKind: item.evidenceKind, evidenceRef: item.evidenceRef, createdAt: item.createdAt }) : null;
export function readReconciliation(body: unknown): ReconciliationView | null {
  if (!isRecord(body) || !isRecord(body.reconciliation)) return null;
  const v = body.reconciliation;
  const proposals = list(v.proposals, readProposal);
  let decision: ReconciliationView["decision"] = null;
  if (v.decision !== null) {
    const d = v.decision;
    const asProposal = isRecord(d) ? readProposal({ ...d, proposalId: d.proposalId }) : null;
    if (!asProposal || !isRecord(d) || !uuid(d.decisionId)) return null;
    decision = Object.freeze({ ...asProposal, decisionId: d.decisionId });
  }
  let escalation: ReconciliationView["escalation"] = null;
  if (v.escalation !== null) {
    const e = v.escalation;
    if (!isRecord(e) || !uuid(e.escalationId) || !str(e.reasonCode, 64) || !str(e.createdAt, 64)) return null;
    escalation = Object.freeze({ escalationId: e.escalationId, reasonCode: e.reasonCode, createdAt: e.createdAt });
  }
  if (!uuid(v.caseId) || !stateOf(v.state) || !int(v.revision) || !str(v.operationId, 128) || !uuid(v.ownerProfileId) || !proposals) return null;
  return Object.freeze({ caseId: v.caseId, state: v.state, revision: v.revision, operationId: v.operationId, ownerProfileId: v.ownerProfileId, proposals, decision, escalation });
}
/** `{ case: { caseId, state, revision, replayed } }`, the answer of assign, transition and note; `{ escalation }` carries no state and reads as its own shape. */
export function readCommand(body: unknown): CommandResult | null {
  if (!isRecord(body) || !isRecord(body.case)) return null;
  const c = body.case;
  return uuid(c.caseId) && stateOf(c.state) && int(c.revision) && typeof c.replayed === "boolean" ? Object.freeze({ caseId: c.caseId, state: c.state, revision: c.revision, replayed: c.replayed }) : null;
}
export function readEscalation(body: unknown): boolean {
  return isRecord(body) && isRecord(body.escalation) && uuid(body.escalation.escalationId) && uuid(body.escalation.caseId) && typeof body.escalation.replayed === "boolean";
}

const cursor = (value: unknown): string | null | undefined => (value === null ? null : typeof value === "string" && /^[A-Za-z0-9_-]{1,200}$/.test(value) ? value : undefined);
export function readInbox(body: unknown): Page<InboxRow> | null {
  if (!isRecord(body)) return null;
  const items = list(body.cases, readInboxRow), next = cursor(body.next);
  return items && next !== undefined ? Object.freeze({ items, next }) : null;
}

type Answer = Readonly<{ status: number; body: unknown }> | null;
/** The route's error code decides, the status is the fallback; `reason` and `currentRevision` are read only as a known code and a whole number. */
export function staffProblemFor(status: number, body: unknown): StaffProblem {
  const error = isRecord(body) && isRecord(body.error) ? body.error : null;
  const code = error && typeof error.code === "string" ? error.code : "";
  const reason = error && typeof error.reason === "string" && /^[A-Z_]{1,64}$/.test(error.reason) ? error.reason : undefined;
  const currentRevision = error && int(error.currentRevision) ? error.currentRevision : undefined;
  switch (code) {
    case "SUPPORT_DISABLED": return { kind: "closed", retryable: false };
    case "SUPPORT_NOT_CONFIGURED": return { kind: "not_configured", retryable: false };
    case "SUPPORT_AUTH_REQUIRED": return { kind: "sign_in", retryable: false };
    case "SUPPORT_FORBIDDEN": return { kind: "no_access", retryable: false };
    case "SUPPORT_NOT_FOUND": return { kind: "not_found", retryable: false };
    case "SUPPORT_RATE_LIMITED": return { kind: "rate_limited", retryable: true };
    case "SUPPORT_CASE_CLOSED": return { kind: "case_closed", retryable: false };
    case "SUPPORT_LIMIT_EXCEEDED": return { kind: "too_long", retryable: false };
    case "SUPPORT_CONFLICT": return { kind: "conflict", retryable: false, currentRevision };
    case "SUPPORT_REFUSED": return { kind: "refused", retryable: false, reason };
    case "SUPPORT_INVALID_REQUEST": case "SUPPORT_PAYLOAD_TOO_LARGE": case "SUPPORT_IDEMPOTENCY_CONFLICT": return { kind: "invalid", retryable: false };
    default: break;
  }
  if (status === 401) return { kind: "sign_in", retryable: false };
  if (status === 403) return { kind: "no_access", retryable: false };
  if (status === 404) return { kind: "not_found", retryable: false };
  if (status === 429) return { kind: "rate_limited", retryable: true };
  return { kind: "unavailable", retryable: true };
}
const unavailable = (): StaffScreen<never> => ({ status: "problem", problem: { kind: "unavailable", retryable: true } });
/** The screen state of a read: a non-200 is a problem, an unreadable 200 is "unavailable", and `isEmpty` makes a readable but empty answer "empty". */
export function readState<T>(answer: Answer, read: (body: unknown) => T | null, isEmpty: (data: T) => boolean = () => false): StaffScreen<T> {
  if (answer === null) return unavailable();
  if (answer.status !== 200) return { status: "problem", problem: staffProblemFor(answer.status, answer.body) };
  const data = read(answer.body);
  if (data === null) return unavailable();
  return isEmpty(data) ? { status: "empty" } : { status: "ready", data };
}
/** The result of a command: the new case state, or the problem. A lost answer or a server fault is "unconfirmed", never "nothing changed". */
export type CommandOutcome = Readonly<{ ok: true; result: CommandResult | null }> | Readonly<{ ok: false; problem: StaffProblem }>;
export function commandOutcome(answer: Answer, read: (body: unknown) => boolean | CommandResult | null = readCommand): CommandOutcome {
  if (answer === null) return { ok: false, problem: { kind: "send_unconfirmed", retryable: true } };
  if (answer.status >= 200 && answer.status < 300) {
    const parsed = read(answer.body);
    return parsed === null || parsed === false ? { ok: false, problem: { kind: "send_unconfirmed", retryable: true } } : { ok: true, result: typeof parsed === "object" ? parsed : null };
  }
  const problem = staffProblemFor(answer.status, answer.body);
  return { ok: false, problem: problem.kind === "unavailable" ? { kind: "send_unconfirmed", retryable: true } : problem };
}

export const staffCaseHref = (caseId: string) => `/staff/support/${caseId}`;
export const STAFF_INBOX_HREF = "/staff/support";
/** A reason code the routes accept: lower-case words and underscores. */
export const REASON_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;
export const reasonReady = (value: string) => REASON_PATTERN.test(value.trim());
export const profileIdReady = (value: string) => UUID.test(value.trim().toLowerCase());
export const noteReady = (value: string) => value.trim().length > 0;
