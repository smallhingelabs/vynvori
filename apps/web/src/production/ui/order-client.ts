/**
 * M5 S10: the one file of the customer order screens that may call `fetch`. It is the only transport: same-origin only, through `request()`, which refuses every path
 * but the fixed ones below, by method (the S10 order routes and the M1b CSRF endpoint). No cache, no redirects, a bound on every wait. A write carries the M1b
 * double-submit CSRF header and the caller's Idempotency-Key, so a retry of the same approval with the same key is answered from the server's stored result and
 * never counts twice. The proof grant travels in a header, never in a URL, and is used once. Answers are handed back unread: `order-model.ts` decides what a screen
 * shows, and nothing here decides a state. (scripts/security-smoke.mjs bans fetch calls everywhere else in apps/web.)
 */
export type Answer = Readonly<{ status: number; body: unknown }>;
export type ProofAnswer = Readonly<{ status: number; bytes: ArrayBuffer | null }>;

const ORDER = "[A-Za-z0-9_]{1,128}";
const KEY = /^[A-Za-z0-9._:-]{8,128}$/;
const GRANT = /^[A-Za-z0-9_-]{43}$/;
const BASE = "/api/v1/orders";
const READS: readonly RegExp[] = Object.freeze([
  /^\/api\/auth\/csrf$/,
  new RegExp(`^${BASE}/${ORDER}/status$`),
  new RegExp(`^${BASE}/${ORDER}/lines/${ORDER}/proof$`),
]);
const WRITES: readonly RegExp[] = Object.freeze([
  new RegExp(`^${BASE}/${ORDER}/lines/${ORDER}/proof-grants$`),
  new RegExp(`^${BASE}/${ORDER}/lines/${ORDER}/proof-approval$`),
]);
/** Time to wait for one answer. An engineering bound, not a business value. */
export const REQUEST_TIMEOUT_MS = 30_000;
/** Header that carries the one-time proof grant. Must equal PROOF_GRANT_HEADER of the HTTP boundary (a test compares them). */
export const PROOF_GRANT_HEADER = "x-vynvori-proof-grant";
/** An engineering bound on what the page will hold in memory and hash, not a business value (the founder's artifact size cap is unset). Larger answers are refused as unavailable. */
export const MAX_PROOF_BYTES = 16 * 1024 * 1024;

type Init = Readonly<{ method: "GET" | "POST"; headers?: Record<string, string>; body?: string }>;
const allowed = (path: string, method: "GET" | "POST") => !path.includes("?") && (method === "GET" ? READS : WRITES).some(pattern => pattern.test(path));

/** The one transport. Exported for the pinning test only. */
export async function request(path: string, init: Init): Promise<Answer | null> {
  if (!allowed(path, init.method)) return null;
  try {
    const response = await fetch(path, { ...init, cache: "no-store", credentials: "same-origin", redirect: "error", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    let body: unknown = null;
    try { body = await response.json(); } catch { /* an empty or non-JSON body is read as unavailable by the model */ }
    return { status: response.status, body };
  } catch { return null; }
}

/** The token, or why there is none: `null` for a failure to reach or a server fault (try again), `"refused"` when the server answered but gave none (sign in). */
async function csrfToken(): Promise<string | "refused" | null> {
  const answer = await request("/api/auth/csrf", { method: "GET" });
  if (answer === null || answer.status >= 500) return null;
  const token = answer.status === 200 && answer.body && typeof answer.body === "object" ? (answer.body as { csrfToken?: unknown }).csrfToken : null;
  return typeof token === "string" && token.length > 0 ? token : "refused";
}
const refused: Answer = { status: 401, body: { error: { code: "ORDER_AUTH_REQUIRED" } } };

export const orderStatus = (orderId: string) => request(`${BASE}/${orderId}/status`, { method: "GET" });

/** Asks for a one-time grant for the proof the customer owes an approval of. With no CSRF token nothing is sent. */
export async function mintProofGrant(orderId: string, lineId: string): Promise<Answer | null> {
  const token = await csrfToken();
  if (token === null) return null;
  if (token === "refused") return refused;
  return request(`${BASE}/${orderId}/lines/${lineId}/proof-grants`, { method: "POST", headers: { "x-vynvori-csrf": token } });
}

/** Reads the proof with the grant. The answer is PNG bytes on 200 and nothing else; any other status carries no bytes. */
export async function readProof(orderId: string, lineId: string, grant: string): Promise<ProofAnswer | null> {
  const path = `${BASE}/${orderId}/lines/${lineId}/proof`;
  if (!allowed(path, "GET") || !GRANT.test(grant)) return null;
  try {
    const response = await fetch(path, { method: "GET", headers: { [PROOF_GRANT_HEADER]: grant }, cache: "no-store", credentials: "same-origin", redirect: "error", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    if (response.status !== 200 || response.headers.get("content-type") !== "image/png") return { status: response.status, bytes: null };
    const declared = Number(response.headers.get("content-length") ?? "0");
    if (Number.isFinite(declared) && declared > MAX_PROOF_BYTES) return { status: 200, bytes: null };
    const bytes = await response.arrayBuffer();
    return { status: 200, bytes: bytes.byteLength > MAX_PROOF_BYTES ? null : bytes };
  } catch { return null; }
}

/** The customer's approval of the proof they were shown, by its hash. With no CSRF token nothing is sent: unreachable is `null`, a refusal reads as "sign in". */
export async function approveProof(orderId: string, lineId: string, shownProofSha256: string, key: string): Promise<Answer | null> {
  if (!KEY.test(key) || !/^[0-9a-f]{64}$/.test(shownProofSha256)) return null;
  const token = await csrfToken();
  if (token === null) return null;
  if (token === "refused") return refused;
  const body = JSON.stringify({ schemaVersion: "customer-proof-approval.v1", medusaLineItemId: lineId, shownProofSha256, decision: "approve" });
  return request(`${BASE}/${orderId}/lines/${lineId}/proof-approval`, { method: "POST", headers: { "content-type": "application/json", "x-vynvori-csrf": token, "idempotency-key": key }, body });
}

export const newKey = () => crypto.randomUUID();
