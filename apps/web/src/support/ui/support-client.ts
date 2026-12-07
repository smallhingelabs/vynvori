/**
 * M8a SA11 (Root grant 2026-12-06 21:18Z; staff paths added on the coordinator's word of 2026-12-06 22:49Z, no second file and no second smoke entry): the one file of the
 * customer and staff support screens that may call `fetch` (scripts/security-smoke.mjs lists exactly this
 * path; apps/web/tests/support-ui.test.ts and support-staff-ui.test.ts pin it and fail on another origin, another path, a wrong method or a second transport). Same-origin only, through `request()`, which
 * refuses every path but the fixed ones below, by method: the customer support routes of SA10a, the staff support routes of SA10b/SA10c and the M1b CSRF endpoint. No cache, no redirects, a bound on every wait.
 * A write carries the M1b double-submit CSRF header and the caller's Idempotency-Key, so a retry of the same message with the same key is answered from the
 * server's stored result and never sends it twice. Answers are handed back unread: `support-model.ts` decides what a screen shows, and nothing here decides a state.
 */
export type Answer = Readonly<{ status: number; body: unknown }>;
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const CURSOR = "[A-Za-z0-9_-]{1,200}";
const KEY = /^[A-Za-z0-9._:-]{8,128}$/;
/** The only paths this file may call, by method. A query holds only the named keys, each once. Staff paths are the same-origin SA10b/SA10c routes under /api/v1/support/staff/. */
const SUPPORT = "/api/v1/support", STAFF = `${SUPPORT}/staff`;
const STATE = "[a-z_]{1,32}";
const READS: readonly RegExp[] = Object.freeze([
  /^\/api\/auth\/csrf$/,
  new RegExp(`^${SUPPORT}/cases(?:\\?after=${CURSOR})?$`),
  new RegExp(`^${SUPPORT}/cases/${UUID}$`),
  new RegExp(`^${SUPPORT}/notices(?:\\?(?:after=${CURSOR}|caseId=${UUID})(?:&(?:after=${CURSOR}|caseId=${UUID}))?)?$`),
  new RegExp(`^${STAFF}/cases(?:\\?(?:after=${CURSOR}|state=${STATE}|assignee=${UUID})(?:&(?:after=${CURSOR}|state=${STATE}|assignee=${UUID})){0,2})?$`),
  new RegExp(`^${STAFF}/cases/${UUID}(?:\\?evidence=(?:true|false))?$`),
  new RegExp(`^${STAFF}/cases/${UUID}/(?:notices|remedy|reconciliation)$`),
]);
const WRITES: readonly RegExp[] = Object.freeze([
  new RegExp(`^${SUPPORT}/cases/${UUID}/evidence$`),
  new RegExp(`^${STAFF}/cases/${UUID}/(?:assign|transition|notes|reconciliation/escalate)$`),
]);
/** Time to wait for one answer. An engineering bound, not a business value. */
export const REQUEST_TIMEOUT_MS = 30_000;

/** The one transport. Exported for the pinning test only. */
export async function request(path: string, init: Readonly<{ method: "GET" | "POST"; headers?: Record<string, string>; body?: string }>): Promise<Answer | null> {
  if (!(init.method === "GET" ? READS : WRITES).some(pattern => pattern.test(path))) return null;
  const keys = [...new URLSearchParams(path.split("?")[1] ?? "").keys()];
  if (new Set(keys).size !== keys.length) return null; // a query key at most once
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

// ---- staff (SA11, staff screens). Reads are GET with no body; every write is a POST with the CSRF header and the caller's Idempotency-Key. ----------------------------
const staffQuery = (entries: readonly (readonly [string, string | null | undefined])[]) => query(entries);
export const staffInbox = (options: Readonly<{ after?: string | null; state?: string | null; assignee?: string | null }> = {}) =>
  request(`${STAFF}/cases${staffQuery([["state", options.state], ["assignee", options.assignee], ["after", options.after]])}`, { method: "GET" });
export const staffCase = (caseId: string, evidence = false) => request(`${STAFF}/cases/${caseId}${evidence ? "?evidence=true" : ""}`, { method: "GET" });
export const staffNotices = (caseId: string) => request(`${STAFF}/cases/${caseId}/notices`, { method: "GET" });
export const staffRemedy = (caseId: string) => request(`${STAFF}/cases/${caseId}/remedy`, { method: "GET" });
export const staffReconciliation = (caseId: string) => request(`${STAFF}/cases/${caseId}/reconciliation`, { method: "GET" });

/** One staff command. No token and nothing is posted: unreachable is `null`, a refusal reads as "sign in". Same contract as `sendMessage`. */
async function staffCommand(path: string, payload: Readonly<Record<string, unknown>>, key: string): Promise<Answer | null> {
  if (!KEY.test(key)) return null;
  const token = await csrfToken();
  if (token === null) return null;
  if (token === "refused") return { status: 401, body: { error: { code: "SUPPORT_AUTH_REQUIRED" } } };
  return request(path, { method: "POST", headers: { "content-type": "application/json", "x-vynvori-csrf": token, "idempotency-key": key }, body: JSON.stringify(payload) });
}
export const staffAssign = (caseId: string, assigneeProfileId: string, expectedRevision: number, key: string) =>
  staffCommand(`${STAFF}/cases/${caseId}/assign`, { assigneeProfileId, expectedRevision }, key);
export const staffTransition = (caseId: string, toState: string, reasonCode: string, expectedRevision: number, key: string) =>
  staffCommand(`${STAFF}/cases/${caseId}/transition`, { toState, reasonCode, expectedRevision }, key);
export const staffNote = (caseId: string, body: string, key: string) => staffCommand(`${STAFF}/cases/${caseId}/notes`, { kind: "staff_note", body }, key);
export const staffEscalate = (caseId: string, reasonCode: string, expectedRevision: number, key: string) =>
  staffCommand(`${STAFF}/cases/${caseId}/reconciliation/escalate`, { reasonCode, expectedRevision }, key);
