/**
 * Persistence port for the M3 composition service (implemented by @vynvori/db's PostgreSQL store; the commerce service and
 * the tests depend only on this shape). Types only: no runtime code, intentionally NOT re-exported from the public barrel.
 */
import type { CompositionSceneV1, PlaneDState, PrintProfileV1, PreflightIssue } from "./index";

/** How the caller proves access. A guest holds the unclaimed, unexpired capability; an owner is a verified SSO user. */
export type CompositionAccess = Readonly<{ kind: "owner"; userId: string }> | Readonly<{ kind: "guest"; capabilityHash: string }>;

export type CompositionRecord = Readonly<{
  id: string; ownerUserId: string | null; lifecycleState: PlaneDState; scene: CompositionSceneV1; sceneSha256: string; draftRevision: number;
  currentVersionId: string | null; currentVersionSceneSha256: string | null; printProfileId: string; printProfileVersion: string;
  createdAt: Date; updatedAt: Date; guestExpiresAt: Date | null;
  /**
   * The storefront (brand id, ADR-0025) that created this composition, for QA visibility only. NOT an access boundary: no access
   * predicate reads it. `null` means untagged (the row predates the tag or its writer supplied none). Optional so existing
   * implementers and fakes stay valid; the PostgreSQL store always sets it.
   */
  storefrontId?: string | null;
}>;
/**
 * `scanStatus` is the asset's CURRENT scan status, read in the same SQL statement as the row (latest scan event; no event means
 * "pending"). Required so no implementer can omit it (ADR-0022 D3/D5, C3b). It is never supplied by a caller.
 */
export type AssetRecord = Readonly<{
  id: string; compositionId: string; sha256: string; mime: string; byteSize: number; widthPx: number; heightPx: number; objectKey: string; createdAt: Date; scanStatus: ArtifactScanStatus;
  /** Always the storefront id of the asset's composition (a database trigger enforces it; ADR-0025). Information only; never supplied by a caller. `null` means untagged. */
  storefrontId?: string | null;
}>;
export type VersionRecord = Readonly<{
  id: string; compositionId: string; versionNo: number; scene: CompositionSceneV1; sceneSha256: string; printProfileId: string; printProfileVersion: string;
  preflightState: "preview_only" | "blocked"; preflightIssues: readonly PreflightIssue[]; frozenAt: Date;
}>;
export type SaveOutcome = { status: "saved"; record: CompositionRecord } | { status: "conflict"; currentRevision: number } | { status: "not_found" };
/** Per-composition upload maxima, supplied by the caller from typed `M3_LIMIT_*` configuration (never defaulted by the store). */
export type AssetQuota = Readonly<{ maxAssets: number; maxBytes: number }>;
/** `existing`: the same bytes were already stored for this composition (idempotent upload). `quota_exceeded`: a new row would pass either maximum. */
export type InsertAssetOutcome =
  | { status: "inserted"; asset: AssetRecord }
  | { status: "existing"; asset: AssetRecord }
  | { status: "quota_exceeded" }
  | { status: "not_found" };
/** `cap_reached`: the global live-guest-draft cap is full; nothing was written. */
export type CreateGuestOutcome = { status: "created"; record: CompositionRecord } | { status: "cap_reached" };
/** `asset_not_clean`: an image the version pins is not `clean` (checked inside the freeze transaction, ADR-0022 D5). */
export type FreezeOutcome =
  | { status: "frozen"; version: VersionRecord; record: CompositionRecord }
  | { status: "conflict"; currentRevision: number }
  | { status: "not_found" }
  | { status: "asset_not_clean"; assetSha256: readonly string[] };

/** Persistence port. EVERY read/write is access-scoped inside the store (SQL), never filtered afterwards. */
export interface CompositionStore {
  ensurePrintProfile(profile: PrintProfileV1, definitionSha256: string): Promise<void>;
  /**
   * Creates a guest draft only while fewer than `liveGuestDraftsMax` live drafts exist (ADR-0022 D2, C4). The count, the cap decision
   * and both inserts run in ONE transaction under a class-4 advisory lock, so concurrent creators can never exceed the cap. The cap is
   * caller-supplied typed policy: unset, zero or non-integer throws `RangeError`; it is never unlimited and never defaulted here.
   */
  createGuest(input: { id: string; capabilityHash: string; guestExpiresAt: Date; scene: CompositionSceneV1; sceneSha256: string; state: PlaneDState; now: Date; liveGuestDraftsMax: number; storefrontId?: string | null }): Promise<CreateGuestOutcome>;
  /**
   * `storefrontId` (ADR-0025) is the BRAND id of the deploy creating the work, tagged for QA visibility only. Omitted or `null` stores
   * an untagged row. A value that is not a lowercase brand-id shape throws `RangeError` before any write. It never changes who may
   * read or write the row.
   */
  createOwned(input: { id: string; ownerUserId: string; scene: CompositionSceneV1; sceneSha256: string; state: PlaneDState; storefrontId?: string | null }): Promise<CompositionRecord>;
  get(id: string, access: CompositionAccess, now: Date): Promise<CompositionRecord | null>;
  listOwned(userId: string): Promise<readonly CompositionRecord[]>;
  saveDraft(id: string, access: CompositionAccess, now: Date, input: { expectedRevision: number; scene: CompositionSceneV1; sceneSha256: string; state: PlaneDState }): Promise<SaveOutcome>;
  adoptClaimedGuest(id: string, userId: string, capabilityHash: string, now: Date): Promise<CompositionRecord | null>;
  /**
   * Quota in SQL (ADR-0022 D2, C4): access check, then the per-composition advisory lock, then the authoritative re-read, the duplicate
   * lookup (same bytes return the existing row and are never charged to the quota) and the count/byte sum, then the insert, all in one
   * transaction. Concurrent uploads therefore cannot overshoot either maximum. Maxima are caller-supplied typed policy: unset, zero or
   * non-integer throws `RangeError`.
   */
  insertAsset(id: string, access: CompositionAccess, now: Date, asset: Omit<AssetRecord, "createdAt" | "compositionId" | "scanStatus" | "storefrontId">, quota: AssetQuota): Promise<InsertAssetOutcome>;
  getAsset(compositionId: string, assetId: string, access: CompositionAccess, now: Date): Promise<AssetRecord | null>;
  listAssets(compositionId: string, access: CompositionAccess, now: Date): Promise<readonly AssetRecord[] | null>;
  /**
   * Inserts a new immutable version, or returns the existing one with the identical scene hash (idempotent freeze). Every pinned
   * image asset must be `clean`, checked inside the same transaction under the per-asset lock, on BOTH branches (new insert and
   * idempotent re-point); otherwise nothing is written and the outcome is `asset_not_clean`.
   */
  freeze(compositionId: string, access: CompositionAccess, now: Date, input: { expectedRevision: number; version: Omit<VersionRecord, "versionNo" | "frozenAt" | "compositionId">; sourceAssetSha256: string[]; sourceFontSha256: string[]; state: PlaneDState }): Promise<FreezeOutcome>;
  getVersion(compositionId: string, versionId: string, access: CompositionAccess, now: Date): Promise<VersionRecord | null>;
  listVersions(compositionId: string, access: CompositionAccess, now: Date): Promise<readonly VersionRecord[] | null>;

  // ---- ADR-0022 C3b primitives. Every asset-scoped method checks the access predicate in SQL; absent, foreign, expired and
  // ---- claimed callers all get the same `not_found` (or `null`). No method here holds a policy number: TTLs, leases, windows
  // ---- and maxima are supplied by the caller from typed `M3_LIMIT_*` configuration and are validated, never defaulted.

  /** Scan history of one asset, oldest first (seq 1..n, gap-free). `null` when the caller has no access. */
  listScanEvents(compositionId: string, assetId: string, access: CompositionAccess, now: Date): Promise<readonly ScanEventRecord[] | null>;
  /** Reserve the single scan attempt for a `pending` asset BEFORE any scanner call (AGENTS rule 7). Never retried or expired by the store. */
  openScanAttempt(compositionId: string, assetId: string, access: CompositionAccess, now: Date, input: { attemptId: string; leaseExpiresAt: Date }): Promise<OpenScanAttemptOutcome>;
  /**
   * Close the open attempt and append its result event (`pending -> clean | quarantined | unknown`) atomically.
   * Access lost during the scan (M3-F3a, ADR-0022): if the caller no longer passes the access predicate (guest expired or claimed
   * while the scanner ran), the answer is STILL recorded when `attemptId` names an open attempt on exactly this (composition, asset),
   * under the asset lock, and the outcome is `not_found` either way, so that caller learns nothing. An unknown, foreign or closed
   * attempt id records nothing. The attempt id (server-generated, never exposed while open) is the authority in that case.
   */
  completeScanAttempt(compositionId: string, assetId: string, access: CompositionAccess, now: Date, input: { attemptId: string; result: ScanResultEvent }): Promise<ScanTransitionOutcome>;
  /** Explicit request only: close an attempt whose lease has passed as `lease_expired` and record `pending -> unknown(lease_expired)`. */
  expireScanAttempt(compositionId: string, assetId: string, access: CompositionAccess, now: Date, input: { attemptId: string }): Promise<ScanTransitionOutcome>;
  /** Explicit rescan request: `unknown -> pending` with a reason code. */
  requestRescan(compositionId: string, assetId: string, access: CompositionAccess, now: Date, input: { reasonCode: string }): Promise<ScanTransitionOutcome>;
  /**
   * Late detection (ADR-0022 C5): records `clean -> quarantined` for a scanner result that arrived for an already-clean asset.
   * SCANNER-SIDE ONLY: reachable solely from the server-side scan path that obtained the verdict from `ArtifactScanPort`, never
   * from a route that accepts a verdict, evidence or a time from a client. Takes the per-asset lock first (composition lock, then
   * asset lock), re-reads the status under it, and writes the attempt that produced the verdict (born closed) and the event in one
   * transaction. Any other current status is `illegal_transition`; nothing is written.
   */
  recordLateDetection(compositionId: string, assetId: string, access: CompositionAccess, now: Date, input: { attemptId: string; startedAt: Date; leaseExpiresAt: Date; result: LateDetectionResult }): Promise<ScanTransitionOutcome>;

  /** Mint: stores only the token hash, bound to the caller's principal; the asset must be `clean` (checked under the asset lock). */
  createDownloadGrant(compositionId: string, assetId: string, access: CompositionAccess, now: Date, input: { grantId: string; tokenHash: string; expiresAt: Date }): Promise<CreateGrantOutcome>;
  /** Read-only: every redeem condition (principal, composition, asset, expiry, unredeemed, access, `clean`). `null` otherwise. */
  validateDownloadGrant(compositionId: string, assetId: string, access: CompositionAccess, now: Date, tokenHash: string): Promise<DownloadGrantRecord | null>;
  /** One atomic consume whose WHERE repeats every validation condition. `null` (and the grant stays spendable) on any mismatch. */
  consumeDownloadGrant(compositionId: string, assetId: string, access: CompositionAccess, now: Date, tokenHash: string): Promise<DownloadGrantRecord | null>;

  /** Atomic fixed-window admission (D2). Window from `at` or, when omitted, the database clock. Never unlimited: bad policy throws. */
  consumeRateToken(input: { operation: RateLimitOperation; subject: string; windowSeconds: number; max: number; at?: Date }): Promise<RateTokenOutcome>;
  /** Unexpired, unclaimed, unowned guest compositions at `now` (D2 live-guest cap input). */
  countLiveGuestDrafts(now: Date): Promise<number>;
  /**
   * Operator-run only (the runtime role holds no DELETE). Required cut-off and longest configured window, no defaults; refused unless
   * `olderThan <= now - longestWindowSeconds`, so no window that is still active can be deleted.
   */
  pruneRateBuckets(input: { olderThan: Date; now: Date; longestWindowSeconds: number }): Promise<number>;

  // ---- M3-F3b (ADR-0022): garbage collection of the private OBJECTS of expired guest drafts. Server-side only: no route reaches
  // ---- these two methods and neither takes a caller's access, because there is no caller; the population is defined in SQL.

  /**
   * The next batch of assets, oldest guest expiry first, whose objects the collector has not yet handled and whose composition is an
   * unowned guest draft that is unclaimed and expired at or before `expiredBefore`. `expiredBefore` is computed by the caller from
   * the per-deployment grace period; the store holds no policy number, but it refuses (`RangeError`) a cut-off that is not strictly
   * before `now`, and a `limit` that is not a positive safe integer. A claimed draft, an owned composition and a live or
   * still-in-grace draft are never returned. Read-only. Rows that already have a removal marker are not returned.
   */
  listExpiredGuestAssets(input: { now: Date; expiredBefore: Date; limit: number }): Promise<readonly ExpiredGuestAssetRecord[]>;
  /**
   * Append-only marker, written AFTER the object was removed (or refused). The row is inserted only while the asset still belongs to
   * the population `listExpiredGuestAssets` describes for the same `now` and `expiredBefore`, checked in the same statement; an
   * asset that is not (any more) in it answers `not_eligible` and nothing is written. `existing`: a marker was already there
   * (another run won), which is success. Never updates or deletes anything.
   */
  recordObjectRemoval(input: { assetId: string; compositionId: string; outcome: ObjectRemovalOutcome; now: Date; expiredBefore: Date }): Promise<"recorded" | "existing" | "not_eligible">;
}

/** What the collector did with one asset's object: removed it, found it already gone, or refused to touch it (left for a human). */
export type ObjectRemovalOutcome = "deleted" | "absent" | "refused";
/** One asset of an expired guest draft (M3-F3b). `objectKey` is the stored key; the collector re-derives the expected key itself and refuses a mismatch. */
export type ExpiredGuestAssetRecord = Readonly<{ assetId: string; compositionId: string; sha256: string; byteSize: number; objectKey: string; guestExpiresAt: Date }>;

/** The ten rate-limited operations (ADR-0022 D1 table). The two `_GLOBAL` operations take the subject "global"; the rest a UUID. */
export type RateLimitOperation =
  | "GUEST_CREATE_GLOBAL" | "ASSET_UPLOAD_GLOBAL"
  | "GUEST_WRITE" | "GUEST_ASSET_UPLOAD" | "GUEST_DOWNLOAD_GRANT" | "GUEST_RESCAN"
  | "OWNER_WRITE" | "OWNER_ASSET_UPLOAD" | "OWNER_DOWNLOAD_GRANT" | "OWNER_RESCAN";
export type RateTokenOutcome = Readonly<{ admitted: true; count: number; windowStart: Date; resetAt: Date }> | Readonly<{ admitted: false; windowStart: Date; resetAt: Date }>;

export type ScanEventRecord = Readonly<{
  assetId: string; compositionId: string; seq: number; fromStatus: ArtifactScanStatus; toStatus: ArtifactScanStatus; assetSha256: string;
  attemptId: string | null; scannerId: string | null; engineVersion: string | null; definitionsVersion: string | null; evidenceRef: string | null;
  reasonCode: string | null; recordedAt: Date;
}>;
export type ScanAttemptRecord = Readonly<{
  attemptId: string; assetId: string; compositionId: string; startedAt: Date; leaseExpiresAt: Date; finishedAt: Date | null; outcome: "completed" | "lease_expired" | null;
}>;
/**
 * A clean/quarantined result needs the full scanner evidence; an unknown result needs a reason code. A quarantine MAY also carry a
 * reason code (M3-F2a: a timed-out scan is quarantined with `scan_timeout`, because its outcome is unknown and a human reconciles it).
 */
export type ScanResultEvent =
  | Readonly<{ toStatus: "clean" | "quarantined"; scannerId: string; engineVersion: string; definitionsVersion: string; evidenceRef: string; reasonCode?: string }>
  | Readonly<{ toStatus: "unknown"; reasonCode: string; scannerId?: string }>;
/** Full scanner evidence for a late detection (`clean -> quarantined`). */
export type LateDetectionResult = Readonly<{ toStatus: "quarantined"; scannerId: string; engineVersion: string; definitionsVersion: string; evidenceRef: string }>;
export type OpenScanAttemptOutcome =
  | { status: "opened"; attempt: ScanAttemptRecord }
  | { status: "not_found" }
  /** Another attempt is already open (the reservation); the caller must not call the scanner. */
  | { status: "busy"; attempt: ScanAttemptRecord }
  /** Only a `pending` asset can be scanned; `unknown` needs `requestRescan` first. */
  | { status: "not_scannable"; scanStatus: ArtifactScanStatus };
export type ScanTransitionOutcome =
  | { status: "recorded"; event: ScanEventRecord }
  | { status: "not_found" }
  /** The attempt is not open for this asset, the lease has not passed yet (expire), or the current status does not allow the edge. */
  | { status: "rejected"; reason: "attempt_not_open" | "lease_active" | "illegal_transition"; scanStatus: ArtifactScanStatus };

export type DownloadGrantRecord = Readonly<{
  grantId: string; assetId: string; compositionId: string; principalKind: "owner" | "guest"; issuedAt: Date; expiresAt: Date; redeemedAt: Date | null;
}>;
export type CreateGrantOutcome = { status: "created"; grant: DownloadGrantRecord } | { status: "not_found" } | { status: "asset_not_clean"; scanStatus: ArtifactScanStatus };


/**
 * Malware-scan boundary (ADR-0022 D3). TYPES ONLY here: no scanner is chosen, integrated or approximated. The only in-repo
 * implementation is `unconfiguredScanPort` (commerce, C5), which never answers `clean`. Current status is derived from the
 * append-only event log; no event means "pending". Every outcome other than a well-formed clean/infected verdict for the same
 * bytes maps to "unknown", never to "clean".
 */
export type ArtifactScanStatus = "pending" | "clean" | "quarantined" | "unknown";
export type ArtifactScanRequest = Readonly<{ assetId: string; sha256: string; byteSize: number; mime: string; bytes: Uint8Array }>;
export type ArtifactScanResult = Readonly<{
  verdict: "clean" | "infected" | "error";
  sha256: string; engineVersion: string; definitionsVersion: string; evidenceRef: string; scannedAt: string;
}>;
export interface ArtifactScanPort {
  readonly scannerId: string;
  scan(request: ArtifactScanRequest, signal: AbortSignal): Promise<ArtifactScanResult>;
}
