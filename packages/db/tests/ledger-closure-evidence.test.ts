import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { Client } from "pg";
import { LedgerBusinessRejection, LedgerError, getWalletSummary } from "../src/ledger-core";
import {
  beginBundleClosure, closeBundleWithForfeiture, getBundleState, listBundleEvidence, openRefinements, recordBundleDelivery, recordCloseRequest, recordDeliveryEvent, reopenBundleAfterUnchargedFinal,
} from "../src/ledger-entitlements";
import { authorizeQuote, recordWorkflowRef, releaseReservation } from "../src/ledger-reservations";
import { dropLedger, freshLedger, grantSyntheticCredits, ledgerPool, ledgerTarget, registerSyntheticGrantSource, syntheticActor, syntheticProfileWithWallet } from "./ledger-fixture";
import { SYNTHETIC_BUNDLE_HOLD, SYNTHETIC_FINAL_HOLD, consent, currentPricePolicy, eligibilityPort, issueTestQuote, releaseEvidence } from "./ledger-reservation-fixture";

/**
 * ADR-0021 S11 addendum (migration 0009): the append-only evidence record for `explicit_close_request` and for delivery counts.
 * What this file proves, beyond the lifecycle tests in ledger-entitlements.test.ts:
 *   - the evidence commands' idempotency: a replay under the same key, the same source event under another key, a changed fact, one artifact
 *     counted once, at most three delivery events, a persisted business rejection that writes no evidence;
 *   - the actor of a close request is the verified issuer + subject that owns the user (never an email, never another user's identity);
 *   - ownership on every id (a foreign package, user or evidence id is NOT_FOUND, and the read of another user's evidence is empty);
 *   - forgery: with table-level INSERT, UPDATE, DELETE, TRUNCATE or pg_write_all_data no role can write, change or remove an evidence row
 *     or record one of the two evidence command kinds, and no package event can carry a count or a close request the evidence does not;
 *   - the S11 role split: the owner of the customer-path function cannot write delivery evidence and the owner of the system-path function
 *     cannot write a close request (the privilege separation itself is proved by ledger-acceptance.test.ts under the proposed roles).
 * CI's `synthetic` is a SUPERUSER, so every assertion about what a caller may do runs as a NON-superuser role created here, through
 * SET LOCAL ROLE inside a rolled-back transaction. Pool budget: at most 5 pooled connections; declared peak = 5 + 1 fixture client = 6.
 * Every unit value is SYNTHETIC.
 */
const code = (c: string) => (e: unknown) => e instanceof LedgerError && e.code === c;
const rejection = (c: string) => (e: unknown) => e instanceof LedgerBusinessRejection && e.code === c;
const sqlstate = (c: string, pattern?: RegExp) => (e: unknown) => (e as { code?: string }).code === c && (!pattern || pattern.test((e as Error).message));
const q = (identifier: string) => '"' + identifier.replace(/"/g, '""') + '"';
let keyCounter = 0;
const key = (label: string) => `${label}-${String(++keyCounter).padStart(6, "0")}-${randomUUID().slice(0, 8)}`;
const qid = (label: string) => `${label}-${randomUUID()}`;
const NOTICE = "rcn-1";
const terms = (notice: string | null) => ({ customerConsentTermsVersion: "cc-1", expiryTermsVersion: "ex-1", partialRemedyTermsVersion: "pr-1", rightsNoticeVersion: "rn-1", qualityRemedyTermsVersion: "qr-1", refinementClosureNoticeVersion: notice });

test("S11 evidence: idempotent, owner-scoped, unforgeable by any role, split by path", { skip: ledgerTarget.skip }, async t => {
  assert.ok(ledgerTarget.url, "CI_REQUIRE_PG_TESTS=1 requires M7_TEST_POSTGRES_URL or M2_CREATIVE_DATABASE_URL");
  const client: Client = await freshLedger("closure");
  const { pool, max } = await ledgerPool("closure", "standard");
  assert.ok(max <= 5, "D15: non-concurrency files cap their pool at 5");
  const suffix = randomBytes(5).toString("hex");
  const roles = { forger: "m7s11_forge_" + suffix, forgerW: "m7s11_forgew_" + suffix, cdef: "m7s11_cdef_" + suffix, sdef: "m7s11_sdef_" + suffix };
  const rolesCreated: string[] = [];
  try {
    for (const role of Object.values(roles)) { await client.query(`CREATE ROLE ${q(role)} NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB`); rolesCreated.push(role); }
    await client.query(`GRANT pg_write_all_data, pg_read_all_data TO ${q(roles.forgerW)}`);
    // the over-privileged forger: table-level privileges exactly where a raw forgery of evidence would need them
    await client.query(`GRANT USAGE ON SCHEMA vynvori_ledger TO ${q(roles.forger)}, ${q(roles.cdef)}, ${q(roles.sdef)}`);
    await client.query(`GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE ON vynvori_ledger.ledger_evidence_records TO ${q(roles.forger)}`);
    await client.query(`GRANT SELECT, INSERT, UPDATE ON vynvori_ledger.ledger_commands, vynvori_ledger.ledger_package_events TO ${q(roles.forger)}`);
    // the two function owners as the S9 proposal would make them (probe-only privileges: just enough to reach the guards)
    await client.query(`GRANT SELECT, INSERT ON vynvori_ledger.ledger_commands, vynvori_ledger.ledger_evidence_records TO ${q(roles.cdef)}, ${q(roles.sdef)}`);
    await client.query(`GRANT SELECT ON vynvori_ledger.ledger_packages TO ${q(roles.cdef)}, ${q(roles.sdef)}`);
    await client.query(`GRANT USAGE ON SCHEMA vynvori_identity TO ${q(roles.cdef)}`);
    await client.query(`GRANT SELECT (id, issuer, subject) ON vynvori_identity.profiles TO ${q(roles.cdef)}`);

    const source = await registerSyntheticGrantSource(client);
    let funds = 0;
    const fund = (userId: string, units: number) => grantSyntheticCredits(pool, { userId, grantSourceId: source, sourceRef: `funds-${++funds}`, units });
    type B = { user: string; packageId: string };
    const withBundle = async (): Promise<B> => {
      const user = await syntheticProfileWithWallet(client);
      await fund(user, SYNTHETIC_BUNDLE_HOLD + 3 * SYNTHETIC_FINAL_HOLD);
      const quoteVersionId = await issueTestQuote(pool, user, "bundle", qid("clo"), { paidTerms: terms(NOTICE) });
      const a = await authorizeQuote(pool, { userId: user, quoteVersionId, idempotencyKey: key("authorize"), consent: consent(), now: new Date(), pricePolicy: currentPricePolicy, eligibility: eligibilityPort() });
      return { user, packageId: a.packageId! };
    };
    const delivery = (b: B, n: number, extra: Record<string, unknown> = {}) => ({ userId: b.user, component: "delivery-worker", packageId: b.packageId, idempotencyKey: key("dev"), sourceEventId: `evt-${b.packageId}-${n}`, artifactRef: `art-${b.packageId}-${n}`, ...extra });
    const sysInput = (b: B) => ({ userId: b.user, component: "studio", packageId: b.packageId, idempotencyKey: key("s") });
    const deliver3 = async (b: B) => { for (const n of [1, 2, 3]) await recordDeliveryEvent(pool, delivery(b, n)); return recordBundleDelivery(pool, sysInput(b)); };
    const opened = async (): Promise<B> => { const b = await withBundle(); await deliver3(b); await openRefinements(pool, sysInput(b)); return b; };
    const request = (b: B, extra: Record<string, unknown> = {}) => ({ userId: b.user, packageId: b.packageId, idempotencyKey: key("req"), actor: syntheticActor(b.user), sourceEventId: qid("req"), ...extra });
    const count = async (sql: string, values: unknown[] = []) => Number((await client.query(sql, values)).rows[0]!.n);
    const evidenceRows = (b: B) => count("SELECT count(*)::int n FROM vynvori_ledger.ledger_evidence_records WHERE package_id = $1", [b.packageId]);
    const commandRows = (b: B, kind: string, outcome?: string) => count("SELECT count(*)::int n FROM vynvori_ledger.ledger_commands WHERE user_id = $1 AND command_kind = $2 AND ($3::text IS NULL OR outcome = $3)", [b.user, kind, outcome ?? null]);
    const wallet = async (user: string) => { const w = await getWalletSummary(client, user); return [w.availableUnits, w.reservedUnits, w.heldForReviewUnits]; };
    const asRole = async (role: string, label: string, work: () => Promise<unknown>, expected: (e: unknown) => boolean) => {
      await client.query("BEGIN");
      try { await client.query(`SET LOCAL ROLE ${q(role)}`); await assert.rejects(work(), expected, label); } finally { await client.query("ROLLBACK"); }
    };
    const rawCommand = async (user: string, kind: string, outcome = "applied") => {
      const id = randomUUID();
      await client.query("INSERT INTO vynvori_ledger.ledger_commands(command_id,scope,idempotency_key,request_sha256,user_id,command_kind,outcome) VALUES($1,$2,$3,repeat('a',64),$4,$5,$6)", [id, `${user}:${kind}`, key("raw"), user, kind, outcome]);
      return id;
    };

    await t.test("delivery events: a count is the number of distinct recorded events; the record carries the system actor, the source event and the database time", async () => {
      const b = await withBundle();
      const [before] = (await client.query("SELECT clock_timestamp() AS t")).rows as { t: Date }[];
      const first = await recordDeliveryEvent(pool, delivery(b, 1));
      const [after] = (await client.query("SELECT clock_timestamp() AS t")).rows as { t: Date }[];
      assert.equal(first.kind, "delivery_event");
      assert.deepEqual(first.actor, { kind: "system", component: "delivery-worker" });
      assert.equal(first.packageId, b.packageId);
      assert.equal(first.sourceEventId, `evt-${b.packageId}-1`);
      assert.equal(first.artifactRef, `art-${b.packageId}-1`);
      assert.ok(first.recordedAt >= before!.t && first.recordedAt <= after!.t, "recorded_at is the database clock, inside the call's window");
      assert.deepEqual((await listBundleEvidence(pool, b.user, b.packageId)).map(e => e.evidenceId), [first.evidenceId]);
      // zero, one and two recorded events never complete a bundle; the package event carries the derived count and reference
      assert.equal((await recordBundleDelivery(pool, sysInput(b))).state, "partial");
      const event = (await client.query("SELECT artifact_count, evidence_ref FROM vynvori_ledger.ledger_package_events WHERE package_id = $1 AND to_state = 'partial'", [b.packageId])).rows[0];
      assert.deepEqual(event, { artifact_count: 1, evidence_ref: "delivery-events:1" });
      await recordDeliveryEvent(pool, delivery(b, 2)); await recordDeliveryEvent(pool, delivery(b, 3));
      assert.equal((await recordBundleDelivery(pool, sysInput(b))).state, "delivered_3_of_3");
      assert.deepEqual((await client.query("SELECT artifact_count, evidence_ref FROM vynvori_ledger.ledger_package_events WHERE package_id = $1 AND to_state = 'delivered_3_of_3'", [b.packageId])).rows[0], { artifact_count: 3, evidence_ref: "delivery-events:3" });
    });

    await t.test("delivery events: replay under the same key, the same source event under another key, a changed fact, one artifact counted once, at most three", async () => {
      const b = await withBundle();
      const input = delivery(b, 1);
      const first = await recordDeliveryEvent(pool, input);
      const replay = await recordDeliveryEvent(pool, input);
      assert.equal(replay.evidenceId, first.evidenceId, "the same key and fact replays the same evidence row");
      const again = await recordDeliveryEvent(pool, delivery(b, 1)); // another key, same source event and same artifact
      assert.equal(again.evidenceId, first.evidenceId, "the same source event under another key is an applied replay, never a second count");
      assert.equal(await evidenceRows(b), 1);
      assert.equal(await commandRows(b, "bundle_delivery_event"), 1, "a replay records no second command");
      await assert.rejects(recordDeliveryEvent(pool, { ...input, artifactRef: "another-artifact" }), code("IDEMPOTENCY_CONFLICT"), "same key, changed fact");
      await assert.rejects(recordDeliveryEvent(pool, delivery(b, 1, { artifactRef: "another-artifact" })), code("IDEMPOTENCY_CONFLICT"), "same source event, another artifact");
      await assert.rejects(recordDeliveryEvent(pool, delivery(b, 1, { component: "another-component" })), code("IDEMPOTENCY_CONFLICT"), "same source event, another system component");
      // one artifact counts once: a new source event for the same artifact is a persisted business rejection and writes no evidence
      const dup = delivery(b, 2, { artifactRef: first.artifactRef });
      await assert.rejects(recordDeliveryEvent(pool, dup), rejection("INVALID_TRANSITION"));
      await assert.rejects(recordDeliveryEvent(pool, dup), rejection("INVALID_TRANSITION"), "the rejection replays under its key");
      assert.equal(await commandRows(b, "bundle_delivery_event", "rejected"), 1);
      assert.equal(await evidenceRows(b), 1);
      // at most three delivery events, and none once the bundle is complete
      await recordDeliveryEvent(pool, delivery(b, 3)); await recordDeliveryEvent(pool, delivery(b, 4));
      await assert.rejects(recordDeliveryEvent(pool, delivery(b, 5)), rejection("INVALID_TRANSITION"), "a fourth artifact");
      assert.equal(await evidenceRows(b), 3);
      assert.equal((await recordBundleDelivery(pool, sysInput(b))).state, "delivered_3_of_3");
      await assert.rejects(recordDeliveryEvent(pool, delivery(b, 6)), rejection("INVALID_TRANSITION"), "a delivered bundle takes no further delivery event");
      assert.equal(await evidenceRows(b), 3);
      // the same source event used for a different package is a conflict, never a replay
      const other = await withBundle();
      await assert.rejects(recordDeliveryEvent(pool, { ...delivery(other, 1), sourceEventId: first.sourceEventId }), code("IDEMPOTENCY_CONFLICT"), "a source event counts once, ever");
      assert.equal(await evidenceRows(other), 0);
    });

    await t.test("ownership: a foreign package or user is NOT_FOUND, another user's evidence list is empty, and nothing is recorded", async () => {
      const b = await withBundle(), other = await withBundle();
      await assert.rejects(recordDeliveryEvent(pool, { ...delivery(b, 1), userId: other.user }), code("NOT_FOUND"));
      await assert.rejects(recordDeliveryEvent(pool, { ...delivery(b, 1), userId: randomUUID() }), code("NOT_FOUND"), "an unknown user");
      await assert.rejects(recordDeliveryEvent(pool, { ...delivery(b, 1), packageId: randomUUID() }), code("NOT_FOUND"), "an unknown package");
      await recordDeliveryEvent(pool, delivery(b, 1));
      assert.deepEqual(await listBundleEvidence(pool, other.user, b.packageId), [], "another user's read is empty, not an error");
      assert.deepEqual(await listBundleEvidence(pool, b.user, randomUUID()), []);
      assert.equal(await evidenceRows(other), 0);
      assert.equal(await commandRows(other, "bundle_delivery_event"), 0, "a NOT_FOUND records no command");
    });

    await t.test("close request: the actor is the verified issuer and subject of the user; replay, conflict and package state", async () => {
      const b = await opened(), other = await opened();
      const [before] = (await client.query("SELECT clock_timestamp() AS t")).rows as { t: Date }[];
      const input = request(b);
      const first = await recordCloseRequest(pool, input);
      assert.equal(first.kind, "explicit_close_request");
      assert.deepEqual(first.actor, { kind: "customer", ...syntheticActor(b.user) });
      assert.equal(first.artifactRef, null);
      assert.equal(first.sourceEventId, input.sourceEventId);
      assert.ok(first.recordedAt >= before!.t, "database time");
      assert.equal((await recordCloseRequest(pool, input)).evidenceId, first.evidenceId, "replay under the same key");
      assert.equal((await recordCloseRequest(pool, request(b, { sourceEventId: input.sourceEventId }))).evidenceId, first.evidenceId, "the same source event under another key is an applied replay");
      assert.equal(await evidenceRows(b) - 3, 1, "one close request beside the three delivery events");
      await assert.rejects(recordCloseRequest(pool, request(b, { sourceEventId: input.sourceEventId, actor: { issuer: "https://other.invalid", subject: syntheticActor(b.user).subject } })), code("IDEMPOTENCY_CONFLICT"), "same source event, another actor");
      await assert.rejects(recordCloseRequest(pool, { ...input, sourceEventId: qid("changed") }), code("IDEMPOTENCY_CONFLICT"), "same key, changed fact");
      // the actor must be the verified identity that owns the user: another user's identity, a wrong issuer, an email-looking subject
      await assert.rejects(recordCloseRequest(pool, request(b, { actor: syntheticActor(other.user) })), code("EVIDENCE_INVALID"), "another user's identity");
      await assert.rejects(recordCloseRequest(pool, request(b, { actor: { issuer: "https://other.invalid", subject: syntheticActor(b.user).subject } })), code("EVIDENCE_INVALID"), "right subject, wrong issuer");
      await assert.rejects(recordCloseRequest(pool, request(b, { actor: { issuer: syntheticActor(b.user).issuer, subject: "someone@example.invalid" } })), code("EVIDENCE_INVALID"), "an email is not an identity");
      // ownership on every id
      await assert.rejects(recordCloseRequest(pool, { ...request(other), packageId: b.packageId }), code("NOT_FOUND"), "a foreign package, with the caller's own verified identity");
      await assert.rejects(recordCloseRequest(pool, request(b, { packageId: randomUUID() })), code("NOT_FOUND"));
      assert.deepEqual(await listBundleEvidence(pool, other.user, b.packageId), []);
      // a package that is not open for refinements is a persisted rejection and records no evidence
      const fresh = await withBundle();
      await assert.rejects(recordCloseRequest(pool, request(fresh)), rejection("INVALID_TRANSITION"), "authorized, not open");
      assert.equal(await commandRows(fresh, "bundle_close_request", "rejected"), 1);
      assert.equal(await evidenceRows(fresh), 0);
    });

    await t.test("explicit closure cites the evidence row: a foreign, delivery, unknown or reused evidence id is refused; one request starts at most one closure; free-standing closure causes need their begin", async () => {
      const b = await opened(), other = await opened();
      const mine = await recordCloseRequest(pool, request(b)), theirs = await recordCloseRequest(pool, request(other));
      const walletBefore = await wallet(b.user);
      const delivery1 = (await listBundleEvidence(pool, b.user, b.packageId)).find(e => e.kind === "delivery_event")!;
      const begin = (id: string) => beginBundleClosure(pool, { ...sysInput(b), trigger: { kind: "explicit_close_request", closeRequestEvidenceId: id } });
      for (const [label, id] of [["another user's request", theirs.evidenceId], ["a delivery event", delivery1.evidenceId], ["an unknown id", randomUUID()]] as const)
        await assert.rejects(begin(id), code("NOT_FOUND"), label);
      assert.equal((await getBundleState(pool, b.user, b.packageId)).state, "open_for_refinements", "nothing began");
      // a package whose closure began by a final cannot be closed as an explicit close
      assert.equal((await begin(mine.evidenceId)).state, "closure_pending");
      assert.equal(await count("SELECT count(*)::int n FROM vynvori_ledger.ledger_package_events WHERE close_request_evidence_id = $1", [mine.evidenceId]), 1);
      await assert.rejects(begin(mine.evidenceId), rejection("INVALID_TRANSITION"), "a request starts one closure");
      assert.equal((await closeBundleWithForfeiture(pool, { ...sysInput(b), cause: { kind: "explicit_close" }, refinementClosureNoticeVersion: NOTICE })).state, "closed");
      assert.deepEqual(await wallet(b.user), walletBefore, "an explicit close moves no credit");
    });

    await t.test("a close request made before the package last reopened is stale: a new request is needed", async () => {
      const b = await opened();
      const stale = await recordCloseRequest(pool, request(b));
      const finalQuote = await issueTestQuote(pool, b.user, "final", qid("final"), { paidTerms: terms(NOTICE) });
      const final = (await authorizeQuote(pool, { userId: b.user, quoteVersionId: finalQuote, idempotencyKey: key("final"), consent: consent(), now: new Date(), pricePolicy: currentPricePolicy, eligibility: eligibilityPort(), originalPackageId: b.packageId })).reservations[0]!;
      await beginBundleClosure(pool, { ...sysInput(b), trigger: { kind: "final_authorized", finalReservationId: final.reservationId } });
      await recordWorkflowRef(pool, { userId: b.user, component: "workflow", reservationId: final.reservationId, workflowRef: "wf/" + randomUUID(), idempotencyKey: key("dispatch") });
      await releaseReservation(pool, { userId: b.user, component: "workflow", reservationId: final.reservationId, evidence: releaseEvidence(final.operationId), idempotencyKey: key("release") });
      assert.equal((await reopenBundleAfterUnchargedFinal(pool, { ...sysInput(b), finalReservationId: final.reservationId })).state, "open_for_refinements");
      const begin = (id: string) => beginBundleClosure(pool, { ...sysInput(b), trigger: { kind: "explicit_close_request", closeRequestEvidenceId: id } });
      await assert.rejects(begin(stale.evidenceId), rejection("INVALID_TRANSITION"), "the library refuses a request from before the reopen");
      await client.query("BEGIN");
      try {
        await assert.rejects(client.query(
          "INSERT INTO vynvori_ledger.ledger_package_events(package_event_id,user_id,package_id,command_id,from_state,to_state,begin_reason,close_request_evidence_id) VALUES($1,$2,$3,$4,'open_for_refinements','closure_pending','explicit_close_request',$5)",
          [randomUUID(), b.user, b.packageId, await rawCommand(b.user, "bundle_begin_closure"), stale.evidenceId]), sqlstate("23000", /made since it last opened for refinements/), "and so does the database");
      } finally { await client.query("ROLLBACK"); }
      assert.equal((await getBundleState(pool, b.user, b.packageId)).state, "open_for_refinements");
      const fresh = await recordCloseRequest(pool, request(b));
      assert.equal((await begin(fresh.evidenceId)).state, "closure_pending", "a request made after the reopen starts the closure");
    });

    await t.test("raw package events cannot carry what the evidence does not: a count, an uncited or mis-cited close request, an explicit close without its request", async () => {
      const b = await opened(), other = await opened(), authorized = await withBundle();
      const mine = await recordCloseRequest(pool, request(b)), theirs = await recordCloseRequest(pool, request(other));
      const delivery1 = (await listBundleEvidence(pool, b.user, b.packageId)).find(e => e.kind === "delivery_event")!;
      const inRolledBack = async (work: () => Promise<void>) => { await client.query("BEGIN"); try { await work(); } finally { await client.query("ROLLBACK"); } };
      const probe = (label: string, work: () => Promise<unknown>, pattern?: RegExp, state = "23") => inRolledBack(async () => {
        await assert.rejects(work(), (e: unknown) => ((e as { code?: string }).code ?? "").startsWith(state) && (!pattern || pattern.test((e as Error).message)), label);
      });
      const beginEvent = async (user: string, packageId: string, reason: string | null, evidenceId: string | null) => client.query(
        "INSERT INTO vynvori_ledger.ledger_package_events(package_event_id,user_id,package_id,command_id,from_state,to_state,begin_reason,close_request_evidence_id) VALUES($1,$2,$3,$4,'open_for_refinements','closure_pending',$5,$6)",
        [randomUUID(), user, packageId, await rawCommand(user, "bundle_begin_closure"), reason, evidenceId]);
      await probe("explicit begin citing nothing", () => beginEvent(b.user, b.packageId, "explicit_close_request", null), /close_request_shape|a recorded close request of this package/);
      await probe("a citation on a begin that is not an explicit request", () => beginEvent(b.user, b.packageId, "final_authorized", mine.evidenceId));
      await probe("explicit begin citing a made-up evidence id", () => beginEvent(b.user, b.packageId, "explicit_close_request", randomUUID()), /close_request_fk|foreign key|a recorded close request of this package/);
      await probe("explicit begin citing another user's request", () => beginEvent(b.user, b.packageId, "explicit_close_request", theirs.evidenceId), /close_request_fk|foreign key|a recorded close request of this package/);
      await probe("explicit begin citing a delivery event", () => beginEvent(b.user, b.packageId, "explicit_close_request", delivery1.evidenceId), /a recorded close request of this package/);
      // a delivery count the evidence does not hold, on any edge that carries one
      const counted = (user: string, packageId: string, from: string, to: string, n: number, ref: string) => rawCommand(user, "bundle_record_delivery").then(command => client.query(
        "INSERT INTO vynvori_ledger.ledger_package_events(package_event_id,user_id,package_id,command_id,from_state,to_state,artifact_count,evidence_ref) VALUES($1,$2,$3,$4,$5,$6,$7,$8)", [randomUUID(), user, packageId, command, from, to, n, ref]));
      await probe("three artifacts claimed with no delivery events", () => counted(authorized.user, authorized.packageId, "authorized", "delivered_3_of_3", 3, "delivery-events:3"), /delivery count must equal/);
      await probe("a partial event claiming two with none recorded", () => counted(authorized.user, authorized.packageId, "authorized", "partial", 2, "delivery-events:2"), /delivery count must equal/);
      await probe("the right count with a hand-written reference", () => counted(authorized.user, authorized.packageId, "authorized", "partial", 0, "caller-says-so"), /delivery count must equal/);
      await recordDeliveryEvent(pool, delivery(authorized, 1));
      await probe("one recorded event, partial claiming zero", () => counted(authorized.user, authorized.packageId, "authorized", "partial", 0, "delivery-events:0"), /delivery count must equal/);
      // an explicit close whose closure began by a final, with no recorded request
      const c = await opened();
      const finalQuote = await issueTestQuote(pool, c.user, "final", qid("final"), { paidTerms: terms(NOTICE) });
      const final = (await authorizeQuote(pool, { userId: c.user, quoteVersionId: finalQuote, idempotencyKey: key("final"), consent: consent(), now: new Date(), pricePolicy: currentPricePolicy, eligibility: eligibilityPort(), originalPackageId: c.packageId })).reservations[0]!;
      await beginBundleClosure(pool, { ...sysInput(c), trigger: { kind: "final_authorized", finalReservationId: final.reservationId } });
      // the final is released (uncharged) while the closure it began is still pending: the 0007 "unresolved final" and "settled final" rules no longer apply
      await recordWorkflowRef(pool, { userId: c.user, component: "workflow", reservationId: final.reservationId, workflowRef: "wf/" + randomUUID(), idempotencyKey: key("dispatch") });
      await releaseReservation(pool, { userId: c.user, component: "workflow", reservationId: final.reservationId, evidence: releaseEvidence(final.operationId), idempotencyKey: key("release") });
      await probe("a closed event with cause explicit_close for a closure that began by a final", async () => client.query(
        "INSERT INTO vynvori_ledger.ledger_package_events(package_event_id,user_id,package_id,command_id,from_state,to_state,closure_cause,closure_notice_version) VALUES($1,$2,$3,$4,'closure_pending','closed','explicit_close',$5)",
        [randomUUID(), c.user, c.packageId, await rawCommand(c.user, "bundle_close"), NOTICE]), /follows a recorded explicit close request/);
      await assert.rejects(closeBundleWithForfeiture(pool, { ...sysInput(c), cause: { kind: "explicit_close" }, refinementClosureNoticeVersion: NOTICE }), rejection("INVALID_TRANSITION"), "the library refuses it as well");
      assert.equal((await getBundleState(pool, c.user, c.packageId)).state, "closure_pending");
    });

    await t.test("forgery: with table-level INSERT, UPDATE, DELETE, TRUNCATE or pg_write_all_data no role can write, change or remove evidence, or record an evidence command kind", async () => {
      const b = await opened();
      const mine = await recordCloseRequest(pool, request(b));
      const before = [await evidenceRows(b), await commandRows(b, "bundle_close_request"), await commandRows(b, "bundle_delivery_event"), await wallet(b.user)];
      const insertEvidence = (kind: string, command: string) => kind === "delivery_event"
        ? client.query("INSERT INTO vynvori_ledger.ledger_evidence_records(evidence_id,evidence_kind,user_id,package_id,command_id,actor_kind,actor_component,source_event_id,artifact_ref) VALUES($1,'delivery_event',$2,$3,$4,'system','forged','forged-evt','forged-art')", [randomUUID(), b.user, b.packageId, command])
        : client.query("INSERT INTO vynvori_ledger.ledger_evidence_records(evidence_id,evidence_kind,user_id,package_id,command_id,actor_kind,actor_issuer,actor_subject,source_event_id) VALUES($1,'explicit_close_request',$2,$3,$4,'customer',$5,$6,'forged-req')", [randomUUID(), b.user, b.packageId, command, syntheticActor(b.user).issuer, syntheticActor(b.user).subject]);
      for (const role of [roles.forger, roles.forgerW]) {
        for (const kind of ["bundle_close_request", "bundle_delivery_event"]) {
          await asRole(role, `${role}: a ${kind} command row`, () => client.query("INSERT INTO vynvori_ledger.ledger_commands(command_id,scope,idempotency_key,request_sha256,user_id,command_kind,outcome) VALUES($1,$2,$3,repeat('a',64),$4,$5,'applied')", [randomUUID(), `${b.user}:${kind}`, key("forged"), b.user, kind]), sqlstate("23000", /recorded only by its definer command function/));
          await asRole(role, `${role}: a rejected ${kind} command row`, () => client.query("INSERT INTO vynvori_ledger.ledger_commands(command_id,scope,idempotency_key,request_sha256,user_id,command_kind,outcome,rejection_code) VALUES($1,$2,$3,repeat('b',64),$4,$5,'rejected','INVALID_TRANSITION')", [randomUUID(), `${b.user}:${kind}`, key("forged"), b.user, kind]), sqlstate("23000", /recorded only by its definer command function/));
        }
        // an evidence row hung off a command the role could legitimately write (any other kind): the table's own guard refuses it
        for (const kind of ["delivery_event", "explicit_close_request"]) {
          await asRole(role, `${role}: a ${kind} evidence row`, async () => insertEvidence(kind, await rawCommand(b.user, "bundle_open_refinements")), sqlstate("23000", /only by its definer command function/));
        }
        await asRole(role, `${role}: update`, () => client.query("UPDATE vynvori_ledger.ledger_evidence_records SET source_event_id = 'rewritten' WHERE evidence_id = $1", [mine.evidenceId]), sqlstate("23000"));
        await asRole(role, `${role}: delete`, () => client.query("DELETE FROM vynvori_ledger.ledger_evidence_records WHERE evidence_id = $1", [mine.evidenceId]), sqlstate("23000"));
        // a table that a foreign key references cannot be truncated at all (0A000), and pg_write_all_data carries no TRUNCATE (42501); the trigger is proved below with CASCADE as the superuser
        await asRole(role, `${role}: truncate`, () => client.query("TRUNCATE vynvori_ledger.ledger_evidence_records"), (e: unknown) => ["23000", "0A000", "42501"].includes((e as { code?: string }).code ?? ""));
      }
      // the table is immutable for the table owner and the superuser too (triggers, not privileges)
      for (const sql of ["UPDATE vynvori_ledger.ledger_evidence_records SET source_event_id = 'rewritten'", "DELETE FROM vynvori_ledger.ledger_evidence_records", "TRUNCATE vynvori_ledger.ledger_evidence_records CASCADE"]) {
        await client.query("BEGIN");
        try { await assert.rejects(client.query(sql), sqlstate("23000"), sql); } finally { await client.query("ROLLBACK"); }
      }
      assert.deepEqual([await evidenceRows(b), await commandRows(b, "bundle_close_request"), await commandRows(b, "bundle_delivery_event"), await wallet(b.user)], before, "every forgery left nothing behind");
      assert.equal((await client.query("SELECT source_event_id FROM vynvori_ledger.ledger_evidence_records WHERE evidence_id = $1", [mine.evidenceId])).rows[0]!.source_event_id, mine.sourceEventId);
    });

    await t.test("role split: the owner of the customer-path function cannot write delivery evidence, and the owner of the system-path function cannot write a close request", async () => {
      const CLOSE_FN = "vynvori_ledger.ledger_command_record_close_request(uuid, text, uuid, text, text, text)", DELIVERY_FN = "vynvori_ledger.ledger_command_record_delivery(uuid, text, uuid, text, text, text)";
      const b = await opened(), fresh = await withBundle();
      await client.query(`ALTER FUNCTION ${CLOSE_FN} OWNER TO ${q(roles.cdef)}`);
      await client.query(`ALTER FUNCTION ${DELIVERY_FN} OWNER TO ${q(roles.sdef)}`);
      try {
        const insertCommand = async (user: string, kind: string) => {
          const id = randomUUID();
          await client.query("INSERT INTO vynvori_ledger.ledger_commands(command_id,scope,idempotency_key,request_sha256,user_id,command_kind,outcome) VALUES($1,$2,$3,repeat('a',64),$4,$5,'applied')", [id, `${user}:${kind}`, key("split"), user, kind]);
          return id;
        };
        const closeEvidence = (command: string) => client.query("INSERT INTO vynvori_ledger.ledger_evidence_records(evidence_id,evidence_kind,user_id,package_id,command_id,actor_kind,actor_issuer,actor_subject,source_event_id) VALUES($1,'explicit_close_request',$2,$3,$4,'customer',$5,$6,$7)", [randomUUID(), b.user, b.packageId, command, syntheticActor(b.user).issuer, syntheticActor(b.user).subject, qid("split")]);
        const deliveryEvidence = (command: string) => client.query("INSERT INTO vynvori_ledger.ledger_evidence_records(evidence_id,evidence_kind,user_id,package_id,command_id,actor_kind,actor_component,source_event_id,artifact_ref) VALUES($1,'delivery_event',$2,$3,$4,'system','split',$5,$6)", [randomUUID(), fresh.user, fresh.packageId, command, qid("split"), qid("art")]);
        const asOwnerOf = async (role: string, work: () => Promise<void>) => { await client.query("BEGIN"); try { await client.query(`SET LOCAL ROLE ${q(role)}`); await work(); } finally { await client.query("ROLLBACK"); } };
        // control: each owner CAN write its own kind (so the refusals below are the split, not a missing privilege)
        await asOwnerOf(roles.cdef, async () => { await closeEvidence(await insertCommand(b.user, "bundle_close_request")); });
        await asOwnerOf(roles.sdef, async () => { await deliveryEvidence(await insertCommand(fresh.user, "bundle_delivery_event")); });
        // the customer-path owner: no delivery command row, no delivery evidence
        await asRole(roles.cdef, "cdef: a delivery command row", () => insertCommand(fresh.user, "bundle_delivery_event"), sqlstate("23000", /recorded only by its definer command function/));
        await asRole(roles.cdef, "cdef: a delivery evidence row", async () => deliveryEvidence(randomUUID()), sqlstate("23000", /only by its definer command function/));
        // the system-path owner: no close-request command row, no close-request evidence
        await asRole(roles.sdef, "sdef: a close request command row", () => insertCommand(b.user, "bundle_close_request"), sqlstate("23000", /recorded only by its definer command function/));
        await asRole(roles.sdef, "sdef: a close request evidence row", async () => closeEvidence(randomUUID()), sqlstate("23000", /only by its definer command function/));
      } finally {
        await client.query(`ALTER FUNCTION ${CLOSE_FN} OWNER TO CURRENT_USER`);
        await client.query(`ALTER FUNCTION ${DELIVERY_FN} OWNER TO CURRENT_USER`);
      }
    });
  } finally {
    await pool.end().catch(() => undefined);
    await client.end().catch(() => undefined);
    const leaked: string[] = [];
    try { await dropLedger("closure"); } finally {
      const url = new URL(ledgerTarget.url!); url.pathname = "/postgres";
      const cleaner = new Client({ connectionString: url.toString() }); await cleaner.connect();
      try { for (const role of rolesCreated) { try { await cleaner.query(`DROP ROLE IF EXISTS ${q(role)}`); } catch { leaked.push(role); } } } finally { await cleaner.end().catch(() => undefined); }
      if (leaked.length) { console.error("LEAKED ROLES (drop manually): " + leaked.join(", ")); throw new Error("leaked cluster roles: " + leaked.join(", ")); }
    }
  }
});
