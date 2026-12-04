import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import type { NotificationTransportPort, SupportNotificationIntentV1 } from "@vynvori/contracts/support-internal";
import { addCustomerEvidence, addStaffEvidence, assignCase, openCustomerCase, openSystemCase, transitionCase, type CaseCommandResult } from "../src/support-cases";
import { dispatchPendingNotices, enqueueNotice, type DispatchOutcome } from "../src/support-notifications";
import { STORE, TEST_LIMITS, dropCaseRoles, insertProfile, newCaseRoles, poolAsRole, prepareCaseRuntime, seedStaff } from "./support-cases-fixture";
import { dropSupport, freshSupport, poolBudget, supportTarget } from "./support-fixture";

/**
 * M8a SA3 (ADR-0027) concurrency. One file may use up to 60 connections (D15); it is sized from the server's max_connections, and a server
 * that cannot hold the cap makes this test fail under CI_REQUIRE_PG_TESTS=1 and report NOT_RUN otherwise. Every race ends with the invariant
 * checker, so a lost update, a duplicate case, a skipped revision or an event without its audit row fails the run.
 */
const RACERS = 24;
const okOf = (results: CaseCommandResult[]) => results.filter(result => result.ok);
const codes = (results: CaseCommandResult[]) => results.map(result => (result.ok ? "OK" : result.code));

test("concurrent case commands keep one case per fact, one winner per revision and a gapless event chain (Postgres)", { skip: supportTarget.skip }, async t => {
  assert.ok(supportTarget.url, "CI_REQUIRE_PG_TESTS=1 requires M8A_TEST_POSTGRES_URL or M2_CREATIVE_DATABASE_URL");
  const roles = newCaseRoles();
  const admin = await freshSupport("concurrency");
  let rt: Pool | undefined;
  try {
    const serverMax = Number((await admin.query("SHOW max_connections")).rows[0].max_connections);
    const sized = poolBudget(serverMax, "concurrency");
    if (sized.degraded && process.env.CI_REQUIRE_PG_TESTS !== "1") { t.skip("NOT_RUN: max_connections " + serverMax + " cannot hold the 60-connection concurrency budget"); return; }
    assert.ok(!sized.degraded, "CI_REQUIRE_PG_TESTS=1: max_connections " + serverMax + " cannot hold the 60-connection concurrency budget");
    await prepareCaseRuntime(admin, roles);
    rt = await poolAsRole("concurrency", roles.runtime, Math.min(sized.max, 40));
    const db = rt;
    const staff = await seedStaff(admin);
    const customer = await insertProfile(admin);
    const invariants = async () => (await admin.query("SELECT v_case_id, v_invariant FROM vynvori_support.support_case_invariant_violations()")).rows;
    const events = async (caseId: string) => (await admin.query("SELECT seq, event_kind FROM vynvori_support.case_events WHERE case_id=$1 ORDER BY seq", [caseId])).rows as { seq: number; event_kind: string }[];
    const caseCount = async (owner: string) => (await admin.query("SELECT count(*)::int AS n FROM vynvori_support.support_cases WHERE owner_profile_id=$1", [owner])).rows[0].n as number;
    const fresh = async (subject: string) => { const result = await openCustomerCase(db, { ownerProfileId: customer, storefrontId: STORE, subjectRef: subject, intakeKey: "k-" + randomUUID() }); assert.ok(result.ok); return result.ok ? result.caseId : ""; };
    const key = () => "ck-" + randomUUID();

    await t.test("the same intake key from many requests creates exactly one case, one event and one key row", async () => {
      const intakeKey = "same-" + randomUUID(), owner = await insertProfile(admin);
      const results = await Promise.all(Array.from({ length: RACERS }, () => openCustomerCase(db, { ownerProfileId: owner, storefrontId: STORE, subjectRef: "op-race-1", intakeKey })));
      assert.ok(results.every(result => result.ok), codes(results).join(","));
      const ok = okOf(results) as Extract<CaseCommandResult, { ok: true }>[];
      assert.equal(new Set(ok.map(result => result.caseId)).size, 1, "one case");
      assert.equal(ok.filter(result => !result.replayed && !result.deduplicated).length, 1, "exactly one request created it");
      assert.equal(await caseCount(owner), 1);
      assert.equal((await admin.query("SELECT count(*)::int AS n FROM vynvori_support.case_events e JOIN vynvori_support.support_cases c USING (case_id) WHERE c.owner_profile_id=$1", [owner])).rows[0].n, 1);
      assert.equal((await admin.query("SELECT count(*)::int AS n FROM vynvori_support.case_intake_keys WHERE owner_profile_id=$1", [owner])).rows[0].n, 1);
    });

    await t.test("many different keys for one open subject converge on one case and record every key", async () => {
      const owner = await insertProfile(admin);
      const results = await Promise.all(Array.from({ length: RACERS }, (_, index) => openCustomerCase(db, { ownerProfileId: owner, storefrontId: STORE, subjectRef: "op-race-2", intakeKey: "diff-" + index + "-" + randomUUID() })));
      assert.ok(results.every(result => result.ok), codes(results).join(","));
      assert.equal(new Set((okOf(results) as Extract<CaseCommandResult, { ok: true }>[]).map(result => result.caseId)).size, 1);
      assert.equal(await caseCount(owner), 1);
      assert.equal((await admin.query("SELECT count(*)::int AS n FROM vynvori_support.case_intake_keys WHERE owner_profile_id=$1", [owner])).rows[0].n, RACERS, "every key maps to the case");
    });

    await t.test("different subjects open in parallel without losing one", async () => {
      const owner = await insertProfile(admin);
      const results = await Promise.all(Array.from({ length: RACERS }, (_, index) => openCustomerCase(db, { ownerProfileId: owner, storefrontId: STORE, subjectRef: "op-multi-" + index, intakeKey: "m-" + index + "-" + randomUUID() })));
      assert.ok(results.every(result => result.ok && !result.deduplicated), codes(results).join(","));
      assert.equal(await caseCount(owner), RACERS);
    });

    await t.test("one system fact reported by many components opens one case; a new occurrence converges on it", async () => {
      const owner = await insertProfile(admin), sourceRef = "hold-" + randomUUID().slice(0, 8);
      const input = { ownerProfileId: owner, storefrontId: STORE, kind: "provider_unknown" as const, sourceKind: "unknown_hold" as const, sourceRef, subjectRef: "op-race-3", actor: "ledger-observer" };
      const same = await Promise.all(Array.from({ length: RACERS }, () => openSystemCase(db, input)));
      assert.ok(same.every(result => result.ok), codes(same).join(","));
      assert.equal(new Set((okOf(same) as Extract<CaseCommandResult, { ok: true }>[]).map(result => result.caseId)).size, 1);
      const occurrences = await Promise.all(Array.from({ length: RACERS }, (_, index) => openSystemCase(db, { ...input, sourceRef: sourceRef + "-" + index })));
      assert.ok(occurrences.every(result => result.ok), codes(occurrences).join(","));
      assert.equal(await caseCount(owner), 1, "one open case per subject");
    });

    await t.test("racing transitions at one revision: exactly one wins, the rest see STALE_REVISION or CASE_CLOSED, the chain has no gap", async () => {
      const caseId = await fresh("op-race-4");
      const attempts: Promise<CaseCommandResult>[] = [];
      for (let index = 0; index < RACERS; index++) {
        const [to, actor] = index % 3 === 0 ? (["triaged", staff.support] as const) : index % 3 === 1 ? (["under_review", staff.support] as const) : (["resolved_no_action", staff.decider] as const);
        attempts.push(transitionCase(db, { actorProfileId: actor, caseId, storefrontId: STORE, toState: to, expectedRevision: 1, reasonCode: "synthetic_race", commandKey: key() }));
      }
      const results = await Promise.all(attempts);
      assert.equal(okOf(results).length, 1, codes(results).join(","));
      assert.ok(codes(results).every(code => code === "OK" || code === "STALE_REVISION" || code === "CASE_CLOSED"), codes(results).join(","));
      assert.deepEqual((await events(caseId)).map(event => event.seq), [1, 2]);
      assert.deepEqual(await invariants(), []);
    });

    await t.test("the same command key sent many times applies once and replays for the rest", async () => {
      const caseId = await fresh("op-race-5"), commandKey = key();
      const results = await Promise.all(Array.from({ length: RACERS }, () => transitionCase(db, { actorProfileId: staff.support, caseId, storefrontId: STORE, toState: "triaged", expectedRevision: 1, reasonCode: "synthetic_race", commandKey })));
      assert.ok(results.every(result => result.ok && result.state === "triaged" && result.revision === 2), codes(results).join(","));
      assert.equal(results.filter(result => result.ok && !result.replayed).length, 1);
      assert.deepEqual((await events(caseId)).map(event => event.seq), [1, 2]);
    });

    await t.test("racing assignments at one revision: one assignee wins and the history has one row", async () => {
      const caseId = await fresh("op-race-6");
      const assignees = [staff.reader, staff.decider, staff.support];
      const results = await Promise.all(Array.from({ length: RACERS }, (_, index) => assignCase(db, { actorProfileId: staff.support, caseId, storefrontId: STORE, assigneeProfileId: assignees[index % 3]!, expectedRevision: 1, commandKey: key() })));
      assert.equal(okOf(results).length, 1, codes(results).join(","));
      assert.ok(codes(results).every(code => code === "OK" || code === "STALE_REVISION"), codes(results).join(","));
      assert.equal((await admin.query("SELECT count(*)::int AS n FROM vynvori_support.case_assignments WHERE case_id=$1", [caseId])).rows[0].n, 1);
      assert.deepEqual(await invariants(), []);
    });

    await t.test("customer replies and staff notes interleave: every one lands, revisions are gapless, nothing is lost", async () => {
      const caseId = await fresh("op-race-7");
      const attempts: Promise<CaseCommandResult>[] = [];
      for (let index = 0; index < RACERS; index++) {
        attempts.push(index % 2 === 0
          ? addCustomerEvidence(db, { kind: "customer_message", ownerProfileId: customer, caseId, body: "reply " + index, commandKey: key() }, TEST_LIMITS)
          : addStaffEvidence(db, { actorProfileId: staff.support, caseId, storefrontId: STORE, kind: "staff_note", body: "note " + index, commandKey: key() }, TEST_LIMITS));
      }
      const results = await Promise.all(attempts);
      assert.ok(results.every(result => result.ok), codes(results).join(","));
      assert.deepEqual((await events(caseId)).map(event => event.seq), Array.from({ length: RACERS + 1 }, (_, index) => index + 1));
      assert.equal((await admin.query("SELECT count(*)::int AS n FROM vynvori_support.case_evidence WHERE case_id=$1", [caseId])).rows[0].n, RACERS);
      assert.equal((await admin.query("SELECT revision FROM vynvori_support.support_cases WHERE case_id=$1", [caseId])).rows[0].revision, RACERS + 1);
      assert.deepEqual(await invariants(), []);
    });

    await t.test("a customer reply racing the close: the case ends in one consistent state and never reopens", async () => {
      const caseId = await fresh("op-race-8");
      const review = await transitionCase(db, { actorProfileId: staff.support, caseId, storefrontId: STORE, toState: "under_review", expectedRevision: 1, reasonCode: "synthetic_review", commandKey: key() });
      assert.ok(review.ok);
      const wait = await transitionCase(db, { actorProfileId: staff.support, caseId, storefrontId: STORE, toState: "awaiting_customer", expectedRevision: 2, reasonCode: "synthetic_wait", commandKey: key() });
      assert.ok(wait.ok && wait.revision === 3);
      const race = await Promise.all([
        transitionCase(db, { actorProfileId: staff.decider, caseId, storefrontId: STORE, toState: "resolved_no_action", expectedRevision: 3, reasonCode: "synthetic_close", commandKey: key() }),
        ...Array.from({ length: 6 }, () => addCustomerEvidence(db, { kind: "customer_message", ownerProfileId: customer, caseId, body: "late", commandKey: key() }, TEST_LIMITS)),
      ]);
      assert.ok(race.every(result => result.ok || result.code === "CASE_CLOSED" || result.code === "STALE_REVISION"), codes(race).join(","));
      const final = (await admin.query("SELECT state FROM vynvori_support.support_cases WHERE case_id=$1", [caseId])).rows[0].state;
      const chain = await events(caseId);
      assert.deepEqual(chain.map(event => event.seq), Array.from({ length: chain.length }, (_, index) => index + 1));
      assert.equal(final === "resolved_no_action" || final === "under_review", true, "closed, or returned to review by a reply that landed first (the close then saw STALE_REVISION): " + final);
      assert.deepEqual(await invariants(), []);
    });

    // ---- SA5: notices (ADR-0027 D9) --------------------------------------------------------------------------------------------------------
    const noticeInvariants = async () => (await admin.query("SELECT v_case_id, v_invariant FROM vynvori_support.support_notice_invariant_violations()")).rows;
    const BRANDS = { [STORE]: { brandName: "Vynvori" } };

    await t.test("a duplicate intake raced by many requests leaves exactly one notice, in the same transaction as the one opened event", async () => {
      const owner = await insertProfile(admin), intakeKey = "notice-" + randomUUID();
      const results = await Promise.all(Array.from({ length: RACERS }, () => openCustomerCase(db, { ownerProfileId: owner, storefrontId: STORE, subjectRef: "op-notice-1", intakeKey })));
      assert.ok(results.every(result => result.ok), codes(results).join(","));
      const more = await Promise.all(Array.from({ length: RACERS }, () => openCustomerCase(db, { ownerProfileId: owner, storefrontId: STORE, subjectRef: "op-notice-1", intakeKey: "other-" + randomUUID() })));
      assert.ok(more.every(result => result.ok), codes(more).join(","));
      assert.equal((await admin.query("SELECT count(*)::int AS n FROM vynvori_support.support_outbox WHERE recipient_profile_id=$1", [owner])).rows[0].n, 1, "one case, one event, one notice");
      assert.deepEqual(await noticeInvariants(), []);
    });

    await t.test("many components enqueueing the same notice at once write one row; the others replay it", async () => {
      const caseId = await fresh("op-notice-2");
      const review = await transitionCase(db, { actorProfileId: staff.support, caseId, storefrontId: STORE, toState: "under_review", expectedRevision: 1, reasonCode: "synthetic_review", commandKey: key() }); assert.ok(review.ok);
      const closed = await transitionCase(db, { actorProfileId: staff.decider, caseId, storefrontId: STORE, toState: "resolved_upheld", expectedRevision: 2, reasonCode: "synthetic_close", commandKey: key() }); assert.ok(closed.ok);
      const results = await Promise.all(Array.from({ length: RACERS }, () => enqueueNotice(db, { caseId, eventSeq: 3, templateKey: "case_remedied", actor: "case-closer" })));
      assert.ok(results.every(result => result.ok), JSON.stringify(results.filter(result => !result.ok)));
      const ok = results.filter((result): result is Extract<typeof result, { ok: true }> => result.ok);
      assert.equal(new Set(ok.map(result => result.noticeId)).size, 1, "one notice id");
      assert.equal(ok.filter(result => !result.replayed).length, 1, "exactly one writer");
      assert.equal((await admin.query("SELECT count(*)::int AS n FROM vynvori_support.support_outbox WHERE case_id=$1 AND template_key='case_remedied'", [caseId])).rows[0].n, 1);
      assert.deepEqual(await noticeInvariants(), []);
    });

    await t.test("many dispatchers racing over every pending notice claim each one once: the transport is called once per notice and each log reads claimed then sent", async () => {
      for (let index = 0; index < 4; index++) await fresh("op-notice-3-" + index);
      const delivered: SupportNotificationIntentV1[] = [];
      const transport: NotificationTransportPort = { deliver: async intent => { delivered.push(intent); return { state: "sent" }; } };
      const total = (await admin.query("SELECT count(*)::int AS n FROM vynvori_support.support_outbox")).rows[0].n as number;
      const reports = await Promise.all(Array.from({ length: RACERS }, () => dispatchPendingNotices(db, { transport, brands: BRANDS, limit: 1000 })));
      assert.ok(reports.every(report => report.code === "OK"), reports.map(report => report.code).join(","));
      assert.equal(delivered.length, total, "exactly one delivery per notice, however many dispatchers ran");
      assert.equal(new Set(delivered.map(intent => intent.caseId + ":" + intent.eventSeq + ":" + intent.templateKey)).size, total);
      const outcomes = reports.flatMap(report => report.outcomes.map(outcome => outcome.outcome as DispatchOutcome));
      assert.equal(outcomes.filter(outcome => outcome === "sent").length, total, "every notice was sent by exactly one dispatcher");
      assert.ok(outcomes.every(outcome => outcome === "sent" || outcome === "skipped"), "a lost race is skipped, never an error: " + [...new Set(outcomes)].join(","));
      const logs = (await admin.query("SELECT notice_id, string_agg(state || '/' || reason_code, ',' ORDER BY attempt_no) AS log FROM vynvori_support.notification_attempts GROUP BY notice_id")).rows as { log: string }[];
      assert.equal(logs.length, total); assert.ok(logs.every(row => row.log === "queued/claimed,sent/sent_by_transport"), logs.map(row => row.log).join(" | "));
      assert.deepEqual(await dispatchPendingNotices(db, { transport, brands: BRANDS, limit: 1000 }), { code: "OK", outcomes: [] });
      assert.deepEqual(await noticeInvariants(), []);
    });

    await t.test("case commands racing a dispatcher never leave an event without its notice", async () => {
      const caseId = await fresh("op-notice-4");
      const stop = { value: false };
      const dispatching = (async () => { while (!stop.value) await dispatchPendingNotices(db, { brands: BRANDS, limit: 1000 }); })();
      try {
        const results = await Promise.all(Array.from({ length: RACERS }, (_, index) => index % 2 === 0
          ? transitionCase(db, { actorProfileId: staff.support, caseId, storefrontId: STORE, toState: "under_review", expectedRevision: 1, reasonCode: "synthetic_race", commandKey: key() })
          : addStaffEvidence(db, { actorProfileId: staff.support, caseId, storefrontId: STORE, kind: "staff_note", body: "note " + index, commandKey: key() }, TEST_LIMITS)));
        assert.ok(results.some(result => result.ok));
      } finally { stop.value = true; await dispatching; }
      assert.deepEqual(await noticeInvariants(), [], "notice and event commit together or not at all");
    });

    assert.deepEqual(await noticeInvariants(), []);
    assert.deepEqual(await invariants(), []);
    assert.ok(!(await admin.query("SELECT 1 FROM pg_locks WHERE NOT granted")).rows.length, "no lock wait is left behind");
  } finally {
    await rt?.end().catch(() => undefined);
    await dropCaseRoles(admin, roles).catch(() => undefined);
    await admin.end().catch(() => undefined); await dropSupport("concurrency").catch(() => undefined);
  }
});
