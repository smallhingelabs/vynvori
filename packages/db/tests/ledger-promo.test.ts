import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { PLANE_C_PROMO_GRAPH, canTransitionPlaneCPromo, type PlaneCPromoState } from "@vynvori/contracts";
import { LedgerBusinessRejection, LedgerError } from "../src/ledger-core";
import { claimPromo, getPromoClaim, markPromoOutcome, type MarkPromoOutcomeInput } from "../src/ledger-promo";
import { recordPromoReconciliationDecision, type HoldResolutionOutcome } from "../src/ledger-hold-resolution";
import type { ProviderOutcomeEvidencePort } from "@vynvori/contracts/ledger-internal";
import { dropLedger, freshLedger, grantSyntheticCredits, ledgerPool, ledgerPoolAs, ledgerTarget, registerSyntheticGrantSource, syntheticProfileWithWallet } from "./ledger-fixture";

/**
 * ADR-0021 S4 addendum: promo_claims / promo_claim_events DDL + store behaviour (D8). Non-concurrency file: pool capped at 5 (D15);
 * declared peak connections = 5 (pool) + 1 (persistent fixture client) + 2 (at most two single-connection restricted-role pools open at once: S13) = 8. No SYNTHETIC credit value is
 * exported from src/: the only numbers below are test-local.
 */
const SYNTHETIC_GRANT_UNITS = 5;
const code = (c: string) => (e: unknown) => e instanceof LedgerError && e.code === c;
const rejection = (c: string, replayed?: boolean) => (e: unknown) => e instanceof LedgerBusinessRejection && e.code === c && (replayed === undefined || e.replayed === replayed);
const sqlCode = (c: string) => (e: unknown) => (e as { code?: string }).code === c;
/** BEFORE triggers run ahead of CHECK and foreign-key checks, so several defences can be the one that fires; any of them is a rejection at the database. */
const anyOf = (...codes: string[]) => (e: unknown) => codes.includes((e as { code?: string }).code ?? "");
const key = (label: string) => `${label}-${randomUUID()}`;
const operation = () => "promo-op-" + randomUUID();
type Evidence = MarkPromoOutcomeInput["evidence"];
/** SA6 (0012): a reconciled_* kind cites the id of the attested decision as its evidenceRef, so its default ref is a (random, unrecorded) uuid. */
const evidence = (operationId: string, evidenceKind: Evidence["evidenceKind"], flags: { manifest?: boolean; rights?: boolean } = {}, ref?: string): Evidence =>
  ({ operationId, evidenceRef: ref ?? (evidenceKind.startsWith("reconciled_") ? randomUUID() : "evidence-" + randomUUID()), evidenceKind, hasVerifiedManifestHash: flags.manifest ?? false, ownerAndRightsVerified: flags.rights ?? false });
const delivered = (operationId: string, evidenceKind: "persisted_delivered" | "reconciled_delivered", ref?: string) => evidence(operationId, evidenceKind, { manifest: true, rights: true }, ref);
/** A fake Plane B port: evidence only for the one operation, of the shape the outcome needs (synthetic). */
const providerPort = (operationId: string, outcome: HoldResolutionOutcome): ProviderOutcomeEvidencePort => ({
  evidenceFor: async (op: string) => op !== operationId ? null : outcome === "reconciled_delivered"
    ? { transition: "settle", operationId: op, evidenceKind: "persisted_delivered", evidenceRef: "plane-b/promo-delivered", hasVerifiedManifestHash: true, ownerAndRightsVerified: true }
    : { transition: "release", operationId: op, evidenceKind: "verified_zero_charge_failure", evidenceRef: "plane-b/promo-uncharged" },
} as unknown as ProviderOutcomeEvidencePort);
const STATES = [...PLANE_C_PROMO_GRAPH.keys()] as PlaneCPromoState[];

// ---- no database needed ---------------------------------------------------------------------------------------------

test("ledger-promo source (S13): the module writes no promo table and no command row itself; each command is exactly one definer call", () => {
  const text = readFileSync(new URL("../src/ledger-promo.ts", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  assert.doesNotMatch(text, /\b(wallets|ledger_entries|ledger_grant_sources|ledger_quote\w*|credit_reservations|appendGrantEntry)\b/, "a promo never reads or writes a wallet, entry, source, quote or reservation");
  assert.doesNotMatch(text, /\b(INSERT\s+INTO|UPDATE|DELETE\s+FROM|TRUNCATE)\s+\S*(promo_claim|ledger_commands)/i, "S13: no promo or command-row write in the library; only the definer commands write them");
  assert.doesNotMatch(text, /runLedgerCommand|session_replication_role|DISABLE\s+TRIGGER|SECURITY\s+DEFINER/i);
  assert.deepEqual([...text.matchAll(/runDefinerCommand\(\s*db,\s*"([a-z_]+)"/g)].map(m => m[1]), ["ledger_command_promo_claim", "ledger_command_promo_outcome"], "exactly two command calls: claimPromo and markPromoOutcome");
  assert.equal([...text.matchAll(/\bSELECT\b/g)].length, 2, "only the two owner-scoped read-backs (getPromoClaim, the replay-safe reconstruction) read SQL");
  assert.doesNotMatch(text, /VYNVORI_|process\.env/, "no flag, no environment access");
});

test("input shapes are rejected as INVALID_INPUT before any database call", async () => {
  const tripwire = { query: async () => { throw new Error("database must not be reached"); }, acquire: async () => { throw new Error("database must not be reached"); } };
  const user = randomUUID(), op = operation();
  await assert.rejects(claimPromo(tripwire, { userId: "not-a-uuid", operationId: op, idempotencyKey: key("shape") }), code("INVALID_INPUT"));
  await assert.rejects(claimPromo(tripwire, { userId: user.toUpperCase(), operationId: op, idempotencyKey: key("shape") }), code("INVALID_INPUT"), "uppercase uuid");
  for (const bad of ["", "has space", "x".repeat(129), "emoji-😀"]) await assert.rejects(claimPromo(tripwire, { userId: user, operationId: bad, idempotencyKey: key("shape") }), code("INVALID_INPUT"), JSON.stringify(bad));
  const base = { userId: user, claimId: randomUUID(), idempotencyKey: key("shape"), outcome: "consumed" as const, evidence: delivered(op, "persisted_delivered") };
  await assert.rejects(markPromoOutcome(tripwire, { ...base, userId: "x" }), code("INVALID_INPUT"));
  await assert.rejects(markPromoOutcome(tripwire, { ...base, claimId: "x" }), code("INVALID_INPUT"));
  await assert.rejects(markPromoOutcome(tripwire, { ...base, outcome: "claim_reserved" as never }), code("INVALID_INPUT"), "claim_reserved is not an outcome");
  await assert.rejects(markPromoOutcome(tripwire, { ...base, outcome: "eligible" as never }), code("INVALID_INPUT"));
  await assert.rejects(markPromoOutcome(tripwire, { ...base, evidence: { ...base.evidence, evidenceKind: "vendor_charge_message" as never } }), code("INVALID_INPUT"), "a vendor-charge message is not an evidence kind");
  await assert.rejects(markPromoOutcome(tripwire, { ...base, evidence: { ...base.evidence, evidenceRef: "" } }), code("INVALID_INPUT"));
  await assert.rejects(markPromoOutcome(tripwire, { ...base, evidence: { ...base.evidence, evidenceRef: "x".repeat(256) } }), code("INVALID_INPUT"));
  await assert.rejects(markPromoOutcome(tripwire, { ...base, evidence: null as never }), code("INVALID_INPUT"));
});

// ---- disposable PostgreSQL --------------------------------------------------------------------------------------------

test("promo claims: DDL + store behaviour in disposable PostgreSQL", { skip: ledgerTarget.skip }, async t => {
  assert.ok(ledgerTarget.url, "CI_REQUIRE_PG_TESTS=1 requires M7_TEST_POSTGRES_URL or M2_CREATIVE_DATABASE_URL");
  const client = await freshLedger("promo");
  const { pool } = await ledgerPool("promo", "standard");
  const extraRoles: string[] = []; // roles are cluster-global: never a fixed name, always dropped in the finally below

  const profileOnly = async (issuer = "https://synthetic.invalid", subject = "synthetic-" + randomUUID()) => {
    const id = randomUUID();
    await client.query("INSERT INTO vynvori_identity.profiles(id, issuer, subject) VALUES($1,$2,$3)", [id, issuer, subject]);
    return { id, issuer, subject };
  };
  const claimFor = async (state: PlaneCPromoState) => {
    const userId = await syntheticProfileWithWallet(client), operationId = operation();
    if (state === "eligible") { // an eligible claim with no events exists only through raw SQL
      const { rows } = await client.query("SELECT issuer, subject FROM vynvori_identity.profiles WHERE id = $1", [userId]);
      const claimId = randomUUID();
      await client.query("INSERT INTO vynvori_ledger.promo_claims(claim_id,user_id,issuer,subject,operation_id,state,event_seq) VALUES($1,$2,$3,$4,$5,'eligible',0)", [claimId, userId, rows[0].issuer, rows[0].subject, operationId]);
      return { userId, claimId, operationId };
    }
    const { claim } = await claimPromo(pool, { userId, operationId, idempotencyKey: key("setup-claim") });
    const move = (outcome: "consumed" | "verified_uncharged_failure" | "claim_unknown", ev: Evidence) => markPromoOutcome(pool, { userId, claimId: claim.claimId, idempotencyKey: key("setup-outcome"), outcome, evidence: ev });
    if (state === "consumed") await move("consumed", delivered(operationId, "persisted_delivered"));
    if (state === "verified_uncharged_failure") await move("verified_uncharged_failure", evidence(operationId, "verified_zero_charge_failure"));
    if (state === "claim_unknown") await move("claim_unknown", evidence(operationId, "outcome_unknown"));
    return { userId, claimId: claim.claimId, operationId };
  };
  /** SA6: records the attested decision for a claim_unknown claim (the system path then cites its id) and returns the decision id. */
  const decide = async (c: { userId: string; claimId: string; operationId: string }, outcome: HoldResolutionOutcome) => {
    const decisionId = randomUUID();
    await recordPromoReconciliationDecision(pool, { userId: c.userId, component: "support", claimId: c.claimId, decisionId, attestedStaffRef: "staff:synthetic-1", outcome, idempotencyKey: key("decide") }, { providerEvidence: providerPort(c.operationId, outcome) });
    return decisionId;
  };
  /** A raw, applied command row so a raw event insert can satisfy the command FK, the applied-command check and (0010) the command-kind binding. */
  const rawCommand = async (userId: string, kind = "promo_outcome") => {
    const commandId = randomUUID();
    await client.query("INSERT INTO vynvori_ledger.ledger_commands(command_id,scope,idempotency_key,request_sha256,user_id,command_kind,outcome) VALUES($1,$2,$3,$4,$5,$6,'applied')",
      [commandId, `${userId}:${kind}`, "raw-probe-" + randomUUID(), "a".repeat(64), userId, kind]);
    return commandId;
  };
  const rawEvent = async (c: { userId: string; claimId: string; operationId: string }, e: { seq: number; from: string; to: string; kind: string; commandId?: string; ref?: string }) =>
    client.query("INSERT INTO vynvori_ledger.promo_claim_events(event_id,claim_id,user_id,operation_id,seq,from_state,to_state,evidence_kind,evidence_ref,command_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$10,$9)",
      [randomUUID(), c.claimId, c.userId, c.operationId, e.seq, e.from, e.to, e.kind, e.commandId ?? await rawCommand(c.userId, e.seq === 1 ? "promo_claim" : "promo_outcome"), e.ref ?? "raw-evidence"]);
  const claimRow = async (claimId: string) => (await client.query("SELECT state, event_seq FROM vynvori_ledger.promo_claims WHERE claim_id = $1", [claimId])).rows[0] as { state: string; event_seq: number };
  const count = async (table: string) => (await client.query(`SELECT count(*)::int AS n FROM vynvori_ledger.${table}`)).rows[0].n as number;
  const ledgerSnapshot = async () => ({
    wallets: (await client.query("SELECT user_id, available_units::text a, reserved_units::text r, held_for_review_units::text h, consumed_units::text c, revision::text rev, xmin::text x FROM vynvori_ledger.wallets ORDER BY user_id")).rows,
    entries: await count("ledger_entries"), sources: await count("ledger_grant_sources"), quotes: await count("ledger_quotes"), lineages: await count("ledger_quote_lineages"), allocations: await count("ledger_quote_allocations"),
  });

  try {
    await t.test("two-device race: five concurrent claims for one identity under distinct keys -> exactly one claim and one event; the rest PROMO_ALREADY_USED", async () => {
      const userId = await syntheticProfileWithWallet(client);
      const results = await Promise.allSettled(Array.from({ length: 5 }, () => claimPromo(pool, { userId, operationId: operation(), idempotencyKey: key("race") })));
      const fulfilled = results.filter(r => r.status === "fulfilled"), rejected = results.filter(r => r.status === "rejected") as PromiseRejectedResult[];
      assert.equal(fulfilled.length, 1, "exactly one device wins");
      assert.equal(rejected.length, 4);
      for (const r of rejected) assert.ok(rejection("PROMO_ALREADY_USED", false)(r.reason), "the losers see the persisted business rejection");
      assert.equal((await client.query("SELECT count(*)::int n FROM vynvori_ledger.promo_claims WHERE user_id = $1", [userId])).rows[0].n, 1);
      assert.equal((await client.query("SELECT count(*)::int n FROM vynvori_ledger.promo_claim_events WHERE user_id = $1", [userId])).rows[0].n, 1);
      assert.equal((await getPromoClaim(pool, userId)).state, "claim_reserved");
    });

    await t.test("DB backstop: raw connections racing past the wallet lock insert the same identity -> the unique index admits exactly one", async () => {
      const { id, issuer, subject } = await profileOnly();
      const insert = () => pool.query("INSERT INTO vynvori_ledger.promo_claims(claim_id,user_id,issuer,subject,operation_id,state,event_seq) VALUES($1,$2,$3,$4,$5,'eligible',0)", [randomUUID(), id, issuer, subject, operation()]);
      const results = await Promise.allSettled([insert(), insert(), insert()]);
      assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
      for (const r of results.filter(r => r.status === "rejected") as PromiseRejectedResult[]) assert.ok(sqlCode("23505")(r.reason) && (r.reason as { constraint?: string }).constraint === "promo_claims_identity_unique");
    });

    await t.test("same-key replay returns the same claim; replay after the state advanced reports the current state; a different payload under the key is IDEMPOTENCY_CONFLICT", async () => {
      const userId = await syntheticProfileWithWallet(client), operationId = operation(), idempotencyKey = key("replay");
      const first = await claimPromo(pool, { userId, operationId, idempotencyKey });
      assert.equal(first.replayed, false); assert.equal(first.claim.state, "claim_reserved"); assert.equal(first.claim.operationId, operationId);
      const again = await claimPromo(pool, { userId, operationId, idempotencyKey });
      assert.equal(again.replayed, true); assert.deepEqual(again.claim, first.claim);
      await assert.rejects(claimPromo(pool, { userId, operationId: operation(), idempotencyKey }), code("IDEMPOTENCY_CONFLICT"), "same key, different operation id");
      const outcomeKey = key("replay-outcome"), outcomeEvidence = delivered(operationId, "persisted_delivered");
      const input = { userId, claimId: first.claim.claimId, idempotencyKey: outcomeKey, outcome: "consumed" as const, evidence: outcomeEvidence };
      const consumed = await markPromoOutcome(pool, input);
      assert.equal(consumed.claim.state, "consumed"); assert.equal(consumed.replayed, false);
      const replayedOutcome = await markPromoOutcome(pool, input);
      assert.equal(replayedOutcome.replayed, true); assert.equal(replayedOutcome.claim.state, "consumed");
      await assert.rejects(markPromoOutcome(pool, { ...input, evidence: { ...outcomeEvidence, evidenceRef: "a-different-ref" } }), code("IDEMPOTENCY_CONFLICT"), "same key, different evidence");
      const replayedClaim = await claimPromo(pool, { userId, operationId, idempotencyKey });
      assert.equal(replayedClaim.replayed, true); assert.equal(replayedClaim.claim.claimId, first.claim.claimId); assert.equal(replayedClaim.claim.state, "consumed", "the replay reports the claim as it is now");
      assert.equal((await client.query("SELECT count(*)::int n FROM vynvori_ledger.promo_claims WHERE user_id = $1", [userId])).rows[0].n, 1);
      assert.equal((await client.query("SELECT count(*)::int n FROM vynvori_ledger.promo_claim_events WHERE user_id = $1", [userId])).rows[0].n, 2);
    });

    await t.test("five concurrent same-key claims -> one execution, identical result for every caller", async () => {
      const userId = await syntheticProfileWithWallet(client), operationId = operation(), idempotencyKey = key("same-key-race");
      const results = await Promise.all(Array.from({ length: 5 }, () => claimPromo(pool, { userId, operationId, idempotencyKey })));
      assert.equal(results.filter(r => !r.replayed).length, 1, "exactly one execution; the rest replayed");
      for (const r of results) assert.equal(r.claim.claimId, results[0]!.claim.claimId);
      assert.equal((await client.query("SELECT count(*)::int n FROM vynvori_ledger.promo_claims WHERE user_id = $1", [userId])).rows[0].n, 1);
    });

    await t.test("a persisted PROMO_ALREADY_USED rejection replays identically under its own key", async () => {
      const userId = await syntheticProfileWithWallet(client);
      await claimPromo(pool, { userId, operationId: operation(), idempotencyKey: key("first") });
      const op = operation(), idempotencyKey = key("second");
      await assert.rejects(claimPromo(pool, { userId, operationId: op, idempotencyKey }), rejection("PROMO_ALREADY_USED", false));
      await assert.rejects(claimPromo(pool, { userId, operationId: op, idempotencyKey }), rejection("PROMO_ALREADY_USED", true));
      assert.equal((await client.query("SELECT count(*)::int n FROM vynvori_ledger.ledger_commands WHERE idempotency_key = $1 AND outcome = 'rejected'", [idempotencyKey])).rows[0].n, 1, "exactly one rejected command row, not one per attempt");
    });

    await t.test("different identities are independent, including the same subject under a different issuer", async () => {
      const a = await syntheticProfileWithWallet(client), b = await syntheticProfileWithWallet(client);
      const sameSubject = "shared-subject-" + randomUUID();
      const x = await profileOnly("https://issuer-x.synthetic.invalid", sameSubject), y = await profileOnly("https://issuer-y.synthetic.invalid", sameSubject);
      const claims = await Promise.all([a, b, x.id, y.id].map(userId => claimPromo(pool, { userId, operationId: operation(), idempotencyKey: key("independent") })));
      assert.equal(new Set(claims.map(c => c.claim.claimId)).size, 4, "four identities, four claims");
      const spent = claims[0]!.claim;
      await markPromoOutcome(pool, { userId: a, claimId: spent.claimId, idempotencyKey: key("indep-out"), outcome: "consumed", evidence: delivered(spent.operationId, "persisted_delivered") });
      assert.equal((await getPromoClaim(pool, a)).state, "consumed");
      assert.equal((await getPromoClaim(pool, b)).state, "claim_reserved", "another identity is unaffected");
      assert.equal((await getPromoClaim(pool, x.id)).state, "claim_reserved");
      await assert.rejects(claimPromo(pool, { userId: a, operationId: operation(), idempotencyKey: key("indep-again") }), rejection("PROMO_ALREADY_USED"));
    });

    await t.test("a promo is never re-offered: claim_reserved, claim_unknown, verified_uncharged_failure and consumed all block a second claim", async () => {
      for (const state of ["claim_reserved", "claim_unknown", "verified_uncharged_failure", "consumed"] as const) {
        const c = await claimFor(state);
        await assert.rejects(claimPromo(pool, { userId: c.userId, operationId: operation(), idempotencyKey: key("again-" + state) }), rejection("PROMO_ALREADY_USED"), state);
        assert.equal((await claimRow(c.claimId)).state, state, "the state is unchanged by the refused claim");
        assert.equal((await client.query("SELECT count(*)::int n FROM vynvori_ledger.promo_claims WHERE user_id = $1", [c.userId])).rows[0].n, 1, state);
      }
    });

    await t.test("evidence gate (D6): claim_unknown resolves only with authoritative reconciliation evidence", async () => {
      const outcome = (c: { userId: string; claimId: string }, o: "consumed" | "verified_uncharged_failure" | "claim_unknown", ev: Evidence, idempotencyKey = key("gate")) => markPromoOutcome(pool, { userId: c.userId, claimId: c.claimId, idempotencyKey, outcome: o, evidence: ev });
      const unknown = await claimFor("claim_unknown");
      // first-hand kinds cannot resolve an unknown claim
      await assert.rejects(outcome(unknown, "consumed", delivered(unknown.operationId, "persisted_delivered")), rejection("EVIDENCE_INVALID"));
      await assert.rejects(outcome(unknown, "verified_uncharged_failure", evidence(unknown.operationId, "verified_zero_charge_failure")), rejection("EVIDENCE_INVALID"));
      await assert.rejects(outcome(unknown, "verified_uncharged_failure", evidence(unknown.operationId, "outcome_unknown")), rejection("EVIDENCE_INVALID"));
      // reconciled delivery still needs a verified manifest hash AND verified owner/rights
      await assert.rejects(outcome(unknown, "consumed", evidence(unknown.operationId, "reconciled_delivered")), rejection("EVIDENCE_INVALID"), "no flags");
      await assert.rejects(outcome(unknown, "consumed", evidence(unknown.operationId, "reconciled_delivered", { manifest: true })), rejection("EVIDENCE_INVALID"), "no rights");
      await assert.rejects(outcome(unknown, "consumed", evidence(unknown.operationId, "reconciled_delivered", { rights: true })), rejection("EVIDENCE_INVALID"), "no manifest");
      // an operation id that is not the claim's
      await assert.rejects(outcome(unknown, "consumed", delivered(operation(), "reconciled_delivered")), rejection("EVIDENCE_INVALID"), "operation mismatch");
      // claim_unknown cannot be re-asserted
      await assert.rejects(outcome(unknown, "claim_unknown", evidence(unknown.operationId, "outcome_unknown")), rejection("INVALID_TRANSITION"));
      assert.deepEqual(await claimRow(unknown.claimId), { state: "claim_unknown", event_seq: 2 }, "no refused attempt changed the claim");
      // the two authoritative resolutions
      const resolvedFailure = await outcome(unknown, "verified_uncharged_failure", evidence(unknown.operationId, "reconciled_uncharged_failure", {}, await decide(unknown, "reconciled_uncharged_failure")));
      assert.equal(resolvedFailure.claim.state, "verified_uncharged_failure"); assert.equal(resolvedFailure.claim.eventSeq, 3);
      const other = await claimFor("claim_unknown");
      const resolvedDelivery = await outcome(other, "consumed", delivered(other.operationId, "reconciled_delivered", await decide(other, "reconciled_delivered")));
      assert.equal(resolvedDelivery.claim.state, "consumed");
      // reconciliation kinds do not apply to a claim that was never unknown, and first-hand evidence has its own requirements
      const reserved = await claimFor("claim_reserved");
      await assert.rejects(outcome(reserved, "consumed", delivered(reserved.operationId, "reconciled_delivered")), rejection("EVIDENCE_INVALID"));
      await assert.rejects(outcome(reserved, "verified_uncharged_failure", evidence(reserved.operationId, "reconciled_uncharged_failure")), rejection("EVIDENCE_INVALID"));
      await assert.rejects(outcome(reserved, "consumed", evidence(reserved.operationId, "persisted_delivered", { manifest: true })), rejection("EVIDENCE_INVALID"), "persisted delivery without verified rights");
      await assert.rejects(outcome(reserved, "claim_unknown", evidence(reserved.operationId, "verified_zero_charge_failure")), rejection("EVIDENCE_INVALID"), "an uncharged failure is not an unknown outcome");
      assert.equal((await outcome(reserved, "claim_unknown", evidence(reserved.operationId, "persistence_failed_under_review"))).claim.state, "claim_unknown");
    });

    await t.test("illegal edges are persisted INVALID_TRANSITION rejections that replay and never change the claim", async () => {
      for (const state of ["consumed", "verified_uncharged_failure"] as const) {
        const c = await claimFor(state), idempotencyKey = key("terminal"), ev = evidence(c.operationId, "outcome_unknown");
        const attempt = () => markPromoOutcome(pool, { userId: c.userId, claimId: c.claimId, idempotencyKey, outcome: "claim_unknown", evidence: ev });
        await assert.rejects(attempt(), rejection("INVALID_TRANSITION", false), state);
        await assert.rejects(attempt(), rejection("INVALID_TRANSITION", true), state + " replay");
        for (const o of ["consumed", "verified_uncharged_failure"] as const) await assert.rejects(markPromoOutcome(pool, { userId: c.userId, claimId: c.claimId, idempotencyKey: key("terminal-" + o), outcome: o, evidence: delivered(c.operationId, "persisted_delivered") }), rejection("INVALID_TRANSITION"), `${state} -> ${o}`);
        assert.equal((await claimRow(c.claimId)).state, state);
      }
      const eligible = await claimFor("eligible");
      await assert.rejects(markPromoOutcome(pool, { userId: eligible.userId, claimId: eligible.claimId, idempotencyKey: key("elig"), outcome: "consumed", evidence: delivered(eligible.operationId, "persisted_delivered") }), rejection("INVALID_TRANSITION"), "eligible cannot skip claim_reserved");
    });

    await t.test("ownership: a foreign or absent claim is the same NOT_FOUND and is never persisted; getPromoClaim is owner-scoped", async () => {
      const owner = await claimFor("claim_reserved"), stranger = await syntheticProfileWithWallet(client);
      const before = await count("ledger_commands");
      await assert.rejects(markPromoOutcome(pool, { userId: stranger, claimId: owner.claimId, idempotencyKey: key("foreign"), outcome: "consumed", evidence: delivered(owner.operationId, "persisted_delivered") }), code("NOT_FOUND"));
      await assert.rejects(markPromoOutcome(pool, { userId: stranger, claimId: randomUUID(), idempotencyKey: key("absent"), outcome: "consumed", evidence: delivered(owner.operationId, "persisted_delivered") }), code("NOT_FOUND"));
      assert.equal(await count("ledger_commands"), before, "NOT_FOUND is not persisted as a rejection");
      assert.equal((await claimRow(owner.claimId)).state, "claim_reserved");
      await assert.rejects(getPromoClaim(pool, stranger), code("NOT_FOUND"));
      assert.equal((await getPromoClaim(pool, owner.userId)).claimId, owner.claimId);
    });

    await t.test("a promo touches no wallet or ledger rows: row counts, bucket values, revisions and row versions are unchanged", async () => {
      const funded = await syntheticProfileWithWallet(client), source = await registerSyntheticGrantSource(client, "promo isolation source");
      await grantSyntheticCredits(pool, { userId: funded, grantSourceId: source, sourceRef: "promo-iso-grant", units: SYNTHETIC_GRANT_UNITS });
      const empty = await syntheticProfileWithWallet(client);
      const before = await ledgerSnapshot();
      const fundedOp = operation(), emptyOp = operation();
      const a = await claimPromo(pool, { userId: funded, operationId: fundedOp, idempotencyKey: key("iso-a") });
      const b = await claimPromo(pool, { userId: empty, operationId: emptyOp, idempotencyKey: key("iso-b") });
      await markPromoOutcome(pool, { userId: funded, claimId: a.claim.claimId, idempotencyKey: key("iso-a1"), outcome: "claim_unknown", evidence: evidence(fundedOp, "outcome_unknown") });
      const decisionA = await decide({ userId: funded, claimId: a.claim.claimId, operationId: fundedOp }, "reconciled_delivered");
      await markPromoOutcome(pool, { userId: funded, claimId: a.claim.claimId, idempotencyKey: key("iso-a2"), outcome: "consumed", evidence: delivered(fundedOp, "reconciled_delivered", decisionA) });
      await markPromoOutcome(pool, { userId: empty, claimId: b.claim.claimId, idempotencyKey: key("iso-b1"), outcome: "verified_uncharged_failure", evidence: evidence(emptyOp, "verified_zero_charge_failure") });
      await assert.rejects(claimPromo(pool, { userId: funded, operationId: operation(), idempotencyKey: key("iso-a3") }), rejection("PROMO_ALREADY_USED"));
      assert.deepEqual(await ledgerSnapshot(), before, "wallets (incl. xmin/revision), ledger entries, grant sources and quote tables are unchanged");
      assert.equal(before.wallets.find(w => w.user_id === funded)?.a, String(SYNTHETIC_GRANT_UNITS), "the funded balance is untouched by promo traffic");
    });

    await t.test("a profile with no wallet row yet gets only the empty all-zero wallet (needed for the command lock), never a balance", async () => {
      const { id } = await profileOnly();
      assert.equal((await client.query("SELECT count(*)::int n FROM vynvori_ledger.wallets WHERE user_id = $1", [id])).rows[0].n, 0);
      const entriesBefore = await count("ledger_entries");
      await claimPromo(pool, { userId: id, operationId: operation(), idempotencyKey: key("fresh-wallet") });
      const wallet = (await client.query("SELECT available_units::text a, reserved_units::text r, held_for_review_units::text h, consumed_units::text c, revision::text rev FROM vynvori_ledger.wallets WHERE user_id = $1", [id])).rows[0];
      assert.deepEqual(wallet, { a: "0", r: "0", h: "0", c: "0", rev: "0" });
      assert.equal(await count("ledger_entries"), entriesBefore);
    });

    await t.test("a guest (no profile) cannot claim: NOT_FOUND, and no claim, command or wallet row is left behind", async () => {
      const guest = randomUUID();
      const snapshot = async () => ({ claims: await count("promo_claims"), events: await count("promo_claim_events"), commands: await count("ledger_commands"), wallets: await count("wallets") });
      const before = await snapshot();
      await assert.rejects(claimPromo(pool, { userId: guest, operationId: operation(), idempotencyKey: key("guest") }), code("NOT_FOUND"));
      assert.deepEqual(await snapshot(), before);
      await assert.rejects(getPromoClaim(pool, guest), code("NOT_FOUND"));
      // DB level: no claim row without a verified profile, and no claim row for someone else's identity
      await assert.rejects(client.query("INSERT INTO vynvori_ledger.promo_claims(claim_id,user_id,issuer,subject,operation_id,state,event_seq) VALUES($1,$2,'https://synthetic.invalid',$3,$4,'eligible',0)", [randomUUID(), guest, "guest-" + guest, operation()]), anyOf("23000", "23503"), "no profile, no claim row");
      const a = await profileOnly(), b = await profileOnly();
      await assert.rejects(client.query("INSERT INTO vynvori_ledger.promo_claims(claim_id,user_id,issuer,subject,operation_id,state,event_seq) VALUES($1,$2,$3,$4,$5,'eligible',0)", [randomUUID(), a.id, b.issuer, b.subject, operation()]), sqlCode("23000"), "user_id must own the issuer and subject");
    });

    await t.test("the composite foreign key pins a claim to its verified identity: a claimed profile can be neither deleted nor re-keyed", async () => {
      const c = await claimFor("claim_reserved");
      await assert.rejects(client.query("DELETE FROM vynvori_identity.profiles WHERE id = $1", [c.userId]), sqlCode("23503"));
      await assert.rejects(client.query("UPDATE vynvori_identity.profiles SET subject = subject || '-moved' WHERE id = $1", [c.userId]), sqlCode("23503"), "re-keying the subject would free the unique index for a second claim");
      await assert.rejects(client.query("UPDATE vynvori_identity.profiles SET issuer = issuer || '/moved' WHERE id = $1", [c.userId]), sqlCode("23503"), "re-keying the issuer likewise");
      const unclaimed = await profileOnly();
      await client.query("UPDATE vynvori_identity.profiles SET subject = subject || '-moved' WHERE id = $1", [unclaimed.id]); // control: the FK only protects claimed profiles
    });

    await t.test("an operation id already bound to another claim is DUPLICATE_CAUSE (not persisted, nothing written for the loser)", async () => {
      const first = await claimFor("claim_reserved"), userId = await syntheticProfileWithWallet(client);
      const before = await count("promo_claims");
      await assert.rejects(claimPromo(pool, { userId, operationId: first.operationId, idempotencyKey: key("dup-op") }), code("DUPLICATE_CAUSE"));
      assert.equal(await count("promo_claims"), before);
      await assert.rejects(getPromoClaim(pool, userId), code("NOT_FOUND"));
      assert.equal((await claimPromo(pool, { userId, operationId: operation(), idempotencyKey: key("dup-op-retry") })).claim.state, "claim_reserved", "the identity can still claim with a fresh operation id");
    });

    await t.test("the SQL edge function equals PLANE_C_PROMO_GRAPH for all 25 state pairs", async () => {
      for (const from of STATES) for (const to of STATES) {
        const { rows } = await client.query("SELECT vynvori_ledger.promo_claim_edge_allowed($1, $2) AS ok", [from, to]);
        assert.equal(rows[0].ok, canTransitionPlaneCPromo(from, to), `${from} -> ${to}`);
      }
      assert.equal((await client.query("SELECT vynvori_ledger.promo_claim_edge_allowed('eligible', 'nonsense') AS ok")).rows[0].ok, false);
      assert.deepEqual([...STATES].sort(), ["claim_reserved", "claim_unknown", "consumed", "eligible", "verified_uncharged_failure"], "the graph still has the five states the 0004 CHECK knows");
    });

    await t.test("illegal graph edges are rejected at the database for every (claim state, target state) pair, whatever the evidence", async () => {
      const kinds = ["claim_requested", "persisted_delivered", "verified_zero_charge_failure", "outcome_unknown", "persistence_failed_under_review", "reconciled_delivered", "reconciled_uncharged_failure"];
      for (const from of STATES) {
        const c = await claimFor(from), seq = (await claimRow(c.claimId)).event_seq + 1;
        for (const to of STATES) {
          if (canTransitionPlaneCPromo(from, to)) continue;
          for (const kind of kinds) await assert.rejects(rawEvent(c, { seq, from, to, kind }), anyOf("23000", "23514"), `${from} -> ${to} (${kind}) is rejected by the trail trigger or the edge CHECK`);
        }
        assert.deepEqual(await claimRow(c.claimId), { state: from, event_seq: seq - 1 }, `${from} is unchanged`);
      }
    });

    await t.test("the evidence matrix is a database CHECK: every legal edge with every wrong evidence kind is rejected; each right kind is accepted", async () => {
      const kinds = ["claim_requested", "persisted_delivered", "verified_zero_charge_failure", "outcome_unknown", "persistence_failed_under_review", "reconciled_delivered", "reconciled_uncharged_failure", "vendor_charge_message"];
      const matrix: [PlaneCPromoState, PlaneCPromoState, string[]][] = [
        ["eligible", "claim_reserved", ["claim_requested"]], ["claim_reserved", "consumed", ["persisted_delivered"]], ["claim_reserved", "verified_uncharged_failure", ["verified_zero_charge_failure"]],
        ["claim_reserved", "claim_unknown", ["outcome_unknown", "persistence_failed_under_review"]], ["claim_unknown", "consumed", ["reconciled_delivered"]], ["claim_unknown", "verified_uncharged_failure", ["reconciled_uncharged_failure"]],
      ];
      for (const [from, to, accepted] of matrix) {
        const c = await claimFor(from), seq = (await claimRow(c.claimId)).event_seq + 1;
        // 0012: the reconciliation-binding BEFORE trigger runs ahead of the CHECK for the two reconciled_* kinds (no decision exists for them), so either refuses.
        for (const kind of kinds.filter(k => !accepted.includes(k))) await assert.rejects(rawEvent(c, { seq, from, to, kind }), kind.startsWith("reconciled_") ? anyOf("23000", "23514") : sqlCode("23514"), `${from} -> ${to} with ${kind}`);
        assert.deepEqual(await claimRow(c.claimId), { state: from, event_seq: seq - 1 });
        for (const kind of accepted) { // each accepted kind is exercised on its own fresh claim
          const fresh = await claimFor(from), freshSeq = (await claimRow(fresh.claimId)).event_seq + 1;
          const ref = kind.startsWith("reconciled_") ? await decide(fresh, kind as HoldResolutionOutcome) : undefined; // SA6: a reconciled event cites its recorded decision
          await rawEvent(fresh, { seq: freshSeq, from, to, kind, ...(ref === undefined ? {} : { ref }) });
          assert.deepEqual(await claimRow(fresh.claimId), { state: to, event_seq: freshSeq }, `${from} -> ${to} with ${kind}`);
        }
      }
    });

    await t.test("the trail must continue exactly: wrong from_state, skipped or repeated seq, foreign operation, unknown claim, a rejected or foreign command are all refused", async () => {
      const c = await claimFor("claim_reserved");
      await assert.rejects(rawEvent(c, { seq: 2, from: "claim_unknown", to: "consumed", kind: "reconciled_delivered" }), sqlCode("23000"), "from_state is not the claim's state");
      await assert.rejects(rawEvent(c, { seq: 3, from: "claim_reserved", to: "consumed", kind: "persisted_delivered" }), sqlCode("23000"), "skipped seq");
      await assert.rejects(rawEvent(c, { seq: 1, from: "claim_reserved", to: "consumed", kind: "persisted_delivered" }), sqlCode("23000"), "repeated seq");
      await assert.rejects(client.query("INSERT INTO vynvori_ledger.promo_claim_events(event_id,claim_id,user_id,operation_id,seq,from_state,to_state,evidence_kind,evidence_ref,command_id) VALUES($1,$2,$3,$4,2,'claim_reserved','consumed','persisted_delivered','raw-evidence',$5)",
        [randomUUID(), c.claimId, c.userId, "some-other-operation", await rawCommand(c.userId)]), sqlCode("23503"), "operation id is bound to the claim's by FK");
      await assert.rejects(rawEvent({ ...c, claimId: randomUUID() }, { seq: 2, from: "claim_reserved", to: "consumed", kind: "persisted_delivered" }), sqlCode("23000"), "unknown claim");
      const stranger = await syntheticProfileWithWallet(client);
      await assert.rejects(rawEvent(c, { seq: 2, from: "claim_reserved", to: "consumed", kind: "persisted_delivered", commandId: await rawCommand(stranger) }), anyOf("23000", "23503"), "a command of another user");
      const rejectedCommand = randomUUID();
      await client.query("INSERT INTO vynvori_ledger.ledger_commands(command_id,scope,idempotency_key,request_sha256,user_id,command_kind,outcome,rejection_code) VALUES($1,$2,$3,$4,$5,'promo_outcome','rejected','PROMO_ALREADY_USED')",
        [rejectedCommand, `${c.userId}:promo_outcome`, "raw-rejected-" + randomUUID(), "b".repeat(64), c.userId]);
      await assert.rejects(rawEvent(c, { seq: 2, from: "claim_reserved", to: "consumed", kind: "persisted_delivered", commandId: rejectedCommand }), sqlCode("23000"), "a rejected command is not an applied one");
      const commandId = await rawCommand(c.userId);
      await rawEvent(c, { seq: 2, from: "claim_reserved", to: "consumed", kind: "persisted_delivered", commandId });
      await assert.rejects(rawEvent(c, { seq: 3, from: "consumed", to: "claim_unknown", kind: "outcome_unknown" }), anyOf("23000", "23514"), "no event leaves a terminal state");
      const unknown = await claimFor("claim_unknown");
      await assert.rejects(client.query("INSERT INTO vynvori_ledger.promo_claim_events(event_id,claim_id,user_id,operation_id,seq,from_state,to_state,evidence_kind,evidence_ref,command_id) VALUES($1,$2,$3,$4,3,'claim_unknown','consumed','reconciled_delivered','raw-evidence',$5)",
        [randomUUID(), unknown.claimId, unknown.userId, unknown.operationId, commandId]), anyOf("23000", "23503"), "a command of another user cannot be reused");
    });

    await t.test("0010 binds every event to its command KIND: seq 1 needs an applied promo_claim command, every later event (reconciled_* included) an applied promo_outcome command; any other kind is refused and changes nothing", async () => {
      const bound = (e: unknown) => (e as { code?: string; message?: string }).code === "23000" && /must be written by a promo_claim command/.test((e as { message?: string }).message ?? "");
      const first = await claimFor("eligible");
      // Commands of the wrong kind: a later-event kind for seq 1, a made-up kind, and the kind of an unrelated ledger command.
      for (const kind of ["promo_outcome", "raw_promo_probe", "quote_issue", "promo_claims"]) {
        await assert.rejects(rawEvent(first, { seq: 1, from: "eligible", to: "claim_reserved", kind: "claim_requested", commandId: await rawCommand(first.userId, kind) }), bound, `seq 1 cited a ${kind} command`);
      }
      assert.deepEqual(await claimRow(first.claimId), { state: "eligible", event_seq: 0 }, "no refused event moved the claim");
      await rawEvent(first, { seq: 1, from: "eligible", to: "claim_reserved", kind: "claim_requested", commandId: await rawCommand(first.userId, "promo_claim") });
      assert.deepEqual(await claimRow(first.claimId), { state: "claim_reserved", event_seq: 1 }, "a promo_claim command backs the first event");

      const reserved = await claimFor("claim_reserved");
      for (const kind of ["promo_claim", "raw_promo_probe", "quote_issue", "promo_outcomes"]) {
        for (const [to, evidenceKind] of [["consumed", "persisted_delivered"], ["verified_uncharged_failure", "verified_zero_charge_failure"], ["claim_unknown", "outcome_unknown"]] as const) {
          await assert.rejects(rawEvent(reserved, { seq: 2, from: "claim_reserved", to, kind: evidenceKind, commandId: await rawCommand(reserved.userId, kind) }), bound, `claim_reserved -> ${to} cited a ${kind} command`);
        }
      }
      assert.deepEqual(await claimRow(reserved.claimId), { state: "claim_reserved", event_seq: 1 });
      await rawEvent(reserved, { seq: 2, from: "claim_reserved", to: "claim_unknown", kind: "persistence_failed_under_review", commandId: await rawCommand(reserved.userId, "promo_outcome") });

      // The reconciliation kinds are bound to the kind as well (the actor behind them stays M6b/M8a's, see the ADR S12 addendum).
      for (const [to, evidenceKind] of [["consumed", "reconciled_delivered"], ["verified_uncharged_failure", "reconciled_uncharged_failure"]] as const) {
        const unknown = await claimFor("claim_unknown");
        await assert.rejects(rawEvent(unknown, { seq: 3, from: "claim_unknown", to, kind: evidenceKind, commandId: await rawCommand(unknown.userId, "promo_claim") }), bound, `${evidenceKind} cited a promo_claim command`);
        assert.deepEqual(await claimRow(unknown.claimId), { state: "claim_unknown", event_seq: 2 });
        await rawEvent(unknown, { seq: 3, from: "claim_unknown", to, kind: evidenceKind, commandId: await rawCommand(unknown.userId, "promo_outcome"), ref: await decide(unknown, evidenceKind) });
        assert.equal((await claimRow(unknown.claimId)).state, to);
      }

      // Rejected and foreign commands of the right kind are still refused (0004 check, which runs first), and the failing statement leaves nothing behind.
      const other = await claimFor("claim_reserved"), stranger = await syntheticProfileWithWallet(client);
      await assert.rejects(rawEvent(other, { seq: 2, from: "claim_reserved", to: "consumed", kind: "persisted_delivered", commandId: await rawCommand(stranger, "promo_outcome") }), anyOf("23000", "23503"), "a promo_outcome command of another user");
      assert.deepEqual(await claimRow(other.claimId), { state: "claim_reserved", event_seq: 1 });

      // Everything written in this file honours the binding, for every claim and every state.
      const kinds = (await client.query(`SELECT e.seq, c.command_kind, count(*)::int AS n FROM vynvori_ledger.promo_claim_events e JOIN vynvori_ledger.ledger_commands c ON c.command_id = e.command_id AND c.user_id = e.user_id GROUP BY e.seq, c.command_kind ORDER BY e.seq, c.command_kind`)).rows as { seq: number; command_kind: string; n: number }[];
      assert.ok(kinds.length > 0);
      for (const row of kinds) assert.equal(row.command_kind, row.seq === 1 ? "promo_claim" : "promo_outcome", `seq ${row.seq} is backed by ${row.command_kind}`);
    });

    await t.test("0010 does not change the library paths: claimPromo and markPromoOutcome still complete every legal edge, replay, and persist business rejections", async () => {
      const userId = await syntheticProfileWithWallet(client), operationId = operation();
      const { claim } = await claimPromo(pool, { userId, operationId, idempotencyKey: key("bind-claim") });
      const moved = await markPromoOutcome(pool, { userId, claimId: claim.claimId, idempotencyKey: key("bind-outcome"), outcome: "claim_unknown", evidence: evidence(operationId, "outcome_unknown") });
      assert.equal(moved.claim.state, "claim_unknown");
      const decisionId = await decide({ userId, claimId: claim.claimId, operationId }, "reconciled_delivered");
      const resolved = await markPromoOutcome(pool, { userId, claimId: claim.claimId, idempotencyKey: key("bind-reconcile"), outcome: "consumed", evidence: delivered(operationId, "reconciled_delivered", decisionId) });
      assert.deepEqual([resolved.claim.state, resolved.claim.eventSeq, resolved.replayed], ["consumed", 3, false]);
      const rows = (await client.query(`SELECT e.seq, c.command_kind FROM vynvori_ledger.promo_claim_events e JOIN vynvori_ledger.ledger_commands c ON c.command_id = e.command_id WHERE e.claim_id = $1 ORDER BY e.seq`, [claim.claimId])).rows;
      assert.deepEqual(rows, [{ seq: 1, command_kind: "promo_claim" }, { seq: 2, command_kind: "promo_outcome" }, { seq: 3, command_kind: "promo_outcome" }]);
    });

    await t.test("claim state changes only through event inserts: direct UPDATE, a depth-2 TEMP-trigger UPDATE, DELETE and TRUNCATE are all rejected, even for a superuser", async () => {
      const c = await claimFor("claim_reserved");
      for (const sql of [
        `UPDATE vynvori_ledger.promo_claims SET state = 'consumed', event_seq = 2 WHERE claim_id = '${c.claimId}'`,
        `UPDATE vynvori_ledger.promo_claims SET state = 'claim_unknown' WHERE claim_id = '${c.claimId}'`,
        `UPDATE vynvori_ledger.promo_claims SET operation_id = 'stolen-op' WHERE claim_id = '${c.claimId}'`,
        `UPDATE vynvori_ledger.promo_claims SET issuer = 'https://other.invalid' WHERE claim_id = '${c.claimId}'`,
      ]) await assert.rejects(client.query(sql), sqlCode("23000"), sql);
      await assert.rejects(client.query(`UPDATE vynvori_ledger.promo_claims SET state = 'eligible', event_seq = 0 WHERE claim_id = '${c.claimId}'`), (e: unknown) => ["23000", "23514"].includes((e as { code?: string }).code ?? ""), "back to eligible");
      // The depth check alone is bypassable by a trigger on a role-owned TEMP table (ADR-0021 D3, S2 addendum). The content check is not.
      await client.query("CREATE TEMP TABLE promo_exploit(x int)");
      await client.query(`CREATE FUNCTION pg_temp.promo_exploit_fn() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN UPDATE vynvori_ledger.promo_claims SET state = 'consumed', event_seq = 2 WHERE claim_id = '${c.claimId}'; RETURN NEW; END $$`);
      await client.query("CREATE TRIGGER promo_exploit_tg AFTER INSERT ON promo_exploit FOR EACH ROW EXECUTE FUNCTION pg_temp.promo_exploit_fn()");
      await assert.rejects(client.query("INSERT INTO promo_exploit VALUES (1)"), (e: unknown) => sqlCode("23000")(e) && /next recorded event/.test((e as Error).message), "depth 2 reaches the guard, which still demands a matching recorded event");
      await client.query("DROP TABLE promo_exploit"); await client.query("DROP FUNCTION IF EXISTS pg_temp.promo_exploit_fn()");
      await assert.rejects(client.query(`DELETE FROM vynvori_ledger.promo_claims WHERE claim_id = '${c.claimId}'`), sqlCode("23000"));
      await assert.rejects(client.query("TRUNCATE vynvori_ledger.promo_claims CASCADE"), sqlCode("23000"));
      await assert.rejects(client.query("TRUNCATE vynvori_ledger.promo_claim_events"), sqlCode("23000"));
      await assert.rejects(client.query(`UPDATE vynvori_ledger.promo_claim_events SET evidence_ref = 'tampered' WHERE claim_id = '${c.claimId}'`), sqlCode("23000"), "events are append-only");
      await assert.rejects(client.query(`DELETE FROM vynvori_ledger.promo_claim_events WHERE claim_id = '${c.claimId}'`), sqlCode("23000"));
      assert.deepEqual(await claimRow(c.claimId), { state: "claim_reserved", event_seq: 1 }, "nothing above changed the claim");
      assert.equal((await client.query("SELECT count(*)::int n FROM vynvori_ledger.promo_claim_events WHERE claim_id = $1", [c.claimId])).rows[0].n, 1);
    });

    await t.test("a claim row is born eligible with no events; the stored state always equals the last event of its trail", async () => {
      const a = await profileOnly(), b = await profileOnly();
      for (const [state, seq] of [["consumed", 0], ["claim_reserved", 1], ["eligible", 1], ["claim_reserved", 0]] as const)
        await assert.rejects(client.query("INSERT INTO vynvori_ledger.promo_claims(claim_id,user_id,issuer,subject,operation_id,state,event_seq) VALUES($1,$2,$3,$4,$5,$6,$7)", [randomUUID(), a.id, a.issuer, a.subject, operation(), state, seq]), (e: unknown) => ["23000", "23514"].includes((e as { code?: string }).code ?? ""), `${state}/${seq}`);
      await assert.rejects(client.query("INSERT INTO vynvori_ledger.promo_claims(claim_id,user_id,issuer,subject,operation_id,state,event_seq) VALUES($1,$2,$3,$4,'bad op id!','eligible',0)", [randomUUID(), b.id, b.issuer, b.subject]), sqlCode("23514"), "operation id shape");
      const { rows } = await client.query(`SELECT c.claim_id FROM vynvori_ledger.promo_claims c
        LEFT JOIN LATERAL (SELECT e.to_state, e.seq FROM vynvori_ledger.promo_claim_events e WHERE e.claim_id = c.claim_id ORDER BY e.seq DESC LIMIT 1) last ON true
        WHERE c.state IS DISTINCT FROM coalesce(last.to_state, 'eligible') OR c.event_seq IS DISTINCT FROM coalesce(last.seq, 0)`);
      assert.deepEqual(rows, [], "every claim's state and event_seq equal the last event of its trail");
    });

    await t.test("every promo command takes the wallet row lock FOR UPDATE before it reads or writes anything else (ADR-0021 D10; S13: inside the definer command)", async () => {
      // (1) static: each command function calls the lock-taking helper before its first statement on a promo or identity table.
      for (const fn of ["ledger_command_promo_claim", "ledger_command_promo_outcome"]) {
        const src = (await client.query("SELECT prosrc FROM pg_proc WHERE pronamespace = 'vynvori_ledger'::regnamespace AND proname = $1", [fn])).rows[0].prosrc as string;
        const begin = src.indexOf("ledger_command_begin("), firstTable = src.search(/FROM vynvori_(ledger\.promo_claims|identity\.profiles)/);
        assert.ok(begin > 0 && firstTable > begin, `${fn} locks the wallet (ledger_command_begin) before its first promo or identity read`);
      }
      // (2) behavioural: while another transaction holds the claimant's wallet row lock, a promo command waits at the lock and, with a short
      // lock_timeout, fails TRANSIENT having recorded nothing (no command row, no claim, no event).
      const shortLock = {
        query: (text: string, values?: unknown[]) => pool.query(text, values),
        acquire: async () => { const c = await pool.connect(); return { query: (text: string, values?: unknown[]) => c.query(text.replace(/lock_timeout = '\d+ms'/, "lock_timeout = '300ms'"), values), release: (destroy?: boolean) => c.release(destroy) }; },
      };
      const userId = await syntheticProfileWithWallet(client), op = operation();
      const holder = await pool.connect();
      try {
        await holder.query("BEGIN");
        await holder.query("SELECT 1 FROM vynvori_ledger.wallets WHERE user_id = $1 FOR UPDATE", [userId]);
        await assert.rejects(claimPromo(shortLock, { userId, operationId: op, idempotencyKey: key("lock-claim") }), code("TRANSIENT"));
        assert.equal((await client.query("SELECT count(*)::int n FROM vynvori_ledger.ledger_commands WHERE user_id = $1", [userId])).rows[0].n, 0, "nothing recorded while the wallet lock was held");
        await assert.rejects(getPromoClaim(pool, userId), code("NOT_FOUND"));
      } finally { await holder.query("ROLLBACK").catch(() => undefined); holder.release(); }
      const { claim } = await claimPromo(pool, { userId, operationId: op, idempotencyKey: key("lock-claim") });
      const holder2 = await pool.connect();
      try {
        await holder2.query("BEGIN");
        await holder2.query("SELECT 1 FROM vynvori_ledger.wallets WHERE user_id = $1 FOR UPDATE", [userId]);
        await assert.rejects(markPromoOutcome(shortLock, { userId, claimId: claim.claimId, idempotencyKey: key("lock-outcome"), outcome: "consumed", evidence: delivered(op, "persisted_delivered") }), code("TRANSIENT"));
        assert.equal((await getPromoClaim(pool, userId)).state, "claim_reserved", "the outcome was not applied while the lock was held");
      } finally { await holder2.query("ROLLBACK").catch(() => undefined); holder2.release(); }
    });

    await t.test("S13: raw writers cannot forge a promo trail: with every raw privilege a non-owner role is refused for the two command kinds, a claim row and an event; EXECUTE alone is enough to run a command", async () => {
      const attacker = "m7_promo_atk_" + randomBytes(6).toString("hex"), customer = "m7_promo_cus_" + randomBytes(6).toString("hex"), system = "m7_promo_sys_" + randomBytes(6).toString("hex");
      extraRoles.push(attacker, customer, system);
      for (const r of [attacker, customer, system]) await client.query(`CREATE ROLE "${r}" NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB`);
      for (const sql of [
        `GRANT USAGE ON SCHEMA vynvori_ledger, vynvori_identity TO "${attacker}", "${customer}", "${system}"`,
        // the attacker holds EVERY raw privilege the pre-S13 runtime role needed, plus the profile read
        `GRANT SELECT ON vynvori_identity.profiles TO "${attacker}"`,
        `GRANT SELECT, INSERT ON vynvori_ledger.wallets, vynvori_ledger.ledger_commands, vynvori_ledger.promo_claims, vynvori_ledger.promo_claim_events TO "${attacker}"`,
        `GRANT UPDATE (user_id) ON vynvori_ledger.wallets TO "${attacker}"`,
        `GRANT UPDATE (state, event_seq) ON vynvori_ledger.promo_claims TO "${attacker}"`,
        // the customer and system callers hold EXECUTE on one command each, the wallet bootstrap, and the read-back
        `GRANT SELECT, INSERT ON vynvori_ledger.wallets TO "${customer}"`,
        `GRANT SELECT ON vynvori_ledger.promo_claims, vynvori_ledger.promo_claim_events TO "${customer}", "${system}"`,
        `GRANT EXECUTE ON FUNCTION vynvori_ledger.ledger_command_promo_claim(uuid, text, text) TO "${customer}"`,
        `GRANT EXECUTE ON FUNCTION vynvori_ledger.ledger_command_promo_outcome(uuid, text, uuid, text, text, text, text, boolean, boolean) TO "${system}"`,
      ]) await client.query(sql);
      const victim = await claimFor("claim_reserved"), fresh = await syntheticProfileWithWallet(client), op = operation();
      const strayOutcomeCommand = await rawCommand(victim.userId, "promo_outcome"); // an applied promo_outcome row that backs no event yet (written by the owner, as the fixture is)
      const atk = await ledgerPoolAs("promo", attacker, { max: 1 });
      try {
        const rawCmd = (userId: string, kind: string) => atk.query("INSERT INTO vynvori_ledger.ledger_commands(command_id,scope,idempotency_key,request_sha256,user_id,command_kind,outcome) VALUES($1,$2,$3,$4,$5,$6,'applied')",
          [randomUUID(), `${userId}:${kind}`, "atk-" + randomUUID(), "a".repeat(64), userId, kind]);
        await assert.rejects(rawCmd(fresh, "promo_claim"), sqlCode("23000"), "a raw promo_claim command row, for ANY user");
        await assert.rejects(rawCmd(victim.userId, "promo_outcome"), sqlCode("23000"), "a raw promo_outcome command row");
        const freshIdentity = (await client.query("SELECT issuer, subject FROM vynvori_identity.profiles WHERE id = $1", [fresh])).rows[0];
        await assert.rejects(atk.query("INSERT INTO vynvori_ledger.promo_claims(claim_id,user_id,issuer,subject,operation_id,state,event_seq) VALUES($1,$2,$3,$4,$5,'eligible',0)", [randomUUID(), fresh, freshIdentity.issuer, freshIdentity.subject, operation()]), sqlCode("23000"), "a raw claim row would burn the identity's one promo");
        await assert.rejects(atk.query("INSERT INTO vynvori_ledger.promo_claim_events(event_id,claim_id,user_id,operation_id,seq,from_state,to_state,evidence_kind,evidence_ref,command_id) VALUES($1,$2,$3,$4,2,'claim_reserved','consumed','persisted_delivered','atk',$5)",
          [randomUUID(), victim.claimId, victim.userId, victim.operationId, strayOutcomeCommand]), (e: unknown) => sqlCode("23000")(e) && /definer command function of its kind/.test((e as Error).message), "an event citing a real applied promo_outcome command of the victim is still refused: the INSERT is not the command function's");
        assert.deepEqual(await claimRow(victim.claimId), { state: "claim_reserved", event_seq: 1 }, "nothing above changed the claim");
        assert.equal((await client.query("SELECT count(*)::int n FROM vynvori_ledger.promo_claims WHERE user_id = $1", [fresh])).rows[0].n, 0);
      } finally { await atk.end().catch(() => undefined); }
      const cus = await ledgerPoolAs("promo", customer, { max: 1 });
      try {
        const claimed = await claimPromo(cus, { userId: fresh, operationId: op, idempotencyKey: key("cus-claim") });
        assert.equal(claimed.claim.state, "claim_reserved", "EXECUTE on the one command (and the read-back) is enough to claim");
        await assert.rejects(claimPromo(cus, { userId: fresh, operationId: operation(), idempotencyKey: key("cus-again") }), rejection("PROMO_ALREADY_USED"));
        await assert.rejects(markPromoOutcome(cus, { userId: fresh, claimId: claimed.claim.claimId, idempotencyKey: key("cus-outcome"), outcome: "consumed", evidence: delivered(op, "persisted_delivered") }), (e: unknown) => e instanceof LedgerError && e.sqlstate === "42501", "the customer path cannot record an outcome");
        await assert.rejects(cus.query("INSERT INTO vynvori_ledger.promo_claim_events(event_id) VALUES(gen_random_uuid())"), sqlCode("42501"), "no raw INSERT privilege");
        await assert.rejects(cus.query("UPDATE vynvori_ledger.promo_claims SET state = 'consumed', event_seq = 2"), sqlCode("42501"));
        const sys = await ledgerPoolAs("promo", system, { max: 1 });
        try {
          await assert.rejects(claimPromo(sys, { userId: fresh, operationId: operation(), idempotencyKey: key("sys-claim") }), (e: unknown) => e instanceof LedgerError && (e.sqlstate === "42501" || e.code === "DATABASE_ERROR"), "the system path cannot claim");
          const done = await markPromoOutcome(sys, { userId: fresh, claimId: claimed.claim.claimId, idempotencyKey: key("sys-outcome"), outcome: "consumed", evidence: delivered(op, "persisted_delivered") });
          assert.equal(done.claim.state, "consumed", "EXECUTE on the one outcome command (and the read-back) is enough");
          await assert.rejects(sys.query("INSERT INTO vynvori_ledger.ledger_commands(command_id) VALUES(gen_random_uuid())"), sqlCode("42501"));
        } finally { await sys.end().catch(() => undefined); }
      } finally { await cus.end().catch(() => undefined); }
    });
  } finally {
    await pool.end().catch(() => undefined);
    for (const r of extraRoles) { await client.query(`DROP OWNED BY "${r}"`).catch(() => undefined); await client.query(`DROP ROLE IF EXISTS "${r}"`).catch(() => undefined); }
    await client.end().catch(() => undefined);
    await dropLedger("promo");
  }
});
