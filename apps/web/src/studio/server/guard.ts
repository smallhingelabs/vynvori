// The request guard of the M6a mock Studio routes (ADR-0026, plan F7 and SM3a; step SM3a).
//
// This copies the PATTERN of the M1b request guard (packages/commerce/src/auth-http.ts): same-origin `Origin`, `Sec-Fetch-Site`, a
// double-submit CSRF token, an exact JSON content type, a bounded body. It is app-local on purpose: importing that guard would pull the
// identity runtime and the commerce package into the mock, which the isolation test forbids. Its cookie and header names are the mock's own.
//
// Every check here runs BEFORE any session lookup, project lookup or engine call, and none of them depends on whether a project exists, so a
// rejection says nothing about another customer's records. Nothing here logs, and no error carries a key, a capability id or body text.
import { timingSafeEqual } from "node:crypto";
import { IdempotencyKeySchema } from "../types";
import { CAPABILITY_PATTERN, STUDIO_MOCK_COOKIES, STUDIO_MOCK_CSRF_HEADER } from "./session";

export type GuardCode = "INVALID_REQUEST" | "FORBIDDEN" | "PAYLOAD_TOO_LARGE" | "UNSUPPORTED_MEDIA_TYPE";
const STATUS: Readonly<Record<GuardCode, number>> = Object.freeze({ INVALID_REQUEST: 400, FORBIDDEN: 403, PAYLOAD_TOO_LARGE: 413, UNSUPPORTED_MEDIA_TYPE: 415 });

export class StudioGuardError extends Error {
  readonly status: number;
  constructor(readonly code: GuardCode) { super(code); this.status = STATUS[code]; }
}

/**
 * Transport guards, not business values. The largest valid command (a Create Freely brief at every schema maximum, with every character
 * JSON-escaped) stays well below the byte cap; the read deadline only stops a body that never finishes. Neither is a product limit.
 */
export const MAX_JSON_BYTES = 32 * 1024;
const BODY_DEADLINE_MS = 3000;

/** Exactly one cookie of this name, or null. A repeated name is a malformed request, never "pick one". */
export function readCookie(request: Request, name: string): string | null {
  // A part with no "=" names no cookie (indexOf would be -1 and slice would drop a character, so check the index first).
  const values = (request.headers.get("cookie") ?? "").split(";").map(part => part.trim()).filter(part => { const at = part.indexOf("="); return at > 0 && part.slice(0, at) === name; });
  if (values.length > 1) throw new StudioGuardError("INVALID_REQUEST");
  return values[0]?.slice(name.length + 1) ?? null;
}

/**
 * Reads: `Sec-Fetch-Site` may be absent (a non-browser client), `same-origin` or `none` (a typed URL). Anything cross-site is refused. A read
 * is still protected by the session cookie being `SameSite=Strict`.
 */
export function guardRead(request: Request): void {
  const site = request.headers.get("sec-fetch-site");
  if (site !== null && site !== "same-origin" && site !== "none") throw new StudioGuardError("FORBIDDEN");
}

/** Mutations: the `Origin` must be this server's own origin, `Sec-Fetch-Site` (when sent) must be `same-origin`, and the CSRF pair must match. */
export function guardMutation(request: Request): void {
  const expected = new URL(request.url).origin, site = request.headers.get("sec-fetch-site");
  if (request.headers.get("origin") !== expected || (site !== null && site !== "same-origin")) throw new StudioGuardError("FORBIDDEN");
  const supplied = request.headers.get(STUDIO_MOCK_CSRF_HEADER), stored = readCookie(request, STUDIO_MOCK_COOKIES.csrf);
  if (!supplied || !stored || !CAPABILITY_PATTERN.test(supplied) || !CAPABILITY_PATTERN.test(stored) || !timingSafeEqual(Buffer.from(supplied), Buffer.from(stored))) {
    throw new StudioGuardError("FORBIDDEN");
  }
}

/** The JSON body as a plain object. Exact `application/json` (a charset parameter is allowed), at most MAX_JSON_BYTES, parsed once. */
export async function readJsonObject(request: Request): Promise<Record<string, unknown>> {
  if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") throw new StudioGuardError("UNSUPPORTED_MEDIA_TYPE");
  const declared = request.headers.get("content-length");
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > MAX_JSON_BYTES)) throw new StudioGuardError(/^\d+$/.test(declared) ? "PAYLOAD_TOO_LARGE" : "INVALID_REQUEST");
  if (!request.body) throw new StudioGuardError("INVALID_REQUEST");
  const reader = request.body.getReader(), chunks: Uint8Array[] = [];
  let size = 0, timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new StudioGuardError("INVALID_REQUEST")), BODY_DEADLINE_MS); });
  try {
    while (true) {
      const part = await Promise.race([reader.read(), deadline]);
      if (part.done) break;
      size += part.value.length;
      if (size > MAX_JSON_BYTES) throw new StudioGuardError("PAYLOAD_TOO_LARGE");
      chunks.push(part.value);
    }
    let parsed: unknown;
    try { parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))); } catch { throw new StudioGuardError("INVALID_REQUEST"); }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new StudioGuardError("INVALID_REQUEST");
    return parsed as Record<string, unknown>;
  } finally {
    if (timer) clearTimeout(timer);
    void reader.cancel().catch(() => {});
  }
}

/** The `Idempotency-Key` header, validated with the same schema the commands use. Never logged, never echoed, never put in a URL. */
export function idempotencyKeyOf(request: Request): string {
  const parsed = IdempotencyKeySchema.safeParse(request.headers.get("idempotency-key"));
  if (!parsed.success) throw new StudioGuardError("INVALID_REQUEST");
  return parsed.data;
}

/**
 * Build the engine command from the route (its kind), the header (its key) and the body (everything else). The body may not name the kind
 * or the key itself; every other field is checked by the engine's strict schema, which rejects a storefront, owner, price, eligibility,
 * stage or capability field.
 */
export function commandFrom(kind: string, idempotencyKey: string, body: Readonly<Record<string, unknown>>): Record<string, unknown> {
  if (Object.hasOwn(body, "kind") || Object.hasOwn(body, "idempotencyKey")) throw new StudioGuardError("INVALID_REQUEST");
  return { ...body, kind, idempotencyKey };
}

/** Only the named query parameters, each at most once and from its allowed values. Anything else is a malformed request. */
export function queryOf(request: Request, allowed: Readonly<Record<string, readonly string[]>> = {}): Readonly<Record<string, string>> {
  const params = new URL(request.url).searchParams, out: Record<string, string> = {};
  for (const name of new Set(params.keys())) {
    const values = params.getAll(name), options = Object.hasOwn(allowed, name) ? allowed[name] : undefined;
    if (!options || values.length !== 1 || !options.includes(values[0]!)) throw new StudioGuardError("INVALID_REQUEST");
    out[name] = values[0]!;
  }
  return out;
}
