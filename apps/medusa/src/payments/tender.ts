// Payments P5a (ADR-0029 D1, D4, D5): the tender a customer picks at checkout, and the provider input the payment-session
// route builds for it. The browser names only a tender from the closed set; every value the provider reads is built here
// from server data: the brand from the cart's sales channel, the Portal identity from the live-verified bridge, and the
// ctokens already spent today from Medusa's own captured ctokens payments. Nothing here opens a flag or a gate.
import { toCtokens } from "../modules/ctokens/service";
import { PAYMENT_BRAND_IDS, type PaymentBrandId } from "./config";
import { CARD_PROVIDER_ID, CTOKENS_PROVIDER_ID } from "./providers";

export const TENDERS = ["card", "ctokens"] as const;
export type Tender = (typeof TENDERS)[number];
export const PROVIDER_FOR_TENDER: Readonly<Record<Tender, string>> = Object.freeze({ card: CARD_PROVIDER_ID, ctokens: CTOKENS_PROVIDER_ID });

export class TenderRefused extends Error {
  constructor(readonly code: "TENDER_UNAVAILABLE" | "COMMERCE_UNAVAILABLE") { super(code); this.name = "TenderRefused"; }
}

/** The payment brand of the storefront whose sales channel the cart sells in. A channel with no brand of ours refuses. */
export function brandForChannel(channelForStorefront: ReadonlyMap<string, string>, salesChannelId: string | null): PaymentBrandId {
  if (!salesChannelId) throw new TenderRefused("TENDER_UNAVAILABLE");
  const storefronts = [...channelForStorefront].filter(([, channel]) => channel === salesChannelId).map(([storefront]) => storefront);
  if (storefronts.length !== 1 || !(PAYMENT_BRAND_IDS as readonly string[]).includes(storefronts[0]!)) throw new TenderRefused("TENDER_UNAVAILABLE");
  return storefronts[0] as PaymentBrandId;
}

type Row = Readonly<Record<string, unknown>>;
const rows = (value: unknown): Row[] => (Array.isArray(value) ? value.filter((item): item is Row => !!item && typeof item === "object") : []);

/**
 * ctokens this customer already spent in the cap window (D4, UTC day): the sum of captured ctokens payments on the customer's
 * orders. Refunds do not give the allowance back, so the cap errs on the side of refusing. A row that cannot be read refuses
 * the tender rather than counting as zero.
 */
export function spentTodayCtokens(orders: unknown, windowStart: Date): number {
  let total = 0;
  for (const order of rows(orders)) {
    for (const collection of rows(order.payment_collections)) {
      for (const payment of rows(collection.payments)) {
        if (payment.provider_id !== CTOKENS_PROVIDER_ID || payment.captured_at == null) continue;
        const capturedAt = new Date(String(payment.captured_at));
        if (Number.isNaN(capturedAt.getTime())) throw new TenderRefused("COMMERCE_UNAVAILABLE");
        if (capturedAt < windowStart) continue;
        const ctokens = toCtokens(payment.amount);
        if (ctokens === undefined) throw new TenderRefused("COMMERCE_UNAVAILABLE");
        total += ctokens;
      }
    }
  }
  if (!Number.isSafeInteger(total)) throw new TenderRefused("COMMERCE_UNAVAILABLE");
  return total;
}

export type SessionInputContext = Readonly<{
  tender: Tender;
  brand: PaymentBrandId;
  cartId: string;
  paymentCollectionId: string;
  identity: Readonly<{ issuer: string; subject: string }>;
  spentTodayCtokens: number;
}>;

/**
 * The `data` the payment-session route passes to Medusa: only the provider's own server-built input, under `vynvori_input`.
 * It is not the stored `vynvori` key, because Medusa deep-merges request data into the stored session data.
 */
export function sessionData(context: SessionInputContext): Record<string, unknown> {
  if (context.tender === "card") {
    return { vynvori_input: { schemaVersion: "payments-card-input.v1", brand: context.brand, cartId: context.cartId, paymentCollectionId: context.paymentCollectionId } };
  }
  return {
    vynvori_input: {
      schemaVersion: "payments-ctokens-input.v1", brand: context.brand, issuer: context.identity.issuer, subject: context.identity.subject,
      spentTodayCtokens: context.spentTodayCtokens,
    },
  };
}
