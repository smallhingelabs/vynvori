import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import type { ProviderOutcomeEvidencePort } from "@vynvori/contracts/ledger-internal";
import { LedgerBusinessRejection, LedgerError, type LedgerDb } from "../src/ledger-core";
import { getHoldResolution, recordPromoReconciliationDecision, resolveReservationHold, type HoldResolutionOutcome } from "../src/ledger-hold-resolution";
import { checkWalletInvariants } from "../src/ledger-invariants";
import { claimPromo, getPromoClaim, markPromoOutcome } from "../src/ledger-promo";
import { beginBundleClosure, closeBundleWithForfeiture, getBundleState, openRefinements, recordBundleDelivery, recordDeliveryEvent, reopenBundleAfterUnchargedFinal } from "../src/ledger-entitlements";
import { authorizeQuote, getReservation, recordWorkflowRef, type ReservationRecord } from "../src/ledger-reservations";
import { holdReservation, settleReservation } from "../src/ledger-settlement";
import { disableLedgerTriggers, dropLedger, freshLedger, restoreLedgerTriggers, grantSyntheticCredits, ledgerPool, ledgerPoolAs, ledgerTarget, registerSyntheticGrantSource, syntheticProfileWithWallet } from "./ledger-fixture";
import { SYNTHETIC_BUNDLE_HOLD, SYNTHETIC_CHARGES, SYNTHETIC_FINAL_HOLD, SYNTHETIC_HOLDS, consent, currentPricePolicy, eligibilityPort, issueTestQuote } from "./ledger-reservation-fixture";

/**
 * M8a SA6 (ADR-0021 SA6 addendum, ADR-0027 D5/D6): attested hold resolution. Migration 0012 and src/ledger-hold-resolution.ts.
 * Non-concurrency pool cap 5 (D15); declared peak connections = 5 (pool) + 1 (persistent fixture client) + 1 (restricted-role pool) = 7.
 * Every unit value is SYNTHETIC. Database tests count only when CI's db-integration job runs them; a local run is feedback.
 */
const sqlstate = (c: string, pattern?: RegExp) => (e: unknown) => ((e as { code?: string }).code === c) && (!pattern || pattern.test((e as Error).message));
/** Both the thrown library errors and the persisted business rejections carry the contract code. */
const failure = (c: string) => (e: unknown) => (e instanceof LedgerError || e instanceof LedgerBusinessRejection) && e.code === c;
let keyCounter = 0;
const key = (label: string) => `${label}-${String(++keyCounter).padStart(6, "0")}-${randomUUID().slice(0, 8)}`;
const qid = (label: string) => `${label}-${randomUUID()}`;
const STAFF = "staff:synthetic-1";
/** A fake Plane B port: evidence only for the one operation, of the shape the outcome needs. */
const port = (operationId: string, outcome: HoldResolutionOutcome, over: Record<string, unknown> = {}): ProviderOutcomeEvidencePort => ({
  evidenceFor: async (op: string) => op !== operationId ? null : outcome === "reconciled_delivered"
    ? { transition: "settle", operationId: op, evidenceKind: "persisted_delivered", evidenceRef: "plane-b/delivered-1", hasVerifiedManifestHash: true, ownerAndRightsVerified: true, ...over }
    : { transition: "release", operationId: op, evidenceKind: "verified_zero_charge_failure", evidenceRef: "plane-b/uncharged-1", ...over },
} as ProviderOutcomeEvidencePort);
const never = { acquire: async () => { throw new Error("no SQL may run"); }, query: async () => { throw new Error("no SQL may run"); } } as unknown as LedgerDb & { query: never };

test("resolveReservationHold and recordPromoReconciliationDecision reject malformed input before any SQL", async () => {
  const deps = { providerEvidence: undefined };
  const base = { userId: randomUUID(), component: "support", decisionId: randomUUID(), attestedStaffRef: STAFF, outcome: "reconciled_delivered" as const, idempotencyKey: "valid-key-0123456789" };
  const bad: Record<string, unknown>[] = [
    { userId: "x" }, { userId: randomUUID().toUpperCase() }, { decisionId: "x" }, { decisionId: null }, { component: "Bad Component" }, { component: "" },
    { attestedStaffRef: "" }, { attestedStaffRef: "has space" }, { attestedStaffRef: "s".repeat(129) }, { attestedStaffRef: undefined },
    { outcome: "consumed" }, { outcome: "settled" }, { outcome: "reconciled_unknown" }, { outcome: undefined }, { idempotencyKey: "short" }, { idempotencyKey: "k".repeat(129) },
  ];
  for (const over of bad) {
    await assert.rejects(resolveReservationHold(never, { ...base, reservationId: randomUUID(), ...over } as never, deps), failure("INVALID_INPUT"), "reservation " + JSON.stringify(over));
    await assert.rejects(recordPromoReconciliationDecision(never, { ...base, claimId: randomUUID(), ...over } as never, deps), failure("INVALID_INPUT"), "promo " + JSON.stringify(over));
  }
  await assert.rejects(resolveReservationHold(never, { ...base, reservationId: "x" }, deps), failure("INVALID_INPUT"));
  await assert.rejects(recordPromoReconciliationDecision(never, { ...base, claimId: "x" }, deps), failure("INVALID_INPUT"));
  // a caller cannot supply an amount, a state or a time: the input has exactly these fields
  assert.deepEqual(Object.keys(base).sort(), ["attestedStaffRef", "component", "decisionId", "idempotencyKey", "outcome", "userId"]);
});

test("attested hold resolution (0012) in disposable PostgreSQL", { skip: ledgerTarget.skip }, async t => {
  assert.ok(ledgerTarget.url, "CI_REQUIRE_PG_TESTS=1 requires M7_TEST_POSTGRES_URL or M2_CREATIVE_DATABASE_URL");
  const client: Client = await freshLedger("holdresolution");
  const { pool, max } = await ledgerPool("holdresolution", "standard");
  assert.ok(max <= 5, "D15: non-concurrency files cap their pool at 5");
  const restricted: { pool?: Awaited<ReturnType<typeof ledgerPoolAs>>; role?: string } = {};
  try {
    const source = await registerSyntheticGrantSource(client);
    let funds = 0;
    const fund = (userId: string, units: number) => grantSyntheticCredits(pool, { userId, grantSourceId: source, sourceRef: `funds-${++funds}`, units });
    const buckets = async (userId: string) => {
      const row = (await client.query("SELECT available_units::int a, reserved_units::int r, held_for_review_units::int h, consumed_units::int c FROM vynvori_ledger.wallets WHERE user_id = $1", [userId])).rows[0];
      return { a: row.a as number, r: row.r as number, h: row.h as number, c: row.c as number };
    };
    const entries = async (reservationId: string) => (await client.query("SELECT entry_kind, delta_available::int da, delta_reserved::int dr, delta_held::int dh, delta_consumed::int dc, delta_external::int de, evidence_kind, evidence_ref FROM vynvori_ledger.ledger_entries WHERE reservation_id = $1 ORDER BY entry_kind", [reservationId])).rows;
    const kinds = async (reservationId: string) => (await entries(reservationId)).map(e => e.entry_kind as string).sort();
    const stateOf = async (reservationId: string) => (await client.query("SELECT state FROM vynvori_ledger.credit_reservations WHERE reservation_id = $1", [reservationId])).rows[0].state as string;
    const resolutionRows = async (userId: string) => (await client.query("SELECT count(*)::int n FROM vynvori_ledger.ledger_hold_resolutions WHERE user_id = $1", [userId])).rows[0].n as number;
    const commandCount = async (userId: string, kind: string) => (await client.query("SELECT count(*)::int n FROM vynvori_ledger.ledger_commands WHERE user_id = $1 AND command_kind = $2", [userId, kind])).rows[0].n as number;
    /** Everything a refused attempt must leave exactly as it was. */
    const snapshot = async (userId: string, reservationId: string) => ({ buckets: await buckets(userId), state: await stateOf(reservationId), kinds: await kinds(reservationId), resolutions: await resolutionRows(userId) });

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
    type Held = Awaited<ReturnType<typeof heldBundle>>;
    const resolve = (h: Held, r: ReservationRecord, outcome: HoldResolutionOutcome, over: Record<string, unknown> = {}, deps?: { providerEvidence: ProviderOutcomeEvidencePort | undefined }) =>
      resolveReservationHold(pool, { userId: h.user, component: "support", reservationId: r.reservationId, decisionId: randomUUID(), attestedStaffRef: STAFF, outcome, idempotencyKey: key("resolve"), ...over }, deps ?? { providerEvidence: port(r.operationId, outcome) });

    await t.test("reconciled_delivered: consumes exactly the frozen charge, returns the rest of the hold, in ONE hold_settle entry written by the command; the record carries the decision, the staff reference and the evidence", async () => {
      const h = await heldBundle();
      const H0 = SYNTHETIC_HOLDS[0], C0 = SYNTHETIC_CHARGES[0], H1 = SYNTHETIC_HOLDS[1];
      assert.deepEqual(await buckets(h.user), { a: 0, r: SYNTHETIC_BUNDLE_HOLD - H0 - H1, h: H0 + H1, c: 0 });
      const decisionId = randomUUID();
      const done = await resolve(h, h.r0, "reconciled_delivered", { decisionId });
      assert.equal(done.reservation.state, "settled");
      assert.deepEqual([done.resolution.outcome, done.resolution.decisionId, done.resolution.attestedStaffRef, done.resolution.operationId, done.resolution.evidenceKind, done.resolution.evidenceRef, done.resolution.subjectKind, done.resolution.reservationId, done.resolution.claimId],
        ["reconciled_delivered", decisionId, STAFF, h.r0.operationId, "persisted_delivered", "plane-b/delivered-1", "reservation", h.r0.reservationId, null]);
      assert.deepEqual(await kinds(h.r0.reservationId), ["hold", "hold_settle", "reserve"]);
      const entry = (await entries(h.r0.reservationId)).find(e => e.entry_kind === "hold_settle")!;
      assert.deepEqual({ da: entry.da, dr: entry.dr, dh: entry.dh, dc: entry.dc, de: entry.de, k: entry.evidence_kind, ref: entry.evidence_ref }, { da: H0 - C0, dr: 0, dh: -H0, dc: C0, de: 0, k: "persisted_delivered", ref: "plane-b/delivered-1" });
      assert.deepEqual(await buckets(h.user), { a: H0 - C0, r: SYNTHETIC_BUNDLE_HOLD - H0 - H1, h: H1, c: C0 }, "the sibling hold and the reserved sibling are untouched");
      assert.equal(await stateOf(h.r1.reservationId), "reconciliation_hold");
      assert.equal(await stateOf(h.r2.reservationId), "reserved");
      assert.deepEqual(await getHoldResolution(pool, h.user, { reservationId: h.r0.reservationId }), done.resolution);
      assert.equal((await getReservation(pool, h.user, h.r0.reservationId)).state, "settled");
      assert.equal(await commandCount(h.user, "reservation_hold_resolve"), 1);
    });

    await t.test("reconciled_uncharged_failure: only verified zero-charge evidence releases, and the WHOLE hold returns to available in ONE hold_release entry", async () => {
      const h = await heldBundle();
      const H1 = SYNTHETIC_HOLDS[1];
      const done = await resolve(h, h.r1, "reconciled_uncharged_failure");
      assert.equal(done.reservation.state, "released");
      assert.deepEqual([done.resolution.outcome, done.resolution.evidenceKind, done.resolution.evidenceRef], ["reconciled_uncharged_failure", "verified_zero_charge_failure", "plane-b/uncharged-1"]);
      assert.deepEqual(await kinds(h.r1.reservationId), ["hold", "hold_release", "reserve"]);
      const entry = (await entries(h.r1.reservationId)).find(e => e.entry_kind === "hold_release")!;
      assert.deepEqual({ da: entry.da, dr: entry.dr, dh: entry.dh, dc: entry.dc, de: entry.de }, { da: H1, dr: 0, dh: -H1, dc: 0, de: 0 });
      assert.deepEqual(await buckets(h.user), { a: H1, r: SYNTHETIC_BUNDLE_HOLD - SYNTHETIC_HOLDS[0] - H1, h: SYNTHETIC_HOLDS[0], c: 0 });
    });

    await t.test("a retry under the original key replays (even with no provider port and after the hold is resolved); the same key with different input is IDEMPOTENCY_CONFLICT; nothing is applied twice", async () => {
      const h = await heldBundle();
      const input = { userId: h.user, component: "support", reservationId: h.r0.reservationId, decisionId: randomUUID(), attestedStaffRef: STAFF, outcome: "reconciled_delivered" as const, idempotencyKey: key("replay") };
      const first = await resolveReservationHold(pool, input, { providerEvidence: port(h.r0.operationId, "reconciled_delivered") });
      const after = await snapshot(h.user, h.r0.reservationId);
      const again = await resolveReservationHold(pool, input, { providerEvidence: undefined });
      assert.deepEqual(again, first, "the replay answers from the record: no port needed");
      assert.deepEqual(await snapshot(h.user, h.r0.reservationId), after);
      assert.equal(await commandCount(h.user, "reservation_hold_resolve"), 1);
      await assert.rejects(resolveReservationHold(pool, { ...input, decisionId: randomUUID() }, { providerEvidence: undefined }), failure("IDEMPOTENCY_CONFLICT"), "same key, another decision");
      await assert.rejects(resolveReservationHold(pool, { ...input, attestedStaffRef: "staff:other" }, { providerEvidence: undefined }), failure("IDEMPOTENCY_CONFLICT"), "same key, another staff reference");
      assert.deepEqual(await snapshot(h.user, h.r0.reservationId), after);
    });

    await t.test("absent means deny: no port, no evidence, a port that throws, evidence for another operation, of the wrong kind for the outcome, or that fails the settle guards: nothing moves and nothing is persisted as a resolution", async () => {
      const h = await heldBundle();
      const r = h.r0, before = await snapshot(h.user, r.reservationId), commands = await commandCount(h.user, "reservation_hold_resolve");
      const attempts: [string, HoldResolutionOutcome, { providerEvidence: ProviderOutcomeEvidencePort | undefined }, string][] = [
        ["no port", "reconciled_delivered", { providerEvidence: undefined }, "EVIDENCE_INVALID"],
        ["a port with nothing for the operation", "reconciled_delivered", { providerEvidence: { evidenceFor: async () => null } as ProviderOutcomeEvidencePort }, "EVIDENCE_INVALID"],
        ["a port that throws (nothing was decided)", "reconciled_delivered", { providerEvidence: { evidenceFor: async () => { throw new Error("plane b down"); } } as ProviderOutcomeEvidencePort }, "TRANSIENT"],
        ["evidence naming another operation than the one asked about", "reconciled_delivered", { providerEvidence: { evidenceFor: async () => ({ transition: "settle", operationId: "op-someone-else", evidenceKind: "persisted_delivered", evidenceRef: "x", hasVerifiedManifestHash: true, ownerAndRightsVerified: true }) } as unknown as ProviderOutcomeEvidencePort }, "EVIDENCE_INVALID"],
        ["zero-charge evidence offered for a delivery", "reconciled_delivered", { providerEvidence: { evidenceFor: async (op: string) => ({ transition: "release", operationId: op, evidenceKind: "verified_zero_charge_failure", evidenceRef: "x" }) } as unknown as ProviderOutcomeEvidencePort }, "EVIDENCE_INVALID"],
        ["delivery evidence offered for an uncharged failure", "reconciled_uncharged_failure", { providerEvidence: port(r.operationId, "reconciled_delivered") }, "EVIDENCE_INVALID"],
        ["an unknown outcome offered as evidence", "reconciled_delivered", { providerEvidence: port(r.operationId, "reconciled_delivered", { evidenceKind: "outcome_unknown" }) }, "EVIDENCE_INVALID"],
        ["a vendor charge offered as evidence", "reconciled_delivered", { providerEvidence: port(r.operationId, "reconciled_delivered", { evidenceKind: "vendor_charge" }) }, "EVIDENCE_INVALID"],
        ["delivery without a verified manifest hash", "reconciled_delivered", { providerEvidence: port(r.operationId, "reconciled_delivered", { hasVerifiedManifestHash: false }) }, "EVIDENCE_INVALID"],
        ["delivery without verified owner and rights", "reconciled_delivered", { providerEvidence: port(r.operationId, "reconciled_delivered", { ownerAndRightsVerified: false }) }, "EVIDENCE_INVALID"],
        ["an over-long evidence reference", "reconciled_delivered", { providerEvidence: port(r.operationId, "reconciled_delivered", { evidenceRef: "r".repeat(513) }) }, "EVIDENCE_INVALID"],
        ["an extra amount field smuggled into the evidence", "reconciled_delivered", { providerEvidence: port(r.operationId, "reconciled_delivered", { chargeUnits: 99 }) }, "EVIDENCE_INVALID"],
      ];
      for (const [label, outcome, deps, expected] of attempts) await assert.rejects(resolve(h, r, outcome, {}, deps), failure(expected), label);
      assert.deepEqual(await snapshot(h.user, r.reservationId), before);
      assert.equal(await commandCount(h.user, "reservation_hold_resolve"), commands, "no refusal before the database persisted a command");
    });

    await t.test("only a held reservation resolves, once: reserved, settled and already-resolved reservations are INVALID_TRANSITION; a second decision cannot re-resolve; another user's reservation is NOT_FOUND; a decision id resolves one subject (DUPLICATE_CAUSE)", async () => {
      const h = await heldBundle(), other = await heldBundle();
      const reservedBefore = await snapshot(h.user, h.r2.reservationId);
      await assert.rejects(resolve(h, h.r2, "reconciled_delivered"), failure("INVALID_TRANSITION"), "a reserved (dispatched, never held) reservation");
      assert.deepEqual(await snapshot(h.user, h.r2.reservationId), reservedBefore);
      await settleReservation(pool, { userId: h.user, component: "workflow", reservationId: h.r2.reservationId, evidence: { transition: "settle", operationId: h.r2.operationId, evidenceKind: "persisted_delivered", evidenceRef: "plane-b/delivered-2", hasVerifiedManifestHash: true, ownerAndRightsVerified: true }, idempotencyKey: key("settle") });
      await assert.rejects(resolve(h, h.r2, "reconciled_delivered"), failure("INVALID_TRANSITION"), "a reservation settled first-hand");
      await resolve(h, h.r0, "reconciled_delivered");
      const resolved = await snapshot(h.user, h.r0.reservationId);
      await assert.rejects(resolve(h, h.r0, "reconciled_delivered"), failure("INVALID_TRANSITION"), "the same outcome under a new key and decision");
      await assert.rejects(resolve(h, h.r0, "reconciled_uncharged_failure"), failure("INVALID_TRANSITION"), "the other outcome after the first");
      assert.deepEqual(await snapshot(h.user, h.r0.reservationId), resolved);
      await assert.rejects(resolve(other, other.r0, "reconciled_delivered", { userId: h.user }, { providerEvidence: port(other.r0.operationId, "reconciled_delivered") }), failure("NOT_FOUND"), "another user's reservation, no existence leak");
      assert.equal(await stateOf(other.r0.reservationId), "reconciliation_hold");
      // a decision id is spent by its resolution: re-aiming it at a sibling is refused and moves nothing
      const spent = (await getHoldResolution(pool, h.user, { reservationId: h.r0.reservationId })).decisionId;
      const siblingBefore = await snapshot(h.user, h.r1.reservationId);
      await assert.rejects(resolve(h, h.r1, "reconciled_delivered", { decisionId: spent }), failure("DUPLICATE_CAUSE"));
      assert.deepEqual(await snapshot(h.user, h.r1.reservationId), siblingBefore);
      await resolve(h, h.r1, "reconciled_uncharged_failure");
      assert.equal(await stateOf(h.r1.reservationId), "released");
    });

    await t.test("holds with no decision stay held (no timer, sweeper or default outcome), and the wallet invariants hold after a mix of resolved and unresolved holds", async () => {
      const users: Held[] = [];
      for (let i = 0; i < 6; i++) users.push(await heldBundle());
      for (const [i, h] of users.entries()) {
        if (i % 3 === 0) await resolve(h, h.r0, "reconciled_delivered");
        else if (i % 3 === 1) await resolve(h, h.r1, "reconciled_uncharged_failure");
        // i % 3 === 2: both holds stay held
      }
      for (const h of users.filter((_, i) => i % 3 === 2)) assert.deepEqual([await stateOf(h.r0.reservationId), await stateOf(h.r1.reservationId)], ["reconciliation_hold", "reconciliation_hold"]);
      const report = await checkWalletInvariants(pool);
      assert.deepEqual(report.findings.map(f => f.invariant), ["SYNTHETIC_GRANT_SOURCE_REGISTERED"], JSON.stringify(report.findings));
      for (const h of users) {
        const b = await buckets(h.user);
        assert.equal(b.a + b.r + b.h + b.c, SYNTHETIC_BUNDLE_HOLD, "conservation per user");
      }
    });

    await t.test("two staff resolve the same hold at once: exactly one entry is written, the others are INVALID_TRANSITION, and the wallet is exact; one decision aimed at two holds at once resolves one (DUPLICATE_CAUSE)", async () => {
      const h = await heldBundle();
      const settled = await Promise.allSettled([0, 1, 2, 3].map(() => resolve(h, h.r0, "reconciled_delivered")));
      assert.equal(settled.filter(s => s.status === "fulfilled").length, 1, JSON.stringify(settled.map(s => s.status)));
      for (const s of settled.filter(s => s.status === "rejected")) assert.ok(failure("INVALID_TRANSITION")((s as PromiseRejectedResult).reason), String((s as PromiseRejectedResult).reason));
      assert.deepEqual(await kinds(h.r0.reservationId), ["hold", "hold_settle", "reserve"]);
      assert.equal(await resolutionRows(h.user), 1);
      assert.deepEqual(await buckets(h.user), { a: SYNTHETIC_HOLDS[0] - SYNTHETIC_CHARGES[0], r: SYNTHETIC_BUNDLE_HOLD - SYNTHETIC_HOLDS[0] - SYNTHETIC_HOLDS[1], h: SYNTHETIC_HOLDS[1], c: SYNTHETIC_CHARGES[0] });
      const h2 = await heldBundle(), decisionId = randomUUID();
      const race = await Promise.allSettled([resolve(h2, h2.r0, "reconciled_delivered", { decisionId }), resolve(h2, h2.r1, "reconciled_delivered", { decisionId })]);
      assert.equal(race.filter(s => s.status === "fulfilled").length, 1);
      assert.ok(race.filter(s => s.status === "rejected").every(s => failure("DUPLICATE_CAUSE")((s as PromiseRejectedResult).reason)));
      assert.equal(await resolutionRows(h2.user), 1);
    });

    await t.test("the two attested commands are not callable by a role without EXECUTE (revoked from PUBLIC, granted to nobody in a migration); a role granted EXECUTE can resolve a hold", async () => {
      restricted.role = "hr_restricted_" + randomUUID().slice(0, 8);
      await client.query(`CREATE ROLE ${restricted.role} NOLOGIN NOSUPERUSER NOCREATEROLE NOCREATEDB NOBYPASSRLS`);
      await client.query(`GRANT USAGE ON SCHEMA vynvori_ledger TO ${restricted.role}`);
      await client.query(`GRANT SELECT ON vynvori_ledger.credit_reservations, vynvori_ledger.promo_claims, vynvori_ledger.promo_claim_events, vynvori_ledger.ledger_hold_resolutions TO ${restricted.role}`);
      restricted.pool = await ledgerPoolAs("holdresolution", restricted.role, { max: 1 });
      const h = await heldBundle();
      const before = await snapshot(h.user, h.r0.reservationId);
      const input = { userId: h.user, component: "support", reservationId: h.r0.reservationId, decisionId: randomUUID(), attestedStaffRef: STAFF, outcome: "reconciled_delivered" as const, idempotencyKey: key("denied") };
      await assert.rejects(resolveReservationHold(restricted.pool, input, { providerEvidence: port(h.r0.operationId, "reconciled_delivered") }), (e: unknown) => e instanceof LedgerError && e.sqlstate === "42501", "no EXECUTE on the reservation command");
      await assert.rejects(restricted.pool.query("SELECT * FROM vynvori_ledger.ledger_command_record_promo_decision($1, 'denied-call-0123456789', $2, 'reconciled_delivered', $3, 'staff:x', 'op', 'ref', true, true)", [h.user, randomUUID(), randomUUID()]), sqlstate("42501"), "no EXECUTE on the promo decision command");
      for (const sql of ["INSERT INTO vynvori_ledger.ledger_hold_resolutions(resolution_id, user_id, subject_kind, outcome, decision_id, attested_staff_ref, operation_id, evidence_kind, evidence_ref, command_id) VALUES (gen_random_uuid(), gen_random_uuid(), 'reservation', 'reconciled_delivered', gen_random_uuid(), 'x', 'x', 'persisted_delivered', 'x', gen_random_uuid())",
        "UPDATE vynvori_ledger.credit_reservations SET state = 'settled'", "INSERT INTO vynvori_ledger.ledger_entries(entry_id) VALUES (gen_random_uuid())"]) await assert.rejects(restricted.pool.query(sql), sqlstate("42501"), sql);
      assert.deepEqual(await snapshot(h.user, h.r0.reservationId), before);
      // positive control: the same role with EXECUTE (what the support rollout grants ONE dedicated caller) resolves the hold
      await client.query(`GRANT EXECUTE ON FUNCTION vynvori_ledger.ledger_command_resolve_hold(uuid, text, uuid, text, uuid, text, text, text, boolean, boolean) TO ${restricted.role}`);
      const done = await resolveReservationHold(restricted.pool, { ...input, idempotencyKey: key("granted") }, { providerEvidence: port(h.r0.operationId, "reconciled_delivered") });
      assert.equal(done.reservation.state, "settled");
    });

    // ---- the database backstops, exercised with raw SQL as the fixture superuser (each probe inside a rolled-back transaction) ----
    const inRolledBack = async (work: () => Promise<void>) => { await client.query("BEGIN"); try { await work(); } finally { await client.query("ROLLBACK"); } };
    const probe = async (label: string, work: () => Promise<unknown>, pattern: RegExp, states = ["23000"]) => inRolledBack(async () => {
      await assert.rejects(work(), (e: unknown) => states.includes((e as { code?: string }).code ?? "") && pattern.test((e as Error).message), label);
    });
    const rawCommand = async (user: string, kind: string) => {
      const id = randomUUID();
      await client.query("INSERT INTO vynvori_ledger.ledger_commands(command_id,scope,idempotency_key,request_sha256,user_id,command_kind,outcome) VALUES($1,$2,$3,repeat('a',64),$4,$5,'applied')", [id, `${user}:${kind}`, key("raw"), user, kind]);
      return id;
    };
    type RawResolution = { user: string; command: string; reservation: string; operation: string; outcome?: string; evidenceKind?: string; decision?: string; staff?: string };
    const rawResolution = (e: RawResolution) => client.query(
      `INSERT INTO vynvori_ledger.ledger_hold_resolutions(resolution_id, user_id, subject_kind, reservation_id, claim_id, outcome, decision_id, attested_staff_ref, operation_id, evidence_kind, evidence_ref, command_id)
       VALUES(gen_random_uuid(), $1, 'reservation', $2, NULL, $3, $4, $5, $6, $7, 'raw-ref', $8)`,
      [e.user, e.reservation, e.outcome ?? "reconciled_delivered", e.decision ?? randomUUID(), e.staff ?? STAFF, e.operation, e.evidenceKind ?? "persisted_delivered", e.command]);
    type RawEntry = { user: string; command: string; kind: "hold_settle" | "hold_release"; reservation: string; da: number; dh: number; dc: number; evidenceKind: string };
    const rawEntry = (e: RawEntry) => client.query(
      `INSERT INTO vynvori_ledger.ledger_entries(entry_id,user_id,command_id,entry_kind,delta_available,delta_reserved,delta_held,delta_consumed,delta_external,reservation_id,evidence_kind,evidence_ref,cause_kind,cause_ref)
       VALUES(gen_random_uuid(),$1,$2,$3,$4,0,$5,$6,0,$7,$8,'raw-ref','reservation',$7::uuid::text || ':' || $3)`, [e.user, e.command, e.kind, e.da, e.dh, e.dc, e.reservation, e.evidenceKind]);

    await t.test("resolution rows: only the attested command function (owner by name) writes one, against a command of the matching kind written in the same transaction, for a still-held subject and its own operation", async () => {
      const h = await heldBundle(), target = h.r0;
      const row = (over: Partial<RawResolution> = {}) => ({ user: h.user, reservation: target.reservationId, operation: target.operationId, ...over });
      await probe("a resolution under a hold command", async () => rawResolution({ ...row(), command: await rawCommand(h.user, "reservation_hold") }), /matching kind/);
      await probe("a resolution under a settle command", async () => rawResolution({ ...row(), command: await rawCommand(h.user, "reservation_settle") }), /matching kind/);
      await probe("a reservation resolution under the promo decision command kind", async () => rawResolution({ ...row(), command: await rawCommand(h.user, "promo_claim_decision") }), /matching kind/);
      await probe("a resolution of a reserved (never held) reservation", async () => rawResolution({ ...row({ reservation: h.r2.reservationId, operation: h.r2.operationId }), command: await rawCommand(h.user, "reservation_hold_resolve") }), /held reservation/);
      await probe("a resolution carrying another operation id", async () => rawResolution({ ...row({ operation: "op-someone-else" }), command: await rawCommand(h.user, "reservation_hold_resolve") }), /own operation id/);
      await probe("an outcome backed by the wrong kind of evidence", async () => rawResolution({ ...row({ evidenceKind: "verified_zero_charge_failure" }), command: await rawCommand(h.user, "reservation_hold_resolve") }), /ledger_hold_resolutions_outcome_evidence/, ["23514"]);
      await probe("a staff reference with spaces", async () => rawResolution({ ...row({ staff: "not a token" }), command: await rawCommand(h.user, "reservation_hold_resolve") }), /staff_ref_shape/, ["23514"]);
      await probe("an outcome that is not one of the two", async () => rawResolution({ ...row({ outcome: "settled" }), command: await rawCommand(h.user, "reservation_hold_resolve") }), /ledger_hold_resolutions_outcome/, ["23514"]);
      const earlier = await rawCommand(h.user, "reservation_hold_resolve"); // committed by an earlier transaction (autocommit)
      await probe("a resolution under a command written by an earlier transaction", () => rawResolution({ ...row(), command: earlier }), /same transaction/);
      await probe("control: every precondition met (the fixture superuser OWNS the command function) passes", async () => {
        await rawResolution({ ...row(), command: await rawCommand(h.user, "reservation_hold_resolve") });
        throw Object.assign(new Error("control-ok"), { code: "23000" });
      }, /control-ok/);
      for (const [kind, sig] of [["reservation_hold_resolve", "ledger_command_resolve_hold(uuid,text,uuid,text,uuid,text,text,text,boolean,boolean)"], ["promo_claim_decision", "ledger_command_record_promo_decision(uuid,text,uuid,text,uuid,text,text,text,boolean,boolean)"]] as const)
        await inRolledBack(async () => { // the owner-by-name test: the same raw command row as a role that does not own the function
          const probeRole = "hr_probe_" + randomUUID().slice(0, 8);
          await client.query(`CREATE ROLE ${probeRole} NOLOGIN`);
          await client.query(`ALTER FUNCTION vynvori_ledger.${sig} OWNER TO ${probeRole}`);
          await assert.rejects(rawCommand(h.user, kind), sqlstate("23000", /attested command function/), `a ${kind} command row by a role that does not own its function`);
        });
      assert.equal(await stateOf(target.reservationId), "reconciliation_hold");
    });

    await t.test("resolution entries: hold_settle and hold_release need the held reservation, the frozen amounts, the matching evidence and THEIR OWN resolution record; a record alone moves nothing; the record and the entries are append-only", async () => {
      const h = await heldBundle(), target = h.r0, H = target.holdUnits, C = target.chargeUnits;
      const settleRaw = (command: string, over: Partial<RawEntry> = {}) => rawEntry({ user: h.user, command, kind: "hold_settle", reservation: target.reservationId, da: H - C, dh: -H, dc: C, evidenceKind: "persisted_delivered", ...over });
      const withResolution = async (over: Partial<RawResolution> = {}) => {
        const command = await rawCommand(h.user, "reservation_hold_resolve");
        await rawResolution({ user: h.user, command, reservation: target.reservationId, operation: target.operationId, ...over });
        return command;
      };
      const uncharged = { outcome: "reconciled_uncharged_failure", evidenceKind: "verified_zero_charge_failure" };
      await probe("control: a complete raw resolution (command, record, entry) settles the hold", async () => {
        await settleRaw(await withResolution());
        assert.equal(await stateOf(target.reservationId), "settled");
        throw Object.assign(new Error("control-ok"), { code: "23000" });
      }, /control-ok/);
      const mismatch = /entry does not match its reservation and resolution/;
      await probe("a hold_settle entry with no resolution record", async () => settleRaw(await rawCommand(h.user, "reservation_hold_resolve")), mismatch);
      await probe("a hold_settle entry under another command than the resolution's", async () => { await withResolution(); await settleRaw(await rawCommand(h.user, "reservation_hold_resolve")); }, mismatch);
      await probe("a hold_settle entry under a settle command", async () => settleRaw(await rawCommand(h.user, "reservation_settle")), /matching kind/);
      await probe("a hold_settle entry under a hold command", async () => settleRaw(await rawCommand(h.user, "reservation_hold")), /matching kind/);
      await probe("a hold_settle consuming one more than the frozen charge", async () => settleRaw(await withResolution(), { da: H - C - 1, dc: C + 1 }), mismatch);
      await probe("a hold_settle consuming one less than the frozen charge", async () => settleRaw(await withResolution(), { da: H - C + 1, dc: C - 1 }), mismatch);
      await probe("a hold_settle against the uncharged outcome record", async () => settleRaw(await withResolution(uncharged)), mismatch);
      await probe("a hold_settle with vendor-charge evidence", async () => settleRaw(await withResolution(), { evidenceKind: "vendor_charge" }), mismatch);
      await probe("a hold_release returning less than the whole hold", async () => rawEntry({ user: h.user, command: await withResolution(uncharged), kind: "hold_release", reservation: target.reservationId, da: H - 1, dh: -(H - 1), dc: 0, evidenceKind: "verified_zero_charge_failure" }), mismatch);
      await probe("a hold_release of a reservation that is only reserved", async () => rawEntry({ user: h.user, command: await rawCommand(h.user, "reservation_hold_resolve"), kind: "hold_release", reservation: h.r2.reservationId, da: h.r2.holdUnits, dh: -h.r2.holdUnits, dc: 0, evidenceKind: "verified_zero_charge_failure" }), mismatch);
      await probe("a second resolution entry for one reservation", async () => {
        await settleRaw(await withResolution());
        await rawEntry({ user: h.user, command: await rawCommand(h.user, "reservation_hold_resolve"), kind: "hold_release", reservation: target.reservationId, da: H, dh: -H, dc: 0, evidenceKind: "verified_zero_charge_failure" });
      }, /entry does not match its reservation and resolution|ledger_entries_one_hold_resolution|reservation_unique/, ["23000", "23505"]);
      await probe("a record alone moves nothing: the reservation stays held", async () => { await withResolution(); assert.equal(await stateOf(target.reservationId), "reconciliation_hold"); throw Object.assign(new Error("record-only"), { code: "23000" }); }, /record-only/);
      // append-only
      const done = await resolve(h, target, "reconciled_delivered");
      for (const sql of ["UPDATE vynvori_ledger.ledger_hold_resolutions SET attested_staff_ref = 'staff:other'", "DELETE FROM vynvori_ledger.ledger_hold_resolutions", "TRUNCATE vynvori_ledger.ledger_hold_resolutions"])
        await probe(sql, () => client.query(sql), /is append-only/);
      await probe("an entry is never updated", () => client.query("UPDATE vynvori_ledger.ledger_entries SET evidence_ref = 'x' WHERE reservation_id = $1 AND entry_kind = 'hold_settle'", [target.reservationId]), /is append-only/);
      assert.deepEqual(await getHoldResolution(pool, h.user, { reservationId: target.reservationId }), done.resolution);
    });

    await t.test("promo claims: the attested decision moves NO state and writes NO event; the system path then applies the outcome citing the decision; the database refuses a reconciled event that does not cite it", async () => {
      const claimUnknown = async () => {
        const user = await syntheticProfileWithWallet(client);
        const operationId = qid("promo-op");
        const { claim } = await claimPromo(pool, { userId: user, operationId, idempotencyKey: key("claim") });
        await markPromoOutcome(pool, { userId: user, claimId: claim.claimId, idempotencyKey: key("unknown"), outcome: "claim_unknown", evidence: { operationId, evidenceRef: "plane-b.unknown", evidenceKind: "outcome_unknown", hasVerifiedManifestHash: false, ownerAndRightsVerified: false } });
        return { user, claimId: claim.claimId, operationId };
      };
      type Claim = Awaited<ReturnType<typeof claimUnknown>>;
      const decide = (c: Claim, outcome: HoldResolutionOutcome, over: Record<string, unknown> = {}, deps?: { providerEvidence: ProviderOutcomeEvidencePort | undefined }) =>
        recordPromoReconciliationDecision(pool, { userId: c.user, component: "support", claimId: c.claimId, decisionId: randomUUID(), attestedStaffRef: STAFF, outcome, idempotencyKey: key("decide"), ...over }, deps ?? { providerEvidence: port(c.operationId, outcome) });
      const reconciled = (c: Claim, kind: HoldResolutionOutcome, ref: string) => ({ operationId: c.operationId, evidenceRef: ref, evidenceKind: kind, hasVerifiedManifestHash: kind === "reconciled_delivered", ownerAndRightsVerified: kind === "reconciled_delivered" });
      const claimState = async (c: Claim) => { const r = await getPromoClaim(pool, c.user); return [r.state, r.eventSeq] as const; };
      const events = async (c: Claim) => (await client.query("SELECT count(*)::int n FROM vynvori_ledger.promo_claim_events WHERE claim_id = $1", [c.claimId])).rows[0].n as number;
      const c = await claimUnknown();
      const eventsBefore = await events(c);
      assert.deepEqual(await claimState(c), ["claim_unknown", 2]);
      // no port, no decision
      await assert.rejects(decide(c, "reconciled_delivered", {}, { providerEvidence: undefined }), failure("EVIDENCE_INVALID"));
      await assert.rejects(decide(c, "reconciled_delivered", {}, { providerEvidence: port("op-someone-else", "reconciled_delivered") }), failure("EVIDENCE_INVALID"));
      assert.equal(await resolutionRows(c.user), 0);
      const decisionId = randomUUID(), replayKey = "decide-replay-0123456789" + randomUUID().slice(0, 8);
      const decided = await decide(c, "reconciled_delivered", { decisionId, idempotencyKey: replayKey });
      assert.deepEqual([decided.resolution.subjectKind, decided.resolution.claimId, decided.resolution.reservationId, decided.resolution.decisionId, decided.replayed], ["promo_claim", c.claimId, null, decisionId, false]);
      assert.deepEqual(await claimState(c), ["claim_unknown", 2], "the decision alone moves nothing");
      assert.equal(await events(c), eventsBefore, "and writes no event");
      assert.equal((await decide(c, "reconciled_delivered", { decisionId, idempotencyKey: replayKey }, { providerEvidence: undefined })).replayed, true, "a retry under the original key replays without the port");
      await assert.rejects(decide(c, "reconciled_delivered"), failure("INVALID_TRANSITION"), "a claim has at most one decision");
      // the system path: the database refuses an event that does not cite the decision
      const apply = (ref: string, kind: HoldResolutionOutcome, to: "consumed" | "verified_uncharged_failure", who: Claim = c) =>
        markPromoOutcome(pool, { userId: who.user, claimId: who.claimId, idempotencyKey: key("apply"), outcome: to, evidence: reconciled(who, kind, ref) });
      await assert.rejects(apply("not-a-decision-id", "reconciled_delivered", "consumed"), failure("EVIDENCE_INVALID"), "a non-UUID reference is refused before SQL");
      await assert.rejects(apply(randomUUID(), "reconciled_delivered", "consumed"), failure("EVIDENCE_INVALID"), "a decision that was never recorded");
      await assert.rejects(apply(decisionId, "reconciled_uncharged_failure", "verified_uncharged_failure"), failure("EVIDENCE_INVALID"), "the recorded decision names the other outcome");
      const other = await claimUnknown();
      await assert.rejects(apply(decisionId, "reconciled_delivered", "consumed", other), failure("EVIDENCE_INVALID"), "another claim's decision");
      assert.deepEqual(await claimState(c), ["claim_unknown", 2]);
      assert.deepEqual(await claimState(other), ["claim_unknown", 2]);
      const applied = await apply(decisionId, "reconciled_delivered", "consumed");
      assert.deepEqual([applied.claim.state, applied.claim.eventSeq], ["consumed", 3]);
      assert.equal((await decide(c, "reconciled_delivered", { decisionId, idempotencyKey: replayKey }, { providerEvidence: undefined })).replayed, true, "even after the outcome was applied");
      await assert.rejects(decide(c, "reconciled_uncharged_failure"), failure("INVALID_TRANSITION"), "no new decision on a resolved claim");
      // a claim that was never unknown has no path, and another user's claim is not found
      const fresh = await syntheticProfileWithWallet(client), freshOp = qid("promo-op");
      const freshClaim = (await claimPromo(pool, { userId: fresh, operationId: freshOp, idempotencyKey: key("claim") })).claim;
      await assert.rejects(decide({ user: fresh, claimId: freshClaim.claimId, operationId: freshOp }, "reconciled_delivered"), failure("INVALID_TRANSITION"));
      await assert.rejects(decide({ user: c.user, claimId: freshClaim.claimId, operationId: freshOp }, "reconciled_delivered"), failure("NOT_FOUND"), "another user's claim");
      // a decision id is spent by whichever subject used it first: a reservation cannot reuse a promo decision's id
      const h = await heldBundle();
      await assert.rejects(resolve(h, h.r0, "reconciled_delivered", { decisionId }), failure("DUPLICATE_CAUSE"));
      assert.equal(await stateOf(h.r0.reservationId), "reconciliation_hold");
      const report = await checkWalletInvariants(pool);
      assert.deepEqual(report.findings.map(f => f.invariant), ["SYNTHETIC_GRANT_SOURCE_REGISTERED"], JSON.stringify(report.findings));
    });

    // ---- SA6 follow-up F1 and F2 (migration 0013) ---------------------------------------------------------------------------------------
    const NOTICE = "rcn-1";
    const paidTerms = { customerConsentTermsVersion: "cc-1", expiryTermsVersion: "ex-1", partialRemedyTermsVersion: "pr-1", rightsNoticeVersion: "rn-1", qualityRemedyTermsVersion: "qr-1", refinementClosureNoticeVersion: NOTICE };
    /** An open bundle (three delivered, refinements open) whose FIRST final is authorized, closure begun by it, dispatched and held for review. */
    const heldFirstFinal = async () => {
      const user = await syntheticProfileWithWallet(client);
      await fund(user, SYNTHETIC_BUNDLE_HOLD + 3 * SYNTHETIC_FINAL_HOLD);
      const a = await authorizeQuote(pool, { userId: user, quoteVersionId: await issueTestQuote(pool, user, "bundle", qid("bundle"), { paidTerms }), idempotencyKey: key("authorize"), consent: consent(), now: new Date(), pricePolicy: currentPricePolicy, eligibility: eligibilityPort() });
      const packageId = a.packageId!, sys = () => ({ userId: user, component: "studio", packageId, idempotencyKey: key("s") });
      for (const n of [1, 2, 3]) await recordDeliveryEvent(pool, { userId: user, component: "delivery-worker", packageId, idempotencyKey: key("dev"), sourceEventId: `evt-${packageId}-${n}`, artifactRef: `art-${packageId}-${n}` });
      await recordBundleDelivery(pool, sys());
      await openRefinements(pool, sys());
      const final = (await authorizeQuote(pool, { userId: user, quoteVersionId: await issueTestQuote(pool, user, "final", qid("final"), { paidTerms }), idempotencyKey: key("final"), consent: consent(), now: new Date(), pricePolicy: currentPricePolicy, eligibility: eligibilityPort(), originalPackageId: packageId })).reservations[0]!;
      await beginBundleClosure(pool, { ...sys(), trigger: { kind: "final_authorized", finalReservationId: final.reservationId } });
      await recordWorkflowRef(pool, { userId: user, component: "workflow", reservationId: final.reservationId, workflowRef: "wf/" + randomUUID(), idempotencyKey: key("dispatch") });
      await holdReservation(pool, { userId: user, component: "workflow", reservationId: final.reservationId, evidence: { transition: "hold", operationId: final.operationId, evidenceKind: "outcome_unknown", evidenceRef: "plane-b/unknown-1", reason: "outcome_unknown" }, idempotencyKey: key("hold") });
      return { user, packageId, final, sys };
    };
    const resolveFinal = (h: Awaited<ReturnType<typeof heldFirstFinal>>, outcome: HoldResolutionOutcome) =>
      resolveReservationHold(pool, { userId: h.user, component: "support", reservationId: h.final.reservationId, decisionId: randomUUID(), attestedStaffRef: STAFF, outcome, idempotencyKey: key("resolve") }, { providerEvidence: port(h.final.operationId, outcome) });

    await t.test("F1 (0013): a held first final resolved as an uncharged failure (hold_release) reopens its bundle exactly as a verified release always did; while the hold is unresolved, or after hold_settle, it does not", async () => {
      const h = await heldFirstFinal();
      assert.equal((await getBundleState(pool, h.user, h.packageId)).state, "closure_pending");
      await assert.rejects(reopenBundleAfterUnchargedFinal(pool, { ...h.sys(), finalReservationId: h.final.reservationId }), failure("INVALID_TRANSITION"), "an unresolved hold never reopens");
      const done = await resolveFinal(h, "reconciled_uncharged_failure");
      assert.equal(done.reservation.state, "released");
      assert.deepEqual(await kinds(h.final.reservationId), ["hold", "hold_release", "reserve"]);
      const reopened = await reopenBundleAfterUnchargedFinal(pool, { ...h.sys(), finalReservationId: h.final.reservationId });
      assert.equal(reopened.state, "open_for_refinements", "the lock-out of SA6 F1 is gone");
      assert.equal((await client.query("SELECT count(*)::int n FROM vynvori_ledger.refinement_slots WHERE package_id = $1 AND state = 'available'", [h.packageId])).rows[0].n, 2, "no slot was recreated or consumed");
      assert.equal((await client.query("SELECT count(*)::int n FROM vynvori_ledger.ledger_package_events WHERE package_id = $1 AND to_state = 'open_for_refinements'", [h.packageId])).rows[0].n, 2, "one event per opening: delivery, then this reopen");
      await assert.rejects(reopenBundleAfterUnchargedFinal(pool, { ...h.sys(), finalReservationId: h.final.reservationId }), failure("INVALID_TRANSITION"), "an open bundle is not reopened twice");

      const d = await heldFirstFinal();
      await resolveFinal(d, "reconciled_delivered");
      await assert.rejects(reopenBundleAfterUnchargedFinal(pool, { ...d.sys(), finalReservationId: d.final.reservationId }), failure("INVALID_TRANSITION"), "a delivered final never reopens");
      assert.equal((await closeBundleWithForfeiture(pool, { ...d.sys(), cause: { kind: "final_delivered", finalReservationId: d.final.reservationId }, refinementClosureNoticeVersion: NOTICE })).state, "closed", "and closure by delivery is unchanged");
    });

    await t.test("F1 (0013): the database guard still refuses a reopen event that cites the final of ANOTHER package (0013 widened one predicate only)", async () => {
      const h = await heldFirstFinal();
      await resolveFinal(h, "reconciled_uncharged_failure");
      const other = await heldFirstFinal();
      await resolveFinal(other, "reconciled_uncharged_failure");
      await client.query("BEGIN");
      try {
        const command = randomUUID();
        await client.query("INSERT INTO vynvori_ledger.ledger_commands(command_id,scope,idempotency_key,request_sha256,user_id,command_kind,outcome) VALUES($1,$2,$3,repeat('a',64),$4,'bundle_reopen','applied')", [command, `${h.user}:bundle_reopen`, key("raw"), h.user]);
        await assert.rejects(client.query("INSERT INTO vynvori_ledger.ledger_package_events(package_event_id,user_id,package_id,command_id,from_state,to_state,final_reservation_id) VALUES(gen_random_uuid(),$1,$2,$3,'closure_pending','open_for_refinements',$4)", [h.user, h.packageId, command, other.final.reservationId]), (e: unknown) => (e as { code?: string }).code === "23000" && /reopening needs/.test((e as Error).message));
      } finally { await client.query("ROLLBACK"); }
    });

    await t.test("F2 (0013): session_replication_role = replica no longer switches a ledger guard off; a superuser's direct bucket change is still refused", async () => {
      const u = await syntheticProfileWithWallet(client);
      await client.query("BEGIN");
      try {
        await client.query("SET LOCAL session_replication_role = replica");
        await assert.rejects(client.query("UPDATE vynvori_ledger.wallets SET available_units = 7 WHERE user_id = $1", [u]), (e: unknown) => (e as { code?: string }).code === "23000", "the wallet guard fires although the session asked for replica mode");
      } finally { await client.query("ROLLBACK"); }
      assert.equal((await client.query("SELECT count(*)::int n FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid WHERE c.relnamespace = 'vynvori_ledger'::regnamespace AND NOT t.tgisinternal AND t.tgenabled <> 'A'")).rows[0].n, 0, "every ledger trigger is ENABLE ALWAYS");
      assert.equal((await checkWalletInvariants(pool)).findings.some(f => f.invariant === "TRIGGER_NOT_ALWAYS" || f.invariant === "TRIGGER_DISABLED"), false);
    });

    // LAST subtest: it commits deliberately corrupt rows (every ledger trigger disabled for one transaction by the fixture superuser; replica mode no longer works since 0013) so the S8 check can be seen to find them.
    await t.test("the S8 check re-derives the resolution invariants without trusting the guards: a record without its entry, an entry without its record and a reconciled promo event without a decision are each reported", async () => {
      const clean = await checkWalletInvariants(pool);
      assert.deepEqual(clean.findings.map(f => f.invariant), ["SYNTHETIC_GRANT_SOURCE_REGISTERED"], "clean before the injections: " + JSON.stringify(clean.findings));
      const replica = async (work: () => Promise<void>) => { await client.query("BEGIN"); try { await disableLedgerTriggers(client); await work(); await restoreLedgerTriggers(client); await client.query("COMMIT"); } catch (error) { await client.query("ROLLBACK"); throw error; } };
      const a = await heldBundle(), b = await heldBundle();
      await replica(async () => { await rawResolution({ user: a.user, command: await rawCommand(a.user, "reservation_hold_resolve"), reservation: a.r0.reservationId, operation: a.r0.operationId }); });
      await replica(async () => { await rawEntry({ user: b.user, command: await rawCommand(b.user, "reservation_hold_resolve"), kind: "hold_release", reservation: b.r1.reservationId, da: b.r1.holdUnits, dh: -b.r1.holdUnits, dc: 0, evidenceKind: "verified_zero_charge_failure" }); });
      const user = await syntheticProfileWithWallet(client), operationId = qid("promo-op");
      const { claim } = await claimPromo(pool, { userId: user, operationId, idempotencyKey: key("claim") });
      await replica(async () => {
        await client.query("INSERT INTO vynvori_ledger.promo_claim_events(event_id,claim_id,user_id,operation_id,seq,from_state,to_state,evidence_kind,evidence_ref,command_id) VALUES($1,$2,$3,$4,2,'claim_unknown','consumed','reconciled_delivered',$5,$6)",
          [randomUUID(), claim.claimId, user, operationId, randomUUID(), await rawCommand(user, "promo_outcome")]);
      });
      const found = (await checkWalletInvariants(pool)).findings.filter(f => f.invariant === "HOLD_RESOLUTION_MISMATCH");
      assert.deepEqual(found.map(f => [f.userId, f.detail["reason"]]).sort(), [[a.user, "resolution_without_entry"], [b.user, "entry_without_matching_resolution"], [user, "promo_event_without_decision"]].sort());
    });
  } finally {
    if (restricted.pool) await restricted.pool.end().catch(() => undefined);
    await pool.end().catch(() => undefined);
    await client.end().catch(() => undefined);
    await dropLedger("holdresolution");
    if (restricted.role) { // roles are cluster-global: dropping the database does not drop the role
      const url = new URL(ledgerTarget.url!); url.pathname = "/postgres";
      const cleaner = new Client({ connectionString: url.toString() }); await cleaner.connect();
      try { await cleaner.query(`DROP ROLE IF EXISTS ${restricted.role}`); } finally { await cleaner.end().catch(() => undefined); }
    }
  }
});
