import "server-only";
import type { Pool } from "pg";
import { z } from "zod";
import {
  QuarantineReleaseOutcomeV1Schema, SupportStorefrontIdV1Schema, type QuarantineReleaseOutcomeV1,
} from "@vynvori/contracts/support-internal";

/**
 * M8a SA9 quarantine release path (ADR-0027 D8, ADR-0022 section "M8a SA9"). Library only: nothing under apps/ imports it yet (a static
 * test enforces that); SA10 adds the gated staff route.
 *
 * One command, `decideQuarantine`, closes a `quarantine_review` case with a human decision on the quarantined asset it names:
 * - `confirmed_threat` closes the case `resolved_upheld`. The asset stays quarantined for good; no later decision can release it.
 * - `released_for_rescan` closes the case `resolved_not_upheld` and appends ONE composition scan event `quarantined -> pending`. The asset
 *   is NOT clean: it is scanned again from the start, and until a new scan says `clean` every download and render gate refuses it. A
 *   release is only possible for a quarantine whose reason is `scan_timeout` (the scanner never gave a verdict); a quarantine the
 *   scanner decided can only be confirmed.
 * There is no path to `clean` here, and none to print: a paid order is still not permission to print, and human print QA is unchanged.
 *
 * The caller passes NO owner and NO asset id: the database reads both from the case row inside the same statement (so a staff member cannot
 * decide their own case, and cannot point a decision at another asset). The permission is `asset:release_quarantine`, which needs a fresh
 * step-up. `stepUpMaxAgeSeconds` is the deployment's founder value (`M8A_STAFF_STEP_UP_MAX_AGE_SECONDS`, parsed by `parseStaffStepUpMaxAge`
 * in `./support-staff`); `undefined` means "not configured" and every call is DENIED.
 *
 * `db` must be a Pool (autocommit): the staff audit row is written inside the same statement and must survive a refused command. Any other
 * database failure returns `UNAVAILABLE`; nothing here retries and the raw driver error is dropped on purpose.
 */

const INT4_MAX = 2_147_483_647;
const ProfileIdSchema = z.guid().refine(value => value === value.toLowerCase(), "uuid must be lowercase");
const KeySchema = z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/);
const ReasonSchema = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);
const PositiveIntSchema = z.number().int().min(1).max(INT4_MAX);
/** A step-up time must name its zone (Z or an offset), so a server in another zone cannot shift it; null means "no step-up" (DENIED). */
const StepUpAtSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$/).refine(value => !Number.isNaN(Date.parse(value)), "invalid time").nullable();
/** A database "data exception" (class 22: bad value, out of range, NUL) is the caller's malformed input; anything else is an outage. */
const isMalformed = (error: unknown) => /^22/.test(String((error as { code?: unknown }).code ?? ""));

/** Codes a caller may see. A staff denial is always `DENIED` (the precise reason is only in the audit row). */
export const QUARANTINE_DECISION_CODES = Object.freeze([
  "OK", "DENIED", "NOT_FOUND", "NOT_QUARANTINE_CASE", "CASE_CLOSED", "STALE_REVISION", "ILLEGAL_TRANSITION", "IDEMPOTENCY_CONFLICT",
  "ASSET_NOT_FOUND", "NOT_QUARANTINED", "CONFIRMED_THREAT", "ALREADY_DECIDED", "RELEASE_NOT_PERMITTED", "INVALID_REQUEST", "UNAVAILABLE",
] as const);
export type QuarantineDecisionCode = (typeof QUARANTINE_DECISION_CODES)[number];

const DecideSchema = z.object({
  actorProfileId: ProfileIdSchema,
  caseId: z.guid(),
  storefrontId: SupportStorefrontIdV1Schema,
  outcome: QuarantineReleaseOutcomeV1Schema,
  reasonCode: ReasonSchema,
  expectedRevision: PositiveIntSchema,
  commandKey: KeySchema,
  stepUpAt: StepUpAtSchema,
  correlationId: KeySchema.nullable().default(null),
}).strict();
export type DecideQuarantineInput = z.input<typeof DecideSchema>;

export interface QuarantineDecisionConfig {
  /** Required on purpose, so a caller cannot forget it. `undefined` is allowed and means "not configured": every decision is DENIED. */
  readonly stepUpMaxAgeSeconds: number | undefined;
}

export type QuarantineDecisionResult =
  | {
    readonly ok: true; readonly caseId: string; readonly state: "resolved_upheld" | "resolved_not_upheld"; readonly revision: number;
    readonly decisionId: string; readonly outcome: QuarantineReleaseOutcomeV1; readonly replayed: boolean;
  }
  | { readonly ok: false; readonly code: Exclude<QuarantineDecisionCode, "OK">; readonly currentRevision?: number };

const fail = (code: Exclude<QuarantineDecisionCode, "OK">): QuarantineDecisionResult => Object.freeze({ ok: false as const, code });

const RowSchema = z.union([
  z.object({
    ok: z.literal(true), code: z.literal("OK"), caseId: z.guid(), state: z.enum(["resolved_upheld", "resolved_not_upheld"]), revision: PositiveIntSchema,
    decisionId: z.guid(), outcome: QuarantineReleaseOutcomeV1Schema, replayed: z.boolean(),
  }).strict().refine(row => (row.outcome === "confirmed_threat") === (row.state === "resolved_upheld"), "outcome and state disagree"),
  z.object({
    ok: z.literal(false),
    code: z.enum([
      "DENIED", "NOT_FOUND", "NOT_QUARANTINE_CASE", "CASE_CLOSED", "STALE_REVISION", "ILLEGAL_TRANSITION", "IDEMPOTENCY_CONFLICT",
      "ASSET_NOT_FOUND", "NOT_QUARANTINED", "CONFIRMED_THREAT", "ALREADY_DECIDED", "RELEASE_NOT_PERMITTED", "UNAVAILABLE",
    ]),
    currentRevision: PositiveIntSchema.optional(),
  }).strict(),
]);

/**
 * Record a human quarantine decision. The database checks the staff grant and step-up fresh, refuses the case owner as actor, compares
 * `expectedRevision`, requires the case to be routed to `under_review` or `reconciling` first (SA3 `transitionCase`), and writes the case
 * event, the support decision row, the composition decision row and (for a release) the rescan edge in ONE transaction. A repeated
 * `commandKey` with the same payload returns the recorded decision with `replayed: true`; with a different payload it is
 * `IDEMPOTENCY_CONFLICT`. Each case and each quarantine episode takes exactly one decision.
 */
export async function decideQuarantine(db: Pool, input: DecideQuarantineInput, config: QuarantineDecisionConfig): Promise<QuarantineDecisionResult> {
  const stepUpMax = config.stepUpMaxAgeSeconds;
  if (stepUpMax !== undefined && (!Number.isInteger(stepUpMax) || stepUpMax < 1 || stepUpMax > INT4_MAX)) return fail("INVALID_REQUEST");
  const parsed = DecideSchema.safeParse(input);
  if (!parsed.success) return fail("INVALID_REQUEST");
  const v = parsed.data;
  try {
    const result = await db.query<{ r: unknown }>(
      "SELECT vynvori_support.support_quarantine_decide($1::uuid,$2::uuid,$3::text,$4::text,$5::text,$6::integer,$7::text,$8::timestamptz,$9::integer,$10::text) AS r",
      [v.actorProfileId, v.caseId, v.storefrontId, v.outcome, v.reasonCode, v.expectedRevision, v.commandKey, v.stepUpAt, stepUpMax ?? null, v.correlationId],
    );
    const row = RowSchema.safeParse(result.rows[0]?.r);
    if (!row.success) return fail("UNAVAILABLE");
    const r = row.data;
    if (!r.ok) return r.currentRevision === undefined ? fail(r.code) : Object.freeze({ ok: false as const, code: r.code, currentRevision: r.currentRevision });
    return Object.freeze({ ok: true as const, caseId: r.caseId, state: r.state, revision: r.revision, decisionId: r.decisionId, outcome: r.outcome, replayed: r.replayed });
  } catch (error) {
    return fail(isMalformed(error) ? "INVALID_REQUEST" : "UNAVAILABLE");
  }
}
