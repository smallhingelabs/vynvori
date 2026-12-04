import "server-only";
import { SupportTemplateKeyV1Schema, type SupportTemplateKeyV1 } from "@vynvori/contracts/support-internal";

/**
 * M8a SA5 notice templates (ADR-0027 D9). Pure and versioned: one template per doc 19 event, rendered from references the outbox holds (template key, version,
 * a customer-safe class and, for one template, three integers). Nothing here reads a database, a clock or the network, and nothing here can carry a provider
 * cost, an invoice, a staff id, an idempotency key, a signed URL, a promised time or an ETA: every template is fixed text, and every rendered notice is
 * scanned by `noticeContentViolations` before it leaves this module (a violation is a poison intent, never a send).
 *
 * Wording that depends on a term the founder has not approved shows `TERM_PLACEHOLDER`, never a guess. Each notice names its storefront's brand; the
 * legal-entity line is a per-storefront founder value and is omitted when unset (ADR-0027 records the gap).
 */

/** Bump together with `vynvori_support.support_notice_template_version()` in migration 0005 (a test compares the two). A new version adds a new text; it never rewrites an old one. */
const TEMPLATE_VERSION = 1;
/** A function, not an exported number: the version is a code identity, and `packages/db/src` exports no numeric constants (ledger-isolation test). */
export const supportNoticeTemplateVersion = (): number => TEMPLATE_VERSION;
/** The marked placeholder for an unapproved term. A founder-approved term replaces it in a later template version. */
export const TERM_PLACEHOLDER = "[terms not yet approved]";

export type NoticeClass = "review" | "needs_info" | "next_step" | "closed" | "upheld" | "not_upheld";
export interface NoticeBrand { readonly brandName: string; readonly legalEntityLine?: string | null | undefined }
export interface NoticeAmounts { readonly heldUnits: number; readonly settledUnits: number; readonly releasedUnits: number }
export interface NoticeRenderInput {
  readonly templateKey: string;
  readonly templateVersion: number;
  readonly noticeClass: string | null;
  readonly amounts: NoticeAmounts | null;
  readonly brand: NoticeBrand | undefined;
}
export interface RenderedNotice {
  readonly title: string;
  readonly body: string;
  readonly brandName: string;
  readonly legalEntityLine: string | null;
  /** The whole notice as plain text: title, body, then the brand (and legal line). Always escape it when it is put into markup. */
  readonly text: string;
}

/** Codes only. The message is the code: a render failure never carries content, a brand string or a driver message. */
export type NoticeRenderCode = "UNKNOWN_TEMPLATE" | "UNKNOWN_VERSION" | "BAD_CLASS" | "BAD_AMOUNTS" | "NO_BRAND" | "BAD_BRAND" | "CONTENT_RULE";
export class NoticeRenderError extends Error {
  constructor(readonly code: NoticeRenderCode) { super(code); this.name = "NoticeRenderError"; }
}

/** Which keys have an outbox path. The other two belong to no case (ADR-0027 records the gap: the intent contract is case-bound). */
export const CASE_BOUND_TEMPLATE_KEYS = Object.freeze([
  "artifact_persistence_failure", "case_assigned", "case_created", "case_remedied", "case_status_changed", "closure_pending", "closure_verified", "final_delivered",
  "objective_nonconformance_decision", "provider_unknown_under_reconciliation", "reconciliation_resolved_verified", "route_qualification_revoked", "slot_partial_failure",
] as const satisfies readonly SupportTemplateKeyV1[]);
export const CASELESS_TEMPLATE_KEYS = Object.freeze(["package_authorization_receipt", "remaining_slot_forfeiture_disclosed"] as const satisfies readonly SupportTemplateKeyV1[]);
/** Keys a named system component enqueues (the rest are written by the database from the case event itself). */
export const EXPLICIT_TEMPLATE_KEYS = Object.freeze(["case_remedied", "closure_pending", "closure_verified", "final_delivered", "objective_nonconformance_decision", "reconciliation_resolved_verified"] as const satisfies readonly SupportTemplateKeyV1[]);

type Text = { readonly title: string; readonly body: string };
const STATUS: Readonly<Record<"review" | "needs_info" | "next_step" | "closed", Text>> = Object.freeze({
  review: { title: "Your case is being reviewed", body: "Your case is now being reviewed by a person on our team." },
  needs_info: { title: "We need more information", body: "We need more information from you to continue. Please reply on your case." },
  next_step: { title: "Your case has moved to the next step", body: "We are completing the next step on your case." },
  closed: { title: "Your case is closed", body: "Your case is closed." },
});
const DECISION: Readonly<Record<"upheld" | "not_upheld", Text>> = Object.freeze({
  upheld: { title: "A decision on your case", body: `We reviewed your report and found that the result did not meet the objective standard that applies. What happens next: ${TERM_PLACEHOLDER}.` },
  not_upheld: { title: "A decision on your case", body: "We reviewed your report and found that the result met the objective standard that applies. This decision closes your case." },
});
const FIXED: Readonly<Record<Exclude<SupportTemplateKeyV1, "case_status_changed" | "objective_nonconformance_decision" | "reconciliation_resolved_verified">, Text>> = Object.freeze({
  artifact_persistence_failure: { title: "We could not save a result", body: "A result of your generation could not be saved to your account. We opened a case, and a person on our team will review it. Your account shows the credits held, settled and released for it." },
  case_assigned: { title: "Your case has been assigned", body: "A person on our team has been assigned to your case." },
  case_created: { title: "We received your report", body: "We received your report and opened a case. A person on our team will review it." },
  case_remedied: { title: "A remedy was recorded for your case", body: `A remedy was recorded for your case. The terms of the remedy: ${TERM_PLACEHOLDER}.` },
  closure_pending: { title: "We are verifying your case outcome", body: "We are verifying the outcome of your case before we close it." },
  closure_verified: { title: "Your case outcome is verified", body: "We verified the outcome of your case. Your case is closed." },
  final_delivered: { title: "Your final design was delivered", body: "Your final design was delivered to your account." },
  package_authorization_receipt: { title: "Your package is authorized", body: `We recorded your authorization of this design package. The credits for it are held in your account and shown there. The terms that apply to the package: ${TERM_PLACEHOLDER}.` },
  provider_unknown_under_reconciliation: { title: "We are confirming a result", body: "We could not yet confirm the result of one of your generations. The credits for it stay held while we confirm it, and your account shows them. A person on our team will review it." },
  remaining_slot_forfeiture_disclosed: { title: "About the remaining results in your package", body: `If you continue to final submission, the unused remaining results in your package are forfeited. The terms that apply: ${TERM_PLACEHOLDER}.` },
  route_qualification_revoked: { title: "A change affects your purchase", body: "The production route for your design no longer qualifies after your purchase. We opened a case, and a person on our team will review it." },
  slot_partial_failure: { title: "Part of your package did not complete", body: "One or more results in your package did not complete. A person on our team will review what was and was not delivered. Your account shows the credits held, settled and released for it." },
});

/**
 * The content rules, as data so a test can show each one firing. A rendered template is refused when any rule matches. Digits are allowed only where the
 * caller names the exact amounts it is rendering. The word lists are deliberately blunt: a false alarm costs a template edit, a miss costs a customer a promise.
 */
const RULES: readonly { readonly id: string; readonly pattern: RegExp }[] = Object.freeze([
  { id: "link", pattern: /https?:\/\/|www\.|\bdata:|\bjavascript:/i },
  { id: "email", pattern: /@/ },
  { id: "uuid", pattern: /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}/i },
  { id: "long_hex", pattern: /\b[0-9a-f]{16,}\b/i },
  { id: "time_promise", pattern: /\b(eta|within|hours?|minutes?|seconds?|days?|weeks?|months?|soon|shortly|promptly|immediately|asap|tomorrow|tonight|today|guarantee[sd]?|deadline|sla)\b/i },
  { id: "provider_or_cost", pattern: /\b(providers?|vendors?|suppliers?|invoices?|invoiced|costs?|margins?)\b/i },
  { id: "internal_detail", pattern: /\b(idempotency|keys?|tokens?|signed|staff|operators?|agents?|grants?|admins?|administrators?|internal)\b/i },
  { id: "unapproved_remedy", pattern: /\b(refund(s|ed)?|compensat\w+|reimburs\w+|credit back|free replacement)\b/i },
]);
const DIGIT_RULE_ID = "number";

/** Returns the ids of the rules the text breaks (empty means clean). `allowedNumbers` are the exact amount strings the caller is rendering, nothing else. */
export function noticeContentViolations(text: string, allowedNumbers: readonly string[] = []): string[] {
  const found: string[] = [];
  let stripped = text;
  for (const number of allowedNumbers) stripped = stripped.split(number).join("");
  if (/\d/.test(stripped)) found.push(DIGIT_RULE_ID);
  for (const rule of RULES) if (rule.pattern.test(text)) found.push(rule.id);
  return found;
}
export const NOTICE_CONTENT_RULE_IDS = Object.freeze([DIGIT_RULE_ID, ...RULES.map(rule => rule.id)]);

/** A brand string is plain text on one line, 1 to 80 characters (the legal line up to 200). No markup characters: the page must escape anyway, and this keeps it dull. */
const SAFE_LINE = /^[^\u0000-\u001f\u007f-\u009f\u2028\u2029<>]+$/;
const cleanLine = (value: string, max: number) => {
  const trimmed = value.trim();
  return trimmed.length >= 1 && trimmed.length <= max && SAFE_LINE.test(trimmed) ? trimmed : null;
};

const isCount = (value: number) => Number.isSafeInteger(value) && value >= 0;

/** Renders one notice, or throws a `NoticeRenderError` that carries a code and nothing else. */
export function renderNotice(input: NoticeRenderInput): RenderedNotice {
  const key = SupportTemplateKeyV1Schema.safeParse(input.templateKey);
  if (!key.success) throw new NoticeRenderError("UNKNOWN_TEMPLATE");
  if (input.templateVersion !== TEMPLATE_VERSION) throw new NoticeRenderError("UNKNOWN_VERSION");
  if (!input.brand) throw new NoticeRenderError("NO_BRAND");
  const brandName = cleanLine(input.brand.brandName, 80);
  const legal = input.brand.legalEntityLine === undefined || input.brand.legalEntityLine === null ? null : cleanLine(input.brand.legalEntityLine, 200);
  if (brandName === null || (input.brand.legalEntityLine !== undefined && input.brand.legalEntityLine !== null && legal === null)) throw new NoticeRenderError("BAD_BRAND");

  const templateKey = key.data;
  let text: Text;
  let allowed: string[] = [];
  if (templateKey === "case_status_changed") {
    if (input.amounts !== null) throw new NoticeRenderError("BAD_AMOUNTS");
    if (input.noticeClass === null || !Object.hasOwn(STATUS, input.noticeClass)) throw new NoticeRenderError("BAD_CLASS");
    text = STATUS[input.noticeClass as keyof typeof STATUS];
  } else if (templateKey === "objective_nonconformance_decision") {
    if (input.amounts !== null) throw new NoticeRenderError("BAD_AMOUNTS");
    if (input.noticeClass === null || !Object.hasOwn(DECISION, input.noticeClass)) throw new NoticeRenderError("BAD_CLASS");
    text = DECISION[input.noticeClass as keyof typeof DECISION];
  } else if (templateKey === "reconciliation_resolved_verified") {
    if (input.noticeClass !== null) throw new NoticeRenderError("BAD_CLASS");
    const a = input.amounts;
    // The customer's held credits are exactly what was settled plus what was released; anything else is a bad intent, not a notice.
    if (a === null || !isCount(a.heldUnits) || !isCount(a.settledUnits) || !isCount(a.releasedUnits) || a.heldUnits !== a.settledUnits + a.releasedUnits) throw new NoticeRenderError("BAD_AMOUNTS");
    allowed = [String(a.heldUnits), String(a.settledUnits), String(a.releasedUnits)];
    text = { title: "The result was confirmed", body: `We confirmed the result of your generation. Credits held: ${a.heldUnits}. Credits settled: ${a.settledUnits}. Credits released back to you: ${a.releasedUnits}.` };
  } else {
    if (input.noticeClass !== null) throw new NoticeRenderError("BAD_CLASS");
    if (input.amounts !== null) throw new NoticeRenderError("BAD_AMOUNTS");
    text = FIXED[templateKey];
  }
  // The content rules run on the template text only: the brand and legal line are founder values (a legal entity may contain a digit) validated above.
  if (noticeContentViolations(text.title + "\n" + text.body, allowed).length > 0) throw new NoticeRenderError("CONTENT_RULE");
  const signature = legal === null ? brandName : brandName + "\n" + legal;
  return Object.freeze({ title: text.title, body: text.body, brandName, legalEntityLine: legal, text: text.title + "\n\n" + text.body + "\n\n" + signature });
}
