/**
 * Payments P6 (ADR-0029 D10): POST /admin/vynvori/payments/reconcile runs one bounded payments reconciliation pass. Native
 * Medusa admin authentication applies before this route (an operator user). It answers 404 off the commerce sandbox Medusa
 * (`M4_MEDUSA_COMMERCE_SANDBOX` exactly "true"), so it never runs against a live account. Every option is required and none has
 * a default. The answer lists findings with Medusa, Stripe and relics ids and codes only: no amount of money, key, secret,
 * client secret, account balance or card detail.
 */
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http";
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils";
import { getSmallestUnit } from "@medusajs/payment-stripe/dist/utils/get-smallest-unit";
import { RelicsClient, type RelicsClientConfig } from "../../../../../modules/ctokens/relics-client";
import VynvoriStripeProviderService, { type VynvoriStripeOptions } from "../../../../../modules/vynvori-stripe/service";
import { CARD_PROVIDER_ID, CARD_PROVIDER_REGISTRATION_ID, CTOKENS_PROVIDER_ID, CTOKENS_PROVIDER_REGISTRATION_ID, paymentProviderRegistrations } from "../../../../../payments/providers";
import { DISPUTE_MARKER_KEY, MIN_ORPHAN_AGE_SECONDS, reconcilePayments, type MedusaReconcilePort, type PaymentRow, type RelicsReconcilePort, type SessionRow } from "../../../../../payments/reconcile";

type Row = Record<string, unknown>;
type Query = { graph(config: { entity: string; fields: string[]; filters: Record<string, unknown>; pagination?: Record<string, unknown> }): Promise<{ data: unknown[] }> };
type PaymentModule = {
  updatePayment(data: { id: string; metadata: Record<string, unknown> }): Promise<unknown>;
  retrievePayment(id: string, config: { select: string[] }): Promise<{ metadata?: Record<string, unknown> | null }>;
};

const MAX_WINDOW_DAYS = 180;
const BODY_KEYS = "maxPages,minAgeSeconds,mode,pageSize,refreshSeconds,since";

export type ReconcileBody = { mode: "report" | "apply"; since: Date; minAgeSeconds: number; maxPages: number; pageSize: number; refreshSeconds: number };
/**
 * Strict body: exactly six keys, bounded integers, a window of at most 180 days that ends before now. `minAgeSeconds` has a
 * floor (MIN_ORPHAN_AGE_SECONDS) so a checkout still completing is never taken for an orphan (security review P6 MEDIUM 3).
 */
export function parseReconcileBody(body: unknown, now: Date): ReconcileBody | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const value = body as Row;
  if (Object.keys(value).sort().join(",") !== BODY_KEYS) return null;
  const whole = (raw: unknown, max: number) => (typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 1 && raw <= max ? raw : null);
  const minAgeSeconds = whole(value.minAgeSeconds, 7 * 86_400), maxPages = whole(value.maxPages, 100), pageSize = whole(value.pageSize, 500);
  const refreshSeconds = whole(value.refreshSeconds, 30 * 86_400);
  if (value.mode !== "report" && value.mode !== "apply") return null;
  if (typeof value.since !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/.test(value.since)) return null;
  const since = new Date(value.since);
  if (Number.isNaN(since.getTime()) || since >= now || now.getTime() - since.getTime() > MAX_WINDOW_DAYS * 86_400_000) return null;
  if (minAgeSeconds === null || minAgeSeconds < MIN_ORPHAN_AGE_SECONDS || maxPages === null || pageSize === null || refreshSeconds === null) return null;
  return { mode: value.mode, since, minAgeSeconds, maxPages, pageSize, refreshSeconds };
}

const rows = (value: unknown): Row[] => (Array.isArray(value) ? value.filter((item): item is Row => !!item && typeof item === "object") : []);
const date = (value: unknown) => new Date(value instanceof Date ? value.getTime() : String(value));
const amount = (value: unknown): unknown => (value !== null && typeof value === "object" && "numeric" in (value as Row) ? (value as { numeric: unknown }).numeric : value);
const minor = (value: unknown, currency: string) => getSmallestUnit(amount(value) as number, currency);
const PROVIDERS = [CARD_PROVIDER_ID, CTOKENS_PROVIDER_ID];

/** Medusa's side of the pass, over Query (reads) and the payment module (the dispute marker, the one write). */
export function medusaReconcilePort(query: Query, payments: PaymentModule): MedusaReconcilePort {
  return {
    async sessionsWithoutPayment(since, limit) {
      const { data } = await query.graph({
        entity: "payment_session", fields: ["id", "provider_id", "status", "created_at", "data", "payment.id"],
        filters: { provider_id: PROVIDERS, created_at: { $gte: since.toISOString() } }, pagination: { take: limit + 1, order: { created_at: "ASC" } },
      });
      const all = rows(data);
      const sessions: SessionRow[] = all.slice(0, limit).filter(row => !(row.payment && typeof row.payment === "object" && (row.payment as Row).id))
        .map(row => ({ id: String(row.id), providerId: String(row.provider_id), status: String(row.status), createdAt: date(row.created_at), data: row.data }));
      return { rows: sessions, complete: all.length <= limit };
    },
    async payments(since, limit) {
      const { data } = await query.graph({
        entity: "payment",
        fields: ["id", "provider_id", "currency_code", "canceled_at", "created_at", "data", "metadata", "payment_session.id", "captures.amount", "refunds.amount", "refunds.status"],
        filters: { provider_id: PROVIDERS, created_at: { $gte: since.toISOString() } }, pagination: { take: limit + 1, order: { created_at: "ASC" } },
      });
      const all = rows(data);
      const mapped: PaymentRow[] = all.slice(0, limit).map(row => {
        const currency = String(row.currency_code ?? "").toLowerCase();
        const session = row.payment_session as Row | null | undefined;
        return {
          id: String(row.id), providerId: String(row.provider_id), sessionId: session && typeof session.id === "string" ? session.id : null, currency,
          capturedMinor: rows(row.captures).reduce((sum, capture) => sum + minor(capture.amount, currency), 0),
          // Only refunds that went through count; a pending one is still with the provider, a failed one moved nothing.
          refundedMinor: rows(row.refunds).filter(refund => refund.status === undefined || refund.status === null || refund.status === "succeeded")
            .reduce((sum, refund) => sum + minor(refund.amount, currency), 0),
          canceled: row.canceled_at !== null && row.canceled_at !== undefined, createdAt: date(row.created_at), data: row.data,
          metadata: row.metadata && typeof row.metadata === "object" && !Array.isArray(row.metadata) ? (row.metadata as Record<string, unknown>) : null,
        };
      });
      return { rows: mapped, complete: all.length <= limit };
    },
    async writeDisputeMarker(paymentId, marker) {
      // Re-read just before the write, so another metadata key written since the listing is kept (review P6 LOW 8).
      const current = await payments.retrievePayment(paymentId, { select: ["id", "metadata"] });
      await payments.updatePayment({ id: paymentId, metadata: { ...(current.metadata ?? {}), [DISPUTE_MARKER_KEY]: marker } });
    },
    async sessionHasPayment(sessionId) {
      const { data } = await query.graph({ entity: "payment_session", fields: ["id", "payment.id"], filters: { id: sessionId } });
      const row = rows(data)[0];
      // Unreadable counts as "has a payment": the pass then leaves the hold alone.
      return !row || Boolean(row.payment && typeof row.payment === "object" && (row.payment as Row).id);
    },
  };
}

export function relicsReconcilePort(config: RelicsClientConfig): RelicsReconcilePort {
  const client = new RelicsClient(config);
  return {
    replayAuthorize: input => client.authorize(input),
    reverse: (authorizationId, reversalReference) => client.reverse(authorizationId, { reversalReference }),
  };
}

export async function POST(req: MedusaRequest, res: MedusaResponse) {
  res.setHeader("Cache-Control", "no-store");
  if (process.env.M4_MEDUSA_COMMERCE_SANDBOX !== "true") return res.status(404).json({ code: "NOT_FOUND" });
  // A signed-in admin user only (not a secret API key), and a JSON body only (review P6 MEDIUM 6, LOW 11).
  const auth = (req as unknown as { auth_context?: { actor_type?: unknown } }).auth_context;
  if (auth?.actor_type !== "user") return res.status(401).json({ code: "UNAUTHORIZED" });
  if (!String(req.headers?.["content-type"] ?? "").toLowerCase().startsWith("application/json")) return res.status(415).json({ code: "JSON_ONLY" });
  const now = new Date();
  const body = parseReconcileBody(req.body, now);
  if (!body) return res.status(400).json({ code: "INVALID_INPUT" });
  let registrations;
  try { registrations = paymentProviderRegistrations(process.env); } catch { return res.status(503).json({ code: "PAYMENTS_NOT_CONFIGURED" }); }
  const card = registrations.find(entry => entry.id === CARD_PROVIDER_REGISTRATION_ID);
  const ctokens = registrations.find(entry => entry.id === CTOKENS_PROVIDER_REGISTRATION_ID);
  const logger = req.scope.resolve(ContainerRegistrationKeys.LOGGER);
  const stripe = card ? new VynvoriStripeProviderService({ logger }, card.options as unknown as VynvoriStripeOptions).reconcilePort() : undefined;
  const relics = ctokens ? relicsReconcilePort((ctokens.options as { relics: RelicsClientConfig }).relics) : undefined;
  const medusa = medusaReconcilePort(req.scope.resolve<Query>(ContainerRegistrationKeys.QUERY), req.scope.resolve<PaymentModule>(Modules.PAYMENT));
  try {
    const report = await reconcilePayments({ medusa, stripe, relics }, { ...body, now });
    return res.json({ version: 1, ...report });
  } catch {
    return res.status(503).json({ code: "RECONCILE_FAILED" });
  }
}
