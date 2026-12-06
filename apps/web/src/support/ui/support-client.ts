/**
 * M8a SA11 (Root grant 2026-12-06 21:18Z): the one file of the customer support screens that may call `fetch` (scripts/security-smoke.mjs lists exactly this
 * path; apps/web/tests/support-ui.test.ts pins it and fails on another origin, another path or a second transport). Same-origin only, through `request()`, which
 * refuses every path but the fixed ones below: the customer support routes of SA10a and the M1b CSRF endpoint. No cache, no redirects, a bound on every wait.
 * A write carries the M1b double-submit CSRF header and the caller's Idempotency-Key, so a retry of the same message with the same key is answered from the
 * server's stored result and never sends it twice. Answers are handed back unread: `support-model.ts` decides what a screen shows, and nothing here decides a state.
 */
export type Answer = Readonly<{ status: number; body: unknown }>;
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const CURSOR = "[A-Za-z0-9_-]{1,200}";
const KEY = /^[A-Za-z0-9._:-]{8,128}$/;
/** The only paths this file may call. A query holds at most `after` and, for notices, `caseId`, each once. */
const PATHS: readonly RegExp[] = Object.freeze([
  /^\/api\/auth\/csrf$/,
  new RegExp(`^/api/v1/support/cases(?:\\?after=${CURSOR})?$`),
  new RegExp(`^/api/v1/support/cases/${UUID}$`),
  new RegExp(`^/api/v1/support/cases/${UUID}/evidence$`),
  new RegExp(`^/api/v1/support/notices(?:\\?(?:after=${CURSOR}|caseId=${UUID})(?:&(?:after=${CURSOR}|caseId=${UUID}))?)?$`),
]);
/** Time to wait for one answer. An engineering bound, not a business value. */
export const REQUEST_TIMEOUT_MS = 30_000;

/** The one transport. Exported for the pinning test only. */
export async function request(path: string, init: Readonly<{ method: "GET" | "POST"; headers?: Record<string, string>; body?: string }>): Promise<Answer | null> {
  if (!PATHS.some(pattern => pattern.test(path))) return null;
  try {
    const response = await fetch(path, { ...init, cache: "no-store", credentials: "same-origin", redirect: "error", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    let body: unknown = null;
    try { body = await response.json(); } catch { /* an empty or non-JSON body is read as unavailable by the model */ }
    return { status: response.status, body };
  } catch { return null; }
}

/** The token, or why there is none: `null` for a failure to reach or a server fault (unavailable, try again), `"refused"` when the server answered but gave none (sign in). */
async function csrfToken(): Promise<string | "refused" | null> {
  const answer = await request("/api/auth/csrf", { method: "GET" });
  if (answer === null || answer.status >= 500) return null;
  const token = answer.status === 200 && answer.body && typeof answer.body === "object" ? (answer.body as { csrfToken?: unknown }).csrfToken : null;
  return typeof token === "string" && token.length > 0 ? token : "refused";
}

const query = (entries: readonly (readonly [string, string | null | undefined])[]) => {
  const params = new URLSearchParams();
  for (const [name, value] of entries) if (value) params.set(name, value);
  const text = params.toString();
  return text === "" ? "" : `?${text}`;
};

export const listCases = (after?: string | null) => request(`/api/v1/support/cases${query([["after", after]])}`, { method: "GET" });
export const readCase = (caseId: string) => request(`/api/v1/support/cases/${caseId}`, { method: "GET" });
export const listNotices = (options: Readonly<{ after?: string | null; caseId?: string | null }> = {}) =>
  request(`/api/v1/support/notices${query([["caseId", options.caseId], ["after", options.after]])}`, { method: "GET" });

/** A customer message on one case. With no CSRF token nothing is sent: a failure to reach the token route is `null` (unavailable), a refusal reads as "sign in". No write can have happened either way. */
export async function sendMessage(caseId: string, body: string, key: string): Promise<Answer | null> {
  if (!KEY.test(key)) return null;
  const token = await csrfToken();
  if (token === null) return null;
  if (token === "refused") return { status: 401, body: { error: { code: "SUPPORT_AUTH_REQUIRED" } } };
  return request(`/api/v1/support/cases/${caseId}/evidence`, { method: "POST", headers: { "content-type": "application/json", "x-vynvori-csrf": token, "idempotency-key": key }, body: JSON.stringify({ kind: "customer_message", body }) });
}

export const newKey = () => crypto.randomUUID();
