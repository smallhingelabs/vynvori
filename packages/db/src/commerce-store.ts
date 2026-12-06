import "server-only";
import { createHash, randomUUID } from "node:crypto";
import { CommerceQuoteRecordV1Schema, type CommerceQuoteRecordV1 } from "@vynvori/contracts/commerce-internal";

/**
 * M4 S3 commerce store (ADR-0030 D2, D8, D11; S3 addendum). Reads and writes ONLY vynvori_commerce in Vynvori's own Neon
 * database; it never connects to, reads or writes the Medusa database. It signs nothing and prices nothing: a quote row
 * arrives already signed by the S4 quote service and is stored byte-for-byte. No lifetime, lease, retry count or batch size
 * has a default here: every number is supplied by the caller from typed configuration, and a missing one is an error.
 * Callers run these functions under READ COMMITTED (Postgres's default): an idempotent replay reads the conflicting row that
 * another transaction committed, which a REPEATABLE READ snapshot taken earlier could not see.
 */
export interface CommerceDb {
  query<R = Record<string, unknown>>(text: string, values?: unknown[]): Promise<{ rows: R[]; rowCount: number | null }>;
}

export type CommerceStoreErrorCode =
  | "INVALID_ARGUMENT" | "IDEMPOTENCY_CONFLICT" | "QUOTE_ID_CONFLICT" | "EVENT_CONFLICT" | "STALE_CLAIM" | "ILLEGAL_TRANSITION" | "CORRUPT_ROW";
export class CommerceStoreError extends Error {
  constructor(readonly code: CommerceStoreErrorCode) { super(code); this.name = "CommerceStoreError"; }
}

const S = "vynvori_commerce";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HEX64 = /^[a-f0-9]{64}$/;
const PRODUCER = /^[a-z][a-z0-9-]{1,40}$/;
const EVENT_ID = /^[A-Za-z0-9._:-]{1,160}$/;
const NONCE = /^[A-Za-z0-9._:-]{8,160}$/;
const TYPE_OR_TOPIC = /^[a-z][a-z0-9_.]{1,80}$/;
const AGGREGATE_ID = /^[A-Za-z0-9._:-]{1,160}$/;
const OUTBOX_KEY = /^[A-Za-z0-9._:-]{8,200}$/;
const REASON = /^[A-Z][A-Z0-9_]{1,63}$/;
/** Technical bound on one claim batch, not a business value: the caller still chooses its own limit below it. */
const MAX_BATCH = 1000;

const fail = (code: CommerceStoreErrorCode): never => { throw new CommerceStoreError(code); };
const check = (ok: boolean) => { if (!ok) fail("INVALID_ARGUMENT"); };
const isUuid = (value: unknown): value is string => typeof value === "string" && UUID.test(value);
const matches = (value: unknown, pattern: RegExp): value is string => typeof value === "string" && pattern.test(value);
function positiveInt(value: unknown, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > max) fail("INVALID_ARGUMENT");
  return value as number;
}
/** A timestamp is stored as timestamptz and read back with toISOString(); only that exact form round-trips byte-for-byte. */
const canonicalIso = (value: string) => { const parsed = Date.parse(value); return !Number.isNaN(parsed) && new Date(parsed).toISOString() === value; };

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;

/**
 * Deterministic JSON: object keys sorted at every depth, arrays kept in order. Used for every payload hash here. Only plain
 * objects, arrays, strings, finite numbers (not -0), booleans and null are accepted, so two different payloads can never share
 * one encoding (a Date, Map or class instance would otherwise collapse to {}).
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value) || Object.is(value, -0)) fail("INVALID_ARGUMENT");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  if (!isPlainObject(value)) fail("INVALID_ARGUMENT");
  const record = value as Record<string, unknown>;
  return "{" + Object.keys(record).sort().map(key => JSON.stringify(key) + ":" + canonicalJson(record[key])).join(",") + "}";
}
export const sha256Hex = (text: string) => createHash("sha256").update(text).digest("hex");

const pgCode = (error: unknown) => (typeof error === "object" && error !== null && "code" in error ? String((error as { code: unknown }).code) : "");
const pgConstraint = (error: unknown) => (typeof error === "object" && error !== null && "constraint" in error ? String((error as { constraint: unknown }).constraint) : "");

// ---- Quotes (D2) --------------------------------------------------------------------------------------------------------

type QuoteRow = {
  quote_id: string; owner_user_id: string; storefront_id: string; medusa_sales_channel_id: string; composition_id: string;
  composition_version_id: string; scene_sha256: string; print_profile_id: string; print_profile_version: string; profile_status: string;
  medusa_variant_id: string; zones: string[]; medusa_region_id: string; currency: string; components: unknown; unit_price_minor: string;
  quantity: number; price_policy_version: string; tax_policy_version: string; issued_at: Date; expires_at: Date; key_id: string;
  content_sha256: string; signature: string; idempotency_key: string; request_sha256: string;
};
const QUOTE_COLUMNS = "quote_id,owner_user_id,storefront_id,medusa_sales_channel_id,composition_id,composition_version_id,scene_sha256,print_profile_id,print_profile_version,profile_status,medusa_variant_id,zones,medusa_region_id,currency,components,unit_price_minor,quantity,price_policy_version,tax_policy_version,issued_at,expires_at,key_id,content_sha256,signature,idempotency_key,request_sha256";

/** A stored row that no longer parses is corruption, never a caller mistake: fail closed. */
function rowToQuote(row: QuoteRow): CommerceQuoteRecordV1 {
  const unit = Number(row.unit_price_minor);
  const parsed = CommerceQuoteRecordV1Schema.safeParse({
    schemaVersion: "commerce-quote.v1", quoteId: row.quote_id, ownerUserId: row.owner_user_id, storefrontId: row.storefront_id,
    medusaSalesChannelId: row.medusa_sales_channel_id, compositionId: row.composition_id, compositionVersionId: row.composition_version_id,
    sceneSha256: row.scene_sha256, printProfileId: row.print_profile_id, printProfileVersion: row.print_profile_version,
    profileStatus: row.profile_status, medusaVariantId: row.medusa_variant_id, zones: row.zones, medusaRegionId: row.medusa_region_id,
    currency: row.currency, components: row.components, unitPriceMinor: Number.isSafeInteger(unit) ? unit : -1, quantity: row.quantity,
    pricePolicyVersion: row.price_policy_version, taxPolicyVersion: row.tax_policy_version, issuedAt: row.issued_at.toISOString(),
    expiresAt: row.expires_at.toISOString(), keyId: row.key_id, contentSha256: row.content_sha256, signature: row.signature,
    idempotencyKey: row.idempotency_key,
  });
  if (!parsed.success) fail("CORRUPT_ROW");
  return parsed.data as CommerceQuoteRecordV1;
}

/**
 * Stores one signed quote. Idempotent on (owner, Idempotency-Key): the same key with the same canonical request hash returns
 * the stored quote (`replayed: true`) and never a second row; the same key with a different request is IDEMPOTENCY_CONFLICT.
 * A reused quote id or content hash under another key is QUOTE_ID_CONFLICT. The database also re-checks that the owner,
 * brand, scene and profile are the frozen version's own (insert trigger), so a mismatched quote cannot be stored.
 */
export async function insertQuote(db: CommerceDb, record: CommerceQuoteRecordV1, requestSha256: string): Promise<{ quote: CommerceQuoteRecordV1; replayed: boolean }> {
  const parsed = CommerceQuoteRecordV1Schema.safeParse(record);
  if (!parsed.success) fail("INVALID_ARGUMENT");
  const quote = parsed.data as CommerceQuoteRecordV1;
  check(isUuid(quote.quoteId) && isUuid(quote.ownerUserId) && isUuid(quote.compositionId) && isUuid(quote.compositionVersionId));
  check(canonicalIso(quote.issuedAt) && canonicalIso(quote.expiresAt) && matches(requestSha256, HEX64));
  const replayOf = async (onConflict: "IDEMPOTENCY_CONFLICT" | "QUOTE_ID_CONFLICT"): Promise<{ quote: CommerceQuoteRecordV1; replayed: boolean } | null> => {
    const existing = (await db.query<QuoteRow>(
      `SELECT ${QUOTE_COLUMNS} FROM ${S}.commerce_quotes WHERE owner_user_id = $1 AND idempotency_key = $2`, [quote.ownerUserId, quote.idempotencyKey],
    )).rows[0];
    if (!existing) return null;
    if (existing.request_sha256 !== requestSha256) fail(onConflict);
    return { quote: rowToQuote(existing), replayed: true };
  };
  let inserted: QuoteRow[];
  try {
    inserted = (await db.query<QuoteRow>(
      `INSERT INTO ${S}.commerce_quotes(${QUOTE_COLUMNS}) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::text[],$13,$14,$15::jsonb,$16::bigint,$17,$18,$19,$20::timestamptz,$21::timestamptz,$22,$23,$24,$25,$26)
       ON CONFLICT ON CONSTRAINT commerce_quotes_owner_idempotency DO NOTHING RETURNING ${QUOTE_COLUMNS}`,
      [quote.quoteId, quote.ownerUserId, quote.storefrontId, quote.medusaSalesChannelId, quote.compositionId, quote.compositionVersionId,
        quote.sceneSha256, quote.printProfileId, quote.printProfileVersion, quote.profileStatus, quote.medusaVariantId, quote.zones,
        quote.medusaRegionId, quote.currency, JSON.stringify(quote.components), String(quote.unitPriceMinor), quote.quantity,
        quote.pricePolicyVersion, quote.taxPolicyVersion, quote.issuedAt, quote.expiresAt, quote.keyId, quote.contentSha256,
        quote.signature, quote.idempotencyKey, requestSha256],
    )).rows;
  } catch (error) {
    if (pgCode(error) === "23505" && /^commerce_quotes_(pkey|content_sha256_key)$/.test(pgConstraint(error))) {
      // ON CONFLICT arbitrates only (owner, key). A concurrent insert of the SAME request reaches the quote id or content hash
      // index first and raises 23505 here after the winner commits. Re-read by (owner, key): the same request is a replay; a
      // different request under that key, or no row under it (the id or hash belongs to another key), is QUOTE_ID_CONFLICT.
      // Outside a transaction only: inside one, the failed INSERT has aborted it and this read throws instead of answering.
      const replay = await replayOf("QUOTE_ID_CONFLICT");
      if (replay) return replay;
      fail("QUOTE_ID_CONFLICT");
    }
    throw error;
  }
  if (inserted[0]) return { quote: rowToQuote(inserted[0]), replayed: false };
  const replay = await replayOf("IDEMPOTENCY_CONFLICT");
  if (!replay) fail("CORRUPT_ROW"); // the conflicting row is committed and immutable, so it must be visible
  return replay!;
}

/** Owner-scoped read: another owner's quote id reads exactly like a missing one (null), never a distinguishable error. */
export async function getQuoteForOwner(db: CommerceDb, quoteId: string, ownerUserId: string): Promise<CommerceQuoteRecordV1 | null> {
  if (!isUuid(quoteId) || !isUuid(ownerUserId)) return null;
  const row = (await db.query<QuoteRow>(`SELECT ${QUOTE_COLUMNS} FROM ${S}.commerce_quotes WHERE quote_id = $1 AND owner_user_id = $2`, [quoteId, ownerUserId])).rows[0];
  return row ? rowToQuote(row) : null;
}

// ---- Inbox (D8) ---------------------------------------------------------------------------------------------------------

export type InboxStatus = "received" | "processed" | "quarantined" | "parked";
export type InboxEvent = { id: string; producer: string; eventId: string; nonce: string; eventType: string; envelope: Record<string, unknown>; payloadSha256: string; status: InboxStatus; statusReason: string | null };
type InboxRow = { id: string; producer: string; event_id: string; nonce: string; event_type: string; envelope: Record<string, unknown>; payload_sha256: string; status: InboxStatus; status_reason: string | null };
const INBOX_COLUMNS = "id::text AS id,producer,event_id,nonce,event_type,envelope,payload_sha256,status,status_reason";
const toInbox = (row: InboxRow): InboxEvent => ({ id: row.id, producer: row.producer, eventId: row.event_id, nonce: row.nonce, eventType: row.event_type, envelope: row.envelope, payloadSha256: row.payload_sha256, status: row.status, statusReason: row.status_reason });

/**
 * Records one received event exactly once per producer. A redelivery (same producer and event id, same envelope) is
 * `duplicate` with `samePayload: true`; a reused event id or nonce with a DIFFERENT envelope is `duplicate` with
 * `samePayload: false`, which the caller must quarantine-report, never process. Authenticity is the caller's job (S9
 * verifies the envelope signature before calling this); the inbox only deduplicates and records.
 */
export async function receiveInboxEvent(db: CommerceDb, input: { producer: string; eventId: string; nonce: string; eventType: string; envelope: Record<string, unknown> })
  : Promise<{ outcome: "inserted"; event: InboxEvent } | { outcome: "duplicate"; samePayload: boolean; event: InboxEvent }> {
  check(matches(input?.producer, PRODUCER) && matches(input.eventId, EVENT_ID) && matches(input.nonce, NONCE) && matches(input.eventType, TYPE_OR_TOPIC) && isPlainObject(input.envelope));
  const envelopeJson = canonicalJson(input.envelope), payloadSha256 = sha256Hex(envelopeJson);
  const inserted = (await db.query<InboxRow>(
    `INSERT INTO ${S}.integration_inbox(producer,event_id,nonce,event_type,envelope,payload_sha256) VALUES($1,$2,$3,$4,$5::jsonb,$6)
     ON CONFLICT DO NOTHING RETURNING ${INBOX_COLUMNS}`,
    [input.producer, input.eventId, input.nonce, input.eventType, envelopeJson, payloadSha256],
  )).rows[0];
  if (inserted) return { outcome: "inserted", event: toInbox(inserted) };
  const existing = (await db.query<InboxRow>(
    `SELECT ${INBOX_COLUMNS} FROM ${S}.integration_inbox WHERE producer = $1 AND (event_id = $2 OR nonce = $3) ORDER BY id LIMIT 1`,
    [input.producer, input.eventId, input.nonce],
  )).rows[0];
  if (!existing) fail("CORRUPT_ROW");
  const same = existing!.event_id === input.eventId && existing!.nonce === input.nonce && existing!.payload_sha256 === payloadSha256 && existing!.event_type === input.eventType;
  return { outcome: "duplicate", samePayload: same, event: toInbox(existing!) };
}

/**
 * Locks up to `limit` received events for processing. Must run inside the caller's transaction (FOR UPDATE SKIP LOCKED holds
 * the row locks until that transaction ends), so two workers never process the same event.
 */
export async function claimInboxEvents(tx: CommerceDb, limit: number): Promise<InboxEvent[]> {
  const n = positiveInt(limit, MAX_BATCH);
  return (await tx.query<InboxRow>(`SELECT ${INBOX_COLUMNS} FROM ${S}.integration_inbox WHERE status = 'received' ORDER BY id LIMIT $1 FOR UPDATE SKIP LOCKED`, [n])).rows.map(toInbox);
}

/** Moves an event forward. processed takes no reason; quarantined and parked require one. Backward moves are ILLEGAL_TRANSITION. */
export async function markInboxEvent(db: CommerceDb, id: string, status: Exclude<InboxStatus, "received">, reason: string | null): Promise<InboxEvent> {
  check(typeof id === "string" && /^[1-9][0-9]{0,18}$/.test(id) && ["processed", "quarantined", "parked"].includes(status));
  check(status === "processed" ? reason === null : matches(reason, REASON));
  try {
    const row = (await db.query<InboxRow>(`UPDATE ${S}.integration_inbox SET status = $2, status_reason = $3 WHERE id = $1::bigint RETURNING ${INBOX_COLUMNS}`, [id, status, reason])).rows[0];
    if (!row) fail("INVALID_ARGUMENT");
    return toInbox(row!);
  } catch (error) {
    if (pgCode(error) === "23514") fail("ILLEGAL_TRANSITION");
    throw error;
  }
}

// ---- Outbox (D11) -------------------------------------------------------------------------------------------------------

export type OutboxMessage = { id: string; topic: string; aggregateId: string; idempotencyKey: string; payload: Record<string, unknown>; attempts: number; claimToken: string };
type OutboxRow = { id: string; topic: string; aggregate_id: string; idempotency_key: string; payload: Record<string, unknown>; payload_sha256: string; attempts: number; claim_token: string | null };

/**
 * Enqueues a message in the CALLER's transaction, so it commits or rolls back with the change it announces. Idempotent on the
 * key: the same key and payload returns the existing id (`created: false`); the same key with a different topic, aggregate or
 * payload is EVENT_CONFLICT (history is never rewritten).
 */
export async function enqueueOutbox(tx: CommerceDb, input: { topic: string; aggregateId: string; idempotencyKey: string; payload: Record<string, unknown> }): Promise<{ id: string; created: boolean }> {
  check(matches(input?.topic, TYPE_OR_TOPIC) && matches(input.aggregateId, AGGREGATE_ID) && matches(input.idempotencyKey, OUTBOX_KEY) && isPlainObject(input.payload));
  const payloadJson = canonicalJson(input.payload), payloadSha256 = sha256Hex(payloadJson);
  const inserted = (await tx.query<{ id: string }>(
    `INSERT INTO ${S}.integration_outbox(id,topic,aggregate_id,idempotency_key,payload,payload_sha256) VALUES($1,$2,$3,$4,$5::jsonb,$6)
     ON CONFLICT (idempotency_key) DO NOTHING RETURNING id::text AS id`,
    [randomUUID(), input.topic, input.aggregateId, input.idempotencyKey, payloadJson, payloadSha256],
  )).rows[0];
  if (inserted) return { id: inserted.id, created: true };
  const existing = (await tx.query<OutboxRow>(`SELECT id::text AS id,topic,aggregate_id,payload_sha256 FROM ${S}.integration_outbox WHERE idempotency_key = $1`, [input.idempotencyKey])).rows[0];
  if (!existing) fail("CORRUPT_ROW");
  if (existing!.topic !== input.topic || existing!.aggregate_id !== input.aggregateId || existing!.payload_sha256 !== payloadSha256) fail("EVENT_CONFLICT");
  return { id: existing!.id, created: false };
}

/**
 * Leases up to `limit` due messages: pending ones whose next attempt is due, and in-flight ones whose lease expired (a worker
 * that died mid-delivery). Each claim gets a fresh token and counts one attempt. A due message that already used
 * `maxAttempts` is dead-lettered instead (ATTEMPTS_EXHAUSTED), so a message that crashes every worker cannot loop forever.
 * One statement over a materialized, SKIP LOCKED pick, so concurrent workers never lease the same message and the limit holds.
 * Delivery is at-least-once: the consumer deduplicates on the idempotency key.
 */
export async function claimOutbox(db: CommerceDb, options: { limit: number; leaseSeconds: number; maxAttempts: number }): Promise<OutboxMessage[]> {
  const limit = positiveInt(options?.limit, MAX_BATCH), lease = positiveInt(options.leaseSeconds, 86_400), max = positiveInt(options.maxAttempts, 10_000);
  const rows = (await db.query<OutboxRow>(
    `WITH picked AS MATERIALIZED (
       SELECT id, attempts FROM ${S}.integration_outbox
        WHERE (state = 'pending' AND next_attempt_at <= now()) OR (state = 'in_flight' AND lease_until <= now())
        ORDER BY next_attempt_at, id LIMIT $1 FOR UPDATE SKIP LOCKED),
     exhausted AS (
       UPDATE ${S}.integration_outbox o SET state = 'dead', lease_until = NULL, claim_token = NULL, last_error = 'ATTEMPTS_EXHAUSTED'
         FROM picked p WHERE o.id = p.id AND p.attempts >= $3 RETURNING o.id)
     UPDATE ${S}.integration_outbox o SET state = 'in_flight', attempts = o.attempts + 1, lease_until = now() + make_interval(secs => $2),
            claim_token = gen_random_uuid()
       FROM picked p WHERE o.id = p.id AND p.attempts < $3
     RETURNING o.id::text AS id,o.topic,o.aggregate_id,o.idempotency_key,o.payload,o.payload_sha256,o.attempts,o.claim_token::text AS claim_token`,
    [limit, lease, max],
  )).rows;
  return rows.sort((a, b) => (a.id < b.id ? -1 : 1)).map(row => ({ id: row.id, topic: row.topic, aggregateId: row.aggregate_id, idempotencyKey: row.idempotency_key, payload: row.payload, attempts: row.attempts, claimToken: row.claim_token! }));
}

const assertClaim = (id: string, claimToken: string) => check(isUuid(id) && isUuid(claimToken));

/** Marks a leased message delivered. A token that no longer holds the lease (expired and re-claimed) is STALE_CLAIM. */
export async function ackOutbox(db: CommerceDb, id: string, claimToken: string): Promise<void> {
  assertClaim(id, claimToken);
  const result = await db.query(
    `UPDATE ${S}.integration_outbox SET state = 'delivered', delivered_at = now(), lease_until = NULL, claim_token = NULL, last_error = NULL
      WHERE id = $1 AND state = 'in_flight' AND claim_token = $2::uuid`, [id, claimToken]);
  if (result.rowCount !== 1) fail("STALE_CLAIM");
}

/**
 * Records a failed delivery. Below `maxAttempts` the message returns to pending after `retryAfterSeconds`; at it, the message is
 * dead (final; replay enqueues a new row under a new key). Both numbers come from the caller's typed configuration.
 */
export async function failOutbox(db: CommerceDb, id: string, claimToken: string, options: { retryAfterSeconds: number; maxAttempts: number; errorCode: string }): Promise<"pending" | "dead"> {
  assertClaim(id, claimToken);
  const retry = positiveInt(options?.retryAfterSeconds, 86_400 * 30), max = positiveInt(options.maxAttempts, 10_000);
  check(matches(options.errorCode, REASON));
  const row = (await db.query<{ state: "pending" | "dead" }>(
    `UPDATE ${S}.integration_outbox SET state = CASE WHEN attempts >= $3 THEN 'dead' ELSE 'pending' END,
            next_attempt_at = now() + make_interval(secs => $4), lease_until = NULL, claim_token = NULL, last_error = $5
      WHERE id = $1 AND state = 'in_flight' AND claim_token = $2::uuid RETURNING state`, [id, claimToken, max, retry, options.errorCode])).rows[0];
  if (!row) fail("STALE_CLAIM");
  return row!.state;
}

// ---- Website rate limits and idempotency (M4 S7, commerce 0002) -----------------------------------------------------------

export type CommerceRateOperation = "QUOTE" | "CART_WRITE" | "CHECKOUT" | "READ";
const RATE_OPERATIONS: readonly CommerceRateOperation[] = ["QUOTE", "CART_WRITE", "CHECKOUT", "READ"];
/** Structural ceilings (PostgreSQL integer range and one day of window), not policy: the caller chooses its own values below them. */
const MAX_RATE_COUNT = 2_147_483_647, MAX_WINDOW_SECONDS = 86_400;

/**
 * One atomic admission on the database clock: the fixed window is computed once and the counter is an upsert that refuses past
 * `max`. Every value comes from the caller's typed `M4_LIMIT_*` configuration; an unset or non-positive value is an error, never
 * "unlimited". Returns true when admitted.
 */
export async function consumeCommerceRate(db: CommerceDb, input: { operation: CommerceRateOperation; ownerUserId: string; windowSeconds: number; max: number }): Promise<boolean> {
  check(RATE_OPERATIONS.includes(input?.operation) && isUuid(input.ownerUserId));
  const window = positiveInt(input.windowSeconds, MAX_WINDOW_SECONDS), max = positiveInt(input.max, MAX_RATE_COUNT);
  const row = (await db.query<{ count: number | null }>(
    `WITH w AS (SELECT date_bin(make_interval(secs => $2::integer), now(), TIMESTAMPTZ '1970-01-01 00:00:00+00') AS ws),
      admitted AS (INSERT INTO ${S}.rate_limit_buckets AS b (bucket_key, window_start, count) SELECT $1, w.ws, 1 FROM w
        ON CONFLICT (bucket_key, window_start) DO UPDATE SET count = b.count + 1 WHERE b.count < $3 RETURNING b.count)
     SELECT (SELECT count FROM admitted) AS count`, [`${input.operation}:${input.ownerUserId}`, window, max])).rows[0];
  return row?.count !== null && row?.count !== undefined;
}

/** Removes rate buckets whose window ENDED before `olderThan`; the caller's longest window guards against resetting a live one. */
export async function pruneCommerceRateBuckets(db: CommerceDb, input: { olderThan: Date; now: Date; longestWindowSeconds: number }): Promise<number> {
  check(input?.olderThan instanceof Date && input.now instanceof Date && !Number.isNaN(input.olderThan.getTime()) && !Number.isNaN(input.now.getTime()));
  const longest = positiveInt(input.longestWindowSeconds, MAX_WINDOW_SECONDS);
  check(input.olderThan.getTime() <= input.now.getTime() - longest * 1000);
  const removed = (await db.query(`DELETE FROM ${S}.rate_limit_buckets WHERE window_start < $1`, [input.olderThan])).rowCount;
  if (typeof removed !== "number") fail("CORRUPT_ROW"); // PostgreSQL always reports a count for DELETE
  return removed as number;
}

export type IdempotentOperation = "CART_WRITE" | "CHECKOUT";
const IDEMPOTENT_OPERATIONS: readonly IdempotentOperation[] = ["CART_WRITE", "CHECKOUT"];
const CLIENT_KEY = /^[A-Za-z0-9._:-]{8,128}$/;
/** Technical bound on a stored response (bytes of canonical JSON), not a business value. */
const MAX_RESPONSE_BYTES = 16_384;
export type IdempotentBegin =
  | { state: "new"; token: string }
  | { state: "replay"; status: number; body: Record<string, unknown> }
  | { state: "conflict" }
  | { state: "in_progress" };

/**
 * Claims (owner, operation, key) for one request. A new key is claimed under a fresh token. The same key and request hash replays
 * the stored response once done, or answers `in_progress` while pending (a pending claim is never taken over: its step may have
 * acted). The same key with another request hash is `conflict`.
 */
export async function beginIdempotent(db: CommerceDb, input: { ownerUserId: string; operation: IdempotentOperation; key: string; requestSha256: string }): Promise<IdempotentBegin> {
  check(isUuid(input?.ownerUserId) && IDEMPOTENT_OPERATIONS.includes(input.operation) && matches(input.key, CLIENT_KEY) && matches(input.requestSha256, HEX64));
  const token = randomUUID();
  const inserted = await db.query(
    `INSERT INTO ${S}.bff_idempotency(owner_user_id, operation, idempotency_key, request_sha256, state, claim_token)
     VALUES($1, $2, $3, $4, 'pending', $5::uuid) ON CONFLICT (owner_user_id, operation, idempotency_key) DO NOTHING`,
    [input.ownerUserId, input.operation, input.key, input.requestSha256, token]);
  if (inserted.rowCount === 1) return { state: "new", token };
  const row = (await db.query<{ request_sha256: string; state: string; response_status: number | null; response_body: unknown }>(
    `SELECT request_sha256, state, response_status, response_body FROM ${S}.bff_idempotency WHERE owner_user_id = $1 AND operation = $2 AND idempotency_key = $3`,
    [input.ownerUserId, input.operation, input.key])).rows[0];
  if (!row) return { state: "in_progress" }; // a released claim between our insert and read: the caller may retry the same key
  if (row.request_sha256 !== input.requestSha256) return { state: "conflict" };
  if (row.state !== "done") return { state: "in_progress" };
  if (!Number.isInteger(row.response_status) || !isPlainObject(row.response_body)) fail("CORRUPT_ROW");
  return { state: "replay", status: row.response_status as number, body: row.response_body as Record<string, unknown> };
}

/** Stores the final response under the live claim token. A second finish, or one under another token, is STALE_CLAIM. */
export async function finishIdempotent(db: CommerceDb, input: { token: string; status: number; body: Record<string, unknown> }): Promise<void> {
  check(isUuid(input?.token) && Number.isInteger(input.status) && input.status >= 200 && input.status <= 499 && isPlainObject(input.body));
  const encoded = canonicalJson(input.body);
  check(Buffer.byteLength(encoded) <= MAX_RESPONSE_BYTES);
  const result = await db.query(
    `UPDATE ${S}.bff_idempotency SET state = 'done', response_status = $2, response_body = $3::jsonb, completed_at = now()
      WHERE claim_token = $1::uuid AND state = 'pending'`, [input.token, input.status, encoded]);
  if (result.rowCount !== 1) fail("STALE_CLAIM");
}

/** Releases a pending claim whose request never reached Medusa, so the same request may be sent again. Done rows are kept. */
export async function abandonIdempotent(db: CommerceDb, input: { token: string }): Promise<void> {
  check(isUuid(input?.token));
  await db.query(`DELETE FROM ${S}.bff_idempotency WHERE claim_token = $1::uuid AND state = 'pending'`, [input.token]);
}
