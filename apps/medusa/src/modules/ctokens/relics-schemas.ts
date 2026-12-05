// ADR-0029 P3: strict response schemas for the relics merchant API.
//
// Shapes read from service.relics at dce63b9 (2026-11-16) on 2026-12-05:
// - src/server/lib/paymentAuthorizationResponses.js (authorization body)
// - src/app/api/relics/payment-authorizations/** (authorize, capture, reversal, refund)
// - src/server/lib/paymentAuthorizationRefund.js (refund body)
// - src/app/api/discord/external-currency/balance/route.js (client-credential balance read)
// - src/app/api/relics/currencies/route.js (public currency list)
//
// Every object is strict: an extra, missing or mistyped field fails the parse, and the client
// reports it as an unknown outcome. A relics change is noticed, never guessed through.
import { z } from "@medusajs/framework/zod";

export const RELICS_CURRENCY_KEY = "ctokens";

export const RELICS_RESERVATION_STATUSES = ["pending", "active", "processing", "confirmed", "released", "expired", "completed", "cancelled", "rejected"] as const;

const nonEmpty = z.string().min(1);
const isoDate = z.iso.datetime();
const positiveInt = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const nonNegativeInt = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const finite = z.number().finite();

export const ErrorEnvelopeSchema = z.object({ success: z.literal(false), error: z.string() }).strict();

const authorizationFields = {
  authorizationId: z.string().regex(/^pay_auth_[A-Za-z0-9_-]+$/),
  status: z.enum(RELICS_RESERVATION_STATUSES),
  clientId: nonEmpty,
  accountId: nonEmpty,
  relicType: nonEmpty,
  currency: z.object({ key: nonEmpty, name: z.string() }).strict(),
  amount: positiveInt,
  // Mongoose serialises Date as an ISO string; an absent expiry is null or omitted.
  expiresAt: isoDate.nullable().optional(),
  createdAt: isoDate,
  alreadyProcessed: z.boolean(),
  merchantReference: z.string(),
  orderId: z.string(),
};

export const AuthorizationSchema = z.object(authorizationFields).strict();
export type RelicsAuthorization = z.infer<typeof AuthorizationSchema>;

export const CaptureSchema = z
  .object({
    ...authorizationFields,
    settlementReference: z.string(),
    settlementUserId: nonEmpty,
    settlement: z
      .object({
        baseCurrency: nonEmpty,
        baseAmount: finite,
        withdrawalCurrency: nonEmpty,
        withdrawalAmount: finite,
        exchangeRate: finite,
      })
      .strict(),
    // Relics reads these from the balance rows; an idempotent replay may omit them.
    accountBalance: finite.optional(),
    treasuryBalance: finite.optional(),
    amountCaptured: positiveInt,
  })
  .strict();
export type RelicsCapture = z.infer<typeof CaptureSchema>;

export const ReversalSchema = z
  .object({
    ...authorizationFields,
    reversalReference: z.string(),
    // Absent when relics answers an already-released authorization.
    amountReleased: positiveInt.optional(),
  })
  .strict();
export type RelicsReversal = z.infer<typeof ReversalSchema>;

export const RefundSchema = z
  .object({
    authorizationId: z.string().regex(/^pay_auth_[A-Za-z0-9_-]+$/),
    clientId: nonEmpty,
    accountId: nonEmpty,
    relicType: nonEmpty,
    refundReference: nonEmpty,
    amountRefunded: positiveInt,
    totalRefunded: positiveInt,
    remainingCaptured: nonNegativeInt,
    accountBalance: finite,
    treasuryBalance: finite,
    settlementAdjustment: z
      .object({ baseCurrency: nonEmpty, baseAmount: finite, withdrawalCurrency: nonEmpty, withdrawalAmount: finite })
      .strict(),
  })
  .strict();
export type RelicsRefund = z.infer<typeof RefundSchema>;

export const BalanceSchema = z
  .object({
    success: z.literal(true),
    balance: finite.nonnegative(),
    data: z
      .object({
        balance: finite.nonnegative(),
        currentBalance: finite.nonnegative(),
        userId: nonEmpty,
        relicType: nonEmpty,
        currencyKey: nonEmpty,
        currencyLabel: z.string(),
        scopeType: z.literal("global"),
        scopeId: z.literal("global"),
      })
      .strict(),
  })
  .strict();

// The currency list carries every enabled relic branch. Only the ctokens entry is parsed, and
// only the fields the client uses are typed strictly; display fields are not read.
export const CurrencyListSchema = z
  .object({ success: z.literal(true), data: z.object({ currencies: z.array(z.unknown()) }).strict() })
  .strict();

export const CurrencyEntrySchema = z.looseObject({
  key: nonEmpty,
  enabled: z.boolean(),
  settlement: z.looseObject({
    payoutRatioRelics: finite.positive(),
    payoutCurrency: z.string().regex(/^[A-Z]{3}$/),
  }),
});

/** Wraps a parsed `data` object in relics' success envelope. */
export function successEnvelope<T extends z.ZodTypeAny>(data: T) {
  return z.object({ success: z.literal(true), data }).strict();
}
