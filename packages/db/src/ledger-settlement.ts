import "server-only";
import { canMarkOperationDelivered, canMarkReceiptSettled } from "@vynvori/contracts";
import { IdempotencyKeySchema, TransitionEvidenceV1Schema, type TransitionEvidenceV1 } from "@vynvori/contracts/ledger-internal";
import { LedgerError, runDefinerCommand, type LedgerDb, type LedgerQueryable } from "./ledger-core";
import { getReservation, type ReservationRecord } from "./ledger-reservations";

/**
 * M7 S6 settle and reconciliation hold (ADR-0021 D2, D6, D11; S6 addendum), moved behind the definer-owned command functions of
 * migration 0008 by M7 S10 (ADR-0021 S10 addendum). Library only: nothing under apps/ imports it (static test). This module writes
 * NOTHING itself: each command is ONE call to ledger_command_settle / ledger_command_hold through runDefinerCommand, so the process
 * needs EXECUTE on those functions and no INSERT on ledger_commands or ledger_entries. The ledger entry (kinds settle and hold) is
 * written by the function; the reservation state and the wallet buckets are moved by the 0005/0006 database functions, never from
 * TypeScript. Never touches Medusa and never reads vendor cost: a vendor invoice, usage record or charge message is never evidence
 * for anything here (vendor_cost_evidence is isolated, see ledger-evidence.ts). No price, credit cost or hold duration lives here: a
 * settle consumes exactly the charge_units frozen on the reservation (S3/S5), and there is no timer, sweeper or retry. NOTHING here
 * (or anywhere) leaves reconciliation_hold in W1.
 *
 * Both commands are SYSTEM commands (actor + expectedUserId, D11): a mismatched user is the same NOT_FOUND as an absent one.
 * Evidence is caller-asserted typed data (D6: the authority for Plane B truth is M6b/M8a). The ledger parses it before any SQL, the
 * function re-checks its shape and binds its operationId to the reservation's own operation read from the database, and the entry
 * stores its kind and reference. See the S6 and S10 addenda's honest limits for what this cannot prove in W1.
 */
const S = "vynvori_ledger";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const COMPONENT = /^[a-z][a-z0-9_-]*$/;
/** Technical bound shared with the database CHECK in the binding trigger; not a business value (private, never exported). */
const MAX_EVIDENCE_REF = 512;

function assertUuid(value: unknown): string { if (typeof value !== "string" || !UUID.test(value)) throw new LedgerError("INVALID_INPUT"); return value; }
function assertComponent(value: unknown): string { if (typeof value !== "string" || !COMPONENT.test(value)) throw new LedgerError("INVALID_INPUT"); return value; }
function assertIdempotencyKey(value: unknown): string { if (!IdempotencyKeySchema.safeParse(value).success) throw new LedgerError("INVALID_INPUT"); return value as string; }

export interface SettleReservationInput {
  /** The user the internal caller expects to own the reservation (expectedUserId, D11). A mismatch is NOT_FOUND. */
  readonly userId: string;
  readonly component: string;
  readonly reservationId: string;
  /** D6: only Plane B `persisted_delivered` evidence (verified manifest hash, owner and rights) for THIS reservation's operation. */
  readonly evidence: unknown;
  readonly idempotencyKey: string;
}
export interface HoldReservationInput {
  readonly userId: string;
  readonly component: string;
  readonly reservationId: string;
  /** D6: only Plane B `outcome_unknown` or `persistence_failed_under_review` evidence for THIS reservation's operation. */
  readonly evidence: unknown;
  readonly idempotencyKey: string;
}

/**
 * Runs the owner-scoped read-back after a command committed, on any LedgerDb shape (same rule as ledger-reservations.ts): the
 * command is durable here, so a failure of this read is TRANSIENT, and a retry with the same idempotency key replays the result.
 */
async function readAfterCommit(db: LedgerDb, userId: string, reservationId: string): Promise<ReservationRecord> {
  try {
    if (typeof (db as Partial<LedgerQueryable>).query === "function") return await getReservation(db as unknown as LedgerQueryable, userId, reservationId);
    type Conn = { query: LedgerQueryable["query"]; release?: (destroy?: boolean) => void; on?: (e: "error", l: () => void) => unknown; off?: (e: "error", l: () => void) => unknown };
    const conn: Conn = typeof (db as { connect?: unknown }).connect === "function" ? await (db as { connect(): Promise<Conn> }).connect() : await (db as { acquire(): Promise<Conn> }).acquire();
    let broken = false; const onError = () => { broken = true; };
    conn.on?.("error", onError);
    try { return await getReservation({ query: (text, values) => conn.query(text, values) }, userId, reservationId); }
    catch (error) { if (!(error instanceof LedgerError)) broken = true; throw error; }
    finally { conn.off?.("error", onError); conn.release?.(broken); }
  } catch (error) {
    if (error instanceof LedgerError) throw error;
    throw new LedgerError("TRANSIENT"); // never surface the driver error
  }
}

/** Parses evidence before any SQL. Anything that is not exactly the expected transition's evidence is EVIDENCE_INVALID. */
function parseEvidence<T extends TransitionEvidenceV1["transition"]>(evidence: unknown, transition: T): Extract<TransitionEvidenceV1, { transition: T }> {
  const parsed = TransitionEvidenceV1Schema.safeParse(evidence);
  if (!parsed.success || parsed.data.transition !== transition || parsed.data.evidenceRef.length > MAX_EVIDENCE_REF) throw new LedgerError("EVIDENCE_INVALID");
  return parsed.data as Extract<TransitionEvidenceV1, { transition: T }>;
}

/**
 * System command `reservation_settle` (ADR-0021 D6). Settles ONLY on Plane B `persisted_delivered` evidence that passes the contract
 * guards (canMarkOperationDelivered: verified manifest hash and owner/rights; canMarkReceiptSettled: never from `outcome_unknown` or a
 * vendor-charge message) and whose operationId equals this reservation's own operation (read from the database). The reservation
 * must be `reserved` and dispatched. One entry consumes exactly the frozen charge_units and returns hold_units - charge_units to
 * `available`; the amount is never taken from the caller, so a settle can never exceed the hold. Replays are safe; a second settle,
 * or a settle of a released or held reservation, is INVALID_TRANSITION and moves nothing.
 */
export async function settleReservation(db: LedgerDb, input: SettleReservationInput): Promise<ReservationRecord> {
  const userId = assertUuid(input.userId), component = assertComponent(input.component), reservationId = assertUuid(input.reservationId);
  const idempotencyKey = assertIdempotencyKey(input.idempotencyKey);
  const evidence = parseEvidence(input.evidence, "settle");
  // Defence in depth: the schema already pins these literals; the guards are the canonical statement of invariants 5 and 6.
  if (!canMarkReceiptSettled(evidence.evidenceKind) || !canMarkOperationDelivered({ providerStatus: evidence.evidenceKind, hasVerifiedManifestHash: evidence.hasVerifiedManifestHash, ownerAndRightsVerified: evidence.ownerAndRightsVerified }))
    throw new LedgerError("EVIDENCE_INVALID");
  void component; // shape-checked: the actor is a named internal component; the database call is authorized by EXECUTE, not by a name
  // The function re-checks evidence kind and both verification flags, binds the operation to the reservation read from the database,
  // requires `reserved` (persisted INVALID_TRANSITION) and a dispatched reservation (not persisted, so the same key succeeds once
  // the marker commits), and writes the one settle entry with units read from the locked row.
  await runDefinerCommand(db, "ledger_command_settle", [userId, idempotencyKey, reservationId, evidence.operationId, evidence.evidenceKind, evidence.evidenceRef, evidence.hasVerifiedManifestHash, evidence.ownerAndRightsVerified]);
  return readAfterCommit(db, userId, reservationId);
}

/**
 * System command `reservation_hold` (ADR-0021 D6): an unknown provider outcome (`outcome_unknown`) or an artifact whose persistence is
 * unconfirmed (`persistence_failed_under_review`) moves the FULL hold of exactly this reservation from `reserved` to
 * `held_for_review` (state `reconciliation_hold`). No customer debit is inferred, nothing is retried, and nothing is released: a held
 * reservation stays held until a human resolves it in the remedy milestone (no W1 code path leaves the hold). Siblings are
 * untouched and settle or release independently. The reservation must be `reserved` and dispatched (a component that learns of an
 * unknown outcome records its dispatch marker first; recordWorkflowRef is idempotent). Replays are safe.
 */
export async function holdReservation(db: LedgerDb, input: HoldReservationInput): Promise<ReservationRecord> {
  const userId = assertUuid(input.userId), component = assertComponent(input.component), reservationId = assertUuid(input.reservationId);
  const idempotencyKey = assertIdempotencyKey(input.idempotencyKey);
  const evidence = parseEvidence(input.evidence, "hold");
  void component;
  await runDefinerCommand(db, "ledger_command_hold", [userId, idempotencyKey, reservationId, evidence.operationId, evidence.evidenceKind, evidence.evidenceRef, evidence.reason]);
  return readAfterCommit(db, userId, reservationId);
}
