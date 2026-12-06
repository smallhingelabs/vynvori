/**
 * M4 S9 changed-orders route (ADR-0030 S9): POST /vynvori/internal/orders/changed with body
 * {"afterUpdatedAt": ISO or "", "afterId": "order_..." or "", "limit": "1".."500"}. Returns only order ids and their update
 * last-activity times, ordered by (activity millisecond, id), strictly after the cursor. Same service proof and refusals as the read route.
 * The page size is the caller's configured value (M4_RECONCILE_PAGE_SIZE); this route only bounds it.
 */
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http";
import { ContainerRegistrationKeys } from "@medusajs/framework/utils";
import { serviceReadSettings, type ServiceReadSettings } from "../../../../../commerce/service-read";

export const SERVICE_CHANGED_PATH = "/vynvori/internal/orders/changed";
/** Technical bound only (response size), not a product value: the caller's page size must fit under it. */
const MAX_PAGE = 500;
let cached: { settings: ServiceReadSettings | null } | undefined;
function settings(): ServiceReadSettings | null {
  if (!cached) { try { cached = { settings: serviceReadSettings(process.env) }; } catch { cached = { settings: null }; } }
  return cached.settings;
}
export function resetServiceChangedSettingsForTests() { cached = undefined; }

/** Medusa's own database connection (knex), read-only use: Medusa reading its own order table, never packages/db. */
type Knex = { raw(sql: string, bindings: readonly unknown[]): Promise<{ rows: unknown[] }> };
/**
 * The order table keeps microseconds; the cursor is milliseconds (the contract's ISO form). Comparing and ordering on the value
 * truncated to milliseconds, with the id as the tie-break, makes the page order and the cursor exact: no row is skipped and no
 * row is returned again (a microsecond comparison would re-return the cursor's own row and stall the reconciler).
 */
/**
 * An order's last ACTIVITY, not just its row's updated_at: harness fact s9.capture_moves_order_updated_at showed that a capture
 * after placement leaves order.updated_at unchanged, so a pull keyed on the order row alone would never see a late capture whose
 * push hint was lost. Activity is the latest of the order row, its live payments' rows, and their captures and refunds (Medusa
 * 2.23.1 tables, pinned by the S9 harness probe; recheck at every Medusa upgrade, ADR-0030 S9 addendum).
 */
const ACTIVITY = `WITH activity AS (
  SELECT o.id, date_trunc('milliseconds', GREATEST(o.updated_at, COALESCE((
    SELECT max(GREATEST(p.updated_at, COALESCE(c.last_at, p.updated_at), COALESCE(r.last_at, p.updated_at)))
    FROM order_payment_collection opc
    JOIN payment p ON p.payment_collection_id = opc.payment_collection_id AND p.deleted_at IS NULL
    LEFT JOIN LATERAL (SELECT max(created_at) AS last_at FROM capture WHERE payment_id = p.id AND deleted_at IS NULL) c ON true
    LEFT JOIN LATERAL (SELECT max(created_at) AS last_at FROM refund WHERE payment_id = p.id AND deleted_at IS NULL) r ON true
    WHERE opc.order_id = o.id AND opc.deleted_at IS NULL), o.updated_at))) AS updated_ms
  FROM "order" o WHERE o.deleted_at IS NULL)`;
const PAGE_ORDER = "ORDER BY updated_ms ASC, id ASC LIMIT ?";
/** Knex positional bindings (`?`). First page: no cursor. Later pages: strictly after (activity millisecond, id). */
export const CHANGED_FIRST_SQL = `${ACTIVITY} SELECT id, updated_ms FROM activity ${PAGE_ORDER}`;
export const CHANGED_AFTER_SQL = `${ACTIVITY} SELECT id, updated_ms FROM activity WHERE (updated_ms, id) > (?::timestamptz, ?::text) ${PAGE_ORDER}`;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

export async function POST(req: MedusaRequest, res: MedusaResponse) {
  res.setHeader("Cache-Control", "no-store"); res.setHeader("Referrer-Policy", "no-referrer");
  const absent = () => res.status(404).json({ code: "NOT_FOUND" });
  const config = settings();
  if (!config) return absent();
  if (req.originalUrl !== SERVICE_CHANGED_PATH || req.headers.origin !== undefined || req.headers.cookie !== undefined || !req.is("application/json")) return absent();
  const body = req.body as Record<string, unknown> | undefined;
  if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).sort().join(",") !== "afterId,afterUpdatedAt,limit") return absent();
  const { afterUpdatedAt, afterId, limit } = body;
  if (typeof afterUpdatedAt !== "string" || typeof afterId !== "string" || typeof limit !== "string") return absent();
  if (!(afterUpdatedAt === "" ? afterId === "" : ISO.test(afterUpdatedAt) && /^order_[A-Za-z0-9]{1,64}$/.test(afterId)) || !/^[1-9][0-9]{0,2}$/.test(limit) || Number(limit) > MAX_PAGE) return absent();
  const proof = req.headers["x-vynvori-service"];
  if (typeof proof !== "string" || !config.proof.verify(proof, SERVICE_CHANGED_PATH, { afterUpdatedAt, afterId, limit })) return absent();
  const take = Number(limit);
  try {
    const knex = req.scope.resolve<Knex>(ContainerRegistrationKeys.PG_CONNECTION);
    const data = (afterUpdatedAt === "" ? await knex.raw(CHANGED_FIRST_SQL, [take + 1]) : await knex.raw(CHANGED_AFTER_SQL, [afterUpdatedAt, afterId, take + 1])).rows;
    const orders = data.slice(0, take).map(row => {
      const record = row as Record<string, unknown>, updated = record.updated_ms instanceof Date ? record.updated_ms : new Date(String(record.updated_ms));
      if (typeof record.id !== "string" || !/^order_[A-Za-z0-9]{1,64}$/.test(record.id) || Number.isNaN(updated.getTime())) throw new Error();
      return { orderId: record.id, updatedAt: updated.toISOString() };
    });
    return res.status(200).json({ orders, hasMore: data.length > take });
  } catch { return res.status(503).json({ code: "UNAVAILABLE" }); }
}
