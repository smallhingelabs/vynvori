import "server-only";
import {
  PrintProfileApprovalV1Schema, PrintProfileV2Schema, type PrintProfileApprovalV1, type PrintProfileV2,
} from "@vynvori/contracts/print-profile-v2";
import { canonicalJson, sha256Hex } from "./commerce-store";

/**
 * Supplier print profile v2: store, approval record and eligibility (M5 S2; ADR-0031 S2 addendum). It talks to composition 0006
 * (`vynvori_composition.print_profiles`, immutable rows) and production 0002 (`vynvori_production.print_profile_approvals`, append-only).
 *
 * Three rules this module cannot loosen:
 *  - A stored version is immutable. `storePrintProfileV2` is idempotent on identical content and refuses different content for an
 *    existing (profileId, version); an edit is a NEW version.
 *  - Approval is never a flag. A `supplier_approved` version carries its approval references (a reference and the SHA-256 of the
 *    supplier sign-off) and still prints nothing until the founder-executed command `recordPrintProfileApproval` writes an approval row
 *    bound to the exact stored hash. The composition column `print_release_eligible` stays false for ever.
 *  - Eligibility is live and fails closed. `isPrintReleaseEligible` is true only for a complete, supplier-approved version with an
 *    approve row and no revoke row; an unknown version, a malformed id and every other case are false.
 *
 * Nothing here seeds a profile or an approval and no value has a default: a profile instance (every dimension, margin, bleed,
 * resolution floor and threshold) comes from the founder's signed supplier profile, so until then no real profile exists.
 * The caller supplies a `query` (a pg Pool or PoolClient); this module opens no connection and reads no environment.
 */
type Query = { query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }> };

export class PrintProfileError extends Error {
  constructor(readonly code: "PROFILE_INVALID" | "PROFILE_CONFLICT" | "APPROVAL_INVALID") { super(code); this.name = "PrintProfileError"; }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PROFILE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, VERSION = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;

/** SHA-256 of the canonical JSON (sorted keys) of a validated profile: stable whatever order the caller built the object in. */
export function printProfileV2Sha256(profile: PrintProfileV2): string { return sha256Hex(canonicalJson(profile)); }

export type StoredPrintProfile = Readonly<{ profileId: string; version: string; definitionSha256: string; status: PrintProfileV2["status"]; created: boolean }>;

/**
 * Validates with the strict contract (an incomplete profile fails here, never silently), then stores the version. The row's status,
 * supplier_approved and approval columns come from the validated profile; print_release_eligible is always false. The database
 * re-checks that the JSON and the columns agree (composition 0006).
 */
export async function storePrintProfileV2(db: Query, input: unknown): Promise<StoredPrintProfile> {
  const parsed = PrintProfileV2Schema.safeParse(input);
  if (!parsed.success) throw new PrintProfileError("PROFILE_INVALID");
  const profile = parsed.data, sha = printProfileV2Sha256(profile), approved = profile.status === "supplier_approved";
  const inserted = await db.query(
    `INSERT INTO vynvori_composition.print_profiles(profile_id,version,status,supplier_approved,print_release_eligible,definition,definition_sha256,approval_ref,approval_sha256)
     VALUES($1,$2,$3,$4,false,$5::jsonb,$6,$7,$8) ON CONFLICT (profile_id, version) DO NOTHING`,
    [profile.profileId, profile.version, profile.status, approved, JSON.stringify(profile), sha, profile.approvalRef, profile.approvalSha256]);
  const stored = await db.query("SELECT definition_sha256 FROM vynvori_composition.print_profiles WHERE profile_id = $1 AND version = $2", [profile.profileId, profile.version]);
  if (stored.rows[0]?.definition_sha256 !== sha) throw new PrintProfileError("PROFILE_CONFLICT");
  return { profileId: profile.profileId, version: profile.version, definitionSha256: sha, status: profile.status, created: inserted.rowCount === 1 };
}

export type RecordedApproval = Readonly<{ approvalId: string; created: boolean }>;

/**
 * The founder-executed command. `record.recordedAt` is the command's own timestamp and is NOT stored: the database assigns the time.
 * The database re-reads the stored profile and refuses a hash, status, reference or completeness mismatch, a second approve, and a
 * revoke without an approve (ENABLE ALWAYS guards in production 0002). Only the dedicated definer owner can call it once the rollout
 * grants EXECUTE; this module has no way around that and no seed path.
 */
export async function recordPrintProfileApproval(db: Query, input: unknown): Promise<RecordedApproval> {
  const parsed = PrintProfileApprovalV1Schema.safeParse(input);
  if (!parsed.success || !UUID.test(parsed.data.actorUserId)) throw new PrintProfileError("APPROVAL_INVALID");
  const record: PrintProfileApprovalV1 = parsed.data;
  const result = await db.query(
    "SELECT approval_id, created FROM vynvori_production.record_print_profile_approval($1,$2,$3,$4,$5,$6,$7,$8,$9)",
    [record.profileId, record.version, record.kind, record.definitionSha256, record.supplierRef, record.approvalRef, record.approvalSha256, record.actorUserId, record.reason]);
  const row = result.rows[0];
  if (!row) throw new PrintProfileError("APPROVAL_INVALID");
  return { approvalId: String(row.approval_id), created: row.created === true };
}

/** Live print-release eligibility (fails closed). The only trustworthy answer: never read the composition columns for it. */
export async function isPrintReleaseEligible(db: Query, profileId: string, version: string): Promise<boolean> {
  if (typeof profileId !== "string" || typeof version !== "string" || !PROFILE_ID.test(profileId) || !VERSION.test(version)) return false;
  const result = await db.query("SELECT vynvori_production.print_profile_release_eligible($1,$2) AS eligible", [profileId, version]);
  return result.rows[0]?.eligible === true;
}
