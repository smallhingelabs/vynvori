import "server-only";
import { canMarkOperationDelivered, canMarkReceiptSettled } from "@vynvori/contracts";
import { TransitionEvidenceV1Schema, type ProviderOutcomeEvidencePort, type TransitionEvidenceV1 } from "@vynvori/contracts/ledger-internal";
import { LedgerError, runDefinerCommand, type LedgerDb, type LedgerQueryable } from "./ledger-core";
import { getPromoClaim } from "./ledger-promo";
import { getReservation, type ReservationRecord } from "./ledger-reservations";

/**
 * M8a SA6 attested hold resolution (ADR-0027 D5/D6; ADR-0021 SA6 addendum), behind the definer-owned command functions of migration
 * 0012. Library only: nothing under apps/ imports it (static test). This module writes NOTHING itself: each command is ONE call to
 * ledger_command_resolve_hold or ledger_command_record_promo_decision through runDefinerCommand, so the calling process needs EXECUTE
 * on those functions (granted by the founder-executed rollout to ONE support-definer caller role, never in a migration) and no INSERT
 * on ledger_commands, ledger_entries or ledger_hold_resolutions. The ledger entry (kinds hold_settle and hold_release) is written by the
 * function; the reservation state and the wallet buckets are moved by the 0005/0006/0012 database functions, never from TypeScript.
 *
 * What these commands accept: a reconciliation OUTCOME (exactly the two of ADR-0027 D6), the id of a human decision recorded by the
 * support journal, and the opaque staff reference that journal attested. What they never accept from the caller: an amount, a state
 * or a time. A settle consumes exactly the charge_units frozen on the reservation, the remainder returns to available; a release
 * returns the whole hold. There is no timer, sweeper, retry or default outcome anywhere: with no ProviderOutcomeEvidencePort the
 * command is denied (absent means deny), and a hold with no decision stays held forever.
 *
 * HONEST LIMIT (ADR-0021 SA6 addendum): the ledger cannot verify that the decision id is a real support decision or that the staff
 * grant was valid. It proves who is allowed to say so (EXECUTE on one function), what that can do (move exactly this one held
 * reservation, once), and that the provider evidence still holds at the moment of the call. The support journal owns the grant check.
 */
const S = "vynvori_ledger";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const COMPONENT = /^[a-z][a-z0-9_-]*$/;
const TOKEN_128 = /^[A-Za-z0-9._:-]{1,128}$/;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{16,128}$/;
/** Technical bound shared with the database CHECK; not a business value (private, never exported). */
const MAX_EVIDENCE_REF = 512;

/** The only two authoritative hold outcomes (ADR-0027 D6; doc 22). Anything else leaves the hold where it is. */
export type HoldResolutionOutcome = "reconciled_delivered" | "reconciled_uncharged_failure";
const OUTCOMES: readonly string[] = ["reconciled_delivered", "reconciled_uncharged_failure"];

function assertUuid(value: unknown): string { if (typeof value !== "string" || !UUID.test(value)) throw new LedgerError("INVALID_INPUT"); return value; }
function assertComponent(value: unknown): string { if (typeof value !== "string" || !COMPONENT.test(value)) throw new LedgerError("INVALID_INPUT"); return value; }
function assertToken(value: unknown): string { if (typeof value !== "string" || !TOKEN_128.test(value)) throw new LedgerError("INVALID_INPUT"); return value; }
function assertIdempotencyKey(value: unknown): string { if (typeof value !== "string" || !IDEMPOTENCY_KEY.test(value)) throw new LedgerError("INVALID_INPUT"); return value; }
function assertOutcome(value: unknown): HoldResolutionOutcome { if (typeof value !== "string" || !OUTCOMES.includes(value)) throw new LedgerError("INVALID_INPUT"); return value as HoldResolutionOutcome; }

export interface HoldResolutionRecord {
  readonly resolutionId: string; readonly userId: string; readonly subjectKind: "reservation" | "promo_claim";
  readonly reservationId: string | null; readonly claimId: string | null;
  readonly outcome: HoldResolutionOutcome; readonly decisionId: string; readonly attestedStaffRef: string;
  readonly operationId: string; readonly evidenceKind: "persisted_delivered" | "verified_zero_charge_failure"; readonly evidenceRef: string;
  readonly commandId: string; readonly recordedAt: string;
}
type ResolutionRow = { resolution_id: string; user_id: string; subject_kind: "reservation" | "promo_claim"; reservation_id: string | null; claim_id: string | null; outcome: string; decision_id: string;
  attested_staff_ref: string; operation_id: string; evidence_kind: string; evidence_ref: string; command_id: string; recorded_at: Date | string };
const RESOLUTION_COLUMNS = "resolution_id, user_id, subject_kind, reservation_id, claim_id, outcome, decision_id, attested_staff_ref, operation_id, evidence_kind, evidence_ref, command_id, recorded_at";
function toResolution(row: ResolutionRow): HoldResolutionRecord {
  if (!OUTCOMES.includes(row.outcome) || (row.evidence_kind !== "persisted_delivered" && row.evidence_kind !== "verified_zero_charge_failure")) throw new LedgerError("DATABASE_ERROR"); // corruption, never a caller mistake
  return { resolutionId: row.resolution_id, userId: row.user_id, subjectKind: row.subject_kind, reservationId: row.reservation_id, claimId: row.claim_id, outcome: row.outcome as HoldResolutionOutcome,
    decisionId: row.decision_id, attestedStaffRef: row.attested_staff_ref, operationId: row.operation_id, evidenceKind: row.evidence_kind, evidenceRef: row.evidence_ref, commandId: row.command_id,
    recordedAt: row.recorded_at instanceof Date ? row.recorded_at.toISOString() : String(row.recorded_at) };
}

/** Owner-scoped read of the resolution of ONE reservation or ONE promo claim. Absent and foreign are the same NOT_FOUND. */
export async function getHoldResolution(db: LedgerQueryable, userId: string, subject: { readonly reservationId: string } | { readonly claimId: string }): Promise<HoldResolutionRecord> {
  const uid = assertUuid(userId);
  const byReservation = "reservationId" in subject;
  const id = assertUuid(byReservation ? subject.reservationId : (subject as { claimId: string }).claimId);
  const row = (await db.query(`SELECT ${RESOLUTION_COLUMNS} FROM ${S}.ledger_hold_resolutions WHERE user_id = $1 AND ${byReservation ? "reservation_id" : "claim_id"} = $2`, [uid, id])).rows[0] as ResolutionRow | undefined;
  if (!row) throw new LedgerError("NOT_FOUND");
  return toResolution(row);
}

/** Runs a read on any LedgerDb shape (same rule as ledger-settlement.ts). A failure is TRANSIENT: the command is durable, a retry with the same key replays. */
async function readOnAny<T>(db: LedgerDb, read: (q: LedgerQueryable) => Promise<T>): Promise<T> {
  try {
    if (typeof (db as Partial<LedgerQueryable>).query === "function") return await read(db as unknown as LedgerQueryable);
    type Conn = { query: LedgerQueryable["query"]; release?: (destroy?: boolean) => void; on?: (e: "error", l: () => void) => unknown; off?: (e: "error", l: () => void) => unknown };
    const conn: Conn = typeof (db as { connect?: unknown }).connect === "function" ? await (db as { connect(): Promise<Conn> }).connect() : await (db as { acquire(): Promise<Conn> }).acquire();
    let broken = false; const onError = () => { broken = true; };
    conn.on?.("error", onError);
    try { return await read({ query: (text, values) => conn.query(text, values) }); }
    catch (error) { if (!(error instanceof LedgerError)) broken = true; throw error; }
    finally { conn.off?.("error", onError); conn.release?.(broken); }
  } catch (error) {
    if (error instanceof LedgerError) throw error;
    throw new LedgerError("TRANSIENT"); // never surface the driver error
  }
}

/**
 * Asks the port for provider evidence of THIS operation and re-validates it before any SQL. Absent port, no evidence, evidence of
 * another operation or of the wrong kind for the outcome, or evidence that fails the contract guards: all EVIDENCE_INVALID. A port
 * that throws is TRANSIENT (nothing was decided). Never retries the port or the provider.
 */
async function evidenceFromPort(port: ProviderOutcomeEvidencePort | undefined, operationId: string, outcome: HoldResolutionOutcome): Promise<Extract<TransitionEvidenceV1, { transition: "settle" | "release" }>> {
  if (!port || typeof port.evidenceFor !== "function") throw new LedgerError("EVIDENCE_INVALID"); // absent means deny (ADR-0027 D6)
  let raw: unknown;
  try { raw = await port.evidenceFor(operationId); } catch { throw new LedgerError("TRANSIENT"); }
  const parsed = TransitionEvidenceV1Schema.safeParse(raw);
  const expected = outcome === "reconciled_delivered" ? "settle" : "release";
  if (!parsed.success || parsed.data.transition !== expected || parsed.data.operationId !== operationId || parsed.data.evidenceRef.length > MAX_EVIDENCE_REF) throw new LedgerError("EVIDENCE_INVALID");
  const evidence = parsed.data as Extract<TransitionEvidenceV1, { transition: "settle" | "release" }>;
  if (evidence.transition === "settle"
      && (!canMarkReceiptSettled(evidence.evidenceKind) || !canMarkOperationDelivered({ providerStatus: evidence.evidenceKind, hasVerifiedManifestHash: evidence.hasVerifiedManifestHash, ownerAndRightsVerified: evidence.ownerAndRightsVerified })))
    throw new LedgerError("EVIDENCE_INVALID");
  return evidence;
}

/** The operation id and evidence reference of an existing resolution of this subject, or null. Used only so a replay needs no provider port. */
async function recordedEvidence(db: LedgerDb, userId: string, subject: { readonly reservationId: string } | { readonly claimId: string }): Promise<{ readonly operationId: string; readonly evidenceRef: string } | null> {
  try {
    const found = await readOnAny(db, q => getHoldResolution(q, userId, subject));
    return { operationId: found.operationId, evidenceRef: found.evidenceRef };
  } catch (error) {
    if (error instanceof LedgerError && error.code === "NOT_FOUND") return null;
    throw error;
  }
}

export interface ResolveHoldInput {
  /** The user the internal caller expects to own the subject (expectedUserId, D11). A mismatch is NOT_FOUND. */
  readonly userId: string;
  readonly component: string;
  readonly decisionId: string;
  /** Opaque reference to the staff grant the support journal verified. The ledger stores it and cannot check it. */
  readonly attestedStaffRef: string;
  readonly outcome: HoldResolutionOutcome;
  readonly idempotencyKey: string;
}
export interface ResolveReservationHoldInput extends ResolveHoldInput { readonly reservationId: string }
export interface RecordPromoDecisionInput extends ResolveHoldInput { readonly claimId: string }
export interface HoldResolutionDeps {
  /** Plane B truth for the operation. Absent means deny: no outcome is ever applied without it. */
  readonly providerEvidence: ProviderOutcomeEvidencePort | undefined;
}
export interface ReservationHoldResolution { readonly reservation: ReservationRecord; readonly resolution: HoldResolutionRecord }
export interface PromoDecisionResult { readonly resolution: HoldResolutionRecord; readonly replayed: boolean }

/**
 * System command `reservation_hold_resolve` (ADR-0027 D5/D6). Resolves exactly one `reconciliation_hold` reservation:
 *   - `reconciled_delivered`: provider evidence `persisted_delivered` (verified manifest hash, owner and rights) for THIS reservation's own
 *     operation. State becomes `settled`; the frozen charge_units are consumed and hold_units - charge_units returns to available, in
 *     ONE `hold_settle` entry.
 *   - `reconciled_uncharged_failure`: provider evidence `verified_zero_charge_failure`. State becomes `released`; the whole hold returns
 *     to available in ONE `hold_release` entry.
 * A reservation that is not in `reconciliation_hold` (including one already resolved) is the persisted INVALID_TRANSITION and moves
 * nothing; a decision id resolves one subject, once (DUPLICATE_CAUSE otherwise). Replays under the same key are safe.
 */
export async function resolveReservationHold(db: LedgerDb, input: ResolveReservationHoldInput, deps: HoldResolutionDeps): Promise<ReservationHoldResolution> {
  const userId = assertUuid(input.userId), reservationId = assertUuid(input.reservationId), decisionId = assertUuid(input.decisionId);
  void assertComponent(input.component); // shape-checked: the actor is a named internal component; the database call is authorized by EXECUTE, not by a name
  const staffRef = assertToken(input.attestedStaffRef), outcome = assertOutcome(input.outcome), idempotencyKey = assertIdempotencyKey(input.idempotencyKey);
  const reservation = await readOnAny(db, q => getReservation(q, userId, reservationId));
  // A resolved subject answers from its own record (so a retry under the original key replays even if the response was lost and the
  // provider port is gone); an unresolved one that is not held is refused here without persisting anything; a held one needs the port.
  // The function re-checks everything under the row lock and is the authority.
  const recorded = await recordedEvidence(db, userId, { reservationId });
  if (!recorded && reservation.state !== "reconciliation_hold") throw new LedgerError("INVALID_TRANSITION");
  const evidence = recorded ?? await evidenceFromPort(deps.providerEvidence, reservation.operationId, outcome);
  const delivered = outcome === "reconciled_delivered";
  await runDefinerCommand(db, "ledger_command_resolve_hold", [userId, idempotencyKey, reservationId, outcome, decisionId, staffRef, evidence.operationId, evidence.evidenceRef, delivered, delivered]);
  return readOnAny(db, async q => ({ reservation: await getReservation(q, userId, reservationId), resolution: await getHoldResolution(q, userId, { reservationId }) }));
}

/**
 * System command `promo_claim_decision` (ADR-0027 D5/D6). Records the attested reconciliation decision for a `claim_unknown` promo
 * claim and NOTHING else: it moves no claim state and writes no promo event. The outcome is applied by the existing system path
 * (markPromoOutcome with the matching reconciled_* evidence kind and this decision's id as evidenceRef); the database refuses a
 * reconciled_* promo event that does not cite a decision recorded for that claim with that outcome (trigger, migration 0012).
 * A claim has at most one decision. Replays under the same key are safe.
 */
export async function recordPromoReconciliationDecision(db: LedgerDb, input: RecordPromoDecisionInput, deps: HoldResolutionDeps): Promise<PromoDecisionResult> {
  const userId = assertUuid(input.userId), claimId = assertUuid(input.claimId), decisionId = assertUuid(input.decisionId);
  void assertComponent(input.component);
  const staffRef = assertToken(input.attestedStaffRef), outcome = assertOutcome(input.outcome), idempotencyKey = assertIdempotencyKey(input.idempotencyKey);
  const claim = await readOnAny(db, q => getPromoClaim(q, userId));
  if (claim.claimId !== claimId) throw new LedgerError("NOT_FOUND");
  const recorded = await recordedEvidence(db, userId, { claimId });
  if (!recorded && claim.state !== "claim_unknown") throw new LedgerError("INVALID_TRANSITION");
  const evidence = recorded ?? await evidenceFromPort(deps.providerEvidence, claim.operationId, outcome);
  const delivered = outcome === "reconciled_delivered";
  const result = await runDefinerCommand(db, "ledger_command_record_promo_decision", [userId, idempotencyKey, claimId, outcome, decisionId, staffRef, evidence.operationId, evidence.evidenceRef, delivered, delivered]);
  const resolution = await readOnAny(db, q => getHoldResolution(q, userId, { claimId }));
  return { resolution, replayed: result.replayed };
}
