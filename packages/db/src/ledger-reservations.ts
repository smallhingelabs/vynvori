import "server-only";
import { finalQuoteHasRequiredConsent, quoteGrantsEligibleBundleAuthorization } from "@vynvori/contracts";
import {
  EligibilityDecisionV1Schema, IdempotencyKeySchema, TransitionEvidenceV1Schema,
  type AuthorizationEligibilityPort, type PricePolicyPort, type ReservationStateV1,
} from "@vynvori/contracts/ledger-internal";
import {
  LedgerError, parseSafeUnits, runDefinerCommand,
  type DefinerCommandResult, type LedgerDb, type LedgerQueryable,
} from "./ledger-core";
import { assessQuoteForAuthorization, getQuote } from "./ledger-quotes";

/**
 * M7 S5 authorize -> reserve -> release (ADR-0021 D3 binding, D5, D6 release, D7 authorization, D11; S5 addendum), moved behind
 * the definer-owned command functions of migration 0008 by M7 S10 (ADR-0021 S10 addendum). Library only: nothing under apps/
 * imports it (static test). This module writes NOTHING itself: every command is ONE call to ledger_command_authorize /
 * ledger_command_dispatch / ledger_command_release through runDefinerCommand, so the process needs EXECUTE on those functions and
 * no INSERT on ledger_commands, ledger_entries, ledger_authorizations, ledger_packages or credit_reservations, and no UPDATE of
 * the dispatch marker. No price, credit cost, package size, hold duration or cut-off lives here: the database reserves exactly the
 * allocation vector frozen in the persisted quote (S3) and never computes a split. The wallet row is locked FOR UPDATE first inside
 * each function (A4), then reservations. The database is the backstop for every rule below (0005 triggers, 0008 guards).
 */
const S = "vynvori_ledger";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const QUOTE_VERSION_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const WORKFLOW_REF = /^[A-Za-z0-9._:/-]{1,256}$/;
const COMPONENT = /^[a-z][a-z0-9_-]*$/;
/** Technical bounds, not business values (private: the package exports no numeric constants). */
const MAX_CONSENT_TEXT_VERSION = 256, MAX_EVIDENCE_REF = 512;

function assertUuid(value: unknown): string { if (typeof value !== "string" || !UUID.test(value)) throw new LedgerError("INVALID_INPUT"); return value; }
function assertQuoteVersionId(value: unknown): string { if (typeof value !== "string" || !QUOTE_VERSION_ID.test(value)) throw new LedgerError("INVALID_INPUT"); return value; }
function assertComponent(value: unknown): string { if (typeof value !== "string" || !COMPONENT.test(value)) throw new LedgerError("INVALID_INPUT"); return value; }
function assertIdempotencyKey(value: unknown): string { if (!IdempotencyKeySchema.safeParse(value).success) throw new LedgerError("INVALID_INPUT"); return value as string; }

type PackageState = "quoted" | "authorized" | "partial" | "delivered_3_of_3" | "open_for_refinements" | "closure_pending" | "closed" | "remedy_pending";
type ReservationKind = "concept_bundle_3x2" | "final_standard" | "final_premium";

export interface ReservationRecord {
  readonly reservationId: string; readonly authorizationId: string; readonly quoteVersionId: string; readonly operationIndex: number;
  readonly operationKind: ReservationKind; readonly operationId: string;
  readonly holdUnits: number; readonly chargeUnits: number; readonly state: ReservationStateV1;
  readonly packageId: string | null; readonly originalPackageId: string | null; readonly preAttemptPackageState: PackageState | null;
  readonly workflowRef: string | null;
}
export interface AuthorizationResult {
  readonly authorizationId: string; readonly quoteId: string; readonly quoteVersionId: string; readonly operationKind: ReservationKind;
  /** The bundle package created with this authorization (internal state names, e.g. `authorized`); null for a final. */
  readonly packageId: string | null;
  readonly reservations: readonly ReservationRecord[]; readonly replayed: boolean;
}
export interface AuthorizeQuoteInput {
  /** The AUTHENTICATED user (from the session, never from a request body). Every predicate below carries it (D11). */
  readonly userId: string;
  readonly quoteVersionId: string;
  readonly idempotencyKey: string;
  /** The customer's explicit consent to exactly this consent text version (D7). */
  readonly consent: { readonly accepted: boolean; readonly consentTextVersion: string };
  /** Required for final_* quotes, forbidden for bundles: the caller's original bundle package (doc 06 C-02). */
  readonly originalPackageId?: string;
  /** Injected clock: the database's own now() is never used for expiry (D7). Not part of the idempotency hash. */
  readonly now: Date;
  readonly pricePolicy: PricePolicyPort;
  /** REQUIRED. The repository ships no implementation, so production cannot authorize in W1 (D7: absent => deny). */
  readonly eligibility: AuthorizationEligibilityPort;
}
export interface ReleaseReservationInput {
  /** The user the internal caller expects to own the reservation (expectedUserId, D11). A mismatch is NOT_FOUND. */
  readonly userId: string;
  readonly component: string;
  readonly reservationId: string;
  /** D6: only Plane B `verified_zero_charge_failure` evidence for THIS reservation's operation releases. */
  readonly evidence: unknown;
  readonly idempotencyKey: string;
}
export interface RecordWorkflowRefInput {
  readonly userId: string; readonly component: string; readonly reservationId: string; readonly workflowRef: string; readonly idempotencyKey: string;
}

type ReservationRow = {
  reservation_id: string; authorization_id: string; quote_version_id: string; operation_index: number; operation_kind: ReservationKind;
  operation_id: string; hold_units: string; charge_units: string; state: ReservationStateV1; package_id: string | null; original_package_id: string | null;
  pre_attempt_package_state: PackageState | null; workflow_ref: string | null;
};
const RESERVATION_COLUMNS = `reservation_id, authorization_id, quote_version_id, operation_index, operation_kind, operation_id,
  hold_units::text AS hold_units, charge_units::text AS charge_units, state, package_id, original_package_id, pre_attempt_package_state, workflow_ref`;
function toReservation(row: ReservationRow): ReservationRecord {
  return {
    reservationId: row.reservation_id, authorizationId: row.authorization_id, quoteVersionId: row.quote_version_id, operationIndex: row.operation_index,
    operationKind: row.operation_kind, operationId: row.operation_id, holdUnits: parseSafeUnits(row.hold_units), chargeUnits: parseSafeUnits(row.charge_units),
    state: row.state, packageId: row.package_id, originalPackageId: row.original_package_id, preAttemptPackageState: row.pre_attempt_package_state,
    workflowRef: row.workflow_ref,
  };
}

/** Owner-scoped read. Absent and foreign reservations are the same NOT_FOUND. */
export async function getReservation(db: LedgerQueryable, userId: string, reservationId: string): Promise<ReservationRecord> {
  const uid = assertUuid(userId), rid = assertUuid(reservationId);
  const row = (await db.query(`SELECT ${RESERVATION_COLUMNS} FROM ${S}.credit_reservations WHERE reservation_id = $1 AND user_id = $2`, [rid, uid])).rows[0] as ReservationRow | undefined;
  if (!row) throw new LedgerError("NOT_FOUND");
  return toReservation(row);
}

/** Reconstructs the result of an authorization command from the database (original run and replay alike). */
async function authorizationOfCommand(db: LedgerQueryable, userId: string, result: DefinerCommandResult): Promise<AuthorizationResult> {
  const auth = (await db.query(`SELECT a.authorization_id, a.quote_id, a.quote_version_id, a.operation_kind, p.package_id
    FROM ${S}.ledger_authorizations a LEFT JOIN ${S}.ledger_packages p ON p.authorization_id = a.authorization_id AND p.user_id = a.user_id
    WHERE a.command_id = $1 AND a.user_id = $2`, [result.commandId, userId])).rows[0] as { authorization_id: string; quote_id: string; quote_version_id: string; operation_kind: ReservationKind; package_id: string | null } | undefined;
  if (!auth) throw new LedgerError("DATABASE_ERROR"); // an applied authorize command without its authorization is corruption: fail closed
  const rows = (await db.query(`SELECT ${RESERVATION_COLUMNS} FROM ${S}.credit_reservations WHERE authorization_id = $1 AND user_id = $2 ORDER BY operation_index`, [auth.authorization_id, userId])).rows as unknown as ReservationRow[];
  return {
    authorizationId: auth.authorization_id, quoteId: auth.quote_id, quoteVersionId: auth.quote_version_id, operationKind: auth.operation_kind,
    packageId: auth.package_id, reservations: rows.map(toReservation), replayed: result.replayed,
  };
}

/**
 * Runs the read-back after a command committed, on any LedgerDb shape: a pool's own query, else one checked-out connection that
 * is always released (a `connect`-only pool or an `acquire`-only test double). The command is already durable here, so a failure
 * of this read is TRANSIENT and never a command failure: retrying with the same idempotency key replays the stored result. A
 * LedgerError raised by the read itself (NOT_FOUND, DATABASE_ERROR on corruption) passes through unchanged.
 */
async function readAfterCommit<T>(db: LedgerDb, read: (q: LedgerQueryable) => Promise<T>): Promise<T> {
  try {
    if (typeof (db as Partial<LedgerQueryable>).query === "function") return await read(db as unknown as LedgerQueryable);
    type Conn = { query: LedgerQueryable["query"]; release?: (destroy?: boolean) => void; on?: (e: "error", l: () => void) => unknown; off?: (e: "error", l: () => void) => unknown };
    const conn: Conn = typeof (db as { connect?: unknown }).connect === "function" ? await (db as { connect(): Promise<Conn> }).connect() : await (db as { acquire(): Promise<Conn> }).acquire();
    // As in runLedgerCommand: a checked-out pg client that loses its connection emits 'error'; with a listener it is destroyed, not reused.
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

/** A port that fails is a callback bug, never a business answer: it denies, records nothing and surfaces as DATABASE_ERROR (as in S5). */
async function port<T>(call: () => Promise<T>): Promise<T> {
  try { return await call(); } catch (error) { throw error instanceof LedgerError ? error : new LedgerError("DATABASE_ERROR"); }
}

/**
 * Customer command `reservation_authorize` (ADR-0021 D7 order). The checks only the application can make run first, read-only and
 * WITHOUT a lock, in the D7 order, and stop at the first failure so no later port is consulted: owner match (else NOT_FOUND) -> not a
 * promo -> lineage not yet authorized -> S3 assessment (lineage head, expiry with the injected clock, price version current,
 * stored-view integrity, allocations) -> contract guard (bundle: quoteGrantsEligibleBundleAuthorization else DOWNSTREAM_USE_UNAVAILABLE;
 * final: finalQuoteHasRequiredConsent else TERMS_NOT_APPROVED) -> AuthorizationEligibilityPort, called inline and never cached. Their
 * outcome is handed to ledger_command_authorize as ONE persistable rejection code (or none). The database function then re-verifies,
 * under the wallet lock, everything the database can verify (owner, promo, lineage, latest version, expiry, consent, the original
 * package of a final, enough available units for the whole maximum hold) and atomically writes the authorization, the bundle package,
 * one reservation per frozen allocation and one `reserve` entry each, with units read from the frozen allocations, never from here.
 * A command whose key is already recorded skips the application checks and replays (or conflicts) in the database. A business
 * rejection is persisted under the key and replays identically (a top-up never turns an old press into an authorization: a new press
 * needs a new key). A grant never authorizes anything; no code path leads from a grant here.
 */
export async function authorizeQuote(db: LedgerDb, input: AuthorizeQuoteInput): Promise<AuthorizationResult> {
  const userId = assertUuid(input.userId), quoteVersionId = assertQuoteVersionId(input.quoteVersionId), idempotencyKey = assertIdempotencyKey(input.idempotencyKey);
  if (!(input.now instanceof Date) || Number.isNaN(input.now.getTime())) throw new LedgerError("INVALID_INPUT");
  // An absent port denies before any SQL: nothing is recorded, so the same key can be retried once a port exists.
  if (typeof input.eligibility?.check !== "function" || typeof input.pricePolicy?.isPriceVersionCurrent !== "function") throw new LedgerError("INVALID_INPUT");
  const consent = input.consent;
  if (typeof consent !== "object" || consent === null || typeof consent.accepted !== "boolean" || typeof consent.consentTextVersion !== "string"
    || consent.consentTextVersion.length < 1 || consent.consentTextVersion.length > MAX_CONSENT_TEXT_VERSION) throw new LedgerError("INVALID_INPUT");
  const originalPackageId = input.originalPackageId === undefined ? null : assertUuid(input.originalPackageId);
  const now = input.now, eligibility = input.eligibility, pricePolicy = input.pricePolicy;

  // `stale` is the fail-safe answer for every case where the database will replay or reject on its own (a recorded key, a promo, an
  // authorized lineage): it can never authorize, whatever the database finds.
  const policyRejection = await readAfterCommit(db, async (q): Promise<string | null> => {
    const recorded = (await q.query(`SELECT 1 FROM ${S}.ledger_commands WHERE scope = $1 AND idempotency_key = $2`, [`${userId}:reservation_authorize`, idempotencyKey])).rows.length > 0;
    if (recorded) return "QUOTE_STALE";
    const quote = await getQuote(q, userId, quoteVersionId); // owner-scoped; absent and foreign are the same NOT_FOUND
    const kind = quote.record.operationKind;
    if (kind === "promo_single_preview") return "QUOTE_STALE"; // promos are S4 claims, never reservations (D8): the database rejects
    if ((await q.query(`SELECT 1 FROM ${S}.ledger_authorizations WHERE quote_id = $1`, [quote.record.quoteId])).rows.length) return "QUOTE_STALE";
    const guarded: PricePolicyPort = { isPriceVersionCurrent: version => port(() => pricePolicy.isPriceVersionCurrent(version)), allocationsFor: quote => pricePolicy.allocationsFor(quote) };
    const assessment = await assessQuoteForAuthorization(q, { userId, quoteVersionId, now, pricePolicy: guarded });
    if (!assessment.ok) {
      if (assessment.code === "NOT_FOUND" || assessment.code === "DATABASE_ERROR") throw new LedgerError(assessment.code);
      return assessment.code;
    }
    const view = quote.record.quoteView;
    if (kind === "concept_bundle_3x2" ? !quoteGrantsEligibleBundleAuthorization(view) : !finalQuoteHasRequiredConsent(view))
      return kind === "concept_bundle_3x2" ? "DOWNSTREAM_USE_UNAVAILABLE" : "TERMS_NOT_APPROVED";
    const decision = EligibilityDecisionV1Schema.safeParse(await port(() => eligibility.check({ userId, quote: quote.record, now: now.toISOString() })));
    if (!decision.success) throw new LedgerError("INVALID_INPUT"); // a malformed port answer is never an approval; nothing is recorded
    return decision.data.ok ? null : decision.data.code;
  });

  const result = await runDefinerCommand(db, "ledger_command_authorize", [userId, idempotencyKey, quoteVersionId, consent.accepted, consent.consentTextVersion, originalPackageId, now.toISOString(), policyRejection]);
  return readAfterCommit(db, q => authorizationOfCommand(q, userId, result));
}

/**
 * System command `reservation_release` (ADR-0021 D6). Releases ONLY on Plane B `verified_zero_charge_failure` evidence whose
 * operationId equals this reservation's own operation (read by the database function, never trusted from the caller), and only for
 * a dispatched reservation (workflow_ref recorded): a never-dispatched reservation stays reserved for a human (orphan finder, S8;
 * founder question Q9). A timeout, cancel or unknown outcome cannot release: such evidence does not parse as release evidence.
 * The full hold returns to `available` in the same entry and is never netted against a sibling. Replays are safe.
 */
export async function releaseReservation(db: LedgerDb, input: ReleaseReservationInput): Promise<ReservationRecord> {
  const userId = assertUuid(input.userId), component = assertComponent(input.component), reservationId = assertUuid(input.reservationId);
  const idempotencyKey = assertIdempotencyKey(input.idempotencyKey);
  void component; // shape-checked: the actor is a named internal component; the database call is authorized by EXECUTE, not by a name
  const parsed = TransitionEvidenceV1Schema.safeParse(input.evidence);
  if (!parsed.success || parsed.data.transition !== "release" || parsed.data.evidenceRef.length > MAX_EVIDENCE_REF) throw new LedgerError("EVIDENCE_INVALID"); // before any SQL
  const evidence = parsed.data;
  await runDefinerCommand(db, "ledger_command_release", [userId, idempotencyKey, reservationId, evidence.operationId, evidence.evidenceKind, evidence.evidenceRef]);
  return readAfterCommit(db, q => getReservation(q, userId, reservationId));
}

/**
 * System command `reservation_dispatch`: records, once, the workflow reference of a reserved reservation (the dispatch marker that
 * D6 release requires). Recording the same reference again is a no-op; a different one, or a reservation that is not reserved, is
 * INVALID_TRANSITION. It moves no units and changes no state.
 */
export async function recordWorkflowRef(db: LedgerDb, input: RecordWorkflowRefInput): Promise<ReservationRecord> {
  const userId = assertUuid(input.userId), component = assertComponent(input.component), reservationId = assertUuid(input.reservationId);
  const idempotencyKey = assertIdempotencyKey(input.idempotencyKey);
  void component;
  if (typeof input.workflowRef !== "string" || !WORKFLOW_REF.test(input.workflowRef)) throw new LedgerError("INVALID_INPUT");
  await runDefinerCommand(db, "ledger_command_dispatch", [userId, idempotencyKey, reservationId, input.workflowRef]);
  return readAfterCommit(db, q => getReservation(q, userId, reservationId));
}
