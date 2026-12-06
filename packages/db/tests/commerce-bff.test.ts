import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  abandonIdempotent, beginIdempotent, CommerceStoreError, consumeCommerceRate, finishIdempotent, pruneCommerceRateBuckets, type CommerceDb,
} from "../src/commerce-store";
import { commercePool, commerceTarget, dropCommerce, freshCommerce } from "./commerce-fixture";

/** M4 S7 (commerce 0002): the website's rate limiter and idempotency store. Every value here is synthetic test data. */
const code = (c: string) => (e: unknown) => e instanceof CommerceStoreError && e.code === c;
const hex = (ch: string) => ch.repeat(64);
const never: CommerceDb = { query: async () => { throw new Error("SQL must not run"); } };

test("limiter and idempotency validate every argument before SQL; no limit is ever defaulted or unlimited", async () => {
  const owner = randomUUID();
  for (const bad of [
    { operation: "QUOTE", ownerUserId: owner, windowSeconds: 0, max: 1 }, { operation: "QUOTE", ownerUserId: owner, windowSeconds: 60, max: 0 },
    { operation: "QUOTE", ownerUserId: owner, windowSeconds: undefined, max: 1 }, { operation: "QUOTE", ownerUserId: owner, windowSeconds: 60, max: Number.NaN },
    { operation: "QUOTE", ownerUserId: owner, windowSeconds: 86_401, max: 1 }, { operation: "OWNER_WRITE", ownerUserId: owner, windowSeconds: 60, max: 1 },
    { operation: "QUOTE", ownerUserId: "global", windowSeconds: 60, max: 1 },
  ]) await assert.rejects(consumeCommerceRate(never, bad as never), code("INVALID_ARGUMENT"), JSON.stringify(bad));
  for (const bad of [
    { ownerUserId: owner, operation: "QUOTE", key: "key-00000001", requestSha256: hex("a") }, { ownerUserId: owner, operation: "CHECKOUT", key: "short", requestSha256: hex("a") },
    { ownerUserId: owner, operation: "CHECKOUT", key: "key-00000001", requestSha256: "x" }, { ownerUserId: "nope", operation: "CHECKOUT", key: "key-00000001", requestSha256: hex("a") },
  ]) await assert.rejects(beginIdempotent(never, bad as never), code("INVALID_ARGUMENT"), JSON.stringify(bad));
  await assert.rejects(finishIdempotent(never, { token: randomUUID(), status: 500, body: {} }), code("INVALID_ARGUMENT"), "an unknown outcome is never stored");
  await assert.rejects(finishIdempotent(never, { token: randomUUID(), status: 201, body: [] as never }), code("INVALID_ARGUMENT"));
  await assert.rejects(finishIdempotent(never, { token: randomUUID(), status: 201, body: { big: "x".repeat(20_000) } }), code("INVALID_ARGUMENT"));
  const now = new Date();
  await assert.rejects(pruneCommerceRateBuckets(never, { olderThan: now, now, longestWindowSeconds: 60 }), code("INVALID_ARGUMENT"), "a live window is never pruned");
});

test("commerce 0002 against disposable PostgreSQL: limiter, idempotency and the database's own guards", { skip: commerceTarget.skip }, async t => {
  assert.ok(commerceTarget.url, "CI_REQUIRE_PG_TESTS=1 requires M4_TEST_POSTGRES_URL or M2_CREATIVE_DATABASE_URL");
  const client = await freshCommerce("bff");
  const sized = await commercePool("bff", "standard"); // small pool: never competes with the store suite's race budget in CI
  const { pool } = sized;
  const db = client as unknown as CommerceDb, poolDb = pool as unknown as CommerceDb;
  const q = (text: string, values?: unknown[]) => client.query(text, values);
  const profile = async () => (await q("INSERT INTO vynvori_identity.profiles(id,issuer,subject) VALUES(gen_random_uuid(),'https://synthetic.invalid',gen_random_uuid()::text) RETURNING id")).rows[0].id as string;
  try {
    if (sized.degraded) assert.ok(!process.env.CI_REQUIRE_PG_TESTS, "server max_connections below the race budget");

    await t.test("the limiter admits exactly max per owner, operation and window, also under 50 concurrent requests", async () => {
      const owner = await profile(), other = await profile();
      const results = await Promise.all(Array.from({ length: 50 }, () => consumeCommerceRate(poolDb, { operation: "CHECKOUT", ownerUserId: owner, windowSeconds: 3600, max: 7 })));
      assert.equal(results.filter(Boolean).length, 7);
      assert.equal(await consumeCommerceRate(db, { operation: "CART_WRITE", ownerUserId: owner, windowSeconds: 3600, max: 1 }), true, "another operation has its own bucket");
      assert.equal(await consumeCommerceRate(db, { operation: "CHECKOUT", ownerUserId: other, windowSeconds: 3600, max: 1 }), true, "another owner has its own bucket");
      assert.equal(await consumeCommerceRate(db, { operation: "READ", ownerUserId: owner, windowSeconds: 3600, max: 1 }), true, "reads have their own bucket");
      assert.equal(await consumeCommerceRate(db, { operation: "READ", ownerUserId: owner, windowSeconds: 3600, max: 1 }), false);
    });

    await t.test("the bucket key is constrained to commerce operations by owner uuid", async () => {
      await assert.rejects(q("INSERT INTO vynvori_commerce.rate_limit_buckets(bucket_key,window_start,count) VALUES('OWNER_WRITE:global',now(),1)"), /check/i);
    });

    await t.test("a key is claimed once; done replays the stored response; another request on the key conflicts", async () => {
      const owner = await profile(), key = "key-" + randomUUID();
      const begun = await beginIdempotent(db, { ownerUserId: owner, operation: "CHECKOUT", key, requestSha256: hex("a") });
      assert.equal(begun.state, "new");
      assert.deepEqual(await beginIdempotent(db, { ownerUserId: owner, operation: "CHECKOUT", key, requestSha256: hex("a") }), { state: "in_progress" }, "a pending claim is never taken over");
      await finishIdempotent(db, { token: (begun as { token: string }).token, status: 201, body: { order: { orderId: "order_synthetic" } } });
      await assert.rejects(finishIdempotent(db, { token: (begun as { token: string }).token, status: 201, body: { order: { orderId: "order_other" } } }), code("STALE_CLAIM"), "done is final");
      assert.deepEqual(await beginIdempotent(db, { ownerUserId: owner, operation: "CHECKOUT", key, requestSha256: hex("a") }), { state: "replay", status: 201, body: { order: { orderId: "order_synthetic" } } });
      assert.deepEqual(await beginIdempotent(db, { ownerUserId: owner, operation: "CHECKOUT", key, requestSha256: hex("b") }), { state: "conflict" });
      const other = await profile();
      assert.equal((await beginIdempotent(db, { ownerUserId: other, operation: "CHECKOUT", key, requestSha256: hex("a") })).state, "new", "keys are per owner");
      assert.equal((await beginIdempotent(db, { ownerUserId: owner, operation: "CART_WRITE", key, requestSha256: hex("a") })).state, "new", "and per operation");
    });

    await t.test("50 concurrent begins on one key make exactly one claim", async () => {
      const owner = await profile(), key = "key-" + randomUUID();
      const results = await Promise.all(Array.from({ length: 50 }, () => beginIdempotent(poolDb, { ownerUserId: owner, operation: "CART_WRITE", key, requestSha256: hex("c") })));
      assert.equal(results.filter(r => r.state === "new").length, 1);
      assert.ok(results.every(r => r.state === "new" || r.state === "in_progress"));
    });

    await t.test("abandon releases only a pending claim; a stored response survives abandon and the database refuses to remove it", async () => {
      const owner = await profile(), key = "key-" + randomUUID();
      const first = await beginIdempotent(db, { ownerUserId: owner, operation: "CART_WRITE", key, requestSha256: hex("d") }) as { token: string };
      await abandonIdempotent(db, { token: first.token });
      const second = await beginIdempotent(db, { ownerUserId: owner, operation: "CART_WRITE", key, requestSha256: hex("d") });
      assert.equal(second.state, "new", "the same request may be retried after a release");
      await finishIdempotent(db, { token: (second as { token: string }).token, status: 409, body: { error: { code: "COMMERCE_LINE_CONFLICT" } } });
      await abandonIdempotent(db, { token: (second as { token: string }).token });
      assert.equal((await beginIdempotent(db, { ownerUserId: owner, operation: "CART_WRITE", key, requestSha256: hex("d") })).state, "replay");
      await assert.rejects(q("DELETE FROM vynvori_commerce.bff_idempotency WHERE owner_user_id=$1", [owner]), /never deleted/);
      await assert.rejects(q("TRUNCATE vynvori_commerce.bff_idempotency"), /append-only/);
    });

    await t.test("the database refuses a born-done row, a changed request identity and a done -> pending move", async () => {
      const owner = await profile();
      await assert.rejects(q("INSERT INTO vynvori_commerce.bff_idempotency(owner_user_id,operation,idempotency_key,request_sha256,state,claim_token,response_status,response_body,completed_at) VALUES($1,'CHECKOUT','key-born-done',$2,'done',gen_random_uuid(),201,'{}',now())", [owner, hex("e")]), /always pending/);
      const begun = await beginIdempotent(db, { ownerUserId: owner, operation: "CHECKOUT", key: "key-identity", requestSha256: hex("e") }) as { token: string };
      await assert.rejects(q("UPDATE vynvori_commerce.bff_idempotency SET request_sha256=$2 WHERE claim_token=$1::uuid", [begun.token, hex("f")]), /immutable/);
      await finishIdempotent(db, { token: begun.token, status: 201, body: { ok: true } });
      await assert.rejects(q("UPDATE vynvori_commerce.bff_idempotency SET state='pending', response_status=NULL, response_body=NULL, completed_at=NULL WHERE claim_token=$1::uuid", [begun.token]), /illegal transition/);
    });

    await t.test("prune removes only windows that ended before the cut-off", async () => {
      const owner = await profile();
      await q("INSERT INTO vynvori_commerce.rate_limit_buckets(bucket_key,window_start,count) VALUES($1, now() - interval '3 days', 1)", [`QUOTE:${owner}`]);
      const now = new Date();
      const removed = await pruneCommerceRateBuckets(db, { olderThan: new Date(now.getTime() - 2 * 86_400_000), now, longestWindowSeconds: 86_400 });
      assert.ok(removed >= 1);
      assert.equal((await q("SELECT count(*)::int AS n FROM vynvori_commerce.rate_limit_buckets WHERE bucket_key=$1", [`QUOTE:${owner}`])).rows[0].n, 0);
    });
  } finally {
    await pool.end();
    await client.end();
    await dropCommerce("bff");
  }
});
