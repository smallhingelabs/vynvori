/**
 * Payments P6 (ADR-0029 D10): the payments reconciliation pass. It compares Medusa's payment sessions and payments with what
 * Stripe and relics report. Medusa stays the record (no Neon state, no journal, no lock key). It runs inside Medusa because
 * only Medusa holds the Stripe key and the relics client secret (Root decision 2026-12-06, recorded in ADR-0029 P6).
 *
 * The pass is stateless. Every run works out its findings again from the three sources, so a finding stays listed until a
 * human fixes its cause. It takes only two kinds of action, and only in `apply` mode:
 *  - an orphan relics hold (an `active` hold whose session never became a Medusa payment) is REVERSED, never captured;
 *  - a card payment's dispute marker (`payment.metadata.vynvori_dispute`) is written when it differs from Stripe's
 *    disputes or is older than `refreshSeconds`, so a second run soon after writes nothing.
 * Relics has no read endpoint, so a ctokens session in an unknown state is read by replaying authorize with its own merchant
 * reference (idempotent at relics). `report` mode calls no relics write at all and lists those sessions as unknown.
 * Nothing here captures or refunds. One run is one bounded pass: the operator or a schedule decides when the next one runs.
 */
import type { RelicsAuthorizeResult } from "../modules/ctokens/relics-client";
import type { RelicsResult } from "../modules/ctokens/relics-errors";
import { CARD_PROVIDER_ID, CTOKENS_PROVIDER_ID } from "./providers";

/** The stored payment data key (contracts PAYMENT_DATA_KEY; Medusa src cannot import packages, pinned by a test). */
const PAYMENT_DATA_KEY = "vynvori";
/** The finding codes this pass raises; a subset of contracts PAYMENT_FINDING_CODES (pinned by a test). */
export const RECONCILE_FINDING_CODES = [
  "stripe_intent_without_medusa_payment", "medusa_payment_without_stripe_intent", "amount_mismatch", "relics_replay_mismatch",
  "unknown_outcome", "orphan_hold_reversed", "orphan_hold_reversal_failed", "refund_refused", "dispute_opened",
] as const;
export type ReconcileFindingCode = (typeof RECONCILE_FINDING_CODES)[number];

export const DISPUTE_MARKER_KEY = "vynvori_dispute";
export const DISPUTE_MARKER_SCHEMA = "payments-dispute.v1";
/** Stripe dispute states folded to four: open (any state still waiting), lost, won (or a closed warning), none. */
export const DISPUTE_MARKER_STATUSES = ["none", "open", "won", "lost"] as const;
export type DisputeMarkerStatus = (typeof DISPUTE_MARKER_STATUSES)[number];
export type DisputeMarker = Readonly<{ schemaVersion: typeof DISPUTE_MARKER_SCHEMA; source: "stripe"; status: DisputeMarkerStatus; checkedAt: string }>;
/** The pass never accepts an orphan age below this: longer than any checkout completion, so a live checkout is never reversed. */
export const MIN_ORPHAN_AGE_SECONDS = 900;

const OPEN_DISPUTE = new Set(["warning_needs_response", "warning_under_review", "needs_response", "under_review"]);
const WON_DISPUTE = new Set(["won", "warning_closed", "prevented"]);
/** relics reservation states, grouped: the money is still held, it was taken, or it is free again. */
const HELD = new Set(["active"]);
const TAKEN = new Set(["processing", "confirmed", "completed"]);
const FREE = new Set(["released", "expired", "cancelled", "rejected"]);

export type CardIntentView = Readonly<{
  id: string; status: string; service: string | null; sessionId: string | null; currency: string;
  receivedMinor: number; refundedMinor: number; createdAt: Date;
}>;
export type CardDisputeView = Readonly<{ paymentIntentId: string; status: string }>;
export type Fetched<T> = { ok: true; value: T } | { ok: false };

export interface StripeReconcilePort {
  /** Every intent tagged with this deployment's service, created at or after `since`; `complete` false when the page bound stopped it. */
  listServiceIntents(since: Date, maxPages: number): Promise<Fetched<{ intents: CardIntentView[]; complete: boolean }>>;
  /** One intent by id; `null` when Stripe has no such intent. */
  retrieveIntent(id: string): Promise<Fetched<CardIntentView | null>>;
  listDisputes(since: Date, maxPages: number): Promise<Fetched<{ disputes: CardDisputeView[]; complete: boolean }>>;
}
export interface RelicsReconcilePort {
  replayAuthorize(input: { accountId: string; amount: number; merchantReference: string }): Promise<RelicsResult<RelicsAuthorizeResult>>;
  reverse(authorizationId: string, reversalReference: string): Promise<RelicsResult<unknown>>;
}

/** A Medusa payment session that has no payment. */
export type SessionRow = Readonly<{ id: string; providerId: string; status: string; createdAt: Date; data: unknown }>;
/** A Medusa payment, with its captured and refunded totals already in minor units. */
export type PaymentRow = Readonly<{
  id: string; providerId: string; sessionId: string | null; currency: string; capturedMinor: number; refundedMinor: number;
  canceled: boolean; createdAt: Date; data: unknown; metadata: Record<string, unknown> | null;
}>;
export interface MedusaReconcilePort {
  /** Sessions of the card and ctokens providers created at or after `since` that have no payment; `complete` false at the bound. */
  sessionsWithoutPayment(since: Date, limit: number): Promise<{ rows: SessionRow[]; complete: boolean }>;
  /** Payments of the card and ctokens providers created at or after `since`; `complete` false at the bound. */
  payments(since: Date, limit: number): Promise<{ rows: PaymentRow[]; complete: boolean }>;
  /** Re-reads the payment's metadata and writes the marker into it (no lost update of another key). */
  writeDisputeMarker(paymentId: string, marker: DisputeMarker): Promise<void>;
  /** Re-reads one session just before a reversal: true when it has become a payment since the listing. */
  sessionHasPayment(sessionId: string): Promise<boolean>;
}

export type ReconcileMode = "report" | "apply";
/** `refreshSeconds`: a clear dispute marker older than this is written again (with a new `checkedAt`); a changed status always is. */
export type PaymentsReconcileOptions = Readonly<{ mode: ReconcileMode; since: Date; now: Date; minAgeSeconds: number; maxPages: number; pageSize: number; refreshSeconds: number }>;
export type PaymentFinding = Readonly<{
  code: ReconcileFindingCode; tender: "card" | "ctokens"; sessionId: string | null; paymentId: string | null; intentId: string | null; detail: string;
}>;
export type PaymentsReconcileReport = {
  mode: ReconcileMode;
  /** `partial` when a source was unavailable or a page bound stopped a listing: the findings then cover only what was read. */
  status: "completed" | "partial";
  incomplete: string[];
  findings: PaymentFinding[];
  actions: { holdsReversed: number; disputeMarkersWritten: number; relicsReplays: number };
  seen: { cardPayments: number; ctokensPayments: number; intents: number; ctokensSessionsChecked: number };
};

type Data = Record<string, unknown>;
const isRecord = (value: unknown): value is Data => typeof value === "object" && value !== null && !Array.isArray(value);
const stored = (data: unknown): Data | null => (isRecord(data) && isRecord(data[PAYMENT_DATA_KEY]) ? (data[PAYMENT_DATA_KEY] as Data) : null);
const storedText = (data: unknown, key: string): string | null => { const value = stored(data)?.[key]; return typeof value === "string" ? value : null; };

/** The dispute marker of a payment's metadata, or null when it has none or it is malformed (a malformed one reads as absent). */
export function readDisputeMarker(metadata: unknown): DisputeMarker | null {
  if (!isRecord(metadata)) return null;
  const value = metadata[DISPUTE_MARKER_KEY];
  if (!isRecord(value) || Object.keys(value).sort().join(",") !== "checkedAt,schemaVersion,source,status" || value.schemaVersion !== DISPUTE_MARKER_SCHEMA
    || value.source !== "stripe" || !(DISPUTE_MARKER_STATUSES as readonly string[]).includes(value.status as string)
    || typeof value.checkedAt !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value.checkedAt) || Number.isNaN(Date.parse(value.checkedAt))) return null;
  return value as unknown as DisputeMarker;
}

/** Folds every dispute of one intent: open wins over lost, lost over won, won over none. An unknown state is open (fail closed). */
export function foldDisputes(statuses: readonly string[]): DisputeMarkerStatus {
  if (statuses.length === 0) return "none";
  if (statuses.some(status => OPEN_DISPUTE.has(status) || (status !== "lost" && !WON_DISPUTE.has(status)))) return "open";
  if (statuses.includes("lost")) return "lost";
  return "won";
}

/**
 * The S2 `disputeStatus` of one order from its live payments (M4 service read). The pass marks card payments only. Fail closed:
 * any open or lost dispute reads `open`. `none` needs every live payment marked clear (none or won) by a pass no older than
 * `freshSeconds`; with `freshSeconds` unset (no founder value yet) a clear marker never reads `none`. Anything else is `unknown`:
 * a ctokens payment (no dispute source), an unchecked card payment, or a stale check.
 */
export function orderDisputeStatus(payments: readonly Readonly<{ canceled: boolean; metadata: unknown }>[], now: Date, freshSeconds: number | undefined): "none" | "open" | "unknown" {
  const live = payments.filter(payment => !payment.canceled);
  let unknown = live.length === 0;
  for (const payment of live) {
    const marker = readDisputeMarker(payment.metadata);
    if (!marker) { unknown = true; continue; }
    if (marker.status === "open" || marker.status === "lost") return "open";
    const age = now.getTime() - Date.parse(marker.checkedAt);
    if (freshSeconds === undefined || age < 0 || age > freshSeconds * 1000) unknown = true;
  }
  return unknown ? "unknown" : "none";
}

/** `PAYMENTS_DISPUTE_FRESH_SECONDS`: a whole number of seconds, 60 to 30 days; unset or anything else is undefined (closed). */
export function disputeFreshSeconds(env: Readonly<Record<string, string | undefined>>): number | undefined {
  const raw = env.PAYMENTS_DISPUTE_FRESH_SECONDS;
  if (raw === undefined || !/^[1-9][0-9]{1,6}$/.test(raw)) return undefined;
  const value = Number(raw);
  return value >= 60 && value <= 30 * 86_400 ? value : undefined;
}

type CtokensStored = { sessionId: string; accountId: string; amountCtokens: number; merchantReference: string; authorizationId?: string; settlementReference?: string; capturedCtokens?: number; refundedCtokens?: number };
function ctokensStored(data: unknown): CtokensStored | null {
  const value = stored(data);
  if (!value || value.tender !== "ctokens" || typeof value.sessionId !== "string" || typeof value.accountId !== "string" || typeof value.merchantReference !== "string"
    || typeof value.amountCtokens !== "number" || value.merchantReference !== `vyn:${value.sessionId}:${value.amountCtokens}`) return null;
  return value as unknown as CtokensStored;
}

type Context = Readonly<{
  options: PaymentsReconcileOptions; report: PaymentsReconcileReport;
  incomplete(what: string): void; find(finding: PaymentFinding): void; oldEnough(at: Date): boolean;
}>;

export async function reconcilePayments(
  ports: Readonly<{ medusa: MedusaReconcilePort; stripe?: StripeReconcilePort; relics?: RelicsReconcilePort }>,
  options: PaymentsReconcileOptions,
): Promise<PaymentsReconcileReport> {
  const { mode, since, now, minAgeSeconds, maxPages, pageSize, refreshSeconds } = options;
  if (mode !== "report" && mode !== "apply") throw new Error("Invalid reconcile mode");
  for (const value of [minAgeSeconds, maxPages, pageSize, refreshSeconds]) if (!Number.isSafeInteger(value) || value < 1) throw new Error("Invalid reconcile options");
  if (Number.isNaN(since.getTime()) || Number.isNaN(now.getTime()) || since.getTime() >= now.getTime()) throw new Error("Invalid reconcile window");
  const report: PaymentsReconcileReport = {
    mode, status: "completed", incomplete: [], findings: [],
    actions: { holdsReversed: 0, disputeMarkersWritten: 0, relicsReplays: 0 },
    seen: { cardPayments: 0, ctokensPayments: 0, intents: 0, ctokensSessionsChecked: 0 },
  };
  const context: Context = {
    options, report,
    incomplete: what => { report.status = "partial"; if (!report.incomplete.includes(what)) report.incomplete.push(what); },
    find: finding => { report.findings.push(finding); },
    oldEnough: at => now.getTime() - at.getTime() >= minAgeSeconds * 1000,
  };
  const limit = pageSize * maxPages;

  const payments = await ports.medusa.payments(since, limit);
  if (!payments.complete) context.incomplete("medusa_payments");
  const live = payments.rows.filter(row => !row.canceled);
  const cardPayments = live.filter(row => row.providerId === CARD_PROVIDER_ID);
  const ctokensPayments = live.filter(row => row.providerId === CTOKENS_PROVIDER_ID);
  report.seen.cardPayments = cardPayments.length;
  report.seen.ctokensPayments = ctokensPayments.length;

  if (ports.stripe) await reconcileCard(ports.stripe, ports.medusa, cardPayments, payments.rows, context);
  else if (cardPayments.length > 0) context.incomplete("stripe_not_configured");

  checkCtokensPayments(ctokensPayments, context);
  await reconcileCtokensSessions(ports, limit, context);
  return report;
}

/** ctokens payments: what Medusa recorded against what the provider stored from relics. */
function checkCtokensPayments(payments: readonly PaymentRow[], { find }: Context) {
  for (const payment of payments) {
    const value = ctokensStored(payment.data);
    const base = { tender: "ctokens" as const, sessionId: value?.sessionId ?? payment.sessionId, paymentId: payment.id, intentId: null };
    if (!value || value.capturedCtokens === undefined) { find({ ...base, code: "unknown_outcome", detail: "payment has no relics capture recorded" }); continue; }
    if (payment.currency !== "usd" || value.capturedCtokens !== payment.capturedMinor) find({ ...base, code: "amount_mismatch", detail: "captured ctokens differ from Medusa's captures" });
    if ((value.refundedCtokens ?? 0) !== payment.refundedMinor) find({ ...base, code: "amount_mismatch", detail: "refunded ctokens differ from Medusa's refunds" });
  }
}

/** ctokens sessions that never became a payment but reached relics (the provider records an authorization id once authorize ran). */
async function reconcileCtokensSessions(ports: Readonly<{ medusa: MedusaReconcilePort; relics?: RelicsReconcilePort }>, limit: number, context: Context) {
  const { options, report, find, incomplete, oldEnough } = context;
  const sessions = await ports.medusa.sessionsWithoutPayment(options.since, limit);
  if (!sessions.complete) incomplete("medusa_sessions");
  for (const session of sessions.rows) {
    if (session.providerId !== CTOKENS_PROVIDER_ID || !oldEnough(session.createdAt)) continue;
    const value = ctokensStored(session.data);
    if (!value || value.authorizationId === undefined) continue;
    report.seen.ctokensSessionsChecked++;
    const base = { tender: "ctokens" as const, sessionId: value.sessionId, paymentId: null, intentId: null };
    // A capture was sent (its settlement reference is stored) and its outcome is unknown: relics may still settle it, so the
    // hold is never replayed, reversed or captured by the pass. A human checks relics (security review P6 HIGH 1).
    if (value.settlementReference !== undefined || value.capturedCtokens !== undefined) {
      find({ ...base, code: "unknown_outcome", detail: "a capture was sent for this hold and its outcome is unknown; a human checks relics" });
      continue;
    }
    if (options.mode === "report" || !ports.relics) {
      if (!ports.relics) incomplete("relics_not_configured");
      find({ ...base, code: "unknown_outcome", detail: "relics state not read; an apply pass resolves it" });
      continue;
    }
    report.actions.relicsReplays++;
    const replay = await ports.relics.replayAuthorize({ accountId: value.accountId, amount: value.amountCtokens, merchantReference: value.merchantReference });
    if (!replay.ok) { incomplete("relics"); find({ ...base, code: "unknown_outcome", detail: `relics replay failed (${replay.error.kind})` }); continue; }
    const { authorization, matchesRequest } = replay.value;
    if (!matchesRequest.amount || !matchesRequest.accountId) { find({ ...base, code: "relics_replay_mismatch", detail: "relics hold has another amount or account" }); continue; }
    if (HELD.has(authorization.status)) {
      // The session may have become a payment since the listing (a checkout that completed meanwhile): then it is not an orphan.
      if (await ports.medusa.sessionHasPayment(session.id)) continue;
      const released = await ports.relics.reverse(authorization.authorizationId, `vyn:reverse:${value.sessionId}`);
      if (released.ok) { report.actions.holdsReversed++; find({ ...base, code: "orphan_hold_reversed", detail: "orphan hold released" }); }
      else find({ ...base, code: "orphan_hold_reversal_failed", detail: `release failed (${released.error.kind})` });
    } else if (TAKEN.has(authorization.status)) {
      // The customer's ctokens were taken but no order exists. Never captured again and never refunded here: a human decides.
      find({ ...base, code: "unknown_outcome", detail: "relics captured this hold but Medusa has no payment; a human refunds or completes" });
    } else if (!FREE.has(authorization.status)) {
      find({ ...base, code: "unknown_outcome", detail: `relics hold is ${authorization.status}` });
    }
  }
}

async function reconcileCard(stripe: StripeReconcilePort, medusa: MedusaReconcilePort, cardPayments: readonly PaymentRow[], allPayments: readonly PaymentRow[], context: Context) {
  const { options, report, find, incomplete, oldEnough } = context;
  const listed = await stripe.listServiceIntents(options.since, options.maxPages);
  if (!listed.ok) { incomplete("stripe_intents"); return; }
  if (!listed.value.complete) incomplete("stripe_intents");
  const intents = new Map(listed.value.intents.map(intent => [intent.id, intent]));
  report.seen.intents = intents.size;
  const intentOf = (row: PaymentRow): string | null => (isRecord(row.data) && typeof row.data.id === "string" ? row.data.id : null);
  // Intents any Medusa payment points at, canceled ones included (a canceled card payment was refunded by its compensation).
  const claimed = new Set(allPayments.filter(row => row.providerId === CARD_PROVIDER_ID).map(intentOf).filter((id): id is string => id !== null));

  const markers = new Map<string, DisputeMarkerStatus>(); // payment id -> wanted marker (only payments whose intent checked out)
  const paymentByIntent = new Map<string, PaymentRow>();
  for (const payment of cardPayments) {
    const intentId = intentOf(payment);
    const base = { tender: "card" as const, sessionId: storedText(payment.data, "sessionId") ?? payment.sessionId, paymentId: payment.id, intentId };
    if (!intentId) { find({ ...base, code: "medusa_payment_without_stripe_intent", detail: "payment data names no PaymentIntent" }); continue; }
    paymentByIntent.set(intentId, payment);
    let intent = intents.get(intentId) ?? null;
    if (!intent) {
      const fetched = await stripe.retrieveIntent(intentId);
      if (!fetched.ok) { incomplete("stripe_intents"); continue; }
      intent = fetched.value;
    }
    if (!intent || intent.service === null || intent.service !== storedText(payment.data, "service")) {
      find({ ...base, code: "medusa_payment_without_stripe_intent", detail: "Stripe has no PaymentIntent of this service for the payment" });
      continue;
    }
    if (intent.status !== "succeeded") { find({ ...base, code: "unknown_outcome", detail: `PaymentIntent is ${intent.status}` }); continue; }
    if (intent.currency !== payment.currency || intent.receivedMinor !== payment.capturedMinor) {
      find({ ...base, code: "amount_mismatch", detail: "Stripe received another amount than Medusa captured" });
    }
    if (intent.refundedMinor < payment.refundedMinor) find({ ...base, code: "refund_refused", detail: "Medusa records refunds Stripe did not make" });
    else if (intent.refundedMinor > payment.refundedMinor) find({ ...base, code: "amount_mismatch", detail: "Stripe refunded more than Medusa records" });
    markers.set(payment.id, "none");
  }
  for (const intent of intents.values()) {
    if (intent.status !== "succeeded" || claimed.has(intent.id) || !oldEnough(intent.createdAt)) continue;
    // A compensation refund of the whole amount (cancelPayment after Medusa's own write failed) has converged.
    if (intent.refundedMinor >= intent.receivedMinor) continue;
    find({ tender: "card", code: "stripe_intent_without_medusa_payment", sessionId: intent.sessionId, paymentId: null, intentId: intent.id, detail: "money received with no Medusa payment" });
  }

  const disputes = await stripe.listDisputes(options.since, options.maxPages);
  if (!disputes.ok) { incomplete("stripe_disputes"); return; }
  if (!disputes.value.complete) incomplete("stripe_disputes");
  const byIntent = new Map<string, string[]>();
  for (const dispute of disputes.value.disputes) byIntent.set(dispute.paymentIntentId, [...(byIntent.get(dispute.paymentIntentId) ?? []), dispute.status]);
  for (const [intentId, statuses] of byIntent) {
    const payment = paymentByIntent.get(intentId);
    const intent = intents.get(intentId);
    if (!payment && !intent) continue; // another service's dispute on the shared account
    const folded = foldDisputes(statuses);
    if (payment && markers.has(payment.id)) markers.set(payment.id, folded);
    if (folded === "open") {
      find({ tender: "card", code: "dispute_opened", sessionId: payment ? (storedText(payment.data, "sessionId") ?? payment.sessionId) : (intent?.sessionId ?? null),
        paymentId: payment?.id ?? null, intentId, detail: "dispute open on Stripe" });
    }
  }
  // A dispute listing that stopped early may have missed a dispute, so it never writes a clear marker (it could lower one).
  for (const payment of cardPayments) {
    const wanted = markers.get(payment.id);
    if (!wanted || options.mode !== "apply") continue;
    const current = readDisputeMarker(payment.metadata);
    const fresh = current && options.now.getTime() - Date.parse(current.checkedAt) < options.refreshSeconds * 1000;
    if (current?.status === wanted && fresh) continue;
    if (!disputes.value.complete && (wanted === "none" || wanted === "won")) continue;
    await medusa.writeDisputeMarker(payment.id, { schemaVersion: DISPUTE_MARKER_SCHEMA, source: "stripe", status: wanted, checkedAt: options.now.toISOString() });
    report.actions.disputeMarkersWritten++;
  }
}
