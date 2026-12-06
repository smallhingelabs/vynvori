import "server-only";
import { LedgerError, parseSafeUnits, type LedgerConn, type LedgerDb, type LedgerQueryable } from "./ledger-core";

/**
 * M7 S8 read-only ledger checks (ADR-0021 D14, S2 follow-up "S8"). Library only: nothing under apps/ imports it (static test).
 * It REPORTS and never repairs: every statement it sends is a SELECT inside one READ ONLY, REPEATABLE READ transaction (one
 * consistent snapshot, so concurrent writers can never produce a false finding), and the transaction is always rolled back.
 * It takes no row lock (only the ACCESS SHARE table locks every SELECT takes, so do not run it during a migration), calls no ledger command, writes no row and never releases, settles, holds or resolves anything. It reads no
 * vendor-cost evidence, no idempotency key and no workflow reference, so none of them can reach a report. A report is INTERNAL
 * (it names user and reservation ids): it must never be mapped into a customer projection.
 *
 * Honest limits (ADR-0021 S8 addendum): it detects, it does not prove. It does not inspect role grants, role membership or
 * function owners (S9 grants proposal and the rollout re-own procedure own those), and it cannot see a change made after its
 * snapshot. No dispatch timestamp is stored, so "stale" is measured from the reservation's creation. No threshold, price, rate or
 * duration lives here: the orphan cut-off is a required argument with no default.
 */
const S = "vynvori_ledger";
/** Technical bounds, not business values (private on purpose: the package exports no numeric constants). */
const STATEMENT_TIMEOUT_MS = 30_000, LOCK_TIMEOUT_MS = 5_000, IDLE_IN_TRANSACTION_TIMEOUT_MS = 30_000;
/** Findings kept per invariant; one more is fetched so the report can say it was truncated. */
const MAX_FINDINGS_PER_CHECK = 100;
const MAX_SAFE = "9007199254740991";

export type InvariantCode =
  | "WALLET_BUCKET_MISMATCH" | "WALLET_BUCKET_OUT_OF_RANGE" | "ENTRY_UNBALANCED"
  | "RESERVED_BUCKET_MISMATCH" | "HELD_BUCKET_MISMATCH" | "CONSUMED_BUCKET_MISMATCH"
  | "RESERVATION_TRAIL_MISMATCH" | "ALLOCATION_SUM_MISMATCH" | "AUTHORIZATION_ALLOCATION_MISMATCH"
  | "HOLD_RESOLUTION_MISMATCH" | "PROMO_UNIQUENESS_VIOLATED" | "PROMO_CLAIM_TRAIL_MISMATCH" | "PROMO_EVENT_COMMAND_KIND_MISMATCH" | "SYNTHETIC_GRANT_SOURCE_REGISTERED"
  | "TRIGGER_MISSING" | "TRIGGER_DISABLED" | "TRIGGER_NOT_ALWAYS" | "TRIGGER_MISMATCH" | "TRIGGER_UNEXPECTED" | "RULE_UNEXPECTED"
  | "FUNCTION_PRIVILEGE_MISMATCH" | "FUNCTION_SEARCH_PATH_UNPINNED" | "FUNCTION_BODY_CHANGED" | "FUNCTION_UNEXPECTED"
  | "UNIQUE_KEY_VIOLATED" | "ENTRY_ORPHANED" | "CONSTRAINT_NOT_VALIDATED" | "INDEX_INVALID" | "ROW_SECURITY_ENABLED" | "SESSION_SETTING_OVERRIDE";

/** Values are strings, booleans or null on purpose: a corrupted balance may exceed the safe-integer range and is never rounded. */
export type FindingDetail = Readonly<Record<string, string | boolean | null>>;
export interface InvariantFinding {
  readonly invariant: InvariantCode;
  readonly userId: string | null;
  /** The row the finding is about (entry, reservation, quote version, authorization, claim, trigger or function), when there is one. */
  readonly subjectId: string | null;
  readonly detail: FindingDetail;
}
export interface WalletInvariantReport {
  /** True only when there are no findings. A registered synthetic grant source is a finding by design (D12). */
  readonly ok: boolean;
  /** The snapshot's transaction time (database clock). */
  readonly checkedAt: string;
  readonly findings: readonly InvariantFinding[];
  /** Invariants that had more than the per-check cap of findings; only the first findings of each were kept. */
  readonly truncated: readonly InvariantCode[];
}

export type OrphanClass = "reserved_never_dispatched" | "reserved_dispatch_stale" | "hold_present";
export interface OrphanedReservation {
  readonly reservationId: string;
  readonly userId: string;
  readonly operationId: string;
  readonly operationKind: string;
  readonly state: "reserved" | "reconciliation_hold";
  readonly orphanClass: OrphanClass;
  readonly holdUnits: number;
  readonly chargeUnits: number;
  readonly dispatched: boolean;
  /** When the reservation was created (reserve time). A hold's age is measured from its hold entry. */
  readonly reservedAt: string;
}
export interface OrphanReport {
  readonly olderThan: string;
  readonly orphans: readonly OrphanedReservation[];
  readonly truncated: boolean;
}
export interface FindOrphanedReservationsOptions {
  /** REQUIRED, no default (D14): only reservations older than this instant are reported. */
  readonly olderThan: Date;
}

// ---- trigger manifest: the exact set of triggers migrations 0002-0013 leave on vynvori_ledger tables -------------------------

/** Compact trigger shape: B|A (before/after), then the events I U D T. T is a statement trigger; everything else is per row. */
type Shape = "BI" | "BU" | "BD" | "BT" | "BUD" | "AI";
interface TriggerSpec { readonly table: string; readonly name: string; readonly fn: string; readonly shape: Shape; readonly constraint: boolean }
const trg = (table: string, name: string, fn: string, shape: Shape, constraint = false): TriggerSpec => ({ table, name, fn, shape, constraint });
const immutable = (table: string): TriggerSpec[] => [trg(table, `${table}_immutable`, "reject_mutation", "BUD"), trg(table, `${table}_no_truncate`, "reject_mutation", "BT")];
const own = (table: string, suffix: string, shape: Shape, constraint = false) => trg(table, `${table}_${suffix}`, `${table}_${suffix}`, shape, constraint);
const EXPECTED_TRIGGERS: readonly TriggerSpec[] = [
  // 0002
  own("wallets", "insert_guard", "BI"), own("wallets", "update_guard", "BU"), trg("wallets", "wallets_no_delete", "reject_mutation", "BD"), trg("wallets", "wallets_no_truncate", "reject_mutation", "BT"),
  ...immutable("ledger_commands"), ...immutable("ledger_grant_sources"),
  own("ledger_entries", "check_command", "BI"), own("ledger_entries", "apply_to_wallet", "AI"), ...immutable("ledger_entries"),
  // 0003
  ...immutable("ledger_quote_lineages"), own("ledger_quotes", "check_version", "BI"), ...immutable("ledger_quotes"), own("ledger_quotes", "refuse_authorized_lineage", "BI"),
  trg("ledger_quotes", "ledger_quotes_check_allocation_sums", "ledger_quote_check_allocation_sums", "AI", true),
  ...immutable("ledger_quote_allocations"), trg("ledger_quote_allocations", "ledger_quote_allocations_check_sums", "ledger_quote_check_allocation_sums", "AI", true),
  // 0004
  own("promo_claims", "insert_guard", "BI"), own("promo_claims", "update_guard", "BU"), trg("promo_claims", "promo_claims_no_delete", "reject_mutation", "BD"), trg("promo_claims", "promo_claims_no_truncate", "reject_mutation", "BT"),
  own("promo_claim_events", "check", "BI"), own("promo_claim_events", "apply", "AI"), ...immutable("promo_claim_events"),
  // 0005
  own("ledger_authorizations", "check_insert", "BI"), ...immutable("ledger_authorizations"), own("ledger_authorizations", "check_complete", "AI", true),
  own("ledger_packages", "check_insert", "BI"), trg("ledger_packages", "ledger_packages_no_truncate", "reject_mutation", "BT"), // 0007 replaced ledger_packages_immutable
  own("credit_reservations", "check_insert", "BI"), own("credit_reservations", "update_guard", "BU"), trg("credit_reservations", "credit_reservations_no_delete", "reject_mutation", "BD"),
  trg("credit_reservations", "credit_reservations_no_truncate", "reject_mutation", "BT"), own("credit_reservations", "check_not_pending", "AI", true),
  own("ledger_entries", "bind_reservation", "BI"), own("ledger_entries", "apply_to_reservation", "AI"),
  // 0006
  ...immutable("vendor_cost_evidence"),
  // 0007
  ...immutable("ledger_package_events"), trg("ledger_packages", "ledger_packages_no_delete", "reject_mutation", "BD"), own("ledger_packages", "update_guard", "BU"),
  own("ledger_package_events", "bind", "BI"), own("ledger_package_events", "apply", "AI"), own("ledger_package_events", "check_complete", "AI", true),
  trg("refinement_slots", "refinement_slots_no_delete", "reject_mutation", "BD"), trg("refinement_slots", "refinement_slots_no_truncate", "reject_mutation", "BT"),
  own("refinement_slots", "insert_guard", "BI"), own("refinement_slots", "update_guard", "BU"),
  ...immutable("refinement_slot_events"), own("refinement_slot_events", "bind", "BI"), own("refinement_slot_events", "apply", "AI"), own("refinement_slot_events", "check_complete", "AI", true),
  // 0008
  own("ledger_commands", "definer_kinds_guard", "BI"), own("credit_reservations", "workflow_ref_guard", "BU"),
  // 0009
  ...immutable("ledger_evidence_records"), own("ledger_evidence_records", "guard", "BI"), own("ledger_commands", "evidence_kinds_guard", "BI"), own("ledger_package_events", "evidence_bind", "BI"),
  // 0010
  own("promo_claim_events", "command_kind_bind", "BI"),
  // 0011
  own("ledger_commands", "promo_kinds_guard", "BI"), own("promo_claims", "definer_guard", "BI"), own("promo_claim_events", "definer_guard", "BI"),
  // 0012 (M8a SA6)
  ...immutable("ledger_hold_resolutions"), own("ledger_hold_resolutions", "guard", "BI"), own("ledger_commands", "resolution_kinds_guard", "BI"), own("promo_claim_events", "reconciliation_bind", "BI"),
];
/** pg_trigger.tgtype bits: ROW 1, BEFORE 2, INSERT 4, DELETE 8, UPDATE 16, TRUNCATE 32. */
function tgtypeOf(shape: Shape): number {
  const events = shape.slice(1);
  return (events.includes("T") ? 0 : 1) | (shape[0] === "B" ? 2 : 0) | (events.includes("I") ? 4 : 0) | (events.includes("D") ? 8 : 0) | (events.includes("U") ? 16 : 0) | (events.includes("T") ? 32 : 0);
}
/** The only definer-rights functions the migrations create (privilege model B); every other function is invoker-rights. */
const EXPECTED_DEFINERS: ReadonlySet<string> = new Set([
  "ledger_entries_apply_to_wallet", "ledger_entries_apply_to_reservation", "ledger_package_events_apply", "refinement_slot_events_apply",
  // 0008: the five command functions (ADR-0021 S10). ledger_command_begin and ledger_command_record are invoker-rights helpers, not definers.
  "ledger_command_authorize", "ledger_command_dispatch", "ledger_command_release", "ledger_command_settle", "ledger_command_hold",
  // 0009: the two evidence command functions (ADR-0021 S11).
  "ledger_command_record_close_request", "ledger_command_record_delivery",
  // 0011: the two promo command functions (ADR-0021 S13).
  "ledger_command_promo_claim", "ledger_command_promo_outcome",
  // 0012: the two attested hold-resolution command functions (ADR-0021 SA6). ledger_entries_apply_to_reservation stays a definer (listed above).
  "ledger_command_resolve_hold", "ledger_command_record_promo_decision",
]);

/** md5(prosrc) of every function in vynvori_ledger as migrations 0002-0013 leave it. A migration that changes a function body must update this in the same PR (maintenance rule). */
const EXPECTED_FUNCTION_BODIES: Readonly<Record<string, string>> = {
  promo_claim_events_command_kind_bind: "cc99c77c4a463784a9b5054d7a2026a8",
  ledger_command_resolve_hold: "2b7b83d8eb5314158181a6dd3c90f7d7", ledger_command_record_promo_decision: "4f590cef0267505f4753b5144ad522d8",
  ledger_hold_resolutions_guard: "8be4c7a36110d38133a3c32e33f90884", ledger_commands_resolution_kinds_guard: "60bea4053c738859d9d306fc662565f5",
  promo_claim_events_reconciliation_bind: "7a76cec9792e52c3864330ba6bf7bec8",
  ledger_command_promo_claim: "522d7948139cca9fc8db58fc872d1b4a", ledger_command_promo_outcome: "80258a58969530a5b7e2a0ce8deff7d3", ledger_commands_promo_kinds_guard: "2ba8f0dcb843b978c1ef217d3b5d2c01",
  promo_claim_events_definer_guard: "4831da7f6f3dd5b542e839d5ac942367", promo_claims_definer_guard: "c6ba48cd51537e4cbcb3dd973234c9b3",
  ledger_command_record_close_request: "c3e22a3422ba2a028ee31d36c912cde5", ledger_command_record_delivery: "037e78da881826027a484ab8832b892e",
  ledger_commands_evidence_kinds_guard: "c3bbcf98e77554f95b7b59dff4cb1310", ledger_evidence_records_guard: "9fa7b1d0d3102129218b026706a687e1",
  ledger_package_events_evidence_bind: "6d67c27c9721c2fe4335b445af0cc2f3",
  credit_reservations_check_insert: "ecbee574c173b2ca418c5d84eb289f94", credit_reservations_check_not_pending: "1e598dfe39d4ca05d30aff23133f9842",
  credit_reservations_update_guard: "e290a4bcdb218b9d8a5068f265f81c2d", credit_reservations_workflow_ref_guard: "37ad2e59429949088231106ef11e02d3",
  ledger_command_authorize: "ce5da2eb2edaf99b934cf48770df464b", ledger_command_begin: "6ea54609ab9116dbb47559132eb1e931",
  ledger_command_dispatch: "b9a885aa5ad4255a5ee5e1ff65e157c1", ledger_command_hold: "640898cb691dc4651f29b9d6164c896e",
  ledger_command_record: "bb0ba2e317824f463a7454c2626fcde9", ledger_command_release: "49f6e3dbcca9191cc78c06b6b90ffb1b",
  ledger_command_settle: "8d1a8ec46aa16097ae70f060dd99d7a2", ledger_commands_definer_kinds_guard: "93bc34cf560d195ca6b9246ba62913f7", ledger_authorizations_check_complete: "44d0abc587332e5ee082cdcb69fd707c",
  ledger_authorizations_check_insert: "6f73686ea8cc955bb906a80abded30fd", ledger_entries_apply_to_reservation: "92f71e377853fcabe7ae2fed16b57c93",
  ledger_entries_apply_to_wallet: "17d47ba36c2232b5eff071ee7ade091d", ledger_entries_bind_reservation: "f1aa633c2627178fafcafa45e8876d46",
  ledger_entries_check_command: "e9443d4703633220c760dbc2e55b7996", ledger_package_edge_allowed: "f52967761a6ea8a34b273de81937294d",
  ledger_package_events_apply: "bdb2f558134bc9bfdca22c76f75f4825", ledger_package_events_bind: "d2970d6512ece3ef41b3b028fc74cd19",
  ledger_package_events_check_complete: "2d2a9696c80ed688690da6a573d945b5", ledger_packages_check_insert: "efd9af978e982b306096c72e0446138b",
  ledger_packages_update_guard: "d6cf2585854ae543dc78019850cca774", ledger_quote_check_allocation_sums: "cd4d7f02cbcab28748c12edd83e75084",
  ledger_quotes_check_version: "deb900f1ad4d4f473eb865afc3698448", ledger_quotes_refuse_authorized_lineage: "7bff808f82a412636ea0fc4f3cb9b289",
  promo_claim_edge_allowed: "1e5b806034ef1fc53ab6fb18931d870c", promo_claim_events_apply: "92fc0008b09a0b7f3e114e55d5c2297f",
  promo_claim_events_check: "79a821eaf23858aeb72f4adeaac5b69e", promo_claims_insert_guard: "77044759498a872c3d50a1dd9c0582e5",
  promo_claims_update_guard: "3d00e7cb348fa8fb34ff7f457e2873f5", refinement_slot_edge_allowed: "6ed40dddbf9756521e5d76f09fb3ab31",
  refinement_slot_events_apply: "5f52bc47a7e9b4a4d3969b85cfc2e091", refinement_slot_events_bind: "31eb9e63dc9c555783c67dd0945c69ec",
  refinement_slot_events_check_complete: "f566007dea52cc0451f8843395efc58f", refinement_slots_insert_guard: "7ec5373ccccb37e366b2ff7ef94858dd",
  refinement_slots_update_guard: "fde9bf403054f6b7ec11987a160086b2", reject_mutation: "a42ccd051c19b2e04f788c2bb3754a08",
  wallets_insert_guard: "5ce9e49d2ebfcb874827fee0518c955d", wallets_update_guard: "bf909e5b50fc3f4d882305e05665b866",
};

// ---- connection handling ---------------------------------------------------------------------------------------------------

type Row = Record<string, unknown>;
type Conn = LedgerConn & { query: LedgerQueryable["query"] };
/** Duck-typed like ledger-core: a pool (`connect`) or an object that hands out an exclusive connection (`acquire`). A bare Client is not accepted. */
async function acquireConn(db: LedgerDb): Promise<Conn> {
  try {
    if (typeof (db as { connect?: unknown }).connect === "function") {
      const client = await (db as unknown as { connect(): Promise<{ query: LedgerQueryable["query"]; on(e: "error", l: () => void): unknown; off(e: "error", l: () => void): unknown; release(destroy?: boolean): void }> }).connect();
      let broken = false; const onError = () => { broken = true; };
      client.on("error", onError);
      return { query: (text, values) => client.query(text, values), release: destroy => { client.off("error", onError); client.release(destroy || broken); } };
    }
    if (typeof (db as { acquire?: unknown }).acquire === "function") return await (db as { acquire(): Promise<Conn> }).acquire();
  } catch { throw new LedgerError("TRANSIENT"); } // nothing was sent; never surface the driver error (host, port, credentials hints)
  throw new LedgerError("INVALID_INPUT");
}
const TRANSIENT_SQLSTATES = new Set(["40001", "40P01", "55P03", "57014"]);
function mapFailure(error: unknown): LedgerError {
  if (error instanceof LedgerError) return error;
  const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
  const sqlstate = typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? code : undefined;
  return new LedgerError(sqlstate !== undefined && TRANSIENT_SQLSTATES.has(sqlstate) ? "TRANSIENT" : "DATABASE_ERROR", sqlstate); // never the driver message
}

/** One READ ONLY REPEATABLE READ transaction, always rolled back. Timeouts and a pinned search_path are set with set_config so every statement stays a SELECT, and the mode is verified before any check runs. */
async function readSnapshot<T>(db: LedgerDb, work: (q: LedgerQueryable) => Promise<T>): Promise<T> {
  const conn = await acquireConn(db);
  let destroy = false;
  try {
    await conn.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const mode = (await conn.query(`SELECT set_config('search_path', 'pg_catalog, pg_temp', true), set_config('statement_timeout', $1, true), set_config('lock_timeout', $2, true),
      set_config('idle_in_transaction_session_timeout', $3, true), current_setting('transaction_read_only') AS read_only, current_setting('transaction_isolation') AS isolation`,
      [`${STATEMENT_TIMEOUT_MS}ms`, `${LOCK_TIMEOUT_MS}ms`, `${IDLE_IN_TRANSACTION_TIMEOUT_MS}ms`])).rows[0];
    // A pooler or a dirty connection could ignore the BEGIN options; never run the checks unless the snapshot really is read-only and repeatable-read.
    if (mode?.["read_only"] !== "on" || mode?.["isolation"] !== "repeatable read") throw new LedgerError("DATABASE_ERROR");
    const result = await work(conn);
    await conn.query("ROLLBACK");
    return result;
  } catch (error) {
    await conn.query("ROLLBACK").then(() => undefined, () => { destroy = true; });
    destroy = destroy || typeof (error as { severity?: unknown } | null)?.severity !== "string"; // no server report: the connection state is unknown, never reuse it
    throw mapFailure(error);
  } finally { conn.release?.(destroy); }
}

// ---- the checks -------------------------------------------------------------------------------------------------------------

const text = (value: unknown): string | null => (value === null || value === undefined ? null : String(value));
interface Collector { findings: InvariantFinding[]; truncated: Set<InvariantCode> }
/** Runs one finding query (it must end with `LIMIT $1`) and maps each row; one row beyond the cap marks the invariant truncated. */
async function collect(q: LedgerQueryable, into: Collector, invariant: InvariantCode, sql: string, map: (row: Row) => { userId?: unknown; subjectId?: unknown; detail: FindingDetail }) {
  const rows = (await q.query(sql, [MAX_FINDINGS_PER_CHECK + 1])).rows;
  if (rows.length > MAX_FINDINGS_PER_CHECK) into.truncated.add(invariant);
  for (const row of rows.slice(0, MAX_FINDINGS_PER_CHECK)) {
    const mapped = map(row);
    into.findings.push({ invariant, userId: text(mapped.userId), subjectId: text(mapped.subjectId), detail: mapped.detail });
  }
}

/**
 * ADR-0021 D14. Reports (never repairs): wallet bucket = sum of entry deltas; every entry sums to zero; no bucket out of range;
 * reserved bucket = sum of `reserved` hold_units; held bucket = sum of hold-state hold_units; consumed bucket = sum of settled
 * charge_units; each reservation's state and amounts match its entry trail; allocation sums; promo uniqueness and trail; any
 * registered synthetic grant source; and that every trigger the migrations create exists, is enabled and has the reviewed shape,
 * that no other trigger or rewrite rule exists on a ledger table, and that exactly the reviewed functions are definer-rights.
 */
export async function checkWalletInvariants(db: LedgerDb): Promise<WalletInvariantReport> {
  return readSnapshot(db, async q => {
    const at = (await q.query("SELECT now() AS at")).rows[0]?.["at"];
    const into: Collector = { findings: [], truncated: new Set() };

    await collect(q, into, "WALLET_BUCKET_MISMATCH", `
      SELECT w.user_id::text AS user_id,
        w.available_units::text AS available_actual, coalesce(e.da, 0)::text AS available_expected,
        w.reserved_units::text AS reserved_actual, coalesce(e.dr, 0)::text AS reserved_expected,
        w.held_for_review_units::text AS held_actual, coalesce(e.dh, 0)::text AS held_expected,
        w.consumed_units::text AS consumed_actual, coalesce(e.dc, 0)::text AS consumed_expected,
        w.revision::text AS revision_actual, coalesce(e.n, 0)::text AS revision_expected
      FROM ${S}.wallets w
      LEFT JOIN (SELECT user_id, sum(delta_available) AS da, sum(delta_reserved) AS dr, sum(delta_held) AS dh, sum(delta_consumed) AS dc, count(*) AS n
                 FROM ${S}.ledger_entries GROUP BY user_id) e ON e.user_id = w.user_id
      WHERE w.available_units <> coalesce(e.da, 0) OR w.reserved_units <> coalesce(e.dr, 0) OR w.held_for_review_units <> coalesce(e.dh, 0)
         OR w.consumed_units <> coalesce(e.dc, 0) OR w.revision <> coalesce(e.n, 0)
      ORDER BY w.user_id LIMIT $1`, row => ({
      userId: row["user_id"], subjectId: row["user_id"],
      detail: {
        availableActual: text(row["available_actual"]), availableExpected: text(row["available_expected"]), reservedActual: text(row["reserved_actual"]), reservedExpected: text(row["reserved_expected"]),
        heldActual: text(row["held_actual"]), heldExpected: text(row["held_expected"]), consumedActual: text(row["consumed_actual"]), consumedExpected: text(row["consumed_expected"]),
        revisionActual: text(row["revision_actual"]), revisionExpected: text(row["revision_expected"]),
      },
    }));

    await collect(q, into, "ENTRY_UNBALANCED", `
      SELECT e.entry_id::text AS entry_id, e.user_id::text AS user_id, e.entry_kind AS entry_kind,
        (e.delta_available::numeric + e.delta_reserved::numeric + e.delta_held::numeric + e.delta_consumed::numeric + e.delta_external::numeric)::text AS imbalance
      FROM ${S}.ledger_entries e
      WHERE e.delta_available::numeric + e.delta_reserved::numeric + e.delta_held::numeric + e.delta_consumed::numeric + e.delta_external::numeric <> 0
      ORDER BY e.created_at, e.entry_id LIMIT $1`, row => ({ userId: row["user_id"], subjectId: row["entry_id"], detail: { entryKind: text(row["entry_kind"]), imbalance: text(row["imbalance"]) } }));

    await collect(q, into, "WALLET_BUCKET_OUT_OF_RANGE", `
      SELECT w.user_id::text AS user_id, w.available_units::text AS available, w.reserved_units::text AS reserved, w.held_for_review_units::text AS held, w.consumed_units::text AS consumed
      FROM ${S}.wallets w
      WHERE w.available_units < 0 OR w.reserved_units < 0 OR w.held_for_review_units < 0 OR w.consumed_units < 0
         OR w.available_units > ${MAX_SAFE} OR w.reserved_units > ${MAX_SAFE} OR w.held_for_review_units > ${MAX_SAFE} OR w.consumed_units > ${MAX_SAFE}
      ORDER BY w.user_id LIMIT $1`, row => ({ userId: row["user_id"], subjectId: row["user_id"], detail: { available: text(row["available"]), reserved: text(row["reserved"]), held: text(row["held"]), consumed: text(row["consumed"]) } }));

    const bucketVsReservations = (invariant: InvariantCode, column: string, aggregate: string) => collect(q, into, invariant, `
      SELECT w.user_id::text AS user_id, w.${column}::text AS actual, coalesce(x.total, 0)::text AS expected
      FROM ${S}.wallets w
      LEFT JOIN (SELECT r.user_id, ${aggregate} AS total FROM ${S}.credit_reservations r GROUP BY r.user_id) x ON x.user_id = w.user_id
      WHERE w.${column} <> coalesce(x.total, 0)
      ORDER BY w.user_id LIMIT $1`, row => ({ userId: row["user_id"], subjectId: row["user_id"], detail: { actual: text(row["actual"]), expected: text(row["expected"]) } }));
    await bucketVsReservations("RESERVED_BUCKET_MISMATCH", "reserved_units", "sum(r.hold_units) FILTER (WHERE r.state = 'reserved')");
    await bucketVsReservations("HELD_BUCKET_MISMATCH", "held_for_review_units", "sum(r.hold_units) FILTER (WHERE r.state = 'reconciliation_hold')");
    await bucketVsReservations("CONSUMED_BUCKET_MISMATCH", "consumed_units", "sum(r.charge_units) FILTER (WHERE r.state = 'settled')");

    // Reservation state and amounts against the entry trail. A committed authorization_requested is itself a violation (0005 defers a check that forbids it).
    await collect(q, into, "RESERVATION_TRAIL_MISMATCH", `
      WITH t AS (
        SELECT r.reservation_id, r.user_id, r.state,
          count(e.entry_id) FILTER (WHERE e.entry_kind = 'reserve')::int AS n_reserve,
          count(e.entry_id) FILTER (WHERE e.entry_kind = 'release')::int AS n_release,
          count(e.entry_id) FILTER (WHERE e.entry_kind = 'settle')::int AS n_settle,
          count(e.entry_id) FILTER (WHERE e.entry_kind = 'hold')::int AS n_hold,
          count(e.entry_id) FILTER (WHERE e.entry_kind = 'hold_settle')::int AS n_hold_settle,
          count(e.entry_id) FILTER (WHERE e.entry_kind = 'hold_release')::int AS n_hold_release,
          count(e.entry_id) FILTER (WHERE e.entry_kind NOT IN ('reserve', 'release', 'settle', 'hold', 'hold_settle', 'hold_release') OR e.user_id <> r.user_id OR NOT (CASE e.entry_kind
            WHEN 'reserve' THEN e.delta_reserved = r.hold_units AND e.delta_available = -r.hold_units AND e.delta_held = 0 AND e.delta_consumed = 0
            WHEN 'release' THEN e.delta_available = r.hold_units AND e.delta_reserved = -r.hold_units AND e.delta_held = 0 AND e.delta_consumed = 0
            WHEN 'settle'  THEN e.delta_reserved = -r.hold_units AND e.delta_consumed = r.charge_units AND e.delta_available = r.hold_units - r.charge_units AND e.delta_held = 0
            WHEN 'hold'    THEN e.delta_reserved = -r.hold_units AND e.delta_held = r.hold_units AND e.delta_available = 0 AND e.delta_consumed = 0
            WHEN 'hold_settle'  THEN e.delta_reserved = 0 AND e.delta_held = -r.hold_units AND e.delta_consumed = r.charge_units AND e.delta_available = r.hold_units - r.charge_units AND e.delta_external = 0
            WHEN 'hold_release' THEN e.delta_reserved = 0 AND e.delta_held = -r.hold_units AND e.delta_available = r.hold_units AND e.delta_consumed = 0 AND e.delta_external = 0
            ELSE false END))::int AS n_bad_amount
        FROM ${S}.credit_reservations r LEFT JOIN ${S}.ledger_entries e ON e.reservation_id = r.reservation_id
        GROUP BY r.reservation_id, r.user_id, r.state, r.hold_units, r.charge_units
      ), x AS (
        SELECT t.*, CASE
          WHEN n_reserve = 0 AND n_release + n_settle + n_hold + n_hold_settle + n_hold_release = 0 THEN 'authorization_requested'
          WHEN n_reserve = 1 AND n_release = 0 AND n_settle = 0 AND n_hold = 0 AND n_hold_settle = 0 AND n_hold_release = 0 THEN 'reserved'
          WHEN n_reserve = 1 AND n_release = 1 AND n_settle = 0 AND n_hold = 0 AND n_hold_settle = 0 AND n_hold_release = 0 THEN 'released'
          WHEN n_reserve = 1 AND n_release = 0 AND n_settle = 1 AND n_hold = 0 AND n_hold_settle = 0 AND n_hold_release = 0 THEN 'settled'
          WHEN n_reserve = 1 AND n_release = 0 AND n_settle = 0 AND n_hold = 1 AND n_hold_settle = 0 AND n_hold_release = 0 THEN 'reconciliation_hold'
          -- 0012 (SA6): a hold resolved by an attested decision (hold then exactly one hold_settle or hold_release)
          WHEN n_reserve = 1 AND n_release = 0 AND n_settle = 0 AND n_hold = 1 AND n_hold_settle = 1 AND n_hold_release = 0 THEN 'settled'
          WHEN n_reserve = 1 AND n_release = 0 AND n_settle = 0 AND n_hold = 1 AND n_hold_settle = 0 AND n_hold_release = 1 THEN 'released'
          ELSE NULL END AS expected_state
        FROM t)
      SELECT reservation_id::text AS reservation_id, user_id::text AS user_id, state, expected_state, n_reserve, n_release, n_settle, n_hold, n_hold_settle, n_hold_release, n_bad_amount
      FROM x WHERE expected_state IS DISTINCT FROM state OR n_bad_amount > 0 OR state = 'authorization_requested'
      ORDER BY reservation_id LIMIT $1`, row => ({
      userId: row["user_id"], subjectId: row["reservation_id"],
      detail: {
        reason: row["state"] === "authorization_requested" ? "committed_authorization_requested" : Number(row["n_bad_amount"]) > 0 ? "entry_amount_mismatch" : "state_trail_mismatch",
        state: text(row["state"]), expectedState: text(row["expected_state"]), reserveEntries: text(row["n_reserve"]), releaseEntries: text(row["n_release"]),
        settleEntries: text(row["n_settle"]), holdEntries: text(row["n_hold"]), holdSettleEntries: text(row["n_hold_settle"]), holdReleaseEntries: text(row["n_hold_release"]), mismatchedEntries: text(row["n_bad_amount"]),
      },
    }));

    // SA6 (0012): every hold_settle / hold_release entry has exactly the attested resolution it was written under, every reservation resolution has its
    // entry, and every reconciled_* promo event cites a decision recorded for that claim. Re-derived without trusting the guard triggers.
    await collect(q, into, "HOLD_RESOLUTION_MISMATCH", `
      SELECT subject_id, user_id, reason FROM (
        SELECT e.entry_id::text AS subject_id, e.user_id::text AS user_id, 'entry_without_matching_resolution' AS reason
        FROM ${S}.ledger_entries e
        WHERE e.entry_kind IN ('hold_settle', 'hold_release') AND NOT EXISTS (
          SELECT 1 FROM ${S}.ledger_hold_resolutions h JOIN ${S}.credit_reservations r ON r.reservation_id = h.reservation_id AND r.user_id = h.user_id
          WHERE h.subject_kind = 'reservation' AND h.reservation_id = e.reservation_id AND h.user_id = e.user_id AND h.command_id = e.command_id
            AND h.evidence_ref = e.evidence_ref AND h.operation_id = r.operation_id
            AND h.outcome = CASE e.entry_kind WHEN 'hold_settle' THEN 'reconciled_delivered' ELSE 'reconciled_uncharged_failure' END)
        UNION ALL
        SELECT h.resolution_id::text, h.user_id::text, 'resolution_without_entry'
        FROM ${S}.ledger_hold_resolutions h
        WHERE h.subject_kind = 'reservation' AND NOT EXISTS (
          SELECT 1 FROM ${S}.ledger_entries e WHERE e.reservation_id = h.reservation_id AND e.command_id = h.command_id AND e.entry_kind IN ('hold_settle', 'hold_release'))
        UNION ALL
        SELECT ev.event_id::text, ev.user_id::text, 'promo_event_without_decision'
        FROM ${S}.promo_claim_events ev
        WHERE ev.evidence_kind IN ('reconciled_delivered', 'reconciled_uncharged_failure') AND NOT EXISTS (
          SELECT 1 FROM ${S}.ledger_hold_resolutions h
          WHERE h.subject_kind = 'promo_claim' AND h.claim_id = ev.claim_id AND h.user_id = ev.user_id AND h.operation_id = ev.operation_id
            AND h.outcome = ev.evidence_kind AND h.decision_id::text = ev.evidence_ref)) d
      ORDER BY reason, subject_id LIMIT $1`, row => ({ userId: row["user_id"], subjectId: row["subject_id"], detail: { reason: text(row["reason"]) } }));

    // Allocation sums per quote version (0003 enforces them with deferred triggers; this re-derives them independently).
    await collect(q, into, "ALLOCATION_SUM_MISMATCH", `
      SELECT q.quote_version_id AS quote_version_id, q.user_id::text AS user_id, q.operation_kind AS operation_kind,
        q.max_charge_units::text AS hold_quoted, q.credits_quoted::text AS charge_quoted,
        count(a.operation_index)::int AS allocations, coalesce(sum(a.hold_units), 0)::text AS hold_sum, coalesce(sum(a.charge_units), 0)::text AS charge_sum
      FROM ${S}.ledger_quotes q LEFT JOIN ${S}.ledger_quote_allocations a ON a.quote_version_id = q.quote_version_id
      GROUP BY q.quote_version_id, q.user_id, q.operation_kind, q.max_charge_units, q.credits_quoted
      HAVING CASE WHEN q.operation_kind = 'promo_single_preview' THEN count(a.operation_index) <> 0
                  ELSE count(a.operation_index) = 0 OR max(a.operation_index) <> count(a.operation_index) - 1
                       OR sum(a.hold_units) <> q.max_charge_units OR sum(a.charge_units) <> q.credits_quoted END
      ORDER BY q.quote_version_id LIMIT $1`, row => ({
      userId: row["user_id"], subjectId: row["quote_version_id"],
      detail: { operationKind: text(row["operation_kind"]), allocations: text(row["allocations"]), holdQuoted: text(row["hold_quoted"]), holdSum: text(row["hold_sum"]), chargeQuoted: text(row["charge_quoted"]), chargeSum: text(row["charge_sum"]) },
    }));

    // An authorization reserves exactly its quote's allocations, unit for unit (TypeScript checks the sums too; 0005 defers a count check).
    await collect(q, into, "AUTHORIZATION_ALLOCATION_MISMATCH", `
      SELECT * FROM (
        SELECT la.authorization_id::text AS authorization_id, la.user_id::text AS user_id, la.operation_kind AS operation_kind,
          (SELECT count(*) FROM ${S}.ledger_quote_allocations a WHERE a.quote_version_id = la.quote_version_id)::int AS allocations,
          (SELECT count(*) FROM ${S}.credit_reservations r WHERE r.authorization_id = la.authorization_id)::int AS reservations,
          (SELECT coalesce(sum(a.hold_units), 0) FROM ${S}.ledger_quote_allocations a WHERE a.quote_version_id = la.quote_version_id)::text AS hold_allocated,
          (SELECT coalesce(sum(r.hold_units), 0) FROM ${S}.credit_reservations r WHERE r.authorization_id = la.authorization_id)::text AS hold_reserved,
          (SELECT coalesce(sum(a.charge_units), 0) FROM ${S}.ledger_quote_allocations a WHERE a.quote_version_id = la.quote_version_id)::text AS charge_allocated,
          (SELECT coalesce(sum(r.charge_units), 0) FROM ${S}.credit_reservations r WHERE r.authorization_id = la.authorization_id)::text AS charge_reserved,
          (SELECT count(*) FROM ${S}.credit_reservations r JOIN ${S}.ledger_quote_allocations a ON a.quote_version_id = r.quote_version_id AND a.operation_index = r.operation_index
             WHERE r.authorization_id = la.authorization_id AND (r.hold_units <> a.hold_units OR r.charge_units <> a.charge_units))::int AS unit_differences,
          (SELECT count(*) FROM ${S}.ledger_packages p WHERE p.authorization_id = la.authorization_id)::int AS packages
        FROM ${S}.ledger_authorizations la) z
      WHERE allocations = 0 OR allocations <> reservations OR hold_allocated <> hold_reserved OR charge_allocated <> charge_reserved OR unit_differences <> 0
         OR packages <> CASE WHEN operation_kind = 'concept_bundle_3x2' THEN 1 ELSE 0 END
      ORDER BY authorization_id LIMIT $1`, row => ({
      userId: row["user_id"], subjectId: row["authorization_id"],
      detail: {
        operationKind: text(row["operation_kind"]), allocations: text(row["allocations"]), reservations: text(row["reservations"]), holdAllocated: text(row["hold_allocated"]),
        holdReserved: text(row["hold_reserved"]), chargeAllocated: text(row["charge_allocated"]), chargeReserved: text(row["charge_reserved"]), unitDifferences: text(row["unit_differences"]), packages: text(row["packages"]),
      },
    }));

    // Promo uniqueness (one claim per verified identity, per user and per operation) re-derived without trusting the unique constraints.
    await collect(q, into, "PROMO_UNIQUENESS_VIOLATED", `
      SELECT key_kind, claims, n FROM (
        SELECT 'identity' AS key_kind, string_agg(claim_id::text, ',' ORDER BY claim_id) AS claims, count(*)::int AS n FROM ${S}.promo_claims GROUP BY issuer, subject HAVING count(*) > 1
        UNION ALL SELECT 'user', string_agg(claim_id::text, ',' ORDER BY claim_id), count(*)::int FROM ${S}.promo_claims GROUP BY user_id HAVING count(*) > 1
        UNION ALL SELECT 'operation', string_agg(claim_id::text, ',' ORDER BY claim_id), count(*)::int FROM ${S}.promo_claims GROUP BY operation_id HAVING count(*) > 1) d
      ORDER BY key_kind, claims LIMIT $1`, row => ({ subjectId: row["claims"], detail: { keyKind: text(row["key_kind"]), claims: text(row["claims"]), count: text(row["n"]) } }));

    await collect(q, into, "PROMO_CLAIM_TRAIL_MISMATCH", `
      SELECT * FROM (
        SELECT c.claim_id::text AS claim_id, c.user_id::text AS user_id, c.state AS state, c.event_seq::int AS event_seq,
          (SELECT count(*) FROM ${S}.promo_claim_events e WHERE e.claim_id = c.claim_id)::int AS events,
          coalesce((SELECT e.to_state FROM ${S}.promo_claim_events e WHERE e.claim_id = c.claim_id ORDER BY e.seq DESC LIMIT 1), 'eligible') AS trail_state
        FROM ${S}.promo_claims c) z
      WHERE event_seq <> events OR state <> trail_state
      ORDER BY claim_id LIMIT $1`, row => ({ userId: row["user_id"], subjectId: row["claim_id"], detail: { state: text(row["state"]), trailState: text(row["trail_state"]), eventSeq: text(row["event_seq"]), events: text(row["events"]) } }));

    // S12: every promo event cites an applied command of its own user and of the right KIND (seq 1 = promo_claim, later = promo_outcome).
    // Re-derived without trusting the 0010 trigger, so a row written before 0010, or while the trigger was disabled, is reported.
    await collect(q, into, "PROMO_EVENT_COMMAND_KIND_MISMATCH", `
      SELECT e.event_id::text AS event_id, e.claim_id::text AS claim_id, e.user_id::text AS user_id, e.seq::int AS seq,
             coalesce(c.command_kind, '') AS command_kind, coalesce(c.outcome, '') AS command_outcome
      FROM ${S}.promo_claim_events e LEFT JOIN ${S}.ledger_commands c ON c.command_id = e.command_id AND c.user_id = e.user_id
      WHERE c.command_id IS NULL OR c.outcome <> 'applied' OR c.command_kind <> CASE WHEN e.seq = 1 THEN 'promo_claim' ELSE 'promo_outcome' END
      ORDER BY e.event_id LIMIT $1`, row => ({ userId: row["user_id"], subjectId: row["event_id"], detail: { claimId: text(row["claim_id"]), seq: text(row["seq"]), commandKind: text(row["command_kind"]), commandOutcome: text(row["command_outcome"]) } }));

    // D12: a registered synthetic grant source is a finding on any database that is not a disposable test database.
    await collect(q, into, "SYNTHETIC_GRANT_SOURCE_REGISTERED", `
      SELECT s.grant_source_id::text AS grant_source_id, count(e.entry_id)::int AS grants, coalesce(sum(e.delta_available), 0)::text AS granted_units
      FROM ${S}.ledger_grant_sources s LEFT JOIN ${S}.ledger_entries e ON e.grant_source_id = s.grant_source_id AND e.entry_kind = 'grant'
      WHERE s.kind = 'synthetic_test' GROUP BY s.grant_source_id ORDER BY s.grant_source_id LIMIT $1`,
    row => ({ subjectId: row["grant_source_id"], detail: { grants: text(row["grants"]), grantedUnits: text(row["granted_units"]) } }));

    // Uniqueness guards re-derived without trusting the constraints (counts only: no key value, in particular no idempotency key, is ever selected).
    await collect(q, into, "UNIQUE_KEY_VIOLATED", `
      SELECT key_name, n FROM (
        SELECT 'ledger_entries.cause' AS key_name, count(*)::int AS n FROM ${S}.ledger_entries GROUP BY cause_kind, cause_ref HAVING count(*) > 1
        UNION ALL SELECT 'ledger_commands.scope_key', count(*)::int FROM ${S}.ledger_commands GROUP BY scope, idempotency_key HAVING count(*) > 1
        UNION ALL SELECT 'ledger_authorizations.quote_version', count(*)::int FROM ${S}.ledger_authorizations GROUP BY quote_version_id HAVING count(*) > 1
        UNION ALL SELECT 'ledger_authorizations.quote', count(*)::int FROM ${S}.ledger_authorizations GROUP BY quote_id HAVING count(*) > 1
        UNION ALL SELECT 'credit_reservations.allocation', count(*)::int FROM ${S}.credit_reservations GROUP BY quote_version_id, operation_index HAVING count(*) > 1
        UNION ALL SELECT 'credit_reservations.operation', count(*)::int FROM ${S}.credit_reservations GROUP BY operation_id HAVING count(*) > 1
        UNION ALL SELECT 'ledger_entries.one_terminal_per_reservation', count(*)::int FROM ${S}.ledger_entries WHERE entry_kind IN ('release', 'settle', 'hold') GROUP BY reservation_id HAVING count(*) > 1
        UNION ALL SELECT 'ledger_entries.one_hold_resolution_per_reservation', count(*)::int FROM ${S}.ledger_entries WHERE entry_kind IN ('hold_settle', 'hold_release') GROUP BY reservation_id HAVING count(*) > 1
        UNION ALL SELECT 'ledger_hold_resolutions.decision', count(*)::int FROM ${S}.ledger_hold_resolutions GROUP BY decision_id HAVING count(*) > 1) d
      ORDER BY key_name, n LIMIT $1`, row => ({ subjectId: row["key_name"], detail: { duplicates: text(row["n"]) } }));

    // Entries the wallet and reservation checks cannot reach because they iterate wallets and reservations.
    await collect(q, into, "ENTRY_ORPHANED", `
      SELECT e.entry_id::text AS entry_id, e.user_id::text AS user_id, e.entry_kind AS entry_kind,
        CASE WHEN w.user_id IS NULL THEN 'no_wallet'
             WHEN e.entry_kind = 'grant' AND g.grant_source_id IS NULL THEN 'no_grant_source'
             WHEN e.entry_kind <> 'grant' AND e.reservation_id IS NULL THEN 'no_reservation_id'
             ELSE 'reservation_missing_or_foreign' END AS reason
      FROM ${S}.ledger_entries e
      LEFT JOIN ${S}.wallets w ON w.user_id = e.user_id
      LEFT JOIN ${S}.ledger_grant_sources g ON g.grant_source_id = e.grant_source_id
      LEFT JOIN ${S}.credit_reservations r ON r.reservation_id = e.reservation_id AND r.user_id = e.user_id
      WHERE w.user_id IS NULL OR (e.entry_kind = 'grant' AND g.grant_source_id IS NULL) OR (e.entry_kind <> 'grant' AND r.reservation_id IS NULL)
      ORDER BY e.created_at, e.entry_id LIMIT $1`, row => ({ userId: row["user_id"], subjectId: row["entry_id"], detail: { entryKind: text(row["entry_kind"]), reason: text(row["reason"]) } }));

    // A constraint or index that exists but is not enforced for every row is not a guard.
    await collect(q, into, "CONSTRAINT_NOT_VALIDATED", `
      SELECT c.conrelid::regclass::text AS table_name, c.conname::text AS name FROM pg_catalog.pg_constraint c JOIN pg_catalog.pg_namespace n ON n.oid = c.connamespace
      WHERE n.nspname = '${S}' AND NOT c.convalidated ORDER BY 1, 2 LIMIT $1`, row => ({ subjectId: `${String(row["table_name"])}.${String(row["name"])}`, detail: {} }));
    await collect(q, into, "INDEX_INVALID", `
      SELECT i.indexrelid::regclass::text AS name FROM pg_catalog.pg_index i JOIN pg_catalog.pg_class c ON c.oid = i.indrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = '${S}' AND (NOT i.indisvalid OR NOT i.indisready) ORDER BY 1 LIMIT $1`, row => ({ subjectId: row["name"], detail: {} }));

    // Row-level security would let the checker's role see a subset of rows; a role or database setting could switch triggers off for a role.
    await collect(q, into, "ROW_SECURITY_ENABLED", `
      SELECT c.relname::text AS name FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = '${S}' AND c.relkind IN ('r', 'p') AND (c.relrowsecurity OR c.relforcerowsecurity)
      UNION SELECT p.polrelid::regclass::text FROM pg_catalog.pg_policy p JOIN pg_catalog.pg_class c ON c.oid = p.polrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = '${S}'
      ORDER BY 1 LIMIT $1`, row => ({ subjectId: row["name"], detail: {} }));
    await collect(q, into, "SESSION_SETTING_OVERRIDE", `
      SELECT coalesce(r.rolname::text, '(all roles)') AS role_name, s.setdatabase::int AS database_oid, setting
      FROM pg_catalog.pg_db_role_setting s LEFT JOIN pg_catalog.pg_roles r ON r.oid = s.setrole, unnest(s.setconfig) AS setting
      WHERE setting ~ '^(session_replication_role|row_security)=' AND (s.setdatabase = 0 OR s.setdatabase = (SELECT d.oid FROM pg_catalog.pg_database d WHERE d.datname = current_database()))
      ORDER BY 1, 3 LIMIT $1`, row => ({ subjectId: `${String(row["role_name"])}:${String(row["setting"])}`, detail: { role: text(row["role_name"]), setting: text(row["setting"]) } }));

    await checkTriggers(q, into);
    await checkFunctions(q, into);
    return { ok: into.findings.length === 0, checkedAt: (at instanceof Date ? at : new Date(String(at))).toISOString(), findings: into.findings, truncated: [...into.truncated] };
  });
}

async function checkTriggers(q: LedgerQueryable, into: Collector) {
  const rows = (await q.query(`
    SELECT c.relname::text AS table_name, t.tgname::text AS name, p.proname::text AS fn, pn.nspname::text AS fn_schema, t.tgtype::int AS tgtype, t.tgenabled::text AS enabled,
      (t.tgconstraint <> 0) AS is_constraint, t.tgdeferrable AS deferrable, t.tginitdeferred AS initially_deferred,
      t.tgnargs::int AS nargs, t.tgattr::text AS attrs, pg_catalog.pg_get_expr(t.tgqual, t.tgrelid) AS qual
    FROM pg_catalog.pg_trigger t
    JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_catalog.pg_proc p ON p.oid = t.tgfoid JOIN pg_catalog.pg_namespace pn ON pn.oid = p.pronamespace
    WHERE n.nspname = '${S}' AND NOT t.tgisinternal ORDER BY c.relname, t.tgname`)).rows;
  const found = new Map(rows.map(r => [`${String(r["table_name"])}.${String(r["name"])}`, r]));
  for (const spec of EXPECTED_TRIGGERS) {
    const key = `${spec.table}.${spec.name}`, row = found.get(key);
    const detail = { table: spec.table, trigger: spec.name };
    if (!row) { into.findings.push({ invariant: "TRIGGER_MISSING", userId: null, subjectId: key, detail }); continue; }
    found.delete(key);
    const enabled = String(row["enabled"]);
    // 'A' fires in every replication role (migration 0013 sets it on every ledger trigger). 'R' (replica only) and 'D' (disabled) leave the ledger
    // unguarded. 'O' (the default mode, what a plain ENABLE TRIGGER restores after a correction) does not fire in replica mode (a replication apply role).
    if (enabled === "O") into.findings.push({ invariant: "TRIGGER_NOT_ALWAYS", userId: null, subjectId: key, detail: { ...detail, state: enabled } });
    else if (enabled !== "A") into.findings.push({ invariant: "TRIGGER_DISABLED", userId: null, subjectId: key, detail: { ...detail, state: enabled } });
    const shapeOk = Number(row["tgtype"]) === tgtypeOf(spec.shape) && String(row["fn"]) === spec.fn && String(row["fn_schema"]) === S && Boolean(row["is_constraint"]) === spec.constraint
      && (!spec.constraint || (row["deferrable"] === true && row["initially_deferred"] === true))
      && Number(row["nargs"]) === 0 && String(row["attrs"]) === "" && (row["qual"] === null || row["qual"] === undefined); // no WHEN clause, no UPDATE OF column list, no arguments: it fires on every row
    if (!shapeOk) into.findings.push({ invariant: "TRIGGER_MISMATCH", userId: null, subjectId: key, detail: { ...detail, function: `${String(row["fn_schema"])}.${String(row["fn"])}`, expectedFunction: `${S}.${spec.fn}` } });
  }
  for (const [key, row] of found) into.findings.push({ invariant: "TRIGGER_UNEXPECTED", userId: null, subjectId: key, detail: { table: text(row["table_name"]), trigger: text(row["name"]) } });
  // A rewrite rule can redirect or swallow a write without any trigger firing.
  for (const row of (await q.query(`SELECT tablename::text AS table_name, rulename::text AS name FROM pg_catalog.pg_rules WHERE schemaname = '${S}' ORDER BY tablename, rulename`)).rows)
    into.findings.push({ invariant: "RULE_UNEXPECTED", userId: null, subjectId: `${String(row["table_name"])}.${String(row["name"])}`, detail: { table: text(row["table_name"]), rule: text(row["name"]) } });
}

async function checkFunctions(q: LedgerQueryable, into: Collector) {
  const rows = (await q.query(`
    SELECT p.proname::text AS name, p.prosecdef AS definer, (coalesce(p.proconfig, '{}'::text[]) @> ARRAY['search_path=pg_catalog, pg_temp']::text[]) AS pinned, md5(p.prosrc) AS body
    FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = '${S}' ORDER BY p.proname`)).rows;
  const present = new Set<string>();
  for (const row of rows) {
    const name = String(row["name"]);
    present.add(name);
    const definer = row["definer"] === true;
    if (definer !== EXPECTED_DEFINERS.has(name)) into.findings.push({ invariant: "FUNCTION_PRIVILEGE_MISMATCH", userId: null, subjectId: name, detail: { securityDefiner: definer, expectedSecurityDefiner: EXPECTED_DEFINERS.has(name) } });
    if (row["pinned"] !== true) into.findings.push({ invariant: "FUNCTION_SEARCH_PATH_UNPINNED", userId: null, subjectId: name, detail: {} });
    const expectedBody = EXPECTED_FUNCTION_BODIES[name];
    if (expectedBody === undefined) into.findings.push({ invariant: "FUNCTION_UNEXPECTED", userId: null, subjectId: name, detail: {} });
    else if (row["body"] !== expectedBody) into.findings.push({ invariant: "FUNCTION_BODY_CHANGED", userId: null, subjectId: name, detail: {} });
  }
  for (const name of Object.keys(EXPECTED_FUNCTION_BODIES)) if (!present.has(name)) into.findings.push({ invariant: "FUNCTION_UNEXPECTED", userId: null, subjectId: name, detail: { missing: true } });
  for (const name of EXPECTED_DEFINERS) if (!present.has(name)) into.findings.push({ invariant: "FUNCTION_PRIVILEGE_MISMATCH", userId: null, subjectId: name, detail: { securityDefiner: null, expectedSecurityDefiner: true } });
}

// ---- orphaned reservations --------------------------------------------------------------------------------------------------

/**
 * ADR-0021 D14, D6. Report-only: never mutates, never releases (a never-dispatched reservation stays `reserved` for a human; Q9),
 * never resolves a hold. `olderThan` is REQUIRED and has no default; anything newer than it is not reported. Classes:
 * `reserved_never_dispatched` (reserved, no workflow reference), `reserved_dispatch_stale` (reserved with a workflow reference, no
 * terminal entry yet), `hold_present` (reconciliation_hold; its age is the hold entry's). Evidence kinds, workflow references and
 * idempotency keys are not read.
 */
export async function findOrphanedReservations(db: LedgerDb, options: FindOrphanedReservationsOptions): Promise<OrphanReport> {
  const olderThan = (options as { olderThan?: unknown } | null | undefined)?.olderThan;
  if (!(olderThan instanceof Date) || Number.isNaN(olderThan.getTime())) throw new LedgerError("INVALID_INPUT"); // before any SQL; there is no default cut-off
  const cutoff = olderThan.toISOString();
  return readSnapshot(db, async q => {
    const rows = (await q.query(`
      WITH hold_at AS (SELECT e.reservation_id, min(e.created_at) AS at FROM ${S}.ledger_entries e WHERE e.entry_kind = 'hold' GROUP BY e.reservation_id)
      SELECT r.reservation_id::text AS reservation_id, r.user_id::text AS user_id, r.operation_id AS operation_id, r.operation_kind AS operation_kind, r.state AS state,
        r.hold_units::text AS hold_units, r.charge_units::text AS charge_units, (r.workflow_ref IS NOT NULL) AS dispatched, r.created_at AS reserved_at,
        CASE WHEN r.state = 'reserved' AND r.workflow_ref IS NULL THEN 'reserved_never_dispatched' WHEN r.state = 'reserved' THEN 'reserved_dispatch_stale' ELSE 'hold_present' END AS orphan_class
      FROM ${S}.credit_reservations r LEFT JOIN hold_at h ON h.reservation_id = r.reservation_id
      WHERE (r.state = 'reserved' AND r.created_at < $1::timestamptz) OR (r.state = 'reconciliation_hold' AND coalesce(h.at, r.created_at) < $1::timestamptz)
      ORDER BY r.created_at, r.reservation_id LIMIT $2`, [cutoff, MAX_FINDINGS_PER_CHECK + 1])).rows;
    return {
      olderThan: cutoff,
      truncated: rows.length > MAX_FINDINGS_PER_CHECK,
      orphans: rows.slice(0, MAX_FINDINGS_PER_CHECK).map((row): OrphanedReservation => ({
        reservationId: String(row["reservation_id"]), userId: String(row["user_id"]), operationId: String(row["operation_id"]), operationKind: String(row["operation_kind"]),
        state: row["state"] === "reserved" ? "reserved" : "reconciliation_hold", orphanClass: String(row["orphan_class"]) as OrphanClass,
        holdUnits: parseSafeUnits(row["hold_units"]), chargeUnits: parseSafeUnits(row["charge_units"]), dispatched: row["dispatched"] === true,
        reservedAt: (row["reserved_at"] as Date).toISOString(),
      })),
    };
  });
}

// ---- SA10 read adapters for the support reconciliation ports (ADR-0027 SA10 addendum) ----------------------------------------------------

/**
 * The shape the support reconciliation library's `OrphanFinderPort` asks for. The library imports no ledger module (ledger isolation, ADR-0021 D13 and S6),
 * so the production wiring is `orphanFinderPort(ledgerReadDb)` here, over a connection of the S8 checker role (ADR-0021 S9 grants proposal: USAGE on
 * vynvori_ledger, SELECT on the ledger tables, no write privilege, no vendor-cost privilege). It reports and repairs nothing: it is exactly
 * `findOrphanedReservations`, with the cut-off still REQUIRED (no default) and the page cap still reported as `truncated`.
 */
export interface OrphanFinderAdapter {
  findOrphans(olderThan: Date): Promise<{ readonly orphans: readonly OrphanedReservation[]; readonly truncated: boolean }>;
}
export function orphanFinderPort(db: LedgerDb): OrphanFinderAdapter {
  return Object.freeze({
    findOrphans: async (olderThan: Date) => {
      const report = await findOrphanedReservations(db, { olderThan });
      return { orphans: report.orphans, truncated: report.truncated };
    },
  });
}

/** The owner's own reservation amounts for one operation, in credit units (never money), already classified. */
export interface OwnerReservationAmounts {
  /** Units frozen on the owner's reservations of this operation that are still waiting for a human resolution. */
  readonly heldUnits: number;
  /** Units actually consumed by the owner's settled reservations of this operation (the frozen charge, never an inferred vendor amount). */
  readonly settledUnits: number;
  /** Units returned to the owner's available balance: the unused part of a settled hold plus every released reservation. */
  readonly releasedUnits: number;
}
const OWNER_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const OPERATION_ID_SHAPE = /^[A-Za-z0-9._:-]{1,128}$/;

/**
 * Owner-scoped read for the customer's hold view: three sums over the reservations of ONE user and ONE operation, computed by the database in one
 * READ ONLY snapshot. Scoped by BOTH the owner id and the operation id, so another customer's reservation for the same operation id can never be
 * counted. A reservation in any other state (not yet dispatched, an operator remedy) contributes nothing, so the answer never claims an outcome that
 * has not happened. It reads no vendor cost, takes no row lock and calls no ledger command. Invalid ids are rejected before any SQL.
 *
 * PRIVILEGE (security review SA10, MEDIUM): it needs SELECT on `credit_reservations` for exactly five columns (user_id, operation_id, state, hold_units,
 * charge_units) and nothing else. The customer hold view must therefore NOT be wired over the S8 checker role (which reads eleven ledger tables, so a bug
 * in a customer path would expose every customer's wallet and entries): give it a narrow reservations-only reader (proposed for the SA13 grants).
 * The call costs four round trips (the snapshot wrapper); acceptable for a staff or per-case view, not for a hot path.
 */
export async function ownerReservationAmounts(db: LedgerDb, ownerUserId: string, operationId: string): Promise<OwnerReservationAmounts> {
  if (typeof ownerUserId !== "string" || !OWNER_UUID.test(ownerUserId) || typeof operationId !== "string" || !OPERATION_ID_SHAPE.test(operationId)) throw new LedgerError("INVALID_INPUT");
  return readSnapshot(db, async q => {
    const row = (await q.query(`
      SELECT coalesce(sum(r.hold_units) FILTER (WHERE r.state = 'reconciliation_hold'), 0)::text AS held_units,
        coalesce(sum(r.charge_units) FILTER (WHERE r.state = 'settled'), 0)::text AS settled_units,
        (coalesce(sum(r.hold_units - r.charge_units) FILTER (WHERE r.state = 'settled'), 0) + coalesce(sum(r.hold_units) FILTER (WHERE r.state = 'released'), 0))::text AS released_units
      FROM ${S}.credit_reservations r WHERE r.user_id = $1::uuid AND r.operation_id = $2`, [ownerUserId, operationId])).rows[0];
    if (!row) throw new LedgerError("DATABASE_ERROR");
    return { heldUnits: parseSafeUnits(row["held_units"]), settledUnits: parseSafeUnits(row["settled_units"]), releasedUnits: parseSafeUnits(row["released_units"]) };
  });
}
