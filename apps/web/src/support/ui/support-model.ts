/**
 * M8a SA11: the customer support screens' model. Pure and framework-free, so a test and the fixture browser run use it as it is. It turns what the SA10a customer
 * routes answer (`/api/v1/support/cases`, `/cases/:id`, `/notices`) into one screen state, and nothing else. It decides no case state, makes no promise about time
 * or money and invents no wording about a decision: the words a customer reads about their case are the server's fixed `publicMessage` and notice text, plus the
 * short labels below. A shape the routes do not produce is read as "unavailable", never repaired.
 */
export type CaseKind = "financial_reconciliation" | "quality_issue" | "lost_capability" | "partial_bundle";
export type CaseState = "open" | "under_review" | "remedy_pending" | "resolved";
export type CaseItem = Readonly<{ caseId: string; kind: CaseKind; state: CaseState; publicMessage: string; storefrontId: string; createdAt: string }>;
export type NoticeItem = Readonly<{
  noticeId: string; caseId: string; templateKey: string; storefrontId: string; createdAt: string;
  rendered: Readonly<{ title: string; body: string; brandName: string; legalEntityLine: string | null; text: string }> | null;
}>;
export type Page<T> = Readonly<{ items: readonly T[]; next: string | null }>;

/** Why a screen cannot show its data. `closed` is the gate (503 SUPPORT_DISABLED); it is also what a deployment without support shows. */
export type ProblemKind = "closed" | "sign_in" | "not_found" | "not_configured" | "rate_limited" | "unavailable" | "invalid" | "closed_case" | "too_long" | "send_unconfirmed";
export type Problem = Readonly<{ kind: ProblemKind; retryable: boolean }>;

export type ScreenState<T> =
  | Readonly<{ status: "loading" }>
  | Readonly<{ status: "ready"; data: T }>
  | Readonly<{ status: "empty" }>
  | Readonly<{ status: "problem"; problem: Problem }>;

export const KIND_LABEL: Readonly<Record<CaseKind, string>> = Object.freeze({
  financial_reconciliation: "A result we could not confirm",
  quality_issue: "A quality report",
  lost_capability: "A service became unavailable",
  partial_bundle: "A package that did not fully complete",
});
export const STATE_LABEL: Readonly<Record<CaseState, string>> = Object.freeze({
  open: "Received", under_review: "Being reviewed", remedy_pending: "Next step in progress", resolved: "Closed",
});
/** The four public states in order, for the progress list on a case. */
export const STATE_ORDER: readonly CaseState[] = Object.freeze(["open", "under_review", "remedy_pending", "resolved"]);

/** What each problem says and offers. Fixed words; the server's own message is never echoed, so no server detail can reach the page. */
export const PROBLEM_TEXT: Readonly<Record<ProblemKind, Readonly<{ title: string; body: string }>>> = Object.freeze({
  closed: { title: "Support is not available", body: "Support is not open here yet. Nothing was lost, and nothing you did is affected." },
  sign_in: { title: "Sign in to see your cases", body: "Your cases are private to your account. Sign in, then come back to this page." },
  not_found: { title: "We could not find that case", body: "It may not exist, or it may belong to another account." },
  not_configured: { title: "Support is not set up yet", body: "This part of support is not ready. Nothing was lost." },
  rate_limited: { title: "Too many requests", body: "Wait a moment, then try again." },
  unavailable: { title: "Support is temporarily unavailable", body: "We could not load this just now. Nothing was changed. Try again in a moment." },
  invalid: { title: "That could not be sent", body: "Check what you wrote and try again." },
  closed_case: { title: "This case is closed", body: "A closed case cannot take a new message." },
  send_unconfirmed: { title: "We could not confirm your message", body: "It may not have been sent. Send it again: it will not be added twice." },
  too_long: { title: "That message is too long", body: "Shorten it and send it again." },
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const KINDS = new Set<string>(Object.keys(KIND_LABEL)), STATES = new Set<string>(STATE_ORDER);
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown, max = 4000): value is string => typeof value === "string" && value.length > 0 && value.length <= max;

/** Reads one case as the route answers it. Only the six customer fields are kept; anything else is dropped, and a wrong type makes the whole answer unreadable. */
export function readCase(value: unknown): CaseItem | null {
  if (!isRecord(value)) return null;
  const { caseId, kind, state, publicMessage, storefrontId, createdAt } = value;
  if (typeof caseId !== "string" || !UUID.test(caseId) || typeof kind !== "string" || !KINDS.has(kind) || typeof state !== "string" || !STATES.has(state)) return null;
  if (!text(publicMessage) || !text(storefrontId, 64) || !text(createdAt, 64)) return null;
  return Object.freeze({ caseId, kind: kind as CaseKind, state: state as CaseState, publicMessage, storefrontId, createdAt });
}
export function readNotice(value: unknown): NoticeItem | null {
  if (!isRecord(value)) return null;
  const { noticeId, caseId, templateKey, storefrontId, createdAt, rendered } = value;
  if (typeof noticeId !== "string" || !UUID.test(noticeId) || typeof caseId !== "string" || !UUID.test(caseId) || !text(templateKey, 128) || !text(storefrontId, 64) || !text(createdAt, 64)) return null;
  if (rendered === null) return Object.freeze({ noticeId, caseId, templateKey, storefrontId, createdAt, rendered: null });
  if (!isRecord(rendered) || !text(rendered.title, 300) || !text(rendered.body) || !text(rendered.brandName, 120) || !text(rendered.text)) return null;
  const legal = rendered.legalEntityLine;
  if (legal !== null && !text(legal, 400)) return null;
  return Object.freeze({ noticeId, caseId, templateKey, storefrontId, createdAt, rendered: Object.freeze({ title: rendered.title, body: rendered.body, brandName: rendered.brandName, legalEntityLine: legal, text: rendered.text }) });
}
const cursor = (value: unknown): string | null | undefined => (value === null ? null : typeof value === "string" && /^[A-Za-z0-9_-]{1,200}$/.test(value) ? value : undefined);

function readPage<T>(body: unknown, listKey: string, read: (value: unknown) => T | null): Page<T> | null {
  if (!isRecord(body) || !Array.isArray(body[listKey])) return null;
  const items: T[] = [];
  for (const entry of body[listKey] as unknown[]) { const item = read(entry); if (item === null) return null; items.push(item); }
  const next = cursor(body.next);
  return next === undefined ? null : Object.freeze({ items: Object.freeze(items), next });
}
export const readCasePage = (body: unknown) => readPage(body, "cases", readCase);
export const readNoticePage = (body: unknown) => readPage(body, "notices", readNotice);
export const readOneCase = (body: unknown): CaseItem | null => (isRecord(body) ? readCase(body.case) : null);

/** The screen state for a list answer: a readable empty page is "empty", a readable page is "ready", anything else is a problem. */
export function listState<T>(answer: Readonly<{ status: number; body: unknown }> | null, read: (body: unknown) => Page<T> | null): ScreenState<Page<T>> {
  if (answer === null) return { status: "problem", problem: { kind: "unavailable", retryable: true } };
  if (answer.status !== 200) return { status: "problem", problem: problemFor(answer.status, answer.body) };
  const page = read(answer.body);
  if (page === null) return { status: "problem", problem: { kind: "unavailable", retryable: true } };
  return page.items.length === 0 ? { status: "empty" } : { status: "ready", data: page };
}
export function caseState(answer: Readonly<{ status: number; body: unknown }> | null): ScreenState<CaseItem> {
  if (answer === null) return { status: "problem", problem: { kind: "unavailable", retryable: true } };
  if (answer.status !== 200) return { status: "problem", problem: problemFor(answer.status, answer.body) };
  const item = readOneCase(answer.body);
  return item === null ? { status: "problem", problem: { kind: "unavailable", retryable: true } } : { status: "ready", data: item };
}

/** The route's error code (`SUPPORT_*`) decides, the status is the fallback. The message text is never read. */
export function problemFor(status: number, body: unknown): Problem {
  const code = isRecord(body) && isRecord(body.error) && typeof body.error.code === "string" ? body.error.code : "";
  switch (code) {
    case "SUPPORT_DISABLED": return { kind: "closed", retryable: false };
    case "SUPPORT_NOT_CONFIGURED": return { kind: "not_configured", retryable: false };
    case "SUPPORT_AUTH_REQUIRED": return { kind: "sign_in", retryable: false };
    case "SUPPORT_NOT_FOUND": return { kind: "not_found", retryable: false };
    case "SUPPORT_RATE_LIMITED": return { kind: "rate_limited", retryable: true };
    case "SUPPORT_CASE_CLOSED": return { kind: "closed_case", retryable: false };
    case "SUPPORT_LIMIT_EXCEEDED": return { kind: "too_long", retryable: false };
    case "SUPPORT_INVALID_REQUEST": case "SUPPORT_PAYLOAD_TOO_LARGE": case "SUPPORT_IDEMPOTENCY_CONFLICT": case "SUPPORT_FORBIDDEN": return { kind: "invalid", retryable: false };
    default: break;
  }
  if (status === 401) return { kind: "sign_in", retryable: false };
  if (status === 404) return { kind: "not_found", retryable: false };
  if (status === 429) return { kind: "rate_limited", retryable: true };
  return { kind: "unavailable", retryable: true };
}

/** `2026-12-06T21:15:30.123456Z` to `2026-12-06 21:15 UTC`. No locale, no clock: the same string on every machine and in every test. */
export function formatInstant(value: string): string {
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/.exec(value);
  return match ? `${match[1]} ${match[2]} UTC` : value;
}
export const caseHref = (caseId: string) => `/account/support/${caseId}`;
export const noticesHref = (caseId?: string) => (caseId ? `/account/support/notices?case=${caseId}` : "/account/support/notices");
export const isCaseId = (value: string) => UUID.test(value);

/** A message the customer may send: at least one character that is not whitespace. The length limit is the server's configured value and is never guessed here. */
export const messageReady = (value: string) => value.trim().length > 0;
