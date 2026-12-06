import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { CommerceQuoteRecordV1 } from "@vynvori/contracts/commerce-internal";
import {
  ackOutbox, canonicalJson, claimInboxEvents, claimOutbox, CommerceStoreError, enqueueOutbox, failOutbox, getQuoteForOwner, insertQuote,
  markInboxEvent, receiveInboxEvent, type CommerceDb,
} from "../src/commerce-store";
import { commercePool, commerceTarget, dropCommerce, freshCommerce, seedFrozenVersion } from "./commerce-fixture";

const code = (c: string) => (e: unknown) => e instanceof CommerceStoreError && e.code === c;
const hex = (ch: string) => ch.repeat(64);
const alter = (quote: CommerceQuoteRecordV1, over: Record<string, unknown>) => ({ ...quote, ...over }) as unknown as CommerceQuoteRecordV1;

/** Synthetic quote record: every value is test data, none is a real price, key or id. */
function quoteFor(seed: { owner: string; composition: string; version: string; scene: string; profileId: string; profileVersion: string; storefront: string }, over: Record<string, unknown> = {}): CommerceQuoteRecordV1 {
  return {
    schemaVersion: "commerce-quote.v1", quoteId: randomUUID(), ownerUserId: seed.owner, storefrontId: seed.storefront, medusaSalesChannelId: "sc_synthetic",
    compositionId: seed.composition, compositionVersionId: seed.version, sceneSha256: seed.scene, printProfileId: seed.profileId,
    printProfileVersion: seed.profileVersion, profileStatus: "sandbox_quote_only", medusaVariantId: "variant_synthetic", zones: ["back", "front"],
    medusaRegionId: "reg_synthetic", currency: "usd",
    components: [{ kind: "print_option", policyLineId: "synthetic-option", zoneId: null, amountMinor: 1 }],
    unitPriceMinor: 1, quantity: 1, pricePolicyVersion: "synthetic-1", taxPolicyVersion: "synthetic-tax-1",
    issuedAt: "2026-12-05T10:00:00.000Z", expiresAt: "2026-12-05T10:15:00.000Z", keyId: "synthetic-key", contentSha256: randomUUID().replace(/-/g, "").padEnd(64, "c"),
    signature: hex("e"), idempotencyKey: "idem-" + randomUUID(), ...over,
  } as unknown as CommerceQuoteRecordV1;
}

test("store is library-only, touches only vynvori_commerce, signs and prices nothing, and has no numeric defaults", () => {
  const source = readFileSync(join(import.meta.dirname, "../src/commerce-store.ts"), "utf8");
  assert.match(source, /^import "server-only";/);
  const schemas = new Set([...source.matchAll(/\b(vynvori_\w+|medusa\w*)\.\w+/g)].map(m => m[1]));
  assert.deepEqual([...schemas].filter(s => s !== "vynvori_commerce"), [], "no other schema is referenced");
  assert.doesNotMatch(source, /createHmac|\.sign\(|process\.env|from ["'][^"']*medusa/i);
  assert.doesNotMatch(source, /\?\?\s*\d/, "no default number for limits, leases or retries");
});

test("canonicalJson sorts keys at every depth, keeps array order, and refuses non-JSON values", () => {
  assert.equal(canonicalJson({ b: 1, a: { d: [3, { f: 1, e: 2 }], c: null } }), '{"a":{"c":null,"d":[3,{"e":2,"f":1}]},"b":1}');
  for (const bad of [undefined, NaN, Infinity, -0, () => 1, 1n, { a: undefined }, { a: new Date(0) }, [new Map()], { a: Object.create(null) }]) assert.throws(() => canonicalJson(bad), code("INVALID_ARGUMENT"));
});

test("argument validation happens before SQL and no limit, lease or retry value is defaulted", async () => {
  const db: CommerceDb = { query: async () => { throw new Error("SQL must not run"); } };
  await assert.rejects(claimOutbox(db, {} as never), code("INVALID_ARGUMENT"));
  await assert.rejects(claimOutbox(db, { limit: 10 } as never), code("INVALID_ARGUMENT"), "lease is required");
  await assert.rejects(claimOutbox(db, { limit: 10, leaseSeconds: 30 } as never), code("INVALID_ARGUMENT"), "attempt cap is required");
  await assert.rejects(claimOutbox(db, { limit: 0, leaseSeconds: 30, maxAttempts: 3 }), code("INVALID_ARGUMENT"));
  await assert.rejects(claimOutbox(db, { limit: 1.5, leaseSeconds: 30, maxAttempts: 3 }), code("INVALID_ARGUMENT"));
  await assert.rejects(claimInboxEvents(db, undefined as never), code("INVALID_ARGUMENT"));
  await assert.rejects(failOutbox(db, randomUUID(), randomUUID(), { retryAfterSeconds: 5, errorCode: "X_FAIL" } as never), code("INVALID_ARGUMENT"), "maxAttempts is required");
  await assert.rejects(failOutbox(db, randomUUID(), randomUUID(), { retryAfterSeconds: 5, maxAttempts: 3, errorCode: "free text" }), code("INVALID_ARGUMENT"));
  await assert.rejects(ackOutbox(db, "1", randomUUID()), code("INVALID_ARGUMENT"));
  await assert.rejects(receiveInboxEvent(db, { producer: "Medusa!", eventId: "e1", nonce: "nonce-0001", eventType: "order.placed", envelope: {} }), code("INVALID_ARGUMENT"));
  await assert.rejects(receiveInboxEvent(db, { producer: "medusa", eventId: "e1", nonce: "nonce-0001", eventType: "order.placed", envelope: [] as never }), code("INVALID_ARGUMENT"));
  await assert.rejects(enqueueOutbox(db, { topic: "commerce.x", aggregateId: "a", idempotencyKey: "short", payload: {} }), code("INVALID_ARGUMENT"));
  await assert.rejects(markInboxEvent(db, "1", "quarantined", null), code("INVALID_ARGUMENT"), "quarantine needs a reason");
  await assert.rejects(markInboxEvent(db, "1", "processed", "SOME_REASON"), code("INVALID_ARGUMENT"), "processed takes none");
  const seed = { owner: randomUUID(), composition: randomUUID(), version: randomUUID(), scene: hex("a"), profileId: "p", profileVersion: "1", storefront: "vynvori" };
  await assert.rejects(insertQuote(db, quoteFor(seed), "not-a-hash"), code("INVALID_ARGUMENT"));
  await assert.rejects(insertQuote(db, quoteFor(seed, { issuedAt: "2026-12-05T10:00:00Z" }), hex("1")), code("INVALID_ARGUMENT"), "non-canonical timestamp would not round-trip under the signature");
  await assert.rejects(insertQuote(db, quoteFor(seed, { unitPriceMinor: 2 }), hex("1")), code("INVALID_ARGUMENT"), "components must sum");
  await assert.rejects(insertQuote(db, quoteFor(seed, { ownerUserId: "user@example.com" }), hex("1")), code("INVALID_ARGUMENT"), "owner is a profile uuid, never an email");
  assert.equal(await getQuoteForOwner(db, "nope", randomUUID()), null);
});

test("commerce store against disposable PostgreSQL: quotes, inbox and outbox", { skip: commerceTarget.skip }, async t => {
  assert.ok(commerceTarget.url, "CI_REQUIRE_PG_TESTS=1 requires M4_TEST_POSTGRES_URL or M2_CREATIVE_DATABASE_URL");
  const client = await freshCommerce("store");
  const sized = await commercePool("store", "concurrency");
  const { pool } = sized;
  const db = client as unknown as CommerceDb, poolDb = pool as unknown as CommerceDb;
  const q = (text: string, values?: unknown[]) => client.query(text, values);
  try {
    if (sized.degraded) assert.ok(!process.env.CI_REQUIRE_PG_TESTS, "server max_connections below the race budget");
    const seed = await seedFrozenVersion(client);

    await t.test("a quote round-trips byte-for-byte; replay returns it; another key or payload never makes a second row", async () => {
      const quote = quoteFor(seed);
      assert.deepEqual(await insertQuote(db, quote, hex("1")), { quote, replayed: false });
      assert.deepEqual(await insertQuote(db, quote, hex("1")), { quote, replayed: true });
      await assert.rejects(insertQuote(db, alter(quote, { quoteId: randomUUID(), contentSha256: hex("9") }), hex("2")), code("IDEMPOTENCY_CONFLICT"), "same key, different request");
      await assert.rejects(insertQuote(db, alter(quote, { idempotencyKey: "idem-other-key" }), hex("1")), code("QUOTE_ID_CONFLICT"), "same quote id under another key");
      await assert.rejects(insertQuote(db, alter(quote, { quoteId: randomUUID(), idempotencyKey: "idem-third-key" }), hex("1")), code("QUOTE_ID_CONFLICT"), "same content hash under another key");
      assert.equal((await q("SELECT count(*)::int AS n FROM vynvori_commerce.commerce_quotes")).rows[0].n, 1);
      assert.deepEqual(await getQuoteForOwner(db, quote.quoteId, seed.owner), quote);
    });

    await t.test("another owner's quote reads as missing", async () => {
      const other = await seedFrozenVersion(client);
      const quote = quoteFor(seed); await insertQuote(db, quote, hex("3"));
      assert.equal(await getQuoteForOwner(db, quote.quoteId, other.owner), null);
      assert.equal(await getQuoteForOwner(db, randomUUID(), seed.owner), null);
    });

    await t.test("the database refuses a quote whose owner, brand, scene or profile is not the frozen version's own", async () => {
      const other = await seedFrozenVersion(client, "memeskins");
      await assert.rejects(insertQuote(db, quoteFor(seed, { ownerUserId: other.owner }), hex("4")), /not the composition owner/);
      await assert.rejects(insertQuote(db, quoteFor(seed, { storefrontId: "memeskins" }), hex("4")), /not the composition storefront/);
      await assert.rejects(insertQuote(db, quoteFor(seed, { sceneSha256: hex("f") }), hex("4")), /does not match the frozen version/);
      await assert.rejects(insertQuote(db, quoteFor(seed, { compositionVersionId: other.version }), hex("4")), /violates foreign key|no frozen version/);
      await assert.rejects(insertQuote(db, quoteFor(seed, { printProfileVersion: "2" }), hex("4")), /violates foreign key|does not match the frozen version/);
    });

    await t.test("quotes are immutable: no update, delete or truncate", async () => {
      await assert.rejects(q("UPDATE vynvori_commerce.commerce_quotes SET unit_price_minor = 0"), /append-only/);
      await assert.rejects(q("DELETE FROM vynvori_commerce.commerce_quotes"), /append-only/);
      await assert.rejects(q("TRUNCATE vynvori_commerce.commerce_quotes"), /append-only|cannot truncate/);
    });

    await t.test("50 concurrent creates with one key make exactly one quote and every caller gets it", async () => {
      const quote = quoteFor(seed);
      const results = await Promise.all(Array.from({ length: 50 }, () => insertQuote(poolDb, quote, hex("5"))));
      assert.equal(results.filter(r => !r.replayed).length, 1);
      assert.ok(results.every(r => r.quote.quoteId === quote.quoteId));
      assert.equal((await q("SELECT count(*)::int AS n FROM vynvori_commerce.commerce_quotes WHERE idempotency_key=$1", [quote.idempotencyKey])).rows[0].n, 1);
    });

    // Regression (CI db-integration on #151): a racing insert of the same request can hit the quote id or content hash unique
    // index before the (owner, key) arbiter and raise 23505; it must still be a replay, never QUOTE_ID_CONFLICT.
    await t.test("repeated rounds of racing identical creates are always one insert plus replays, never QUOTE_ID_CONFLICT", async () => {
      for (let round = 0; round < 8; round++) {
        const quote = alter(quoteFor(seed), { quoteId: randomUUID(), contentSha256: randomUUID().replace(/-/g, "").padEnd(64, "d"), idempotencyKey: `idem-race-${round}-key` });
        const results = await Promise.all(Array.from({ length: 50 }, () => insertQuote(poolDb, quote, hex("6"))));
        assert.equal(results.filter(r => !r.replayed).length, 1, `round ${round}`);
        assert.ok(results.every(r => r.quote.quoteId === quote.quoteId && r.quote.contentSha256 === quote.contentSha256), `round ${round}`);
      }
    });

    await t.test("racing creates of DIFFERENT requests under one key: one wins, every other caller gets a conflict, never a replay", async () => {
      const base = alter(quoteFor(seed), { idempotencyKey: "idem-race-mixed-key" });
      const results = await Promise.allSettled(Array.from({ length: 40 }, (_, i) =>
        i % 2 ? insertQuote(poolDb, base, hex("7"))
          : insertQuote(poolDb, alter(base, { quoteId: randomUUID(), contentSha256: randomUUID().replace(/-/g, "").padEnd(64, "e") }), i.toString(16).padStart(2, "0").repeat(32))));
      const won = results.filter(r => r.status === "fulfilled" && !r.value.replayed).length;
      assert.equal(won, 1);
      const winner = results.find(r => r.status === "fulfilled" && !r.value.replayed) as PromiseFulfilledResult<{ quote: { quoteId: string } }>;
      for (const r of results) {
        if (r.status === "fulfilled") assert.equal(r.value.quote.quoteId, winner.value.quote.quoteId, "a replay only ever returns the stored quote");
        else assert.ok(code("IDEMPOTENCY_CONFLICT")(r.reason) || code("QUOTE_ID_CONFLICT")(r.reason), String(r.reason));
      }
      assert.equal((await q("SELECT count(*)::int AS n FROM vynvori_commerce.commerce_quotes WHERE idempotency_key='idem-race-mixed-key'")).rows[0].n, 1);
    });

    const event = (over: Record<string, unknown> = {}) => ({ producer: "medusa", eventId: "evt-" + randomUUID(), nonce: "nonce-" + randomUUID(), eventType: "order.placed", envelope: { order: "order_synthetic", n: 1 } as Record<string, unknown>, ...over });

    await t.test("inbox records an event once; a redelivery is a same-payload duplicate; a reused id or nonce with another payload is flagged", async () => {
      const e = event();
      assert.equal((await receiveInboxEvent(db, e)).outcome, "inserted");
      const again = await receiveInboxEvent(db, { ...e, envelope: { n: 1, order: "order_synthetic" } });
      assert.deepEqual([again.outcome, again.outcome === "duplicate" && again.samePayload], ["duplicate", true], "key order does not matter");
      const changed = await receiveInboxEvent(db, { ...e, envelope: { order: "order_synthetic", n: 2 } });
      assert.deepEqual([changed.outcome, changed.outcome === "duplicate" && changed.samePayload], ["duplicate", false]);
      const nonceReuse = await receiveInboxEvent(db, { ...e, eventId: "evt-other-" + randomUUID() });
      assert.deepEqual([nonceReuse.outcome, nonceReuse.outcome === "duplicate" && nonceReuse.samePayload], ["duplicate", false], "replayed nonce");
      assert.equal((await receiveInboxEvent(db, { ...e, producer: "payments" })).outcome, "inserted", "dedupe is per producer");
    });

    await t.test("50 concurrent deliveries of one event make one inbox row", async () => {
      const e = event();
      const results = await Promise.all(Array.from({ length: 50 }, () => receiveInboxEvent(poolDb, e)));
      assert.equal(results.filter(r => r.outcome === "inserted").length, 1);
      assert.ok(results.every(r => r.outcome === "inserted" || r.samePayload));
      assert.equal((await q("SELECT count(*)::int AS n FROM vynvori_commerce.integration_inbox WHERE event_id=$1", [e.eventId])).rows[0].n, 1);
    });

    await t.test("inbox status only moves forward, keeps its record and is never deleted", async () => {
      const a = await receiveInboxEvent(db, event()), b = await receiveInboxEvent(db, event());
      assert.equal((await markInboxEvent(db, a.event.id, "parked", "AWAITING_ORDER")).status, "parked");
      assert.equal((await markInboxEvent(db, a.event.id, "processed", null)).statusReason, null);
      await assert.rejects(markInboxEvent(db, a.event.id, "quarantined", "LATE"), code("ILLEGAL_TRANSITION"), "processed is final");
      assert.equal((await markInboxEvent(db, b.event.id, "quarantined", "SIGNATURE_INVALID")).statusReason, "SIGNATURE_INVALID");
      await assert.rejects(markInboxEvent(db, b.event.id, "processed", null), code("ILLEGAL_TRANSITION"));
      await assert.rejects(q("UPDATE vynvori_commerce.integration_inbox SET envelope='{}' WHERE id=$1", [a.event.id]), /only the status may change/);
      await assert.rejects(q("DELETE FROM vynvori_commerce.integration_inbox"), /append-only/);
      await assert.rejects(q("TRUNCATE vynvori_commerce.integration_inbox"), /append-only|cannot truncate/);
      await assert.rejects(markInboxEvent(db, "999999999", "processed", null), code("INVALID_ARGUMENT"));
    });

    await t.test("two workers claiming the inbox never get the same event", async () => {
      for (let i = 0; i < 4; i += 1) await receiveInboxEvent(db, event());
      const w1 = await pool.connect(), w2 = await pool.connect();
      try {
        await w1.query("BEGIN"); await w2.query("BEGIN");
        const one = await claimInboxEvents(w1 as unknown as CommerceDb, 1000), two = await claimInboxEvents(w2 as unknown as CommerceDb, 1000);
        assert.ok(one.length >= 4, "the first worker locks every open event");
        assert.deepEqual(two, [], "the second skips the locked rows");
        await w1.query("ROLLBACK");
        assert.ok((await claimInboxEvents(w2 as unknown as CommerceDb, 1000)).length >= 4, "released on rollback");
        await w2.query("ROLLBACK");
      } finally { w1.release(); w2.release(); }
    });

    const message = (over: Record<string, unknown> = {}) => ({ topic: "commerce.order_paid", aggregateId: "order_synthetic", idempotencyKey: "out-" + randomUUID(), payload: { order: "order_synthetic" } as Record<string, unknown>, ...over });

    await t.test("outbox enqueue commits or rolls back with the caller's transaction and is idempotent on its key", async () => {
      const lost = message();
      await q("BEGIN"); await enqueueOutbox(db, lost); await q("ROLLBACK");
      assert.equal((await q("SELECT count(*)::int AS n FROM vynvori_commerce.integration_outbox WHERE idempotency_key=$1", [lost.idempotencyKey])).rows[0].n, 0);
      const m = message();
      const first = await enqueueOutbox(db, m);
      assert.deepEqual(await enqueueOutbox(db, { ...m, payload: { order: "order_synthetic" } }), { id: first.id, created: false });
      await assert.rejects(enqueueOutbox(db, { ...m, payload: { order: "other" } }), code("EVENT_CONFLICT"));
      await assert.rejects(enqueueOutbox(db, { ...m, topic: "commerce.other" }), code("EVENT_CONFLICT"));
      await assert.rejects(q("UPDATE vynvori_commerce.integration_outbox SET payload='{}' WHERE id=$1", [first.id]), /immutable/);
      await assert.rejects(q("DELETE FROM vynvori_commerce.integration_outbox"), /append-only/);
    });

    await t.test("claim leases each due message to one worker; ack needs the live token; delivered is final", async () => {
      for (const left of await claimOutbox(db, { limit: 1000, leaseSeconds: 600, maxAttempts: 5 })) await ackOutbox(db, left.id, left.claimToken); // drain earlier subtests
      const m = await enqueueOutbox(db, message());
      const [a, b] = await Promise.all([claimOutbox(poolDb, { limit: 1000, leaseSeconds: 600, maxAttempts: 5 }), claimOutbox(poolDb, { limit: 1000, leaseSeconds: 600, maxAttempts: 5 })]);
      const claims = [...a, ...b];
      assert.equal(claims.length, 1, "exactly one worker leased it");
      assert.equal(claims[0]!.id, m.id); assert.equal(claims[0]!.attempts, 1);
      await assert.rejects(ackOutbox(db, m.id, randomUUID()), code("STALE_CLAIM"));
      await ackOutbox(db, m.id, claims[0]!.claimToken);
      await assert.rejects(ackOutbox(db, m.id, claims[0]!.claimToken), code("STALE_CLAIM"), "ack is not repeatable");
      await assert.rejects(q("UPDATE vynvori_commerce.integration_outbox SET state='pending', delivered_at=NULL WHERE id=$1", [m.id]), /final/);
      assert.deepEqual(await claimOutbox(db, { limit: 1000, leaseSeconds: 600, maxAttempts: 5 }), []);
    });

    await t.test("an expired lease is re-claimed with a new token and the old token goes stale", async () => {
      const m = await enqueueOutbox(db, message());
      const [first] = await claimOutbox(db, { limit: 1000, leaseSeconds: 600, maxAttempts: 5 });
      assert.equal(first!.id, m.id);
      await q("UPDATE vynvori_commerce.integration_outbox SET lease_until = now() - interval '1 second' WHERE id=$1", [m.id]);
      const [second] = await claimOutbox(db, { limit: 1000, leaseSeconds: 600, maxAttempts: 5 });
      assert.equal(second!.id, m.id); assert.equal(second!.attempts, 2); assert.notEqual(second!.claimToken, first!.claimToken);
      await assert.rejects(ackOutbox(db, m.id, first!.claimToken), code("STALE_CLAIM"));
      await ackOutbox(db, m.id, second!.claimToken);
    });

    await t.test("a failure waits for the caller's retry delay, and the caller's attempt cap makes it a final dead letter", async () => {
      const m = await enqueueOutbox(db, message());
      const [c1] = await claimOutbox(db, { limit: 1000, leaseSeconds: 600, maxAttempts: 5 });
      assert.equal(await failOutbox(db, m.id, c1!.claimToken, { retryAfterSeconds: 3600, maxAttempts: 2, errorCode: "CONSUMER_UNAVAILABLE" }), "pending");
      assert.deepEqual(await claimOutbox(db, { limit: 1000, leaseSeconds: 600, maxAttempts: 5 }), [], "not due before the retry delay");
      await assert.rejects(failOutbox(db, m.id, c1!.claimToken, { retryAfterSeconds: 1, maxAttempts: 2, errorCode: "X_FAIL" }), code("STALE_CLAIM"));
      await q("UPDATE vynvori_commerce.integration_outbox SET next_attempt_at = now() WHERE id=$1", [m.id]);
      const [c2] = await claimOutbox(db, { limit: 1000, leaseSeconds: 600, maxAttempts: 5 });
      assert.equal(c2!.attempts, 2);
      assert.equal(await failOutbox(db, m.id, c2!.claimToken, { retryAfterSeconds: 1, maxAttempts: 2, errorCode: "CONSUMER_UNAVAILABLE" }), "dead");
      assert.deepEqual((await q("SELECT state, attempts, last_error FROM vynvori_commerce.integration_outbox WHERE id=$1", [m.id])).rows[0], { state: "dead", attempts: 2, last_error: "CONSUMER_UNAVAILABLE" });
      await assert.rejects(q("UPDATE vynvori_commerce.integration_outbox SET state='pending' WHERE id=$1", [m.id]), /final/);
      await q("UPDATE vynvori_commerce.integration_outbox SET next_attempt_at = now() - interval '1 hour' WHERE state='pending'");
      assert.ok((await claimOutbox(db, { limit: 1000, leaseSeconds: 600, maxAttempts: 5 })).every(c => c.id !== m.id), "a dead letter is never claimed");
    });

    await t.test("a message whose lease keeps expiring is dead-lettered at the attempt cap, never re-leased forever", async () => {
      for (const left of await claimOutbox(db, { limit: 1000, leaseSeconds: 600, maxAttempts: 5 })) await ackOutbox(db, left.id, left.claimToken);
      const m = await enqueueOutbox(db, message());
      const [c1] = await claimOutbox(db, { limit: 1000, leaseSeconds: 600, maxAttempts: 1 });
      assert.equal(c1!.id, m.id);
      await q("UPDATE vynvori_commerce.integration_outbox SET lease_until = now() - interval '1 second' WHERE id=$1", [m.id]);
      assert.deepEqual(await claimOutbox(db, { limit: 1000, leaseSeconds: 600, maxAttempts: 1 }), []);
      assert.deepEqual((await q("SELECT state, attempts, last_error FROM vynvori_commerce.integration_outbox WHERE id=$1", [m.id])).rows[0], { state: "dead", attempts: 1, last_error: "ATTEMPTS_EXHAUSTED" });
      await assert.rejects(ackOutbox(db, m.id, c1!.claimToken), code("STALE_CLAIM"));
    });

    await t.test("claims respect the limit under concurrency", async () => {
      for (let i = 0; i < 6; i += 1) await enqueueOutbox(db, message());
      const batches = await Promise.all([1, 2, 3].map(() => claimOutbox(poolDb, { limit: 2, leaseSeconds: 600, maxAttempts: 5 })));
      assert.ok(batches.every(b => b.length <= 2));
      const ids = batches.flat().map(c => c.id);
      assert.equal(new Set(ids).size, ids.length, "no message leased twice");
      for (const c of batches.flat()) await ackOutbox(db, c.id, c.claimToken);
    });

    await t.test("the database itself refuses out-of-order outbox and inbox moves", async () => {
      const m = await enqueueOutbox(db, message());
      await assert.rejects(q("UPDATE vynvori_commerce.integration_outbox SET state='delivered', delivered_at=now() WHERE id=$1", [m.id]), /illegal move/, "no delivery without a claim");
      await assert.rejects(q("UPDATE vynvori_commerce.integration_outbox SET attempts = attempts + 5 WHERE id=$1", [m.id]), /illegal move/);
      const [c] = await claimOutbox(db, { limit: 1000, leaseSeconds: 600, maxAttempts: 5 });
      await assert.rejects(q("UPDATE vynvori_commerce.integration_outbox SET claim_token = gen_random_uuid(), attempts = attempts + 1 WHERE id=$1", [m.id]), /illegal move/, "a live lease cannot be taken over");
      await ackOutbox(db, m.id, c!.claimToken);
      await assert.rejects(q("INSERT INTO vynvori_commerce.integration_outbox(id,topic,aggregate_id,idempotency_key,payload,payload_sha256,state,delivered_at) VALUES(gen_random_uuid(),'commerce.x','a','key-direct-1','{}',$1,'delivered',now())", [hex("7")]), /always pending/);
      await assert.rejects(q("INSERT INTO vynvori_commerce.integration_inbox(producer,event_id,nonce,event_type,envelope,payload_sha256,status) VALUES('medusa','evt-direct','nonce-direct-1','order.placed','{}',$1,'processed')", [hex("7")]), /always received/);
    });
  } finally {
    await pool.end();
    await client.end();
    await dropCommerce("store");
  }
});
