import "server-only";
import type { Query } from "./production-jobs";
import { REF, UUID, CODE } from "./production-jobs";

/**
 * Shipping rate tables (M5 S13; ADR-0031 D16 and the S13 addendum). It talks to production 0006 (`vynvori_production.shipping_rate_tables`
 * and `shipping_rate_table_events`) through definer commands only: this module never inserts, updates or deletes a table.
 *
 * Rules this module cannot loosen:
 *  - A table version is immutable once stored. It carries a source reference, its author, an effective window and an EXPIRY (a table
 *    without an expiry is refused). The payload's SHA-256 is computed by the database from the stored jsonb.
 *  - Approval is a second human act: an administrator who is not the author, before expiry. Revocation is append-only history.
 *  - The ACTIVE table of a region is the highest non-draft version that has started at the time asked, and only if it is approved and
 *    not yet expired (a newer revoked or expired version closes the region; it never falls back to an older table). No active table means the
 *    region is CLOSED; this module returns the region's best row so the caller can say why, and `shippingRegionReadiness` in
 *    packages/commerce re-checks every condition (it never trusts the database's choice alone).
 *  - The payload is validated in full by `parseShippingRateTable` (packages/commerce) BEFORE it is stored and AFTER it is loaded; the
 *    database checks only schema version and region, so an invalid payload that was stored anyway fails closed at readiness.
 *
 * No value has a default and nothing is read from the environment. The caller supplies a `query` (a pg Pool or PoolClient).
 */
export const SHIPPING_REFUSAL_CODES = Object.freeze([
  "ACTOR_NOT_ALLOWED", "BINDING_INVALID", "CONSENT_INVALID", "EVIDENCE_REQUIRED", "FLAG_CLOSED", "INPUT_INVALID", "JOB_STATE_INVALID", "LINE_SET_MISMATCH",
  "NOT_FOUND", "ON_HOLD", "REASON_REQUIRED", "REGION_CLOSED", "REPLAY_CONTENT_MISMATCH", "STATE_CONFLICT", "TABLE_EXPIRED", "TABLE_MISMATCH", "TRIGGER_NOT_MET",
] as const);
export type ShippingRefusalCode = (typeof SHIPPING_REFUSAL_CODES)[number];
const KNOWN = new Set<string>(SHIPPING_REFUSAL_CODES);

export class ShippingStoreError extends Error {
  constructor(readonly code: ShippingRefusalCode) { super(code); this.name = "ShippingStoreError"; }
}

/** Maps the definers' deliberate refusals to typed errors; anything else (a guard trigger, a dropped connection) is rethrown unchanged. */
export function mapShippingError(error: unknown): never {
  if (error instanceof ShippingStoreError) throw error;
  const { code, message } = (error ?? {}) as { code?: string; message?: string };
  if (code === "P0002" && message === "NOT_FOUND") throw new ShippingStoreError("NOT_FOUND");
  if ((code === "23514" || code === "23505") && typeof message === "string" && KNOWN.has(message)) throw new ShippingStoreError(message as ShippingRefusalCode);
  // A table CHECK, a unique index, a foreign key or a bad cast refusing caller input: the input is invalid and nothing was written.
  if (code === "23514" || code === "23505" || code === "23503" || code === "22P02" || code === "22023") throw new ShippingStoreError("INPUT_INVALID");
  throw error;
}
export const requireShipping = (ok: boolean) => { if (!ok) throw new ShippingStoreError("INPUT_INVALID"); };
export async function callShipping<T>(db: Query, text: string, values: unknown[], pick: (row: Record<string, unknown>) => T): Promise<T> {
  try {
    const row = (await db.query(text, values)).rows[0];
    if (!row) throw new ShippingStoreError("NOT_FOUND");
    return pick(row);
  } catch (error) { return mapShippingError(error); }
}
export const iso = (value: unknown) => (value instanceof Date ? value.toISOString() : String(value));
export const STOREFRONT = /^[a-z][a-z0-9-]{1,30}$/;
export const OPS_ROLES = new Set(["fulfilment_operator", "administrator"]);

export type ShippingRegion = "US" | "AU";
/** The same shape `shippingRegionReadiness` (packages/commerce) takes as `table`. */
export type RateTableView = Readonly<{
  tableId: string; tableVersion: number; region: ShippingRegion; approvalStatus: "draft" | "approved" | "revoked";
  effectiveFrom: string; expiresAt: string; verifiedBy: string | null; verifiedAt: string | null; payloadSha256: string; payload: unknown;
  storefrontId: string; source: string; authoredBy: string;
}>;

export type CreateRateTableInput = Readonly<{
  tableId: string; storefrontId: string; region: ShippingRegion;
  /** Already validated by `parseShippingRateTable`. */
  payload: Readonly<Record<string, unknown>>;
  source: string; effectiveFrom: string; expiresAt: string; actorUserId: string; actorRole: string;
}>;

const validTime = (value: string) => typeof value === "string" && !Number.isNaN(Date.parse(value));

export async function createShippingRateTable(db: Query, input: CreateRateTableInput): Promise<Readonly<{ tableId: string; tableVersion: number; payloadSha256: string; created: boolean }>> {
  requireShipping(UUID.test(input.tableId) && STOREFRONT.test(input.storefrontId) && (input.region === "US" || input.region === "AU") && REF.test(input.source)
    && UUID.test(input.actorUserId) && validTime(input.effectiveFrom) && validTime(input.expiresAt) && OPS_ROLES.has(input.actorRole)
    && typeof input.payload === "object" && input.payload !== null && !Array.isArray(input.payload));
  return callShipping(db, "SELECT out_table_id, out_table_version, out_payload_sha256, out_created FROM vynvori_production.create_shipping_rate_table($1,$2,$3,$4::jsonb,$5,$6::timestamptz,$7::timestamptz,$8,$9)",
    [input.tableId, input.storefrontId, input.region, JSON.stringify(input.payload), input.source, input.effectiveFrom, input.expiresAt, input.actorUserId, input.actorRole],
    row => ({ tableId: String(row.out_table_id), tableVersion: Number(row.out_table_version), payloadSha256: String(row.out_payload_sha256), created: row.out_created === true }));
}

/** Admin verification (administrator, not the author, before expiry). `true` first time, `false` for a replay by the same verifier. */
export async function approveShippingRateTable(db: Query, input: Readonly<{ tableId: string; actorUserId: string; actorRole: string; evidenceRef: string }>): Promise<boolean> {
  requireShipping(UUID.test(input.tableId) && UUID.test(input.actorUserId) && REF.test(input.evidenceRef));
  return callShipping(db, "SELECT vynvori_production.approve_shipping_rate_table($1,$2,$3,$4) AS changed", [input.tableId, input.actorUserId, input.actorRole, input.evidenceRef], row => row.changed === true);
}

export async function revokeShippingRateTable(db: Query, input: Readonly<{ tableId: string; actorUserId: string; actorRole: string; reasonCode: string; evidenceRef: string }>): Promise<boolean> {
  requireShipping(UUID.test(input.tableId) && UUID.test(input.actorUserId) && CODE.test(input.reasonCode) && REF.test(input.evidenceRef));
  return callShipping(db, "SELECT vynvori_production.revoke_shipping_rate_table($1,$2,$3,$4,$5) AS changed", [input.tableId, input.actorUserId, input.actorRole, input.reasonCode, input.evidenceRef], row => row.changed === true);
}

const view = (row: Record<string, unknown>): RateTableView => ({
  tableId: String(row.id), tableVersion: Number(row.table_version), region: row.region as ShippingRegion, approvalStatus: row.approval_status as RateTableView["approvalStatus"],
  effectiveFrom: iso(row.effective_from), expiresAt: iso(row.expires_at), verifiedBy: row.verified_by === null ? null : String(row.verified_by),
  verifiedAt: row.verified_at === null ? null : iso(row.verified_at), payloadSha256: String(row.payload_sha256), payload: row.payload,
  storefrontId: String(row.storefront_id), source: String(row.source), authoredBy: String(row.authored_by),
});
const COLUMNS = "id, storefront_id, region, table_version, payload, payload_sha256, source, authored_by, effective_from, expires_at, approval_status, verified_by, verified_at";

export async function getShippingRateTable(db: Query, tableId: string): Promise<RateTableView | null> {
  requireShipping(UUID.test(tableId));
  const row = (await db.query(`SELECT ${COLUMNS} FROM vynvori_production.shipping_rate_tables WHERE id = $1`, [tableId])).rows[0];
  return row ? view(row) : null;
}

/**
 * The row to hand `shippingRegionReadiness`: the ACTIVE table of the region at `at`, and when there is none, the region's
 * highest-version row of ANY status (so the answer can be "revoked", "expired", "not effective yet" or "not approved", and a newer
 * revoked or draft version never lets an older approved one answer). `null` means the region has no table at all.
 */
export async function getShippingRegionTable(db: Query, storefrontId: string, region: ShippingRegion, at: string): Promise<RateTableView | null> {
  requireShipping(STOREFRONT.test(storefrontId) && (region === "US" || region === "AU") && validTime(at));
  const active = (await db.query("SELECT table_id FROM vynvori_production.active_shipping_rate_table($1,$2,$3::timestamptz)", [storefrontId, region, at])).rows[0];
  if (active) return getShippingRateTable(db, String(active.table_id));
  const best = (await db.query(`SELECT ${COLUMNS} FROM vynvori_production.shipping_rate_tables WHERE storefront_id = $1 AND region = $2 ORDER BY table_version DESC LIMIT 1`, [storefrontId, region])).rows[0];
  return best ? view(best) : null;
}
