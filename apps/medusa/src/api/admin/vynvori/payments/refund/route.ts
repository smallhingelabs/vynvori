/**
 * Payments P6 (ADR-0029 D5): POST /admin/vynvori/payments/refund, the operator refund command. Native Medusa admin
 * authentication applies before this route; the refund records the operator's user id as `created_by`. It answers 404 off the
 * commerce sandbox Medusa (`M4_MEDUSA_COMMERCE_SANDBOX` exactly "true"): card is Stripe test mode there and ctokens a
 * development relics, so it never moves live money. `planRefund` decides under one lock per order; Medusa's refund workflow
 * then refunds the same tender with the operator key `vyn-op:<key>` (its own row lock re-checks the captured total). A refused
 * or failed refund answers a code only (a failure is REFUND_OUTCOME_UNKNOWN); the provider has already raised its finding. No retry
 * happens here.
 */
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http";
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils";
import { refundPaymentWorkflow } from "@medusajs/medusa/core-flows";
import { getSmallestUnit } from "@medusajs/payment-stripe/dist/utils/get-smallest-unit";
import { minorToMajor } from "../../../../../commerce/commerce-quote-core";
import { parseRefundInput, planRefund, refundIdempotencyKey, RELEASE_MARKER_KEY, type RefundOrderView } from "../../../../../payments/refund";

type Row = Record<string, unknown>;
type Query = { graph(config: { entity: string; fields: string[]; filters: Record<string, unknown>; withDeleted?: boolean }): Promise<{ data: unknown[] }> };
type Locks = { execute<T>(keys: string | string[], job: () => Promise<T>, args?: { timeout?: number }): Promise<T> };

const LOCK_TIMEOUT_SECONDS = 10;
const rows = (value: unknown): Row[] => (Array.isArray(value) ? value.filter((item): item is Row => !!item && typeof item === "object") : []);
const amount = (value: unknown): unknown => (value !== null && typeof value === "object" && "numeric" in (value as Row) ? (value as { numeric: unknown }).numeric : value);

/** Reads the order, its payments and their refunds (failed, soft-deleted ones included), and every refund carrying the key. */
export async function readRefundOrder(query: Query, orderId: string, idempotencyKey: string): Promise<RefundOrderView | null> {
  const { data: [order] } = await query.graph({
    entity: "order", fields: ["id", "currency_code", "metadata", "payment_collections.payments.id", "payment_collections.payments.provider_id",
      "payment_collections.payments.canceled_at", "payment_collections.payments.captures.amount"],
    filters: { id: orderId },
  });
  if (!order || typeof order !== "object") return null;
  const row = order as Row;
  const currency = String(row.currency_code ?? "").toLowerCase();
  const paymentRows = rows(row.payment_collections).flatMap(collection => rows(collection.payments));
  const ids = paymentRows.map(payment => String(payment.id));
  const { data: refundRows } = ids.length === 0 ? { data: [] as unknown[] } : await query.graph({
    entity: "refund", fields: ["id", "payment_id", "amount", "idempotency_key", "status", "deleted_at", "created_at"], filters: { payment_id: ids }, withDeleted: true,
  });
  const { data: keyRows } = await query.graph({ entity: "refund", fields: ["id", "payment_id"], filters: { idempotency_key: idempotencyKey }, withDeleted: true });
  const metadata = row.metadata && typeof row.metadata === "object" ? (row.metadata as Row) : {};
  return {
    id: String(row.id), currency, releaseMarked: metadata[RELEASE_MARKER_KEY] !== undefined && metadata[RELEASE_MARKER_KEY] !== null,
    keyHolders: rows(keyRows).map(refund => String(refund.payment_id)),
    payments: paymentRows.map(payment => ({
      id: String(payment.id), providerId: String(payment.provider_id), canceled: payment.canceled_at !== null && payment.canceled_at !== undefined,
      capturedMinor: rows(payment.captures).reduce((sum, capture) => sum + getSmallestUnit(amount(capture.amount) as number, currency), 0),
      refunds: rows(refundRows).filter(refund => refund.payment_id === payment.id).map(refund => ({
        id: String(refund.id), amountMinor: getSmallestUnit(amount(refund.amount) as number, currency),
        idempotencyKey: typeof refund.idempotency_key === "string" ? refund.idempotency_key : null,
        status: typeof refund.status === "string" ? refund.status : null, deleted: refund.deleted_at !== null && refund.deleted_at !== undefined,
        createdAt: new Date(String(refund.created_at instanceof Date ? refund.created_at.toISOString() : refund.created_at)),
      })),
    })),
  };
}

export async function POST(req: MedusaRequest, res: MedusaResponse) {
  res.setHeader("Cache-Control", "no-store");
  if (process.env.M4_MEDUSA_COMMERCE_SANDBOX !== "true") return res.status(404).json({ code: "NOT_FOUND" });
  const actorId = (req as unknown as { auth_context?: { actor_id?: unknown; actor_type?: unknown } }).auth_context;
  if (actorId?.actor_type !== "user" || typeof actorId.actor_id !== "string") return res.status(401).json({ code: "UNAUTHORIZED" });
  if (!String(req.headers?.["content-type"] ?? "").toLowerCase().startsWith("application/json")) return res.status(415).json({ code: "JSON_ONLY" });
  const input = parseRefundInput(req.body);
  if (!input) return res.status(400).json({ code: "INVALID_INPUT" });
  const query = req.scope.resolve<Query>(ContainerRegistrationKeys.QUERY);
  const locks = req.scope.resolve<Locks>(Modules.LOCKING);
  const key = refundIdempotencyKey(input.operatorKey);
  try {
    // One lock per order and one per operator key, so the same key cannot run on two orders at once (review P6 LOW 10).
    const answer = await locks.execute([`vynvori:payments-refund:${input.orderId}`, `vynvori:payments-refund-key:${input.operatorKey}`], async () => {
      const order = await readRefundOrder(query, input.orderId, key);
      const plan = planRefund(order, input, new Date());
      if (plan.kind === "refuse") return { status: plan.code === "ORDER_NOT_FOUND" ? 404 : 409, body: { code: plan.code } };
      if (plan.kind === "replay") return { status: 200, body: { code: "REPLAYED", paymentId: plan.paymentId, refundId: plan.refundId } };
      try {
        await refundPaymentWorkflow(req.scope).run({
          input: { payment_id: plan.paymentId, amount: minorToMajor(plan.amountMinor, order!.currency), note: plan.note, created_by: actorId.actor_id as string, idempotency_key: plan.idempotencyKey },
        });
      } catch {
        // The provider may or may not have moved the money (a timeout looks the same as a refusal here). Only the same key may
        // be tried again: Medusa resumes that refund with the same provider key (review P6 MEDIUM 5).
        return { status: 409, body: { code: "REFUND_OUTCOME_UNKNOWN", retry: "same operator key only; check Stripe or relics first" } };
      }
      const after = await readRefundOrder(query, input.orderId, key);
      const refund = after?.payments.flatMap(payment => payment.refunds).find(row => row.idempotencyKey === plan.idempotencyKey && !row.deleted);
      return { status: 200, body: { code: "REFUNDED", paymentId: plan.paymentId, refundId: refund?.id ?? null } };
    }, { timeout: LOCK_TIMEOUT_SECONDS });
    return res.status(answer.status).json(answer.body);
  } catch {
    return res.status(503).json({ code: "REFUND_UNAVAILABLE" });
  }
}
