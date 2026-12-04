import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { grantSyntheticCredits, databaseFor, dropLedger, freshLedger, ledgerPool, ledgerTarget, registerSyntheticGrantSource, syntheticActor, syntheticProfileWithWallet } from "./ledger-fixture";
import { getWalletSummary } from "../src/ledger-core";
import { beginBundleClosure, getBundleState, listBundleEvidence, openRefinements, recordBundleDelivery, recordCloseRequest, recordDeliveryEvent } from "../src/ledger-entitlements";
import { assessQuoteForAuthorization, issueQuote, renewQuote } from "../src/ledger-quotes";
import { authorizeQuote, recordWorkflowRef, releaseReservation } from "../src/ledger-reservations";
import { holdReservation, settleReservation } from "../src/ledger-settlement";
import { SYNTHETIC_BUNDLE_HOLD, bundleAllocations, bundleView, consent, currentPricePolicy, eligibilityPort, issueTestQuote, releaseEvidence } from "./ledger-reservation-fixture";

/**
 * The ONLY ledger test file allowed more than 5 pool connections (ADR-0021 D15): up to 110 over one disposable database.
 * Later M7 steps add their 100-way scenarios here. Under CI_REQUIRE_PG_TESTS=1 a degraded pool FAILS the file; locally a
 * degraded pool skips it and the 100-connection row stays NOT_RUN.
 */
const IN_FLIGHT = 100;
// SYNTHETIC_* values: test-only, never exported from src/.
const SYNTHETIC_UNITS = 3;

/** ADR-0021 S3 addendum: a price policy that always reports the version current (no business value, a fixed test double). */
const alwaysCurrentPricePolicy = { isPriceVersionCurrent: async () => true, allocationsFor: async () => { throw new Error("not used by assessQuoteForAuthorization"); } };
/** A minimal valid promo_single_preview QuoteViewV3: 0/0, no allocations, the cheapest shape to race on. */
function syntheticPromoView(quoteId: string, quoteVersionId: string) {
  const issuedAt = new Date().toISOString(), expiresAt = new Date(Date.now() + 3_600_000).toISOString();
  return {
    quoteId, quoteVersionId, issuedAt, expiresAt, pricePolicyVersion: "concurrency-pv", capabilitySnapshotId: "concurrency-cap",
    creditsQuoted: 0, maxHoldUnits: 0,
    wallet: { unit: "credits", availableUnits: 0, reservedUnits: 0, heldForReviewUnits: 0, snapshotAt: issuedAt, walletRevision: "0" },
    consentTextVersion: "concurrency-ctv", included: [] as string[], excluded: [] as string[],
    authorizationHint: { quoteId, checkedAt: issuedAt, canAuthorize: false, reasonCodes: [] as string[], quoteVersionId },
    offerKind: "promo_single_preview" as const, directionId: "concurrency-direction", finalRenderIncludedInThisPurchase: false, physicalGarmentIncluded: false,
  };
}

test("100-way concurrent grants in disposable PostgreSQL", { skip: ledgerTarget.skip }, async t => {
  assert.ok(ledgerTarget.url, "CI_REQUIRE_PG_TESTS=1 requires M7_TEST_POSTGRES_URL or M2_CREATIVE_DATABASE_URL");
  const client = await freshLedger("concurrency");
  let pool!: Awaited<ReturnType<typeof ledgerPool>>["pool"];
  try {
    const sized = await ledgerPool("concurrency", "concurrency"); pool = sized.pool;
    if (sized.degraded) {
      if (ledgerTarget.required) assert.fail(`pool degraded: server allows ${sized.serverMax} connections, ${IN_FLIGHT}-way test needs more (set max_connections)`);
      t.skip("degraded pool: 100-connection row is NOT_RUN"); return;
    }
    assert.ok(sized.max >= IN_FLIGHT && sized.max <= 110, `pool max ${sized.max}`);
    const source = await registerSyntheticGrantSource(client);

    await t.test("100 identical grant commands in flight -> exactly one entry; every caller sees the same command", async () => {
      const user = await syntheticProfileWithWallet(client), idempotencyKey = "concurrent-identical-grant";
      const results = await Promise.all(Array.from({ length: IN_FLIGHT }, () => grantSyntheticCredits(pool, { userId: user, grantSourceId: source, sourceRef: "same-ref", units: SYNTHETIC_UNITS, idempotencyKey })));
      assert.equal(new Set(results.map(r => r.commandId)).size, 1);
      assert.equal(results.filter(r => !r.replayed).length, 1, "exactly one execution; the rest replayed");
      assert.ok(results.every(r => r.entries.length === 1 && r.entries[0]!.entryId === results[0]!.entries[0]!.entryId));
      assert.equal((await client.query("SELECT count(*)::int n FROM vynvori_ledger.ledger_entries WHERE user_id=$1", [user])).rows[0].n, 1);
      assert.equal((await client.query("SELECT count(*)::int n FROM vynvori_ledger.ledger_commands WHERE user_id=$1", [user])).rows[0].n, 1);
      const summary = await getWalletSummary(client, user);
      assert.equal(summary.availableUnits, SYNTHETIC_UNITS); assert.equal(summary.walletRevision, "1");
    });

    await t.test("100 distinct grants in flight -> exact total, 100 revisions, no lost update", async () => {
      const user = await syntheticProfileWithWallet(client);
      const units = Array.from({ length: IN_FLIGHT }, (_, i) => i + 1);
      await Promise.all(units.map(n => grantSyntheticCredits(pool, { userId: user, grantSourceId: source, sourceRef: "distinct-" + n, units: n })));
      const total = units.reduce((a, b) => a + b, 0);
      const summary = await getWalletSummary(client, user);
      assert.equal(summary.availableUnits, total); assert.equal(summary.walletRevision, String(IN_FLIGHT));
      const row = (await client.query("SELECT count(*)::int n, sum(delta_available)::text s, sum(delta_external)::text e FROM vynvori_ledger.ledger_entries WHERE user_id=$1", [user])).rows[0];
      assert.deepEqual({ n: row.n, s: row.s, e: row.e }, { n: IN_FLIGHT, s: String(total), e: String(-total) });
    });

    await t.test("100 same-source_ref grants under distinct keys -> exactly one wins; the rest are DUPLICATE_CAUSE", async () => {
      const user = await syntheticProfileWithWallet(client);
      const settled = await Promise.allSettled(Array.from({ length: IN_FLIGHT }, (_, i) => grantSyntheticCredits(pool, { userId: user, grantSourceId: source, sourceRef: "one-cause", units: SYNTHETIC_UNITS, idempotencyKey: "distinct-key-number-" + i })));
      assert.equal(settled.filter(r => r.status === "fulfilled").length, 1);
      assert.ok(settled.filter(r => r.status === "rejected").every(r => (r as PromiseRejectedResult).reason?.code === "DUPLICATE_CAUSE"));
      assert.equal((await getWalletSummary(client, user)).availableUnits, SYNTHETIC_UNITS);
    });

    // ADR-0021 S3 addendum A1/A3: renewQuote is compare-and-swap, serialized by the quote owner's wallet lock.
    await t.test("A3(a): 100 concurrent renewQuote calls with distinct keys and the same expectedLatestVersionNo -> exactly one succeeds, the rest QUOTE_STALE", async () => {
      const userId = await syntheticProfileWithWallet(client);
      const quoteId = "concurrency-quote-a";
      await issueQuote(pool, { userId, quoteView: syntheticPromoView(quoteId, quoteId + "-v1"), modelRef: "concurrency-model", allocations: [], idempotencyKey: "concurrency-issue-a" });
      const attempts = await Promise.allSettled(Array.from({ length: IN_FLIGHT }, (_, i) =>
        renewQuote(pool, { userId, quoteId, expectedLatestVersionNo: 1, quoteView: syntheticPromoView(quoteId, `${quoteId}-v2-${i}`), modelRef: "concurrency-model", allocations: [], idempotencyKey: `concurrency-renew-a-${i}` })));
      const fulfilled = attempts.filter(r => r.status === "fulfilled");
      assert.equal(fulfilled.length, 1, "exactly one renewal succeeds");
      const rejected = attempts.filter(r => r.status === "rejected").map(r => (r as PromiseRejectedResult).reason as { code?: string });
      assert.equal(rejected.length, IN_FLIGHT - 1);
      assert.ok(rejected.every(e => e.code === "QUOTE_STALE"), "every other renewal is QUOTE_STALE");
      const row = (await client.query("SELECT count(*)::int n FROM vynvori_ledger.ledger_quotes WHERE quote_id = $1", [quoteId])).rows[0];
      assert.equal(row.n, 2, "the table gains exactly one new version row");
      // (d): a superseded version can never be the target of an authorization.
      const stale = await assessQuoteForAuthorization(client, { userId, quoteVersionId: quoteId + "-v1", now: new Date(), pricePolicy: alwaysCurrentPricePolicy });
      assert.deepEqual(stale, { ok: false, code: "QUOTE_STALE" });
    });

    await t.test("A3(b): 100 concurrent renewQuote calls with the same key -> exactly one new version, the identical result for every caller", async () => {
      const userId = await syntheticProfileWithWallet(client);
      const quoteId = "concurrency-quote-b";
      await issueQuote(pool, { userId, quoteView: syntheticPromoView(quoteId, quoteId + "-v1"), modelRef: "concurrency-model", allocations: [], idempotencyKey: "concurrency-issue-b" });
      const view = syntheticPromoView(quoteId, quoteId + "-v2");
      const results = await Promise.all(Array.from({ length: IN_FLIGHT }, () =>
        renewQuote(pool, { userId, quoteId, expectedLatestVersionNo: 1, quoteView: view, modelRef: "concurrency-model", allocations: [], idempotencyKey: "concurrency-renew-b" })));
      assert.ok(results.every(r => r.record.quoteVersionId === quoteId + "-v2" && r.record.versionNo === 2), "every caller sees the identical result");
      const row = (await client.query("SELECT count(*)::int n FROM vynvori_ledger.ledger_quotes WHERE quote_id = $1", [quoteId])).rows[0];
      assert.equal(row.n, 2, "exactly one new version row");
    });

    await t.test("A3(c): a sequential chain of renewQuote calls (each naming the version it just received) produces contiguous versions", async () => {
      const userId = await syntheticProfileWithWallet(client);
      const quoteId = "concurrency-quote-c";
      let latest = await issueQuote(pool, { userId, quoteView: syntheticPromoView(quoteId, quoteId + "-v1"), modelRef: "concurrency-model", allocations: [], idempotencyKey: "concurrency-issue-c" });
      for (let n = 2; n <= 6; n++) {
        latest = await renewQuote(pool, { userId, quoteId, expectedLatestVersionNo: latest.record.versionNo, quoteView: syntheticPromoView(quoteId, `${quoteId}-v${n}`), modelRef: "concurrency-model", allocations: [], idempotencyKey: `concurrency-renew-c-${n}` });
        assert.equal(latest.record.versionNo, n);
      }
      const rows = (await client.query("SELECT version_no FROM vynvori_ledger.ledger_quotes WHERE quote_id = $1 ORDER BY version_no", [quoteId])).rows.map(r => r.version_no as number);
      assert.deepEqual(rows, [1, 2, 3, 4, 5, 6]);
    });


    // ---- S5 (ADR-0021 S5 addendum): authorizations and releases race only through the owner's wallet lock ----------------------
    const authorizeIn = (userId: string, quoteVersionId: string, idempotencyKey: string) =>
      authorizeQuote(pool, { userId, quoteVersionId, idempotencyKey, consent: consent(), now: new Date(), pricePolicy: currentPricePolicy, eligibility: eligibilityPort() });
    const reservedSum = async (userId: string) => Number((await client.query("SELECT coalesce(sum(hold_units), 0)::text s FROM vynvori_ledger.credit_reservations WHERE user_id = $1 AND state = 'reserved'", [userId])).rows[0].s);
    for (const funded of [1, 7]) {
      await t.test(`S5: 100 authorizations of 100 distinct quotes against a wallet funding exactly ${funded} -> exactly ${funded} succeed, the rest INSUFFICIENT_CREDITS; reserved = the sum of reserved holds`, async () => {
        const userId = await syntheticProfileWithWallet(client);
        await grantSyntheticCredits(pool, { userId, grantSourceId: source, sourceRef: `s5-funds-${funded}`, units: funded * SYNTHETIC_BUNDLE_HOLD });
        const versions = await Promise.all(Array.from({ length: IN_FLIGHT }, (_, i) => issueTestQuote(pool, userId, "bundle", `s5-race-${funded}-${i}`)));
        const settled = await Promise.allSettled(versions.map((v, i) => authorizeIn(userId, v, `s5-race-key-${funded}-${String(i).padStart(4, "0")}`)));
        assert.equal(settled.filter(r => r.status === "fulfilled").length, funded);
        assert.ok(settled.filter(r => r.status === "rejected").every(r => (r as PromiseRejectedResult).reason?.code === "INSUFFICIENT_CREDITS"), "every loser is INSUFFICIENT_CREDITS");
        const summary = await getWalletSummary(client, userId);
        assert.deepEqual({ a: summary.availableUnits, r: summary.reservedUnits }, { a: 0, r: funded * SYNTHETIC_BUNDLE_HOLD }, "no bucket went negative; nothing over-reserved");
        assert.equal(await reservedSum(userId), summary.reservedUnits, "wallet reserved == sum of reserved reservation holds");
        assert.equal((await client.query("SELECT count(*)::int n FROM vynvori_ledger.ledger_authorizations WHERE user_id = $1", [userId])).rows[0].n, funded);
      });
    }

    await t.test("S5: 100 identical authorizations (same key) in flight -> exactly one authorization; every caller sees it", async () => {
      const userId = await syntheticProfileWithWallet(client);
      await grantSyntheticCredits(pool, { userId, grantSourceId: source, sourceRef: "s5-same-key", units: 2 * SYNTHETIC_BUNDLE_HOLD });
      const quoteVersionId = await issueTestQuote(pool, userId, "bundle", "s5-same-key-quote");
      const results = await Promise.all(Array.from({ length: IN_FLIGHT }, () => authorizeIn(userId, quoteVersionId, "s5-same-authorize-key")));
      assert.equal(new Set(results.map(r => r.authorizationId)).size, 1);
      assert.equal(results.filter(r => !r.replayed).length, 1, "exactly one execution; the rest replayed");
      const summary = await getWalletSummary(client, userId);
      assert.deepEqual({ a: summary.availableUnits, r: summary.reservedUnits }, { a: SYNTHETIC_BUNDLE_HOLD, r: SYNTHETIC_BUNDLE_HOLD });
      assert.equal((await client.query("SELECT count(*)::int n FROM vynvori_ledger.credit_reservations WHERE user_id = $1", [userId])).rows[0].n, bundleAllocations.length);
    });

    await t.test("S5: 50 renewals and 50 authorizations of version 1 race -> exactly one of them succeeds; at most one authorization per lineage, never one of a superseded version", async () => {
      const userId = await syntheticProfileWithWallet(client);
      await grantSyntheticCredits(pool, { userId, grantSourceId: source, sourceRef: "s5-renew-race", units: 2 * SYNTHETIC_BUNDLE_HOLD });
      const quoteId = "s5-renew-race-quote", v1 = await issueTestQuote(pool, userId, "bundle", quoteId);
      const half = IN_FLIGHT / 2;
      const settled = await Promise.allSettled(Array.from({ length: IN_FLIGHT }, (_, i) => i % 2 === 0
        ? renewQuote(pool, { userId, quoteId, expectedLatestVersionNo: 1, quoteView: bundleView(quoteId, `${quoteId}-v2-${i}`), modelRef: "s5-model", allocations: bundleAllocations, idempotencyKey: `s5-renew-race-renew-${i}` })
        : authorizeIn(userId, v1, `s5-renew-race-auth-${String(i).padStart(4, "0")}`)));
      assert.equal(settled.length, 2 * half);
      assert.equal(settled.filter(r => r.status === "fulfilled").length, 1, "exactly one winner");
      assert.ok(settled.filter(r => r.status === "rejected").every(r => (r as PromiseRejectedResult).reason?.code === "QUOTE_STALE"), "every loser is QUOTE_STALE");
      const authorizations = (await client.query("SELECT quote_version_id FROM vynvori_ledger.ledger_authorizations WHERE quote_id = $1", [quoteId])).rows;
      const versions = (await client.query("SELECT max(version_no)::int v FROM vynvori_ledger.ledger_quotes WHERE quote_id = $1", [quoteId])).rows[0].v as number;
      assert.ok((authorizations.length === 1 && versions === 1) || (authorizations.length === 0 && versions === 2), `either v1 was authorized and never renewed, or it was renewed and never authorized (auth ${authorizations.length}, latest v${versions})`);
      assert.equal(await reservedSum(userId), (await getWalletSummary(client, userId)).reservedUnits);
    });

    await t.test("S5: 100 releases of one dispatched reservation under distinct keys -> exactly one release, the rest INVALID_TRANSITION; the hold returns once", async () => {
      const userId = await syntheticProfileWithWallet(client);
      await grantSyntheticCredits(pool, { userId, grantSourceId: source, sourceRef: "s5-release-race", units: SYNTHETIC_BUNDLE_HOLD });
      const auth = await authorizeIn(userId, await issueTestQuote(pool, userId, "bundle", "s5-release-race-quote"), "s5-release-race-authorize");
      const target = auth.reservations[0]!;
      await recordWorkflowRef(pool, { userId, component: "workflow", reservationId: target.reservationId, workflowRef: "wf/race-1", idempotencyKey: "s5-release-race-dispatch" });
      const settled = await Promise.allSettled(Array.from({ length: IN_FLIGHT }, (_, i) =>
        releaseReservation(pool, { userId, component: "workflow", reservationId: target.reservationId, evidence: releaseEvidence(target.operationId, `plane-b/${i}`), idempotencyKey: `s5-release-race-${String(i).padStart(4, "0")}` })));
      assert.equal(settled.filter(r => r.status === "fulfilled").length, 1);
      assert.ok(settled.filter(r => r.status === "rejected").every(r => (r as PromiseRejectedResult).reason?.code === "INVALID_TRANSITION"));
      const summary = await getWalletSummary(client, userId);
      assert.deepEqual({ a: summary.availableUnits, r: summary.reservedUnits }, { a: target.holdUnits, r: SYNTHETIC_BUNDLE_HOLD - target.holdUnits });
      assert.equal((await client.query("SELECT count(*)::int n FROM vynvori_ledger.ledger_entries WHERE reservation_id = $1 AND entry_kind = 'release'", [target.reservationId])).rows[0].n, 1);
    });

    // ---- S6 (ADR-0021 S6 addendum): settle, release and hold race only through the owner's wallet lock ----------------------
    const settleEvidence = (operationId: string, ref: string) => ({ transition: "settle", operationId, evidenceKind: "persisted_delivered", evidenceRef: ref, hasVerifiedManifestHash: true, ownerAndRightsVerified: true });
    const holdEvidence = (operationId: string, ref: string) => ({ transition: "hold", operationId, evidenceKind: "outcome_unknown", evidenceRef: ref, reason: "outcome_unknown" });
    type Target = { userId: string; reservationId: string; operationId: string };
    const terminal = (kind: number, target: Target, key: string) => {
      const base = { userId: target.userId, component: "workflow", reservationId: target.reservationId, idempotencyKey: key };
      if (kind === 0) return settleReservation(pool, { ...base, evidence: settleEvidence(target.operationId, `plane-b/${key}`) });
      if (kind === 1) return releaseReservation(pool, { ...base, evidence: releaseEvidence(target.operationId, `plane-b/${key}`) });
      return holdReservation(pool, { ...base, evidence: holdEvidence(target.operationId, `plane-b/${key}`) });
    };
    /** Every bucket equals the sum of its entry deltas, no bucket is negative, and each bucket equals the sum over reservation states. */
    const assertWalletConsistent = async (userId: string) => {
      const row = (await client.query(`SELECT w.available_units::text a, w.reserved_units::text r, w.held_for_review_units::text h, w.consumed_units::text c,
          (SELECT coalesce(sum(delta_available),0)::text FROM vynvori_ledger.ledger_entries e WHERE e.user_id = w.user_id) ea,
          (SELECT coalesce(sum(delta_reserved),0)::text FROM vynvori_ledger.ledger_entries e WHERE e.user_id = w.user_id) er,
          (SELECT coalesce(sum(delta_held),0)::text FROM vynvori_ledger.ledger_entries e WHERE e.user_id = w.user_id) eh,
          (SELECT coalesce(sum(delta_consumed),0)::text FROM vynvori_ledger.ledger_entries e WHERE e.user_id = w.user_id) ec,
          (SELECT coalesce(sum(hold_units) FILTER (WHERE state = 'reserved'),0)::text FROM vynvori_ledger.credit_reservations cr WHERE cr.user_id = w.user_id) sr,
          (SELECT coalesce(sum(hold_units) FILTER (WHERE state = 'reconciliation_hold'),0)::text FROM vynvori_ledger.credit_reservations cr WHERE cr.user_id = w.user_id) sh,
          (SELECT coalesce(sum(charge_units) FILTER (WHERE state = 'settled'),0)::text FROM vynvori_ledger.credit_reservations cr WHERE cr.user_id = w.user_id) sc
        FROM vynvori_ledger.wallets w WHERE w.user_id = $1`, [userId])).rows[0];
      assert.deepEqual([row.a, row.r, row.h, row.c], [row.ea, row.er, row.eh, row.ec], `buckets == sum of entry deltas (${userId})`);
      assert.deepEqual([row.r, row.h, row.c], [row.sr, row.sh, row.sc], `reserved, held and consumed == sums over reservation states (${userId})`);
      for (const value of [row.a, row.r, row.h, row.c]) assert.ok(Number(value) >= 0, "no negative bucket");
      return row;
    };

    await t.test("S6: 100 mixed settle, release and hold commands over 100 distinct dispatched reservations of 10 users -> all succeed; every wallet stays consistent; exactly one terminal per reservation", async () => {
      const users = await Promise.all(Array.from({ length: 10 }, () => syntheticProfileWithWallet(client)));
      const targets: Target[] = [];
      for (const [u, userId] of users.entries()) {
        await grantSyntheticCredits(pool, { userId, grantSourceId: source, sourceRef: `s6-mixed-funds-${u}`, units: 4 * SYNTHETIC_BUNDLE_HOLD });
        for (let b = 0; b < 4; b++) {
          const auth = await authorizeIn(userId, await issueTestQuote(pool, userId, "bundle", `s6-mixed-${u}-${b}`), `s6-mixed-authorize-${u}-${b}`);
          for (const r of auth.reservations) targets.push({ userId, reservationId: r.reservationId, operationId: r.operationId });
        }
      }
      const chosen = targets.slice(0, IN_FLIGHT);
      await Promise.all(chosen.map((r, i) => recordWorkflowRef(pool, { userId: r.userId, component: "workflow", reservationId: r.reservationId, workflowRef: `wf/s6-mixed-${i}`, idempotencyKey: `s6-mixed-dispatch-${String(i).padStart(4, "0")}` })));
      const results = await Promise.all(chosen.map((r, i) => terminal(i % 3, r, `s6-mixed-terminal-${String(i).padStart(4, "0")}`)));
      assert.deepEqual(results.map(r => r.state), chosen.map((_, i) => ["settled", "released", "reconciliation_hold"][i % 3]));
      for (const userId of users) await assertWalletConsistent(userId);
      const terminals = (await client.query("SELECT reservation_id, count(*)::int n FROM vynvori_ledger.ledger_entries WHERE entry_kind IN ('settle','release','hold') AND reservation_id = ANY($1::uuid[]) GROUP BY 1", [chosen.map(r => r.reservationId)])).rows;
      assert.equal(terminals.length, IN_FLIGHT); assert.ok(terminals.every(r => r.n === 1), "exactly one terminal entry per reservation");
    });

    await t.test("S6: 100 mixed settle, release and hold commands on ONE dispatched reservation under distinct keys -> exactly one wins, the rest INVALID_TRANSITION; one terminal entry", async () => {
      const userId = await syntheticProfileWithWallet(client);
      await grantSyntheticCredits(pool, { userId, grantSourceId: source, sourceRef: "s6-one-race", units: SYNTHETIC_BUNDLE_HOLD });
      const auth = await authorizeIn(userId, await issueTestQuote(pool, userId, "bundle", "s6-one-race-quote"), "s6-one-race-authorize");
      const target = { userId, reservationId: auth.reservations[0]!.reservationId, operationId: auth.reservations[0]!.operationId };
      await recordWorkflowRef(pool, { userId, component: "workflow", reservationId: target.reservationId, workflowRef: "wf/s6-one-race", idempotencyKey: "s6-one-race-dispatch" });
      const settled = await Promise.allSettled(Array.from({ length: IN_FLIGHT }, (_, i) => terminal(i % 3, target, `s6-one-race-${String(i).padStart(4, "0")}`)));
      assert.equal(settled.filter(r => r.status === "fulfilled").length, 1, "exactly one terminal command wins");
      assert.ok(settled.filter(r => r.status === "rejected").every(r => (r as PromiseRejectedResult).reason?.code === "INVALID_TRANSITION"), "every loser is INVALID_TRANSITION");
      assert.equal((await client.query("SELECT count(*)::int n FROM vynvori_ledger.ledger_entries WHERE reservation_id = $1 AND entry_kind IN ('settle','release','hold')", [target.reservationId])).rows[0].n, 1);
      await assertWalletConsistent(userId);
    });

    await t.test("S6: 100 identical settles (same key) in flight -> one settle entry and one command; every caller sees the settled reservation", async () => {
      const userId = await syntheticProfileWithWallet(client);
      await grantSyntheticCredits(pool, { userId, grantSourceId: source, sourceRef: "s6-same-key", units: SYNTHETIC_BUNDLE_HOLD });
      const auth = await authorizeIn(userId, await issueTestQuote(pool, userId, "bundle", "s6-same-key-quote"), "s6-same-key-authorize");
      const target = { userId, reservationId: auth.reservations[0]!.reservationId, operationId: auth.reservations[0]!.operationId };
      await recordWorkflowRef(pool, { userId, component: "workflow", reservationId: target.reservationId, workflowRef: "wf/s6-same-key", idempotencyKey: "s6-same-key-dispatch" });
      const results = await Promise.all(Array.from({ length: IN_FLIGHT }, () => terminal(0, target, "s6-same-settle-key")));
      assert.ok(results.every(r => r.state === "settled"));
      assert.equal((await client.query("SELECT count(*)::int n FROM vynvori_ledger.ledger_entries WHERE reservation_id = $1 AND entry_kind = 'settle'", [target.reservationId])).rows[0].n, 1);
      assert.equal((await client.query("SELECT count(*)::int n FROM vynvori_ledger.ledger_commands WHERE user_id = $1 AND command_kind = 'reservation_settle'", [userId])).rows[0].n, 1);
      await assertWalletConsistent(userId);
    });

    // ---- S14 (ADR-0021 S11 addendum limit 5 and S10 command path): the evidence and dispatch commands race only through the owner's wallet lock, then the package row ----
    const codeOf = (r: PromiseSettledResult<unknown>) => r.status === "rejected" ? (r.reason as { code?: string }).code : undefined;
    const fulfilledOf = <T,>(settled: PromiseSettledResult<T>[]) => settled.filter((r): r is PromiseFulfilledResult<T> => r.status === "fulfilled").map(r => r.value);
    const pad = (i: number) => String(i).padStart(4, "0");
    const evTerms = { customerConsentTermsVersion: "cc-1", expiryTermsVersion: "ex-1", partialRemedyTermsVersion: "pr-1", rightsNoticeVersion: "rn-1", qualityRemedyTermsVersion: "qr-1", refinementClosureNoticeVersion: "rcn-1" };
    type Bundle = { userId: string; packageId: string };
    const newBundle = async (label: string): Promise<Bundle> => {
      const userId = await syntheticProfileWithWallet(client);
      await grantSyntheticCredits(pool, { userId, grantSourceId: source, sourceRef: `s14-funds-${label}`, units: SYNTHETIC_BUNDLE_HOLD });
      const auth = await authorizeIn(userId, await issueTestQuote(pool, userId, "bundle", `s14-${label}-${randomUUID()}`, { paidTerms: evTerms }), `s14-authorize-${label}`);
      return { userId, packageId: auth.packageId! };
    };
    const deliveryIn = (b: Bundle, label: string, i: number, over: Record<string, string> = {}) =>
      recordDeliveryEvent(pool, { userId: b.userId, component: "delivery-worker", packageId: b.packageId, idempotencyKey: `s14-evidence-${label}-${pad(i)}`, sourceEventId: `s14-evt-${label}-${b.packageId}-${i}`, artifactRef: `s14-art-${label}-${b.packageId}-${i}`, ...over });
    const bundleCommand = { component: "studio" };
    const evidenceCount = async (b: Bundle, kind?: string) => Number((await client.query("SELECT count(*)::int n FROM vynvori_ledger.ledger_evidence_records WHERE package_id = $1 AND ($2::text IS NULL OR evidence_kind = $2)", [b.packageId, kind ?? null])).rows[0].n);
    const commandCount = async (b: Bundle, kind: string, outcome: string) => Number((await client.query("SELECT count(*)::int n FROM vynvori_ledger.ledger_commands WHERE user_id = $1 AND command_kind = $2 AND outcome = $3", [b.userId, kind, outcome])).rows[0].n);
    const opened = async (label: string): Promise<Bundle> => {
      const b = await newBundle(label);
      for (let i = 1; i <= 3; i++) await deliveryIn(b, `${label}-seed`, i);
      await recordBundleDelivery(pool, { userId: b.userId, ...bundleCommand, packageId: b.packageId, idempotencyKey: `s14-evidence-seed-delivered-${label}` });
      await openRefinements(pool, { userId: b.userId, ...bundleCommand, packageId: b.packageId, idempotencyKey: `s14-evidence-seed-open-${label}` });
      return b;
    };

    await t.test("S14: 100 delivery events with distinct keys, source events and artifacts on one package -> exactly three recorded, 97 INVALID_TRANSITION; the count is three and no more", async () => {
      const b = await newBundle("d1");
      const settled = await Promise.allSettled(Array.from({ length: IN_FLIGHT }, (_, i) => deliveryIn(b, "d1", i)));
      assert.equal(fulfilledOf(settled).length, 3, "exactly three delivery events are recorded");
      assert.ok(settled.filter(r => r.status === "rejected").every(r => codeOf(r) === "INVALID_TRANSITION"), "every other event is INVALID_TRANSITION");
      assert.equal(await evidenceCount(b, "delivery_event"), 3);
      assert.equal(await commandCount(b, "bundle_delivery_event", "applied"), 3);
      assert.equal(await commandCount(b, "bundle_delivery_event", "rejected"), IN_FLIGHT - 3, "each rejection is persisted under its own key");
      const done = await recordBundleDelivery(pool, { userId: b.userId, ...bundleCommand, packageId: b.packageId, idempotencyKey: "s14-evidence-d1-record" });
      assert.equal(done.state, "delivered_3_of_3");
      assert.deepEqual((await client.query("SELECT artifact_count, evidence_ref FROM vynvori_ledger.ledger_package_events WHERE package_id = $1 AND to_state = 'delivered_3_of_3'", [b.packageId])).rows, [{ artifact_count: 3, evidence_ref: "delivery-events:3" }]);
    });

    await t.test("S14: 100 identical delivery events (same key, same fact) -> one evidence row and one command; every caller sees the same row", async () => {
      const b = await newBundle("d2");
      const results = await Promise.all(Array.from({ length: IN_FLIGHT }, () => deliveryIn(b, "d2", 1, { idempotencyKey: "s14-evidence-d2-same-key" })));
      assert.equal(new Set(results.map(r => r.evidenceId)).size, 1);
      assert.equal(await evidenceCount(b), 1);
      assert.equal(await commandCount(b, "bundle_delivery_event", "applied"), 1);
      assert.equal((await client.query("SELECT count(*)::int n FROM vynvori_ledger.ledger_commands WHERE user_id = $1 AND command_kind = 'bundle_delivery_event'", [b.userId])).rows[0].n, 1);
    });

    await t.test("S14: 100 deliveries of ONE source event under distinct keys -> one evidence row, never a second count; every caller sees that row", async () => {
      const b = await newBundle("d3");
      const results = await Promise.all(Array.from({ length: IN_FLIGHT }, (_, i) => deliveryIn(b, "d3", 1, { idempotencyKey: `s14-evidence-d3-${pad(i)}` })));
      assert.equal(new Set(results.map(r => r.evidenceId)).size, 1);
      assert.equal(await evidenceCount(b), 1);
      assert.equal(await commandCount(b, "bundle_delivery_event", "applied"), 1, "a replay under another key records no second command");
    });

    await t.test("S14: 100 distinct source events for ONE artifact -> the artifact counts once; the rest INVALID_TRANSITION and write no evidence", async () => {
      const b = await newBundle("d4");
      const settled = await Promise.allSettled(Array.from({ length: IN_FLIGHT }, (_, i) => deliveryIn(b, "d4", i, { artifactRef: "s14-d4-one-artifact" })));
      assert.equal(fulfilledOf(settled).length, 1);
      assert.ok(settled.filter(r => r.status === "rejected").every(r => codeOf(r) === "INVALID_TRANSITION"));
      assert.equal(await evidenceCount(b), 1);
    });

    await t.test("S14: two users race ONE source event id (50 calls each) -> exactly one user holds it; every call of the other is IDEMPOTENCY_CONFLICT, never a database error", async () => {
      const [a, c] = [await newBundle("d5a"), await newBundle("d5c")];
      const sourceEventId = `s14-shared-source-${randomUUID()}`;
      const calls = Array.from({ length: IN_FLIGHT }, (_, i) => {
        const b = i % 2 === 0 ? a : c;
        return { userId: b.userId, run: deliveryIn(b, "d5", i, { sourceEventId, artifactRef: `s14-d5-art-${b.packageId}`, idempotencyKey: `s14-evidence-d5-${pad(i)}` }) };
      });
      const settled = await Promise.allSettled(calls.map(call => call.run));
      const winners = new Set(settled.flatMap((r, i) => r.status === "fulfilled" ? [calls[i]!.userId] : []));
      assert.equal(winners.size, 1, "exactly one user got the source event");
      const winner = [...winners][0]!;
      assert.ok(settled.every((r, i) => r.status === "fulfilled" ? calls[i]!.userId === winner : codeOf(r) === "IDEMPOTENCY_CONFLICT"), "every call of the losing user is IDEMPOTENCY_CONFLICT");
      assert.equal(new Set(fulfilledOf(settled).map(r => r.evidenceId)).size, 1, "the winner's calls all see one row");
      assert.equal(Number((await client.query("SELECT count(*)::int n FROM vynvori_ledger.ledger_evidence_records WHERE source_event_id = $1", [sourceEventId])).rows[0].n), 1);
      assert.equal(await evidenceCount(winner === a.userId ? c : a), 0, "the losing package holds no evidence");
    });

    await t.test("S14: three delivery events race 30 recordBundleDelivery commands -> every package event carries the count the evidence derived; the state only moves forward", async () => {
      const b = await newBundle("d6");
      const settled = await Promise.allSettled([
        ...[1, 2, 3].map(i => deliveryIn(b, "d6", i)),
        ...Array.from({ length: 30 }, (_, i) => recordBundleDelivery(pool, { userId: b.userId, ...bundleCommand, packageId: b.packageId, idempotencyKey: `s14-evidence-d6-record-${pad(i)}` })),
      ]);
      assert.equal(settled.slice(0, 3).filter(r => r.status === "fulfilled").length, 3, "the three delivery events are recorded");
      assert.ok(settled.slice(3).filter(r => r.status === "rejected").every(r => codeOf(r) === "INVALID_TRANSITION"), "a losing record command is INVALID_TRANSITION");
      const events = (await client.query("SELECT to_state, artifact_count, evidence_ref FROM vynvori_ledger.ledger_package_events WHERE package_id = $1 AND to_state IN ('partial','delivered_3_of_3') ORDER BY (to_state = 'delivered_3_of_3'), package_event_id", [b.packageId])).rows;
      assert.ok(events.every(e => e.evidence_ref === `delivery-events:${e.artifact_count}` && e.artifact_count >= 0 && e.artifact_count <= 3), "evidence_ref is derived from the count");
      assert.ok(events.length >= 1 && events.length <= 2 && events.every((e, i) => i === 0 || e.artifact_count >= events[i - 1].artifact_count), "at most partial then delivered, and the count never goes down");
      assert.ok(events.filter(e => e.to_state === "delivered_3_of_3").every(e => e.artifact_count === 3), "completion needs three");
      if ((await getBundleState(pool, b.userId, b.packageId)).state !== "delivered_3_of_3") await recordBundleDelivery(pool, { userId: b.userId, ...bundleCommand, packageId: b.packageId, idempotencyKey: "s14-evidence-d6-final" });
      assert.equal((await getBundleState(pool, b.userId, b.packageId)).state, "delivered_3_of_3");
      assert.equal((await client.query("SELECT count(*)::int n FROM vynvori_ledger.ledger_package_events WHERE package_id = $1 AND to_state = 'delivered_3_of_3'", [b.packageId])).rows[0].n, 1, "completed once");
    });

    await t.test("S14: 100 identical close requests (same key) and 100 requests of one source event under distinct keys -> one evidence row each", async () => {
      const b = await opened("c1"), actor = syntheticActor(b.userId);
      const same = await Promise.all(Array.from({ length: IN_FLIGHT }, () => recordCloseRequest(pool, { userId: b.userId, packageId: b.packageId, idempotencyKey: "s14-evidence-c1-same-key", actor, sourceEventId: "s14-c1-source-a" })));
      assert.equal(new Set(same.map(r => r.evidenceId)).size, 1);
      const events = await Promise.all(Array.from({ length: IN_FLIGHT }, (_, i) => recordCloseRequest(pool, { userId: b.userId, packageId: b.packageId, idempotencyKey: `s14-evidence-c1-${pad(i)}`, actor, sourceEventId: "s14-c1-source-b" })));
      assert.equal(new Set(events.map(r => r.evidenceId)).size, 1);
      assert.equal(await evidenceCount(b, "explicit_close_request"), 2, "two source events, two rows");
      assert.equal(await commandCount(b, "bundle_close_request", "applied"), 2);
    });

    await t.test("S14: two users race ONE close-request source event id (50 calls each) -> exactly one user holds it; every call of the other is IDEMPOTENCY_CONFLICT, never a database error", async () => {
      const [a, c] = [await opened("c3a"), await opened("c3c")];
      const sourceEventId = `s14-shared-close-source-${randomUUID()}`;
      const calls = Array.from({ length: IN_FLIGHT }, (_, i) => {
        const b = i % 2 === 0 ? a : c;
        return { userId: b.userId, run: recordCloseRequest(pool, { userId: b.userId, packageId: b.packageId, idempotencyKey: `s14-evidence-c3-${pad(i)}`, actor: syntheticActor(b.userId), sourceEventId }) };
      });
      const settled = await Promise.allSettled(calls.map(call => call.run));
      const winners = new Set(settled.flatMap((r, i) => r.status === "fulfilled" ? [calls[i]!.userId] : []));
      assert.equal(winners.size, 1, "exactly one user got the source event");
      const winner = [...winners][0]!;
      assert.ok(settled.every((r, i) => r.status === "fulfilled" ? calls[i]!.userId === winner : codeOf(r) === "IDEMPOTENCY_CONFLICT"), "every call of the losing user is IDEMPOTENCY_CONFLICT");
      assert.equal(new Set(fulfilledOf(settled).map(r => r.evidenceId)).size, 1, "the winner's calls all see one row");
      assert.equal(Number((await client.query("SELECT count(*)::int n FROM vynvori_ledger.ledger_evidence_records WHERE source_event_id = $1", [sourceEventId])).rows[0].n), 1);
      assert.equal(await evidenceCount(winner === a.userId ? c : a, "explicit_close_request"), 0, "the losing package holds no close request");
    });

    await t.test("S14: 100 closures begun from 5 recorded requests under distinct keys -> exactly one closure begins, citing one request; the rest INVALID_TRANSITION", async () => {
      const b = await opened("c2"), actor = syntheticActor(b.userId);
      const requests: Awaited<ReturnType<typeof recordCloseRequest>>[] = [];
      for (let i = 0; i < 5; i++) requests.push(await recordCloseRequest(pool, { userId: b.userId, packageId: b.packageId, idempotencyKey: `s14-evidence-c2-request-${i}`, actor, sourceEventId: `s14-c2-source-${i}` }));
      const settled = await Promise.allSettled(Array.from({ length: IN_FLIGHT }, (_, i) =>
        beginBundleClosure(pool, { userId: b.userId, ...bundleCommand, packageId: b.packageId, idempotencyKey: `s14-evidence-c2-begin-${pad(i)}`, trigger: { kind: "explicit_close_request", closeRequestEvidenceId: requests[i % 5]!.evidenceId } })));
      assert.equal(fulfilledOf(settled).length, 1, "exactly one closure begins");
      assert.ok(settled.filter(r => r.status === "rejected").every(r => codeOf(r) === "INVALID_TRANSITION"));
      assert.equal((await getBundleState(pool, b.userId, b.packageId)).state, "closure_pending");
      const rows = (await client.query("SELECT close_request_evidence_id FROM vynvori_ledger.ledger_package_events WHERE package_id = $1 AND to_state = 'closure_pending'", [b.packageId])).rows;
      assert.equal(rows.length, 1); assert.ok(requests.some(r => r.evidenceId === rows[0].close_request_evidence_id), "the closure cites one of the recorded requests");
      assert.equal((await listBundleEvidence(pool, b.userId, b.packageId)).filter(e => e.kind === "explicit_close_request").length, 5, "the five requests are untouched");
    });

    await t.test("S14: 100 dispatches of one reservation under distinct keys and refs -> exactly one marker is written; the rest are rejected; the winner's ref stays", async () => {
      const userId = await syntheticProfileWithWallet(client);
      await grantSyntheticCredits(pool, { userId, grantSourceId: source, sourceRef: "s14-dispatch-funds", units: SYNTHETIC_BUNDLE_HOLD });
      const auth = await authorizeIn(userId, await issueTestQuote(pool, userId, "bundle", "s14-dispatch-quote"), "s14-dispatch-authorize");
      const target = auth.reservations[0]!;
      const settled = await Promise.allSettled(Array.from({ length: IN_FLIGHT }, (_, i) =>
        recordWorkflowRef(pool, { userId, component: "workflow", reservationId: target.reservationId, workflowRef: `wf/s14-${i}`, idempotencyKey: `s14-evidence-dispatch-${pad(i)}` })));
      const winners = fulfilledOf(settled);
      assert.equal(winners.length, 1, "exactly one dispatch marker");
      assert.ok(settled.filter(r => r.status === "rejected").every(r => codeOf(r) === "INVALID_TRANSITION"));
      const row = (await client.query("SELECT workflow_ref FROM vynvori_ledger.credit_reservations WHERE reservation_id = $1", [target.reservationId])).rows[0];
      const winnerIndex = settled.findIndex(r => r.status === "fulfilled");
      assert.equal(row.workflow_ref, `wf/s14-${winnerIndex}`, "the stored ref is the winning call's own ref, set once");
      assert.equal(Number((await client.query("SELECT count(*)::int n FROM vynvori_ledger.ledger_commands WHERE user_id = $1 AND command_kind = 'reservation_dispatch' AND outcome = 'applied'", [userId])).rows[0].n), 1);
      await assertWalletConsistent(userId);
    });

    await t.test("S14: 100 identical dispatches (same key and ref) -> one marker and one command; every caller sees the dispatched reservation", async () => {
      const userId = await syntheticProfileWithWallet(client);
      await grantSyntheticCredits(pool, { userId, grantSourceId: source, sourceRef: "s14-dispatch-same-funds", units: SYNTHETIC_BUNDLE_HOLD });
      const auth = await authorizeIn(userId, await issueTestQuote(pool, userId, "bundle", "s14-dispatch-same-quote"), "s14-dispatch-same-authorize");
      const target = auth.reservations[0]!;
      const results = await Promise.all(Array.from({ length: IN_FLIGHT }, () => recordWorkflowRef(pool, { userId, component: "workflow", reservationId: target.reservationId, workflowRef: "wf/s14-same", idempotencyKey: "s14-evidence-dispatch-same-key" })));
      assert.ok(results.every(r => r.workflowRef === "wf/s14-same"));
      assert.equal(Number((await client.query("SELECT count(*)::int n FROM vynvori_ledger.ledger_commands WHERE user_id = $1 AND command_kind = 'reservation_dispatch'", [userId])).rows[0].n), 1);
    });

    await t.test("A2 fail-safe: two raw connections (no runLedgerCommand, no wallet lock) race to insert version k+1 directly -> exactly one succeeds, never a duplicate, never a gap", async () => {
      const userId = await syntheticProfileWithWallet(client);
      const quoteId = "concurrency-quote-a2";
      await issueQuote(pool, { userId, quoteView: syntheticPromoView(quoteId, quoteId + "-v1"), modelRef: "concurrency-model", allocations: [], idempotencyKey: "concurrency-issue-a2" });
      const secondUrl = new URL(ledgerTarget.url!); secondUrl.pathname = "/" + databaseFor("concurrency");
      const second = new Client({ connectionString: secondUrl.toString() });
      await second.connect();
      try {
        const insertRaw = (conn: Client, quoteVersionId: string) => conn.query(
          `INSERT INTO vynvori_ledger.ledger_quotes(quote_version_id,quote_id,version_no,user_id,operation_kind,model_ref,max_charge_units,credits_quoted,issued_at,expires_at,price_version,capability_snapshot_id,consent_text_version,quote_view,content_sha256)
           VALUES($1,$2,2,$3,'promo_single_preview','concurrency-model',0,0,now(),now() + interval '1 hour','concurrency-pv','concurrency-cap','concurrency-ctv','{}'::jsonb,repeat('a',64))`,
          [quoteVersionId, quoteId, userId]);
        const settled = await Promise.allSettled([insertRaw(client, `${quoteId}-a2-x`), insertRaw(second, `${quoteId}-a2-y`)]);
        assert.equal(settled.filter(r => r.status === "fulfilled").length, 1, "exactly one of the two raw inserts succeeds");
        const rejection = settled.find(r => r.status === "rejected") as PromiseRejectedResult;
        const code = (rejection.reason as { code?: string }).code;
        assert.ok(code === "23505" || code === "23000", `unexpected SQLSTATE ${code}`);
        const rows = (await client.query("SELECT version_no FROM vynvori_ledger.ledger_quotes WHERE quote_id = $1 ORDER BY version_no", [quoteId])).rows.map(r => r.version_no as number);
        assert.deepEqual(rows, [1, 2], "no duplicate, no gap");
      } finally { await second.end().catch(() => undefined); }
    });
  } finally { await pool?.end().catch(() => undefined); await client.end().catch(() => undefined); await dropLedger("concurrency"); }
});
