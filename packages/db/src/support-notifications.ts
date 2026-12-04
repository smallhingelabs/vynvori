import "server-only";
import type { Pool } from "pg";
import { z } from "zod";
import {
  SupportNotificationIntentV1Schema, SupportStorefrontIdV1Schema, SupportTemplateKeyV1Schema,
  type NotificationTransportPort,
} from "@vynvori/contracts/support-internal";
import {
  EXPLICIT_TEMPLATE_KEYS, NoticeRenderError, renderNotice,
  type NoticeAmounts, type NoticeBrand, type RenderedNotice,
} from "./support-templates";

/**
 * M8a SA5 notifications (ADR-0027 D9). Library only: nothing under apps/ imports it yet (a static test enforces that); SA10 adds the gated routes and SA11 the pages.
 *
 * The notice for a case event is written by the DATABASE in the same statement as the event (a trigger on `case_events`), so a case is never silent and no caller can
 * forget. This library adds: an explicit enqueue for the system-plane notices an event alone does not imply, the in-app read model, the staff log read, the
 * dispatcher that records every delivery attempt in the append-only log, and a report-only stale finder. It never sends anything itself: with no `NotificationTransportPort`
 * (the default, until the founder chooses a channel, plan Q5) a notice is recorded `not_configured` and the in-app read model still shows it.
 *
 * A notice carries references and, for one template, three integers: no free text, no email, no provider cost, no staff id, no idempotency key. Text is rendered here from
 * versioned code (`support-templates.ts`). Every failure is a code: a raw driver error, a brand string or a rendered body never reaches a log or a result.
 * `db` must be a Pool (autocommit): the claim of a delivery attempt must be committed BEFORE the transport is called.
 */

const ProfileIdSchema = z.guid().refine(value => value === value.toLowerCase(), "uuid must be lowercase");
const KeySchema = z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/);
const ActorSchema = z.string().regex(/^[a-z][A-Za-z0-9._:-]{0,127}$/).refine(value => value !== "case_event", "reserved for the database trigger");
const PositiveIntSchema = z.number().int().min(1).max(2_147_483_647);
const CountSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
/** One below the integer maximum, because the database adds one to look ahead for the next page. No default and no invented ceiling: SA10 sets the cap. */
const PageLimitSchema = z.number().int().min(1).max(2_147_483_646);
const isMalformed = (error: unknown) => /^22/.test(String((error as { code?: unknown }).code ?? ""));

/** Codes a caller may see. */
export const NOTICE_CODES = Object.freeze(["OK", "NOT_FOUND", "TEMPLATE_MISMATCH", "IDEMPOTENCY_CONFLICT", "DENIED", "INVALID_REQUEST", "UNAVAILABLE"] as const);
export type NoticeCode = (typeof NOTICE_CODES)[number];

// ---- brands -------------------------------------------------------------------------------------------------------------------------------

/** Per-storefront wording facts, supplied by the caller (the deploy's brand registry): the brand name, and the legal-entity line only when the founder has set one. */
export type BrandNoticeMap = Readonly<Record<string, NoticeBrand>>;
const brandFor = (brands: BrandNoticeMap, storefrontId: string): NoticeBrand | undefined => (Object.hasOwn(brands, storefrontId) ? brands[storefrontId] : undefined);

// ---- explicit enqueue (system plane) --------------------------------------------------------------------------------------------------------

const AmountsSchema = z.object({ heldUnits: CountSchema, settledUnits: CountSchema, releasedUnits: CountSchema }).strict();
const EnqueueSchema = z.object({
  caseId: z.guid(), eventSeq: PositiveIntSchema, templateKey: z.enum(EXPLICIT_TEMPLATE_KEYS), actor: ActorSchema, amounts: AmountsSchema.nullable().default(null),
}).strict();
export type EnqueueNoticeInput = z.input<typeof EnqueueSchema>;
export type EnqueueNoticeResult =
  | { readonly ok: true; readonly noticeId: string; readonly replayed: boolean }
  | { readonly ok: false; readonly code: Exclude<NoticeCode, "OK" | "DENIED"> };

const EnqueueRowSchema = z.union([
  z.object({ ok: z.literal(true), code: z.literal("OK"), noticeId: z.guid(), replayed: z.boolean() }).strict(),
  z.object({ ok: z.literal(false), code: z.enum(["NOT_FOUND", "TEMPLATE_MISMATCH", "IDEMPOTENCY_CONFLICT"]) }).strict(),
]);

/**
 * A named server component asks for a notice that a case event alone does not imply (a verified outcome, a remedy, a closure). It cites an EXISTING case event; the
 * recipient and the brand come from the case row, never from here. Idempotent on `(case, event, template)`, safe in any order, and the database refuses a template that
 * does not fit the case kind or the state the event produced. `reconciliation_resolved_verified` needs `amounts` (held = settled + released); every other key forbids them.
 */
export async function enqueueNotice(db: Pool, input: EnqueueNoticeInput): Promise<EnqueueNoticeResult> {
  const parsed = EnqueueSchema.safeParse(input);
  if (!parsed.success) return { ok: false, code: "INVALID_REQUEST" };
  const v = parsed.data;
  try {
    const result = await db.query<{ r: unknown }>("SELECT vynvori_support.support_notice_enqueue($1::uuid,$2::integer,$3::text,$4::text,$5::bigint,$6::bigint,$7::bigint) AS r",
      [v.caseId, v.eventSeq, v.templateKey, v.actor, v.amounts?.heldUnits ?? null, v.amounts?.settledUnits ?? null, v.amounts?.releasedUnits ?? null]);
    const row = EnqueueRowSchema.safeParse(result.rows[0]?.r);
    if (!row.success) return { ok: false, code: "UNAVAILABLE" };
    return row.data.ok ? { ok: true, noticeId: row.data.noticeId, replayed: row.data.replayed } : { ok: false, code: row.data.code };
  } catch (error) { return { ok: false, code: isMalformed(error) ? "INVALID_REQUEST" : "UNAVAILABLE" }; }
}

// ---- the in-app notice read model (customer) ------------------------------------------------------------------------------------------------

const CursorSchema = z.object({ createdAt: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/).refine(value => !Number.isNaN(Date.parse(value)), "not a real instant"), noticeId: z.guid() }).strict();
export type NoticeCursor = z.infer<typeof CursorSchema>;
const PageSchema = z.object({ limit: PageLimitSchema, after: CursorSchema.optional(), caseId: z.guid().optional() }).strict();
export type CustomerNoticePage = { readonly limit: number; readonly after?: NoticeCursor | undefined; readonly caseId?: string | undefined };

const NullableCount = CountSchema.nullable();
const NoticeRowSchema = z.object({
  noticeId: z.guid(), caseId: z.guid(), templateKey: SupportTemplateKeyV1Schema, templateVersion: PositiveIntSchema, noticeClass: z.string().nullable(),
  heldUnits: NullableCount, settledUnits: NullableCount, releasedUnits: NullableCount, storefrontId: SupportStorefrontIdV1Schema, createdAt: z.string(),
}).strict();

export interface CustomerNotice {
  readonly noticeId: string;
  readonly caseId: string;
  readonly templateKey: z.infer<typeof SupportTemplateKeyV1Schema>;
  /** Brand of the storefront where the case was opened. Shown as a label; never an access rule (the wallet and the cases are shared across brands). */
  readonly storefrontId: string;
  readonly createdAt: string;
  /** `null` when the notice cannot be rendered (an unknown brand or template version): the notice still exists and the page must say so without inventing words. */
  readonly rendered: RenderedNotice | null;
}

const amountsOf = (row: { heldUnits: number | null; settledUnits: number | null; releasedUnits: number | null }): NoticeAmounts | null =>
  row.heldUnits === null || row.settledUnits === null || row.releasedUnits === null ? null : { heldUnits: row.heldUnits, settledUnits: row.settledUnits, releasedUnits: row.releasedUnits };

/** Renders one stored row. Returns null on any render failure (a code, never content). */
function renderRow(row: z.infer<typeof NoticeRowSchema>, brands: BrandNoticeMap): RenderedNotice | null {
  return renderOutcome(row, brands).rendered;
}

/** Render failures that come from this deploy's configuration (a brand that is not set up yet, or code older than the stored template version), not from the notice itself. */
const DEPLOYMENT_RENDER_CODES: readonly string[] = ["NO_BRAND", "BAD_BRAND", "UNKNOWN_VERSION"];
function renderOutcome(row: z.infer<typeof NoticeRowSchema>, brands: BrandNoticeMap): { rendered: RenderedNotice | null; deployment: boolean } {
  try {
    return { rendered: renderNotice({ templateKey: row.templateKey, templateVersion: row.templateVersion, noticeClass: row.noticeClass, amounts: amountsOf(row), brand: brandFor(brands, row.storefrontId) }), deployment: false };
  } catch (error) {
    if (error instanceof NoticeRenderError) return { rendered: null, deployment: DEPLOYMENT_RENDER_CODES.includes(error.code) };
    throw error;
  }
}

export type CustomerNoticeListResult =
  | { readonly ok: true; readonly items: readonly CustomerNotice[]; readonly next: NoticeCursor | null }
  | { readonly ok: false; readonly code: "INVALID_REQUEST" | "UNAVAILABLE" };
const ListRowSchema = z.object({ ok: z.literal(true), code: z.literal("OK"), items: z.array(NoticeRowSchema), next: CursorSchema.nullable() }).strict();

/**
 * The customer's own notices, newest first (owner only; a foreign or absent case id gives an empty page, the same as a case without notices). Delivery state is not part of
 * this shape: a notice with no channel configured is shown exactly like any other, so a case is never silent. The page size is the caller's value (no default).
 */
export async function listCustomerNotices(db: Pool, ownerProfileId: string, page: CustomerNoticePage, brands: BrandNoticeMap): Promise<CustomerNoticeListResult> {
  const opts = PageSchema.safeParse(page);
  if (!ProfileIdSchema.safeParse(ownerProfileId).success || !opts.success) return { ok: false, code: "INVALID_REQUEST" };
  try {
    const result = await db.query<{ r: unknown }>("SELECT vynvori_support.support_notice_customer_list($1::uuid,$2::uuid,$3::text,$4::uuid,$5::integer) AS r",
      [ownerProfileId, opts.data.caseId ?? null, opts.data.after?.createdAt ?? null, opts.data.after?.noticeId ?? null, opts.data.limit]);
    const parsed = ListRowSchema.safeParse(result.rows[0]?.r);
    if (!parsed.success) return { ok: false, code: "UNAVAILABLE" };
    const items = parsed.data.items.map(row => Object.freeze({
      noticeId: row.noticeId, caseId: row.caseId, templateKey: row.templateKey, storefrontId: row.storefrontId, createdAt: row.createdAt, rendered: renderRow(row, brands),
    }));
    return { ok: true, items, next: parsed.data.next };
  } catch (error) { return { ok: false, code: isMalformed(error) ? "INVALID_REQUEST" : "UNAVAILABLE" }; }
}

// ---- staff log read ---------------------------------------------------------------------------------------------------------------------------

const AttemptSchema = z.object({ attemptNo: PositiveIntSchema, state: z.enum(["queued", "sent", "delivered", "failed", "not_configured"]), reasonCode: z.string(), at: z.string() }).strict();
const LogItemSchema = z.object({
  noticeId: z.guid(), eventSeq: PositiveIntSchema, templateKey: SupportTemplateKeyV1Schema, templateVersion: PositiveIntSchema, noticeClass: z.string().nullable(),
  heldUnits: NullableCount, settledUnits: NullableCount, releasedUnits: NullableCount, enqueuedByKind: z.enum(["case_event", "system"]), createdAt: z.string(),
  deliveryState: z.enum(["queued", "sent", "delivered", "failed", "not_configured"]), attempts: z.array(AttemptSchema),
}).strict();
export type StaffNoticeLogItem = z.infer<typeof LogItemSchema>;
const LogRowSchema = z.union([
  z.object({ ok: z.literal(true), code: z.literal("OK"), items: z.array(LogItemSchema) }).strict(),
  z.object({ ok: z.literal(false), code: z.enum(["DENIED", "NOT_FOUND"]) }).strict(),
]);
const StaffLogSchema = z.object({ actorProfileId: ProfileIdSchema, caseId: z.guid(), storefrontId: SupportStorefrontIdV1Schema, correlationId: KeySchema.nullable().default(null) }).strict();
export type StaffNoticeLogResult = { readonly ok: true; readonly items: readonly StaffNoticeLogItem[] } | { readonly ok: false; readonly code: "DENIED" | "NOT_FOUND" | "INVALID_REQUEST" | "UNAVAILABLE" };

/**
 * Staff read of one case's notices and attempt logs. Needs `case:read` for the case's storefront; the case owner can never read their own case as staff; the read is
 * audited like every staff read. Metadata only: no recipient, no rendered text, no secret. A denial of any cause is the single code `DENIED`.
 */
export async function getNoticeLogForStaff(db: Pool, input: z.input<typeof StaffLogSchema>): Promise<StaffNoticeLogResult> {
  const parsed = StaffLogSchema.safeParse(input);
  if (!parsed.success) return { ok: false, code: "INVALID_REQUEST" };
  const v = parsed.data;
  try {
    const result = await db.query<{ r: unknown }>("SELECT vynvori_support.support_notice_staff_log($1::uuid,$2::uuid,$3::text,$4::text) AS r", [v.actorProfileId, v.caseId, v.storefrontId, v.correlationId]);
    const row = LogRowSchema.safeParse(result.rows[0]?.r);
    if (!row.success) return { ok: false, code: "UNAVAILABLE" };
    return row.data.ok ? { ok: true, items: row.data.items } : { ok: false, code: row.data.code };
  } catch (error) { return { ok: false, code: isMalformed(error) ? "INVALID_REQUEST" : "UNAVAILABLE" }; }
}

// ---- dispatcher -------------------------------------------------------------------------------------------------------------------------------------

const PendingRowSchema = z.object({
  ok: z.literal(true), code: z.literal("OK"),
  items: z.array(NoticeRowSchema.omit({ createdAt: true }).extend({
    eventSeq: PositiveIntSchema, recipientProfileId: ProfileIdSchema, latestState: z.enum(["queued", "sent", "delivered", "failed", "not_configured"]).nullable(), createdAt: z.string(),
  }).strict()),
}).strict();
const AttemptResultSchema = z.union([
  z.object({ ok: z.literal(true), code: z.literal("OK"), attemptNo: PositiveIntSchema, state: z.string() }).strict(),
  z.object({ ok: z.literal(false), code: z.enum(["NOT_FOUND", "NOT_ALLOWED", "RETRY_NOT_ALLOWED", "CONFLICT"]), currentState: z.string().optional() }).strict(),
]);
const TransportResultSchema = z.object({ state: z.enum(["sent", "delivered", "failed"]) });

export type DispatchOutcome = "not_configured" | "sent" | "delivered" | "failed" | "poison" | "outcome_unknown" | "unrecorded" | "skipped";
export interface DispatchOptions {
  /** Absent (the default until the founder chooses a channel) means every notice is recorded `not_configured` and nothing is sent. */
  readonly transport?: NotificationTransportPort | undefined;
  readonly brands: BrandNoticeMap;
  /** Founder value 10, from the approved policy version. Unset means a rejected notice is never claimed again. */
  readonly retryLimit?: number | null | undefined;
  /** Required page size: a batch size is not a number this library may invent. */
  readonly limit: number;
}
export interface DispatchReport {
  readonly code: "OK" | "INVALID_REQUEST" | "UNAVAILABLE";
  /** Ids and outcome words only. Never a body, a recipient, a brand string or an error message. */
  readonly outcomes: readonly { readonly noticeId: string; readonly outcome: DispatchOutcome }[];
}
const OptionsSchema = z.object({ brands: z.record(z.string(), z.object({ brandName: z.string(), legalEntityLine: z.string().nullable().optional() })), retryLimit: PositiveIntSchema.nullable().optional(), limit: PageLimitSchema }).passthrough();

async function recordAttempt(db: Pool, noticeId: string, state: string, reason: string, retryLimit: number | null) {
  const result = await db.query<{ r: unknown }>("SELECT vynvori_support.support_notice_attempt_record($1::uuid,$2::text,$3::text,$4::integer) AS r", [noticeId, state, reason, retryLimit]);
  const parsed = AttemptResultSchema.safeParse(result.rows[0]?.r);
  if (!parsed.success) throw new Error("unexpected attempt result"); // dropped by the caller: only the outcome word survives
  return parsed.data;
}

/**
 * Walks the notices that may take another attempt, oldest first, ONE AT A TIME (no burst, no parallel send), and records every step in the append-only log:
 *
 * - A notice that cannot be rendered (unknown brand or template version, a content-rule hit, a bad class or amount) is a poison intent: it is recorded `failed` /
 *   `poison_intent`, never sent and never retried, and the report names only its id.
 * - With no transport the notice is recorded `not_configured` once. The in-app read model already shows it.
 * - With a transport the attempt is CLAIMED first (a committed `queued` row, so two dispatchers cannot both send it); then `transport.deliver` is called with the
 *   intent only; then the result is recorded. A `failed` result may be claimed again only while `retryLimit` allows; a thrown error or an unrecognised answer is
 *   `outcome_unknown` and is NEVER retried by code (the email may have been sent); a claim whose result could not be recorded stays `queued` and the stale finder reports it.
 *
 * Nothing here schedules itself: running it is an operations action, and its cadence (the backoff) is a founder operations value.
 */
export async function dispatchPendingNotices(db: Pool, options: DispatchOptions): Promise<DispatchReport> {
  const opts = OptionsSchema.safeParse(options);
  if (!opts.success) return { code: "INVALID_REQUEST", outcomes: [] };
  const retryLimit = opts.data.retryLimit ?? null, transport = options.transport;
  const outcomes: { noticeId: string; outcome: DispatchOutcome }[] = [];
  let pending: z.infer<typeof PendingRowSchema>["items"];
  try {
    const result = await db.query<{ r: unknown }>("SELECT vynvori_support.support_notice_pending($1::boolean,$2::integer,$3::integer) AS r", [transport !== undefined, retryLimit, opts.data.limit]);
    const parsed = PendingRowSchema.safeParse(result.rows[0]?.r);
    if (!parsed.success) return { code: "UNAVAILABLE", outcomes };
    pending = parsed.data.items;
  } catch (error) { return { code: isMalformed(error) ? "INVALID_REQUEST" : "UNAVAILABLE", outcomes }; }

  for (const notice of pending) {
    const done = (outcome: DispatchOutcome) => { outcomes.push({ noticeId: notice.noticeId, outcome }); };
    try {
      const rendering = renderOutcome({ ...notice, createdAt: notice.createdAt }, options.brands);
      if (rendering.rendered === null && rendering.deployment) { done("skipped"); continue; } // a missing brand or an older deploy is fixed by configuration: never record a permanent failure for it
      if (rendering.rendered === null) {
        const poison = await recordAttempt(db, notice.noticeId, "failed", "poison_intent", retryLimit);
        done(poison.ok ? "poison" : "skipped");
        continue;
      }
      if (transport === undefined) {
        const recorded = await recordAttempt(db, notice.noticeId, "not_configured", "no_transport", retryLimit);
        done(recorded.ok ? "not_configured" : "skipped");
        continue;
      }
      // Validate the intent BEFORE the claim: a claim that could not be followed by a send would stay `queued` forever.
      const intent = SupportNotificationIntentV1Schema.safeParse({ caseId: notice.caseId, eventSeq: notice.eventSeq, templateKey: notice.templateKey, recipientUserId: notice.recipientProfileId, storefrontId: notice.storefrontId });
      if (!intent.success) { const poison = await recordAttempt(db, notice.noticeId, "failed", "poison_intent", retryLimit); done(poison.ok ? "poison" : "skipped"); continue; }
      const claim = await recordAttempt(db, notice.noticeId, "queued", notice.latestState === "failed" ? "retry_claimed" : "claimed", retryLimit);
      if (!claim.ok) { done("skipped"); continue; } // another dispatcher won, or the retry allowance is spent
      let answer: z.infer<typeof TransportResultSchema> | null = null;
      try { const raw = TransportResultSchema.safeParse(await transport.deliver(intent.data)); answer = raw.success ? raw.data : null; } catch { answer = null; }
      if (answer === null) {
        // Unknown outcome: the notice may have gone out. Record it so nothing sends it again, and leave the rest to a person.
        const unknown = await recordAttempt(db, notice.noticeId, "failed", "outcome_unknown", retryLimit);
        done(unknown.ok ? "outcome_unknown" : "unrecorded");
        continue;
      }
      const reason = answer.state === "sent" ? "sent_by_transport" : answer.state === "delivered" ? "delivered_by_transport" : "transport_rejected";
      const recorded = await recordAttempt(db, notice.noticeId, answer.state, reason, retryLimit);
      done(recorded.ok ? answer.state : "unrecorded");
    } catch {
      // The database failed mid-step. Say so by id only; the claim (if any) stays `queued`, and a claim is never repeated by code.
      done("unrecorded");
      return { code: "UNAVAILABLE", outcomes };
    }
  }
  return { code: "OK", outcomes };
}

// ---- stale finder (report only) ---------------------------------------------------------------------------------------------------------------

const StaleItemSchema = z.object({
  noticeId: z.guid(), caseId: z.guid(), templateKey: SupportTemplateKeyV1Schema, storefrontId: SupportStorefrontIdV1Schema,
  latestState: z.enum(["queued", "failed", "not_configured"]), ageSeconds: CountSchema,
}).strict();
export type StaleNotice = z.infer<typeof StaleItemSchema>;
const StaleRowSchema = z.object({ ok: z.literal(true), code: z.literal("OK"), items: z.array(StaleItemSchema) }).strict();
const StaleSchema = z.object({ asOf: z.date().refine(value => !Number.isNaN(value.getTime()), "invalid date"), cutoffSeconds: PositiveIntSchema.nullable().optional(), limit: PageLimitSchema }).strict();
export type StaleNoticeResult =
  | { readonly ok: true; readonly configured: boolean; readonly items: readonly StaleNotice[] }
  | { readonly ok: false; readonly code: "INVALID_REQUEST" | "UNAVAILABLE" };

/**
 * Report-only. Lists notices still queued, failed or not_configured that are older than the founder's cut-off (founder value 10, from the approved policy version) at the
 * caller's clock. The clock is a required argument and nothing here mutates. An unset cut-off means NO finding: `configured` is false, the list is empty, and no query runs.
 */
export async function findStaleNotices(db: Pool, input: z.input<typeof StaleSchema>): Promise<StaleNoticeResult> {
  const parsed = StaleSchema.safeParse(input);
  if (!parsed.success) return { ok: false, code: "INVALID_REQUEST" };
  const v = parsed.data;
  if (v.cutoffSeconds === null || v.cutoffSeconds === undefined) return { ok: true, configured: false, items: [] };
  try {
    const result = await db.query<{ r: unknown }>("SELECT vynvori_support.support_notice_find_stale($1::timestamptz,$2::integer,$3::integer) AS r", [v.asOf.toISOString(), v.cutoffSeconds, v.limit]);
    const row = StaleRowSchema.safeParse(result.rows[0]?.r);
    return row.success ? { ok: true, configured: true, items: row.data.items } : { ok: false, code: "UNAVAILABLE" };
  } catch (error) { return { ok: false, code: isMalformed(error) ? "INVALID_REQUEST" : "UNAVAILABLE" }; }
}

export { supportNoticeTemplateVersion } from "./support-templates";
