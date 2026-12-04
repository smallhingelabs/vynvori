import "server-only";
import { PLANE_C_PROMO_GRAPH, type PlaneCPromoState } from "@vynvori/contracts";
import { LedgerError, ensureWallet, runDefinerCommand, type LedgerDb, type LedgerQueryable } from "./ledger-core";

/**
 * M7 S4 promo-claim uniqueness (ADR-0021 D8, S4 addendum), moved behind the definer-owned promo commands of migration 0011 by M7 S13
 * (ADR-0021 S13 addendum). Library only: nothing under apps/ imports it (static test). This module writes NOTHING itself: each command
 * is ONE call to ledger_command_promo_claim / ledger_command_promo_outcome through runDefinerCommand, so the process needs EXECUTE on
 * the one function it calls (the customer path claims, the system path records outcomes) and no INSERT on any promo table or on
 * ledger_commands for these kinds. A promo claim is an ENTITLEMENT, never a wallet debit: nothing here reads or writes a wallet
 * balance, a ledger entry, a quote or a reservation, and none registers a grant source (D12). It never touches Medusa. No price,
 * credit amount or duration lives here.
 *
 * One claim row per verified identity (issuer + subject), ever. The claim state changes only by inserting an event row; the database
 * enforces the PLANE_C_PROMO_GRAPH edges and the evidence matrix, and the command functions re-derive state, operation binding and
 * evidence rules themselves under the claimant's wallet lock (D10). Commands are idempotent and persist terminal business rejections.
 */
const S = "vynvori_ledger";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TOKEN_128 = /^[A-Za-z0-9._:-]{1,128}$/;
const TOKEN_255 = /^[A-Za-z0-9._:-]{1,255}$/;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{16,128}$/; // the contract's key shape, checked here so a bad key never reaches the database

function assertUuid(value: unknown): string { if (typeof value !== "string" || !UUID.test(value)) throw new LedgerError("INVALID_INPUT"); return value; }
function assertToken(value: unknown, pattern: RegExp): string { if (typeof value !== "string" || !pattern.test(value)) throw new LedgerError("INVALID_INPUT"); return value; }

export type PromoClaimState = PlaneCPromoState;
export type PromoOutcome = "consumed" | "verified_uncharged_failure" | "claim_unknown";
/** The evidence kinds the database accepts (the CHECK matrix in 0004). First-hand kinds apply to claim_reserved; reconciled_* only to claim_unknown. */
export type PromoEvidenceKind =
  | "persisted_delivered" | "verified_zero_charge_failure" | "outcome_unknown" | "persistence_failed_under_review"
  | "reconciled_delivered" | "reconciled_uncharged_failure";

export interface PromoClaimRecord {
  readonly claimId: string;
  readonly userId: string;
  readonly operationId: string;
  readonly state: PromoClaimState;
  /** Number of recorded events: 0 = eligible, 1 = claim_reserved, and so on. */
  readonly eventSeq: number;
}
export interface PromoClaimResult { readonly claim: PromoClaimRecord; readonly replayed: boolean }

export interface ClaimPromoInput {
  /** The verified profile (issuer + subject owner). A guest has no profile and therefore cannot claim. */
  readonly userId: string;
  /** The server-allocated studio operation that the free preview will run under. Unique across all claims. */
  readonly operationId: string;
  readonly idempotencyKey: string;
}

/**
 * Caller-asserted typed evidence, recorded and re-validated here like D6 (it is NOT proof: the authority for provider truth is
 * M6b/M8a). A vendor-charge message is never evidence. claim_unknown can be resolved only with the two reconciled_* kinds.
 */
export interface MarkPromoOutcomeInput {
  readonly userId: string;
  readonly claimId: string;
  readonly idempotencyKey: string;
  readonly outcome: PromoOutcome;
  readonly evidence: {
    readonly operationId: string;
    readonly evidenceRef: string;
    readonly evidenceKind: PromoEvidenceKind;
    /** Both must be true for a delivery (consumed). Ignored for the other outcomes. */
    readonly hasVerifiedManifestHash?: boolean;
    readonly ownerAndRightsVerified?: boolean;
  };
}

const EVIDENCE_KINDS: readonly PromoEvidenceKind[] = ["persisted_delivered", "verified_zero_charge_failure", "outcome_unknown", "persistence_failed_under_review", "reconciled_delivered", "reconciled_uncharged_failure"];
const OUTCOMES: readonly PromoOutcome[] = ["consumed", "verified_uncharged_failure", "claim_unknown"];
const CLAIM_STATES: readonly string[] = [...PLANE_C_PROMO_GRAPH.keys()];

type ClaimRow = { claim_id: string; user_id: string; operation_id: string; state: string; event_seq: number };
const CLAIM_COLUMNS = "claim_id, user_id, operation_id, state, event_seq";
function toClaim(row: ClaimRow): PromoClaimRecord {
  if (!CLAIM_STATES.includes(row.state)) throw new LedgerError("DATABASE_ERROR"); // a stored state outside the graph is corruption, never a caller mistake
  return { claimId: row.claim_id, userId: row.user_id, operationId: row.operation_id, state: row.state as PromoClaimState, eventSeq: row.event_seq };
}
const asQueryable = (db: LedgerDb) => db as unknown as LedgerQueryable;

/** Owner-scoped read of the identity's single promo claim. Absent (including a guest) and foreign are the same NOT_FOUND. */
export async function getPromoClaim(db: LedgerQueryable, userId: string): Promise<PromoClaimRecord> {
  const uid = assertUuid(userId);
  const row = (await db.query(`SELECT ${CLAIM_COLUMNS} FROM ${S}.promo_claims WHERE user_id = $1`, [uid])).rows[0] as ClaimRow | undefined;
  if (!row) throw new LedgerError("NOT_FOUND");
  return toClaim(row);
}

/** Replay-safe reconstruction: the committed event of this command names the claim. Returns the claim's CURRENT state. */
async function claimOfCommand(db: LedgerQueryable, commandId: string, userId: string): Promise<PromoClaimRecord> {
  const row = (await db.query(
    `SELECT c.claim_id, c.user_id, c.operation_id, c.state, c.event_seq FROM ${S}.promo_claim_events e
       JOIN ${S}.promo_claims c ON c.claim_id = e.claim_id AND c.user_id = e.user_id WHERE e.command_id = $1 AND e.user_id = $2`, [commandId, userId])).rows[0] as ClaimRow | undefined;
  if (!row) throw new LedgerError("DATABASE_ERROR"); // a committed command with no event is impossible by the same-transaction insert: fail closed
  return toClaim(row);
}

/**
 * Claims the identity's one promo preview. The server allocates operationId; a customer never chooses it. Runs as the CUSTOMER path
 * (the runtime role holds EXECUTE on ledger_command_promo_claim and nothing else for promo writes).
 *   - First claim for an identity: the command inserts the claim and its eligible -> claim_reserved event in one transaction.
 *   - Same key + same operationId again: replays (same claim, replayed = true). A different payload under the key is IDEMPOTENCY_CONFLICT.
 *   - Any other key once the identity has a claim, in ANY state (including claim_unknown and verified_uncharged_failure): the persisted
 *     business rejection PROMO_ALREADY_USED. A promo is never re-offered (founder ruling Q2).
 *   - A guest (no profile) or an unknown user: NOT_FOUND. No wallet balance is read or changed. If the profile has no wallet row yet, the
 *     empty all-zero wallet is created first because the command locks it (D10); that is not a balance change (D3).
 *   - An operation id already bound to another claim: DUPLICATE_CAUSE, nothing recorded.
 * The caller chooses userId: whoever can execute this command can spend that user's one promo claim (ADR-0021 S13 limit 2); the
 * authenticated session is bound to the call by M6b/M8a.
 */
export async function claimPromo(db: LedgerDb, input: ClaimPromoInput): Promise<PromoClaimResult> {
  const userId = assertUuid(input.userId), operationId = assertToken(input.operationId, TOKEN_128), idempotencyKey = assertToken(input.idempotencyKey, IDEMPOTENCY_KEY);
  try {
    await ensureWallet(asQueryable(db), userId);
  } catch (error) {
    // Never surface a raw driver error (host, role or statement text): code-only, like the command runners.
    if (error instanceof LedgerError) throw error;
    throw new LedgerError("DATABASE_ERROR", (error as { code?: string } | null)?.code);
  }
  const result = await runDefinerCommand(db, "ledger_command_promo_claim", [userId, idempotencyKey, operationId]);
  return { claim: await claimOfCommand(asQueryable(db), result.commandId, userId), replayed: result.replayed };
}

/**
 * Records the outcome of the promo preview operation: consumed, verified_uncharged_failure or claim_unknown. Runs as the SYSTEM path
 * (the system role holds EXECUTE on ledger_command_promo_outcome). Evidence-gated like D6; the command function enforces the rules and
 * the database enforces the same matrix:
 *   - Illegal edge for the claim's current state (including any move out of a terminal state): persisted INVALID_TRANSITION.
 *   - Wrong evidence kind for that edge, an operation id that is not the claim's, or a delivery without a verified manifest hash and
 *     verified owner/rights: persisted EVIDENCE_INVALID. claim_unknown resolves only through the reconciled_* kinds, whose evidenceRef must
 *     be the id of the attested decision recorded by ledger-hold-resolution.ts (SA6, migration 0012; the database refuses any other reference).
 *   - Absent or foreign claim: NOT_FOUND (same answer for both). A malformed shape is INVALID_INPUT before any SQL.
 * Nothing here retries a provider call, releases anything automatically or touches a wallet.
 */
export async function markPromoOutcome(db: LedgerDb, input: MarkPromoOutcomeInput): Promise<PromoClaimResult> {
  const userId = assertUuid(input.userId), claimId = assertUuid(input.claimId), idempotencyKey = assertToken(input.idempotencyKey, IDEMPOTENCY_KEY);
  if (!(OUTCOMES as readonly string[]).includes(input.outcome) || typeof input.evidence !== "object" || input.evidence === null) throw new LedgerError("INVALID_INPUT");
  const evidence = {
    operationId: assertToken(input.evidence.operationId, TOKEN_128),
    evidenceRef: assertToken(input.evidence.evidenceRef, TOKEN_255),
    evidenceKind: input.evidence.evidenceKind,
    hasVerifiedManifestHash: input.evidence.hasVerifiedManifestHash === true,
    ownerAndRightsVerified: input.evidence.ownerAndRightsVerified === true,
  };
  if (!(EVIDENCE_KINDS as readonly string[]).includes(evidence.evidenceKind)) throw new LedgerError("INVALID_INPUT");
  // SA6 (migration 0012): a reconciled_* kind resolves a claim_unknown claim, and its evidenceRef MUST be the id of the attested decision
  // recorded by recordPromoReconciliationDecision (ledger-hold-resolution.ts). A ref that is not a decision id can never match, so it is
  // refused before any SQL; the database trigger promo_claim_events_reconciliation_bind is the authority for the match itself.
  const reconciled = evidence.evidenceKind === "reconciled_delivered" || evidence.evidenceKind === "reconciled_uncharged_failure";
  if (reconciled && !UUID.test(evidence.evidenceRef)) throw new LedgerError("EVIDENCE_INVALID");
  let result: Awaited<ReturnType<typeof runDefinerCommand>>;
  try {
    result = await runDefinerCommand(db, "ledger_command_promo_outcome", [
      userId, idempotencyKey, claimId, input.outcome, evidence.operationId, evidence.evidenceKind, evidence.evidenceRef, evidence.hasVerifiedManifestHash, evidence.ownerAndRightsVerified,
    ]);
  } catch (error) {
    // The binding trigger refuses with integrity_constraint_violation (23000, no constraint name): no decision for this claim and outcome. Nothing was written.
    if (reconciled && error instanceof LedgerError && error.code === "DATABASE_REJECTED" && error.sqlstate === "23000" && error.constraint === undefined) throw new LedgerError("EVIDENCE_INVALID");
    throw error;
  }
  return { claim: await claimOfCommand(asQueryable(db), result.commandId, userId), replayed: result.replayed };
}
