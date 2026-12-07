import "server-only";
import type { Pool } from "pg";
import { z } from "zod";

/**
 * M8a SA10a request counter for the support routes (ADR-0027 D11; support 0010). Library only: the one gated composition root under apps/web imports it.
 *
 * One call counts one request on the DATABASE clock in a fixed window and answers whether it is admitted. The window and the maximum are ARGUMENTS: they come
 * from the founder's `M8A_LIMIT_RATE_*` configuration (value 8) and an unset or invalid value never reaches this module (the route answers 503 first). Nothing
 * here has a default, a fallback or a retry. A failed call throws `SupportRateError("UNAVAILABLE")`, which a route turns into a closed answer: an unknown
 * counter state never admits a request.
 */

export const SUPPORT_RATE_OPERATIONS = Object.freeze(["CASE_OPEN", "CASE_READ", "STAFF_READ", "STAFF_WRITE"] as const);
export type SupportRateOperation = (typeof SUPPORT_RATE_OPERATIONS)[number];
export type SupportRateErrorCode = "INVALID_REQUEST" | "UNAVAILABLE";
export class SupportRateError extends Error {
  constructor(readonly code: SupportRateErrorCode) { super(code); this.name = "SupportRateError"; }
}

/** Structural ceilings (a Postgres integer, one day), not chosen values; the SQL repeats them. */
const SUPPORT_RATE_WINDOW_SECONDS_CEILING = 86_400;
const SUPPORT_RATE_MAX_CEILING = 1_000_000;

const ConsumeSchema = z.object({
  operation: z.enum(SUPPORT_RATE_OPERATIONS),
  ownerProfileId: z.guid().refine(value => value === value.toLowerCase(), "uuid must be lowercase"),
  windowSeconds: z.number().int().min(1).max(SUPPORT_RATE_WINDOW_SECONDS_CEILING),
  max: z.number().int().min(1).max(SUPPORT_RATE_MAX_CEILING),
}).strict();
export type ConsumeSupportRateInput = z.input<typeof ConsumeSchema>;

const rateFailure = (error: unknown) => (error instanceof SupportRateError ? error : new SupportRateError(/^22/.test(String((error as { code?: unknown }).code ?? "")) ? "INVALID_REQUEST" : "UNAVAILABLE")); // the raw driver error is dropped

/** true admits the request and counts it; false refuses it (and does not raise the count). Malformed input is INVALID_REQUEST; any database failure is UNAVAILABLE. */
export async function consumeSupportRate(db: Pool, input: ConsumeSupportRateInput): Promise<boolean> {
  const parsed = ConsumeSchema.safeParse(input);
  if (!parsed.success) throw new SupportRateError("INVALID_REQUEST");
  const v = parsed.data;
  try {
    const result = await db.query<{ admitted: unknown }>("SELECT vynvori_support.support_rate_consume($1::text,$2::uuid,$3::integer,$4::integer) AS admitted", [v.operation, v.ownerProfileId, v.windowSeconds, v.max]);
    const admitted = result.rows[0]?.admitted;
    if (typeof admitted !== "boolean") throw new SupportRateError("UNAVAILABLE");
    return admitted;
  } catch (error) { throw rateFailure(error); }
}

const PruneSchema = z.object({ olderThan: z.date().refine(value => !Number.isNaN(value.getTime())), longestWindowSeconds: z.number().int().min(1).max(SUPPORT_RATE_WINDOW_SECONDS_CEILING) }).strict();
/** Removes windows that ended before `olderThan`, which may not be later than now minus the longest window in use. Returns the number removed. Maintenance, not a route. */
export async function pruneSupportRate(db: Pool, input: z.input<typeof PruneSchema>): Promise<number> {
  const parsed = PruneSchema.safeParse(input);
  if (!parsed.success) throw new SupportRateError("INVALID_REQUEST");
  try {
    const result = await db.query<{ removed: unknown }>("SELECT vynvori_support.support_rate_prune($1::timestamptz,$2::integer) AS removed", [parsed.data.olderThan, parsed.data.longestWindowSeconds]);
    const removed = result.rows[0]?.removed;
    if (typeof removed !== "number" || !Number.isSafeInteger(removed) || removed < 0) throw new SupportRateError("UNAVAILABLE");
    return removed;
  } catch (error) { throw rateFailure(error); }
}
