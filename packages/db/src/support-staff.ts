import "server-only";
import { createHmac, timingSafeEqual } from "node:crypto";
import type { Pool } from "pg";
import {
  StaffAssertionV1Schema, StaffAuthorizationRequestV1Schema,
  type StaffAssertionV1, type StaffAuthorizationOutcomeV1, type StaffAuthorizationRequestV1, type StaffDirectoryPort,
} from "@vynvori/contracts/support-internal";

/**
 * M8a SA2 staff authorization (ADR-0027). The ONE staff foundation: M5's QA and release steps wrap it, they do not rebuild it.
 *
 * Library only: nothing under apps/ imports it yet (a static test enforces that). It talks to the Neon/Drizzle journal
 * `vynvori_support` through exactly one definer-rights function (see the ADR), `staff_authorize`, and never to Medusa. It holds no role map of
 * its own at run time: the grant, its permissions, its storefront scope, its window and its revocation are read FRESH from the
 * database on every call, so a revocation takes effect on the next call and no browser role, token claim or cache is ever trusted.
 *
 * Identity is the verified profile id (issuer + subject resolved by the session boundary). There is no email, name or claim field
 * anywhere in the request, so an email address (or a customer SSO identity that merely looks like staff) can never grant anything.
 * There is no function here that creates a grant: grants are founder-executed in SQL (staff_grant_issue), never through a route.
 */

/** Founder value, set once per deployment. Unset or invalid means every step-up-required permission is denied. */
export const STAFF_STEP_UP_ENV_KEY = "M8A_STAFF_STEP_UP_MAX_AGE_SECONDS";
const INT4_MAX = 2_147_483_647;

/** Pure: a positive whole number of seconds that fits a Postgres integer, else `undefined` (which denies step-up permissions). */
export function parseStaffStepUpMaxAge(env: Readonly<Record<string, string | undefined>>): number | undefined {
  const raw = env[STAFF_STEP_UP_ENV_KEY];
  if (raw === undefined || !/^[1-9][0-9]{0,9}$/.test(raw)) return undefined;
  const value = Number(raw);
  return value <= INT4_MAX ? value : undefined;
}

export interface StaffDirectoryConfig {
  /** Required on purpose, so a caller cannot forget it. `undefined` is allowed and means "not configured": step-up permissions deny. */
  readonly stepUpMaxAgeSeconds: number | undefined;
}

const DENIED: StaffAuthorizationOutcomeV1 = Object.freeze({ ok: false, code: "STAFF_DENIED" });
const UNAVAILABLE: StaffAuthorizationOutcomeV1 = Object.freeze({ ok: false, code: "STAFF_UNAVAILABLE" });

type AuthorizeRow = { r_allowed: boolean; r_reason_code: string; r_audit_id: string; r_grant_id: string | null; r_policy_version: string | null };

/**
 * The real directory. `db` must be a Pool (not a client inside a transaction): `staff_authorize` writes the audit row itself, and the
 * audit must survive even when the command that follows fails and rolls back. Every well-formed request, allowed or denied, writes
 * one audit row. A malformed request is denied here before any SQL (routes validate ids first, so it is never a real staff attempt).
 * A database failure of any kind returns `STAFF_UNAVAILABLE`, which callers must treat as a denial. Nothing here retries.
 */
export function createStaffDirectory(db: Pool, config: StaffDirectoryConfig): StaffDirectoryPort {
  const stepUpMax = config.stepUpMaxAgeSeconds;
  if (stepUpMax !== undefined && (!Number.isInteger(stepUpMax) || stepUpMax < 1 || stepUpMax > INT4_MAX)) throw new RangeError("stepUpMaxAgeSeconds must be a positive integer or undefined");
  return {
    async require(request: StaffAuthorizationRequestV1): Promise<StaffAuthorizationOutcomeV1> {
      const parsed = StaffAuthorizationRequestV1Schema.safeParse(request);
      if (!parsed.success) return DENIED;
      const value = parsed.data;
      let stepUpAt: Date | null = null;
      if (value.stepUpAt !== null) {
        stepUpAt = new Date(value.stepUpAt);
        if (Number.isNaN(stepUpAt.getTime())) return DENIED;
      }
      try {
        const result = await db.query<AuthorizeRow>(
          "SELECT r_allowed, r_reason_code, r_audit_id, r_grant_id, r_policy_version FROM vynvori_support.staff_authorize($1::uuid,$2::text,$3::text,$4::text,$5::text,$6::uuid,$7::timestamptz,$8::integer,$9::text)",
          [value.profileId, value.permission, value.storefrontId, value.resource.kind, value.resource.id, value.resource.ownerProfileId, stepUpAt, stepUpMax ?? null, value.correlationId],
        );
        const row = result.rows[0];
        if (!row) return UNAVAILABLE;
        if (row.r_allowed === true && typeof row.r_grant_id === "string" && typeof row.r_policy_version === "string") {
          return { ok: true, staffGrantId: row.r_grant_id, policyVersion: row.r_policy_version, auditId: row.r_audit_id };
        }
        return DENIED;
      } catch (error) {
        // invalid_parameter_value (22023) is a malformed request the database refused: still a denial, never an outage.
        return (error as { code?: string }).code === "22023" ? DENIED : UNAVAILABLE; // the raw driver error is dropped on purpose
      }
    },
  };
}

/** Absent port means deny (M8a D3, M5 D11). Use this instead of calling the port directly wherever the port is optional. */
export async function requireStaff(port: StaffDirectoryPort | undefined, request: unknown): Promise<StaffAuthorizationOutcomeV1> {
  if (!port) return DENIED;
  const parsed = StaffAuthorizationRequestV1Schema.safeParse(request);
  if (!parsed.success) return DENIED;
  try { return await port.require(parsed.data); } catch { return UNAVAILABLE; }
}

// ---- signed staff assertion (who, never what) -------------------------------------------------------------------------------------

const MIN_KEY_BYTES = 32;
const MAX_TOKEN_CHARS = 2048;
const b64u = (bytes: Uint8Array | Buffer) => Buffer.from(bytes).toString("base64url");
const mac = (key: Uint8Array, payloadSegment: string) => createHmac("sha256", key).update("vynvori-staff-assertion.v1\n").update(payloadSegment).digest();

/** `base64url(json).base64url(hmac-sha256)`. The key must be at least 32 random bytes; the caller owns key storage and rotation. */
export function signStaffAssertion(assertion: StaffAssertionV1, key: Uint8Array): string {
  if (key.byteLength < MIN_KEY_BYTES) throw new RangeError("staff assertion key is too short");
  const parsed = StaffAssertionV1Schema.parse(assertion);
  const payload = b64u(Buffer.from(JSON.stringify(parsed), "utf8"));
  return payload + "." + b64u(mac(key, payload));
}

export interface VerifyStaffAssertionOptions {
  /** keyId to key. An unknown keyId fails. Every key must be at least 32 bytes. */
  readonly keys: ReadonlyMap<string, Uint8Array>;
  /** Epoch seconds from the caller's clock. */
  readonly nowSeconds: number;
  /** Required, no default: the longest validity window the receiver accepts. A founder value; the caller decides. */
  readonly maxLifetimeSeconds: number;
}

/**
 * Returns the parsed assertion, or `null` for anything wrong (the reason is deliberately not returned). Checks, in order: size,
 * shape, key id, constant-time MAC, schema, window (now must lie in [issuedAt, expiresAt)) and lifetime. It proves identity only:
 * the receiver must still call the staff directory afresh, and must reject a reused nonce inside the window.
 */
export function verifyStaffAssertion(token: unknown, options: VerifyStaffAssertionOptions): StaffAssertionV1 | null {
  try {
    if (typeof token !== "string" || token.length > MAX_TOKEN_CHARS || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token)) return null;
    if (!Number.isSafeInteger(options.nowSeconds) || !Number.isSafeInteger(options.maxLifetimeSeconds) || options.maxLifetimeSeconds < 1) return null;
    const [payload, signature] = token.split(".") as [string, string];
    const decoded = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as unknown;
    const keyId = (decoded as { keyId?: unknown } | null)?.keyId;
    if (typeof keyId !== "string") return null;
    const key = options.keys.get(keyId);
    if (!key || key.byteLength < MIN_KEY_BYTES) return null;
    const expected = mac(key, payload), given = Buffer.from(signature, "base64url");
    if (given.toString("base64url") !== signature) return null; // canonical encoding only: no malleable second spelling of one MAC
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
    const parsed = StaffAssertionV1Schema.safeParse(decoded);
    if (!parsed.success) return null;
    const assertion = parsed.data;
    if (options.nowSeconds < assertion.issuedAt || options.nowSeconds >= assertion.expiresAt) return null;
    if (assertion.expiresAt - assertion.issuedAt > options.maxLifetimeSeconds) return null;
    return assertion;
  } catch { return null; }
}
