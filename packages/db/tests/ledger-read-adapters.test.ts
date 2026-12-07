import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Client, Pool } from "pg";
import type { ProviderOutcomeEvidencePort } from "@vynvori/contracts/ledger-internal";
import { LedgerError, type LedgerDb } from "../src/ledger-core";
import { recordVendorCostEvidence, readVendorCostByOperation } from "../src/ledger-evidence";
import { resolveReservationHold } from "../src/ledger-hold-resolution";
import { findOrphanedReservations, orphanFinderPort, ownerReservationAmounts } from "../src/ledger-invariants";
import { authorizeQuote, recordWorkflowRef, type ReservationRecord } from "../src/ledger-reservations";
import { holdReservation } from "../src/ledger-settlement";
import { connectLedgerReadPorts } from "../src/ledger-read-ports";
import { databaseFor, dropLedger, freshLedger, grantSyntheticCredits, ledgerPool, ledgerPoolAs, ledgerTarget, registerSyntheticGrantSource, syntheticProfileWithWallet } from "./ledger-fixture";
import { SYNTHETIC_BUNDLE_HOLD, SYNTHETIC_CHARGES, SYNTHETIC_HOLDS, consent, currentPricePolicy, eligibilityPort, issueTestQuote } from "./ledger-reservation-fixture";

/**
 * M8a SA10 (ADR-0027 SA10 addendum): the ledger-side read adapters behind the support reconciliation ports: the orphan finder, the owner's own
 * reservation amounts, and the vendor-cost read by operation. Library only, read only. Non-concurrency pool cap 5 (D15); declared peak connections =
 * 5 (pool) + 1 (persistent fixture client) + 4 (restricted-role pools, one connection each) = 10. Every unit and amount is SYNTHETIC. Database tests
 * count only when CI's db-integration job runs them; a local run is feedback.
 */
const failure = (code: string) => (error: unknown) => error instanceof LedgerError && error.code === code;
let keyCounter = 0;
const key = (label: string) => `${label}-${String(++keyCounter).padStart(6, "0")}-${randomUUID().slice(0, 8)}`;
const qid = (label: string) => `${label}-${randomUUID()}`;
const never = { acquire: async () => { throw new Error("no SQL may run"); }, query: async () => { throw new Error("no SQL may run"); } } as unknown as LedgerDb & { query: never };
const port = (operationId: string, outcome: "reconciled_delivered" | "reconciled_uncharged_failure"): ProviderOutcomeEvidencePort => ({
  evidenceFor: async (op: string) => op !== operationId ? null : outcome === "reconciled_delivered"
    ? { transition: "settle", operationId: op, evidenceKind: "persisted_delivered", evidenceRef: "plane-b/delivered-1", hasVerifiedManifestHash: true, ownerAndRightsVerified: true }
    : { transition: "release", operationId: op, evidenceKind: "verified_zero_charge_failure", evidenceRef: "plane-b/uncharged-1" },
} as ProviderOutcomeEvidencePort);

test("the read adapters reject malformed input before any SQL", async () => {
  await assert.rejects(ownerReservationAmounts(never, "x", "op-1"), failure("INVALID_INPUT"));
  await assert.rejects(ownerReservationAmounts(never, randomUUID().toUpperCase(), "op-1"), failure("INVALID_INPUT"));
  await assert.rejects(ownerReservationAmounts(never, randomUUID(), ""), failure("INVALID_INPUT"));
  await assert.rejects(ownerReservationAmounts(never, randomUUID(), "has space"), failure("INVALID_INPUT"));
  await assert.rejects(ownerReservationAmounts(never, randomUUID(), "o".repeat(129)), failure("INVALID_INPUT"));
  await assert.rejects(ownerReservationAmounts(never, undefined as never, "op-1"), failure("INVALID_INPUT"));
  for (const bad of ["", "has space", "o".repeat(129), "semi;colon", "quote'", undefined, null, 7]) {
    await assert.rejects(readVendorCostByOperation(never as never, bad as never), failure("INVALID_INPUT"), String(bad));
  }
  // the orphan cut-off is REQUIRED: no default, nothing sent without a valid instant
  const finder = orphanFinderPort(never);
  for (const bad of [undefined, null, "2026-01-01", 0, new Date(Number.NaN)]) await assert.rejects(finder.findOrphans(bad as never), failure("INVALID_INPUT"), String(bad));
  assert.deepEqual(Object.keys(finder), ["findOrphans"], "the port exposes exactly one method");
  assert.ok(Object.isFrozen(finder));
});

test("a read failure never surfaces the driver error", async () => {
  const broken = { query: async () => { throw Object.assign(new Error("password authentication failed for user x at 10.0.0.1"), { code: "28P01" }); } };
  await assert.rejects(readVendorCostByOperation(broken as never, "op-1"), (error: unknown) => error instanceof LedgerError && error.code === "DATABASE_ERROR" && !/password|10\.0\.0\.1/.test(error.message));
  const dropped = { query: async () => { throw new Error("connection terminated"); } };
  await assert.rejects(readVendorCostByOperation(dropped as never, "op-1"), failure("TRANSIENT"));
  const garbled = { query: async () => ({ rows: [{ evidence_id: randomUUID(), operation_id: "op-1", reservation_id: null, evidence_kind: "usage", evidence_ref: "r", amount: "12", recorded_by: "worker", recorded_at: "not a date" }] }) };
  await assert.rejects(readVendorCostByOperation(garbled as never, "op-1"), failure("DATABASE_ERROR"), "a row that is not a timestamp is corruption, not a value");
});

test("ledger read adapters in disposable PostgreSQL", { skip: ledgerTarget.skip }, async t => {
  assert.ok(ledgerTarget.url, "CI_REQUIRE_PG_TESTS=1 requires M7_TEST_POSTGRES_URL or M2_CREATIVE_DATABASE_URL");
  const client: Client = await freshLedger("readadapters");
  const { pool, max } = await ledgerPool("readadapters", "standard");
  assert.ok(max <= 5, "D15: non-concurrency files cap their pool at 5");
  const pools: { close(): Promise<void> }[] = [];
  try {
    const source = await registerSyntheticGrantSource(client);
    let funds = 0;
    const fund = (userId: string, units: number) => grantSyntheticCredits(pool, { userId, grantSourceId: source, sourceRef: `funds-${++funds}`, units });
    const counts = async () => (await client.query(`SELECT (SELECT count(*) FROM vynvori_ledger.ledger_commands)::int AS commands, (SELECT count(*) FROM vynvori_ledger.ledger_entries)::int AS entries,
      (SELECT count(*) FROM vynvori_ledger.credit_reservations)::int AS reservations, (SELECT count(*) FROM vynvori_ledger.vendor_cost_evidence)::int AS cost`)).rows[0] as Record<string, number>;
    /** A funded user with one bundle (holds 4/3/3, charges 3/3/2), every reservation dispatched, the first two held for review, the third still reserved. */
    const heldBundle = async () => {
      const user = await syntheticProfileWithWallet(client);
      await fund(user, SYNTHETIC_BUNDLE_HOLD);
      const bundle = await authorizeQuote(pool, { userId: user, quoteVersionId: await issueTestQuote(pool, user, "bundle", qid("bundle")), idempotencyKey: key("authorize"), consent: consent(), now: new Date(), pricePolicy: currentPricePolicy, eligibility: eligibilityPort() });
      for (const r of bundle.reservations) await recordWorkflowRef(pool, { userId: user, component: "workflow", reservationId: r.reservationId, workflowRef: "wf/" + randomUUID(), idempotencyKey: key("dispatch") });
      const [r0, r1, r2] = bundle.reservations as [ReservationRecord, ReservationRecord, ReservationRecord];
      for (const r of [r0, r1]) await holdReservation(pool, { userId: user, component: "workflow", reservationId: r.reservationId, evidence: { transition: "hold", operationId: r.operationId, evidenceKind: "outcome_unknown", evidenceRef: "plane-b/unknown-1", reason: "outcome_unknown" }, idempotencyKey: key("hold") });
      return { user, r0, r1, r2 };
    };
    const resolve = (user: string, r: ReservationRecord, outcome: "reconciled_delivered" | "reconciled_uncharged_failure") =>
      resolveReservationHold(pool, { userId: user, component: "support", reservationId: r.reservationId, decisionId: randomUUID(), attestedStaffRef: "staff:synthetic-1", outcome, idempotencyKey: key("resolve") }, { providerEvidence: port(r.operationId, outcome) });
    const H = SYNTHETIC_HOLDS, C = SYNTHETIC_CHARGES;

    await t.test("ownerReservationAmounts classifies held, settled and released for the owner's one operation, and nothing else", async () => {
      const h = await heldBundle();
      assert.deepEqual(await ownerReservationAmounts(pool, h.user, h.r0.operationId), { heldUnits: H[0], settledUnits: 0, releasedUnits: 0 }, "a held reservation");
      assert.deepEqual(await ownerReservationAmounts(pool, h.user, h.r2.operationId), { heldUnits: 0, settledUnits: 0, releasedUnits: 0 }, "a dispatched reservation that is only reserved claims no outcome");
      await resolve(h.user, h.r0, "reconciled_delivered");
      assert.deepEqual(await ownerReservationAmounts(pool, h.user, h.r0.operationId), { heldUnits: 0, settledUnits: C[0], releasedUnits: H[0] - C[0] }, "settled: the frozen charge is consumed, the rest returns");
      await resolve(h.user, h.r1, "reconciled_uncharged_failure");
      assert.deepEqual(await ownerReservationAmounts(pool, h.user, h.r1.operationId), { heldUnits: 0, settledUnits: 0, releasedUnits: H[1] }, "released: the whole hold returns");
      assert.deepEqual(await ownerReservationAmounts(pool, h.user, h.r0.operationId), { heldUnits: 0, settledUnits: C[0], releasedUnits: H[0] - C[0] }, "a sibling's resolution does not move this operation");
      assert.deepEqual(await ownerReservationAmounts(pool, h.user, "op-that-does-not-exist"), { heldUnits: 0, settledUnits: 0, releasedUnits: 0 }, "absent is zeros, never an error that tells an operation exists");
    });

    await t.test("ownerReservationAmounts is scoped by the owner: another customer's operation reads as zeros, the same ids never cross", async () => {
      const mine = await heldBundle(), theirs = await heldBundle();
      assert.deepEqual(await ownerReservationAmounts(pool, theirs.user, mine.r0.operationId), { heldUnits: 0, settledUnits: 0, releasedUnits: 0 }, "someone else's operation id under my owner id");
      assert.deepEqual(await ownerReservationAmounts(pool, mine.user, theirs.r0.operationId), { heldUnits: 0, settledUnits: 0, releasedUnits: 0 });
      assert.deepEqual(await ownerReservationAmounts(pool, randomUUID(), mine.r0.operationId), { heldUnits: 0, settledUnits: 0, releasedUnits: 0 }, "an unknown owner");
      assert.deepEqual(await ownerReservationAmounts(pool, mine.user, mine.r0.operationId), { heldUnits: H[0], settledUnits: 0, releasedUnits: 0 });
    });

    await t.test("amounts add up to the wallet: held equals the held bucket, consumed equals settled", async () => {
      const h = await heldBundle();
      await resolve(h.user, h.r0, "reconciled_delivered");
      const sum = { heldUnits: 0, settledUnits: 0 };
      for (const r of [h.r0, h.r1, h.r2]) { const a = await ownerReservationAmounts(pool, h.user, r.operationId); sum.heldUnits += a.heldUnits; sum.settledUnits += a.settledUnits; }
      const wallet = (await client.query("SELECT held_for_review_units::int AS held, consumed_units::int AS consumed FROM vynvori_ledger.wallets WHERE user_id = $1", [h.user])).rows[0];
      assert.deepEqual(sum, { heldUnits: wallet.held, settledUnits: wallet.consumed });
    });

    await t.test("orphanFinderPort is findOrphanedReservations behind the one-method port: same rows, same cut-off rule, same page flag", async () => {
      const h = await heldBundle();
      const finder = orphanFinderPort(pool);
      const future = new Date(Date.now() + 3_600_000), past = new Date(Date.now() - 3_600_000);
      const viaPort = await finder.findOrphans(future), direct = await findOrphanedReservations(pool, { olderThan: future });
      assert.deepEqual(viaPort, { orphans: direct.orphans, truncated: direct.truncated });
      const mine = viaPort.orphans.filter(o => o.userId === h.user);
      assert.deepEqual(mine.map(o => [o.operationId, o.orphanClass]).sort(), [[h.r0.operationId, "hold_present"], [h.r1.operationId, "hold_present"], [h.r2.operationId, "reserved_dispatch_stale"]].sort());
      assert.deepEqual((await finder.findOrphans(past)).orphans.filter(o => o.userId === h.user), [], "nothing is older than a cut-off in the past");
      // what the support library reads off each record, structurally
      for (const o of mine) for (const field of [o.reservationId, o.userId, o.operationId, o.orphanClass]) assert.equal(typeof field, "string");
    });

    await t.test("readVendorCostByOperation returns one operation's lines oldest first with only the four projected fields, and never another operation's", async () => {
      const op = qid("op-cost"), other = qid("op-cost-other");
      await recordVendorCostEvidence(pool, { component: "worker", operationId: op, evidenceKind: "usage", evidenceRef: "usage-1", amountUsdMicros: 1_250_000 });
      await recordVendorCostEvidence(pool, { component: "worker", operationId: op, evidenceKind: "invoice", evidenceRef: "invoice-1", amountUsdMicros: null });
      await recordVendorCostEvidence(pool, { component: "worker", operationId: op, evidenceKind: "unknown", evidenceRef: "unknown-1", amountUsdMicros: null, reservationId: randomUUID() });
      await recordVendorCostEvidence(pool, { component: "worker", operationId: other, evidenceKind: "usage", evidenceRef: "usage-other", amountUsdMicros: 7 });
      const lines = await readVendorCostByOperation(pool, op);
      assert.deepEqual(lines.map(l => [l.evidenceKind, l.evidenceRef, l.amountUsdMicros]), [["usage", "usage-1", 1_250_000], ["invoice", "invoice-1", null], ["unknown", "unknown-1", null]]);
      for (const line of lines) {
        assert.deepEqual(Object.keys(line).sort(), ["amountUsdMicros", "evidenceKind", "evidenceRef", "recordedAt"], "no provenance, no reservation hint, no id");
        assert.equal(new Date(line.recordedAt).toISOString(), line.recordedAt);
      }
      assert.ok(Object.isFrozen(lines) && lines.every(l => Object.isFrozen(l)));
      assert.deepEqual(await readVendorCostByOperation(pool, qid("op-none")), []);
      assert.deepEqual((await readVendorCostByOperation(pool, other)).map(l => l.evidenceRef), ["usage-other"]);
    });

    await t.test("an operation with more than 200 lines is refused as a whole, never silently cut", async () => {
      const op = qid("op-cap");
      for (let i = 0; i < 200; i += 1) await client.query("INSERT INTO vynvori_ledger.vendor_cost_evidence(evidence_id, operation_id, evidence_kind, evidence_ref, amount_usd_micros, recorded_by) VALUES($1,$2,'usage',$3,1,'worker')", [randomUUID(), op, "line-" + i]);
      assert.equal((await readVendorCostByOperation(pool, op)).length, 200, "exactly the cap is returned");
      await recordVendorCostEvidence(pool, { component: "worker", operationId: op, evidenceKind: "usage", evidenceRef: "line-200", amountUsdMicros: 1 });
      await assert.rejects(readVendorCostByOperation(pool, op), failure("DATABASE_ERROR"));
    });

    await t.test("the reads are read-only: no command, entry, reservation or evidence row is written by any of them", async () => {
      const h = await heldBundle();
      const before = await counts();
      await ownerReservationAmounts(pool, h.user, h.r0.operationId);
      await orphanFinderPort(pool).findOrphans(new Date(Date.now() + 3_600_000));
      await readVendorCostByOperation(pool, h.r0.operationId);
      assert.deepEqual(await counts(), before);
    });

    await t.test("privileges: the vendor-cost read works only for a role that holds SELECT on the evidence table; the checker role reads the ledger and not the cost; the runtime-style role reads neither", async () => {
      const suffix = randomUUID().replace(/-/g, "").slice(0, 10);
      const names = { reader: `sa10_cost_${suffix}`, checker: `sa10_check_${suffix}`, runtime: `sa10_run_${suffix}` };
      for (const name of Object.values(names)) await client.query(`CREATE ROLE ${name} NOLOGIN NOSUPERUSER NOCREATEROLE NOCREATEDB NOBYPASSRLS`);
      for (const name of Object.values(names)) await client.query(`GRANT USAGE ON SCHEMA vynvori_ledger TO ${name}`);
      await client.query(`GRANT SELECT ON vynvori_ledger.vendor_cost_evidence TO ${names.reader}`);
      await client.query(`GRANT SELECT ON vynvori_ledger.credit_reservations, vynvori_ledger.ledger_entries TO ${names.checker}`);
      const reader = await ledgerPoolAs("readadapters", names.reader, { max: 1 }), checker = await ledgerPoolAs("readadapters", names.checker, { max: 1 }), runtime = await ledgerPoolAs("readadapters", names.runtime, { max: 1 });
      pools.push({ close: () => reader.end() }, { close: () => checker.end() }, { close: () => runtime.end() });
      const h = await heldBundle();
      const op = qid("op-priv");
      await recordVendorCostEvidence(pool, { component: "worker", operationId: op, evidenceKind: "usage", evidenceRef: "usage-priv", amountUsdMicros: 5 });
      assert.deepEqual((await readVendorCostByOperation(reader, op)).map(l => l.evidenceRef), ["usage-priv"]);
      const denied = (error: unknown) => error instanceof LedgerError && error.code === "DATABASE_ERROR" && error.sqlstate === "42501";
      await assert.rejects(readVendorCostByOperation(checker, op), denied, "the checker role has no cost privilege");
      await assert.rejects(readVendorCostByOperation(runtime, op), denied, "the runtime-style role has none either");
      assert.deepEqual(await ownerReservationAmounts(checker, h.user, h.r0.operationId), { heldUnits: H[0], settledUnits: 0, releasedUnits: 0 });
      // the narrow reservations-only reader the customer hold view should use: column-level SELECT on exactly the five columns the query touches
      const narrow = `sa10_narrow_${suffix}`;
      await client.query(`CREATE ROLE ${narrow} NOLOGIN NOSUPERUSER NOCREATEROLE NOCREATEDB NOBYPASSRLS`);
      await client.query(`GRANT USAGE ON SCHEMA vynvori_ledger TO ${narrow}`);
      await client.query(`GRANT SELECT (user_id, operation_id, state, hold_units, charge_units) ON vynvori_ledger.credit_reservations TO ${narrow}`);
      const narrowPool = await ledgerPoolAs("readadapters", narrow, { max: 1 });
      pools.push({ close: () => narrowPool.end() });
      assert.deepEqual(await ownerReservationAmounts(narrowPool, h.user, h.r0.operationId), { heldUnits: H[0], settledUnits: 0, releasedUnits: 0 }, "five columns are enough");
      await assert.rejects(readVendorCostByOperation(narrowPool, op), denied);
      assert.ok((await orphanFinderPort(checker).findOrphans(new Date(Date.now() + 3_600_000))).orphans.some(o => o.userId === h.user));
      await assert.rejects(ownerReservationAmounts(reader, h.user, h.r0.operationId), (error: unknown) => error instanceof LedgerError && error.code === "DATABASE_ERROR", "the cost role reads no reservation");
      await assert.rejects(ownerReservationAmounts(runtime, h.user, h.r0.operationId), (error: unknown) => error instanceof LedgerError && error.code === "DATABASE_ERROR");
    });

    await t.test("SA10d: connectLedgerReadPorts over three real LOGIN roles (one per read, read-only sessions): each port works, none can do another's read, the same role twice is refused, and the session cannot write", async () => {
      const suffix = randomUUID().replace(/-/g, "").slice(0, 10), password = `pw_${randomUUID().replace(/-/g, "")}`;
      const names = { finder: `sa10d_find_${suffix}`, cost: `sa10d_cost_${suffix}`, amounts: `sa10d_amt_${suffix}` };
      for (const name of Object.values(names)) await client.query(`CREATE ROLE ${name} LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEROLE NOCREATEDB NOBYPASSRLS`);
      for (const name of Object.values(names)) await client.query(`GRANT USAGE ON SCHEMA vynvori_ledger TO ${name}`);
      await client.query(`GRANT SELECT ON vynvori_ledger.credit_reservations, vynvori_ledger.ledger_entries TO ${names.finder}`);
      await client.query(`GRANT SELECT ON vynvori_ledger.vendor_cost_evidence TO ${names.cost}`);
      await client.query(`GRANT SELECT (user_id, operation_id, state, hold_units, charge_units) ON vynvori_ledger.credit_reservations TO ${names.amounts}`);
      const urlFor = (role: string) => { const u = new URL(ledgerTarget.url!); u.pathname = "/" + databaseFor("readadapters"); u.username = role; u.password = password; return u.toString(); };
      const h = await heldBundle();
      const op = qid("op-ports");
      await recordVendorCostEvidence(pool, { component: "worker", operationId: op, evidenceKind: "usage", evidenceRef: "usage-ports", amountUsdMicros: 9 });
      const before = await counts();
      const ports = connectLedgerReadPorts({ finder: urlFor(names.finder), cost: urlFor(names.cost), amounts: urlFor(names.amounts) });
      try {
        assert.deepEqual(await ports.amounts!.amountsFor(h.user, h.r0.operationId), { heldUnits: H[0], settledUnits: 0, releasedUnits: 0 });
        assert.deepEqual((await ports.cost!.costFor(op)).map(l => l.evidenceRef), ["usage-ports"]);
        assert.ok((await ports.finder!.findOrphans(new Date(Date.now() + 3_600_000))).orphans.some(o => o.userId === h.user));
        // the cost role cannot read reservations and the amounts role cannot read cost: each port is only what its own role allows
        const costOnly = connectLedgerReadPorts({ cost: urlFor(names.amounts) });
        const amountsOnly = connectLedgerReadPorts({ amounts: urlFor(names.cost) });
        try {
          await assert.rejects(costOnly.cost!.costFor(op), (error: unknown) => error instanceof LedgerError && error.sqlstate === "42501");
          await assert.rejects(amountsOnly.amounts!.amountsFor(h.user, h.r0.operationId), (error: unknown) => error instanceof LedgerError && error.code === "DATABASE_ERROR");
        } finally { await costOnly.close(); await amountsOnly.close(); }
        assert.throws(() => connectLedgerReadPorts({ finder: urlFor(names.finder), cost: urlFor(names.finder) }), /different database roles/);
        assert.deepEqual(await counts(), before, "the composed reads wrote nothing");
      } finally { await ports.close(); }
      // the session setting makes a write fail even for a role that was (wrongly) granted INSERT
      await client.query(`GRANT INSERT ON vynvori_ledger.vendor_cost_evidence TO ${names.cost}`);
      const writer = new Pool({ connectionString: urlFor(names.cost), max: 1, options: "-c default_transaction_read_only=on" });
      try { await assert.rejects(writer.query("INSERT INTO vynvori_ledger.vendor_cost_evidence DEFAULT VALUES"), (error: unknown) => (error as { code?: string }).code === "25006"); } finally { await writer.end(); }
    });
  } finally {
    for (const p of pools) await p.close().catch(() => undefined);
    await pool.end().catch(() => undefined);
    await client.end().catch(() => undefined);
    await dropLedger("readadapters").catch(() => undefined);
  }
});
