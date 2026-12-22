import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { MedusaPaymentStateV1 } from "@vynvori/contracts/commerce-internal";
import {
  FULFILMENT_COMMAND_PATH, FULFILMENT_SIGNATURE_HEADER, commandAudience, fulfilmentKeyRing, fulfilmentSkewSeconds, parseFulfilmentCommand, signFulfilment, updateAudience, verifyFulfilment,
  type FulfilmentCommandV1, type FulfilmentKeyRing, type FulfilmentStateV1,
} from "../src/fulfilment-signature";
import {
  fulfilmentMedusaClient, parseFulfilmentUpdate, receiveFulfilmentUpdate, reversalOf, reverseOrder, syncOpenReleases, syncRelease,
  type FulfilmentAnswer, type FulfilmentStorePort, type SyncDeps, type SyncEvidence, type SyncRelease, type UpdateReceiverDeps,
} from "../src/fulfilment-sync";

// M5 S12 (ADR-0031 S12 addendum): the signature core, the signed update receiver, the sync pass and the Medusa command client. Keys are
// random per run; every id, amount and tracking reference is SYNTHETIC. The database's own rules are tested in packages/db.
const NOW = Date.parse("2026-01-05T00:00:00.000Z"), SKEW = 60;
const ring = (id = "k1", key: Uint8Array = randomBytes(32)): FulfilmentKeyRing => ({ signingKeyId: id, keys: new Map([[id, new Uint8Array(key)]]) });
const bytes = (value: unknown) => Buffer.from(typeof value === "string" ? value : JSON.stringify(value), "utf8");

test("signature: the Medusa copy is byte-identical", () => {
  const root = new URL("../../../", import.meta.url);
  assert.equal(readFileSync(new URL("packages/commerce/src/fulfilment-signature.ts", root), "utf8"), readFileSync(new URL("apps/medusa/src/workflows/vynvori/fulfilment-signature.ts", root), "utf8"));
});

test("signature: bound to key, direction, audience, exact bytes and the time window", () => {
  const keys = ring(), body = bytes({ a: 1 }), audience = updateAudience("vynvori"), header = signFulfilment("update", audience, body, keys, NOW);
  const verify = (over: Partial<{ direction: "command" | "update"; audience: string; header: unknown; body: Uint8Array; keys: FulfilmentKeyRing; now: number; skew: number }> = {}) =>
    verifyFulfilment(over.direction ?? "update", over.audience ?? audience, "header" in over ? over.header : header, over.body ?? body, over.keys ?? keys, over.now ?? NOW, over.skew ?? SKEW);
  assert.equal(verify(), true);
  assert.equal(verify({ now: NOW + SKEW * 1000 }), true);
  assert.equal(verify({ now: NOW + (SKEW + 1) * 1000 }), false, "a replay after the window");
  assert.equal(verify({ now: NOW - (SKEW + 1) * 1000 }), false, "a timestamp from the future");
  assert.equal(verify({ direction: "command" }), false, "the same key bytes never cross directions");
  assert.equal(verify({ audience: updateAudience("memeskins") }), false, "another brand's deployment");
  assert.equal(verify({ body: bytes({ a: 2 }) }), false);
  assert.equal(verify({ keys: ring() }), false, "another key under the same id");
  assert.equal(verify({ keys: ring("k2") }), false, "an unknown key id");
  const [f, id, time, mac] = header.split(".");
  for (const bad of [undefined, null, "", [header], `${f}.${id}.${Number(time) + 1}.${mac}`, `v1.${id}.${time}.${mac}`, `${header}.x`, `${f}.${id}.${time}.${mac!.slice(1)}`, "x".repeat(300)]) assert.equal(verify({ header: bad }), false, String(bad));
  for (const skew of [0, -1, 3601, Number.NaN, 1.5]) assert.equal(verify({ skew }), false, `window ${skew}`);
});

test("key rings: exact shape, no default, and never a key shared with any other ring", () => {
  const key = randomBytes(32), encoded = key.toString("base64url"), json = (k: string) => JSON.stringify({ signingKeyId: "k1", keys: { k1: k } });
  const env = (over: Record<string, string | undefined> = {}) => ({ M5_FULFILMENT_UPDATE_KEYS_JSON: json(encoded), ...over });
  assert.ok(fulfilmentKeyRing(env(), "update"));
  assert.equal(fulfilmentKeyRing(env(), "command"), undefined, "each direction has its own variable");
  for (const over of [
    { M5_FULFILMENT_UPDATE_KEYS_JSON: undefined }, { M5_FULFILMENT_UPDATE_KEYS_JSON: "{" }, { M5_FULFILMENT_UPDATE_KEYS_JSON: json(randomBytes(31).toString("base64url")) },
    { M5_FULFILMENT_UPDATE_KEYS_JSON: JSON.stringify({ signingKeyId: "k2", keys: { k1: encoded } }) }, { M5_FULFILMENT_UPDATE_KEYS_JSON: JSON.stringify({ signingKeyId: "k1", keys: { k1: encoded }, extra: 1 }) },
    { M5_FULFILMENT_COMMAND_KEYS_JSON: json(encoded) }, { M5_FULFILMENT_COMMAND_KEYS_JSON: "{" }, { M1B_BRIDGE_PROOF_KEYS_JSON: JSON.stringify({ br: key.toString("base64") }) },
    { M4_EVENT_SIGNING_KEYS_JSON: json(encoded) }, { M4_QUOTE_SIGNING_KEYS_JSON: json(encoded) }, { M4_QUOTE_VERIFY_KEYS_JSON: json(encoded) }, { M1B_CREDENTIAL_KEYS_JSON: JSON.stringify({ cr: key.toString("base64") }) }, { M4_MEDUSA_SERVICE_PROOF_KEYS_JSON: JSON.stringify({ svc: key.toString("base64") }) },
  ]) assert.equal(fulfilmentKeyRing(env(over), "update"), undefined, Object.keys(over).join());
  assert.ok(fulfilmentKeyRing(env({ M5_FULFILMENT_COMMAND_KEYS_JSON: json(randomBytes(32).toString("base64url")) }), "update"));
  assert.equal(fulfilmentSkewSeconds({ M5_FULFILMENT_SIGNATURE_SKEW_SECONDS: "60" }), 60);
  for (const raw of [undefined, "", "0", "3601", "1.5", "60s", "-1"]) assert.equal(fulfilmentSkewSeconds({ M5_FULFILMENT_SIGNATURE_SKEW_SECONDS: raw }), undefined, String(raw));
});

// ---- fakes: a Medusa with one order and a store with the database's set rules --------------------------------------------------------------
const ORDER = "order_S12", LINE = "ordli_S12", TRACKING = "TRK-1";
const paid = (over: Partial<MedusaPaymentStateV1> = {}): MedusaPaymentStateV1 => ({
  medusaOrderId: ORDER, currency: "usd", orderTotalMinor: 4200, authorizedMinor: 4200, capturedMinor: 4200, refundedMinor: 0,
  captures: [{ amountMinor: 4200, createdAt: "2026-01-01T00:00:00.000Z", medusaPaymentId: "pay_1", medusaCaptureId: "cap_1" }], refunds: [],
  orderCanceled: false, disputeStatus: "none", fetchedAt: "2026-01-05T00:00:00.000Z", ...over } as MedusaPaymentStateV1);
const refund = (amountMinor: number) => ({ refundedMinor: amountMinor, refunds: [{ amountMinor, createdAt: "2026-01-02T00:00:00.000Z", medusaPaymentId: "pay_1", medusaRefundId: "ref_1" }] }) as Partial<MedusaPaymentStateV1>;

function world(initial: Partial<SyncRelease> = {}) {
  const release = { releaseId: randomUUID(), storefrontId: "vynvori", medusaOrderId: ORDER, medusaLineItemId: LINE, state: "released_to_partner", onHold: false, qaDecisionId: randomUUID(), releasedAt: "2026-01-01T00:00:00.000Z", ...initial };
  const w = {
    release, payment: paid() as MedusaPaymentStateV1 | "down" | "missing", flag: true as boolean | "throws", fulfilment: null as FulfilmentStateV1 | null,
    /** "down": the request never arrives. "lost": Medusa acts, the answer is lost. */
    medusa: "up" as "up" | "down" | "lost", storeDown: false, commands: [] as FulfilmentCommandV1[], events: new Map<string, SyncEvidence>(), reversals: [] as string[],
  };
  const has = (source: string, status: string, tracking?: string) => [...w.events.values()].some(e => e.source === source && e.status === status && (tracking === undefined || e.trackingRef === tracking));
  const settle = () => {
    const parcel = [...w.events.values()].find(e => e.source === "medusa" && e.status === "shipped")?.trackingRef ?? "none";
    if (release.state === "awaiting_dispatch" && ["handed_over", "in_transit", "delivered"].some(s => has("carrier", s, parcel))) release.state = "shipped";
    if (release.state === "shipped" && has("carrier", "delivered", parcel) && has("medusa", "delivered")) release.state = "delivered";
  };
  const snapshot = (): SyncRelease => {
    const refs = (statuses: string[]) => [...new Set([...w.events.values()].filter(e => e.source === "carrier" && statuses.includes(e.status)).map(e => e.trackingRef!))].sort();
    return { ...release, shippedTrackingRefs: refs(["handed_over", "in_transit", "delivered"]), deliveredTrackingRefs: refs(["delivered"]) };
  };
  const up = () => { if (w.storeDown) throw new Error("connection terminated"); };
  const store: FulfilmentStorePort = {
    async release(id) { up(); return id === release.releaseId ? snapshot() : null; },
    async openReleases(_limit, after) { up(); return after === null && !["delivered", "production_exception"].includes(release.state) ? [snapshot()] : []; },
    async recordEvidence(e) {
      up();
      if (e.releaseId !== release.releaseId || e.storefrontId !== release.storefrontId) throw Object.assign(new Error("NOT_FOUND"), { name: "FulfilmentError", code: "NOT_FOUND" });
      const key = `${e.source}:${e.eventId}`, prior = w.events.get(key);
      if (prior && JSON.stringify(prior) !== JSON.stringify(e)) throw Object.assign(new Error("REPLAY_CONTENT_MISMATCH"), { name: "FulfilmentError", code: "REPLAY_CONTENT_MISMATCH" });
      if (!prior) { w.events.set(key, e); settle(); }
      return { created: !prior, state: release.state };
    },
    async reverse({ reason }) { up(); w.reversals.push(reason); if (release.state !== "delivered") release.state = "production_exception"; return { moved: 1, alreadyStopped: 0, delivered: 0 }; },
  };
  const deps: SyncDeps = {
    payments: { async fetchPaymentState() { return w.payment === "down" ? { kind: "unavailable" } : w.payment === "missing" ? { kind: "not_found" } : { kind: "found", value: w.payment }; } } as SyncDeps["payments"],
    medusa: { async send(command): Promise<FulfilmentAnswer> {
      w.commands.push(command);
      if (w.medusa === "down") return { kind: "unavailable" };
      const at = "2026-01-03T00:00:00.000Z";
      if (command.command === "release") w.fulfilment ??= { fulfillmentId: "ful_1", createdAt: at, shippedAt: null, deliveredAt: null, canceledAt: null, trackingRef: null };
      if (command.command === "ship") w.fulfilment = { ...w.fulfilment!, shippedAt: at, trackingRef: command.trackingRef };
      if (command.command === "deliver") w.fulfilment = { ...w.fulfilment!, deliveredAt: at };
      return w.medusa === "lost" && command.command !== "read" ? { kind: "unavailable" } : { kind: "ok", fulfilment: w.fulfilment };
    } },
    store, releaseEnabled: () => { if (w.flag === "throws") throw new Error("flags"); return w.flag; },
  };
  const carrier = (status: "handed_over" | "in_transit" | "delivery_problem" | "delivered", trackingRef = TRACKING) =>
    store.recordEvidence({ source: "carrier", eventId: `${status}:${trackingRef}`, storefrontId: "vynvori", releaseId: release.releaseId, status, trackingRef, occurredAt: "2026-01-04T00:00:00.000Z" });
  const pass = () => syncRelease(deps, snapshot(), new AbortController().signal);
  return Object.assign(w, { deps, carrier, pass, sent: () => w.commands.map(c => c.command) });
}

test("sync: release once, ship after the carrier has the parcel, deliver after the carrier delivered; repeats command nothing", async () => {
  const w = world();
  assert.deepEqual(await w.pass(), { outcome: "synced", state: "released_to_partner" });
  assert.deepEqual(w.sent(), ["read", "release"]);
  assert.ok(parseFulfilmentCommand(JSON.parse(JSON.stringify(w.commands[1]))), "the command is one Medusa accepts");
  await w.pass();
  assert.deepEqual(w.sent(), ["read", "release", "read"], "a second pass only reads");
  await w.carrier("handed_over");
  await w.pass();
  assert.ok(!w.sent().includes("ship"), "never before staff recorded awaiting_dispatch");
  w.release.state = "awaiting_dispatch";
  assert.equal((await w.pass()).state, "shipped");
  await w.pass();
  assert.equal(w.sent().filter(c => c === "ship").length, 1);
  assert.ok(!w.sent().includes("deliver"));
  await w.carrier("delivered");
  assert.equal((await w.pass()).state, "delivered");
  assert.equal(w.sent().filter(c => c === "deliver").length, 1);
});

test("sync: no carrier evidence means no shipment, two parcels need a human, and a problem report is not a hand-over", async () => {
  const w = world({ state: "awaiting_dispatch" });
  await w.carrier("delivery_problem");
  assert.deepEqual(await w.pass(), { outcome: "synced", state: "awaiting_dispatch" });
  await w.carrier("handed_over", "TRK-1"); await w.carrier("handed_over", "TRK-2");
  assert.equal((await w.pass()).outcome, "tracking_ambiguous");
  assert.ok(!w.sent().includes("ship"));
});

test("sync: a carrier delivery of another parcel never delivers this one", async () => {
  const w = world({ state: "awaiting_dispatch" });
  await w.carrier("handed_over"); assert.equal((await w.pass()).state, "shipped");
  await w.carrier("delivered", "TRK-OTHER");
  assert.equal((await w.pass()).state, "shipped");
  assert.ok(!w.sent().includes("deliver"));
});

test("sync: hold, flag and payment each withhold a new fulfilment; a flag that throws is closed", async () => {
  for (const [outcome, change] of [
    ["withheld_hold", (w: ReturnType<typeof world>) => { w.release.onHold = true; }], ["withheld_flag", (w: ReturnType<typeof world>) => { w.flag = false; }], ["withheld_flag", (w: ReturnType<typeof world>) => { w.flag = "throws"; }],
    ["withheld_payment", (w: ReturnType<typeof world>) => { w.payment = paid({ capturedMinor: 0, captures: [] }); }], ["withheld_payment", (w: ReturnType<typeof world>) => { w.payment = paid({ disputeStatus: "unknown" } as never); }],
  ] as const) {
    const w = world(); change(w);
    assert.equal((await w.pass()).outcome, outcome);
    assert.deepEqual(w.sent(), ["read"]); assert.deepEqual(w.reversals, []);
  }
});

test("D9: any refund, a cancel or an open dispute stops the job before Medusa is asked for anything; unknown is not a dispute", async () => {
  for (const [state, reason] of [[paid(refund(100)), "PAYMENT_PARTIALLY_REFUNDED"], [paid(refund(4200)), "PAYMENT_REFUNDED"], [paid({ ...refund(100), orderCanceled: true }), "ORDER_CANCELED"], [paid({ disputeStatus: "open" } as never), "PAYMENT_DISPUTED"]] as const) {
    const w = world({ state: "printing" }); w.payment = state;
    assert.deepEqual(await w.pass(), { outcome: "reversed", state: "production_exception" });
    assert.deepEqual(w.reversals, [reason]); assert.deepEqual(w.commands, []);
  }
  assert.equal(reversalOf(paid({ disputeStatus: "unknown" } as never)), null);
});

test("late refund during fulfilment: a parcel under way is stopped and never marked shipped or delivered in Medusa by us", async () => {
  const w = world({ state: "awaiting_dispatch" });
  await w.pass(); await w.carrier("handed_over");
  w.payment = paid(refund(4200));
  assert.equal((await w.pass()).state, "production_exception");
  assert.ok(!w.sent().includes("ship"));
});

test("Medusa outage after release: nothing moves, nothing is repeated blindly, and the next pass finishes", async () => {
  const w = world(); w.payment = "down";
  assert.equal((await w.pass()).outcome, "medusa_unavailable"); assert.deepEqual(w.commands, []);
  w.payment = paid(); w.medusa = "down";
  assert.deepEqual(await w.pass(), { outcome: "medusa_unavailable", state: "released_to_partner" });
  assert.deepEqual(w.sent(), ["read"], "an unreadable Medusa gets no command");
  w.medusa = "lost";
  assert.equal((await w.pass()).outcome, "outcome_unknown");
  assert.equal(w.events.size, 0, "an unknown outcome is not evidence");
  w.medusa = "up";
  assert.equal((await w.pass()).outcome, "synced");
  assert.equal(w.sent().filter(c => c === "release").length, 1, "the read found the fulfilment, so no second release was sent");
  w.payment = "missing";
  assert.equal((await w.pass()).outcome, "order_missing");
});

test("Neon outage after Medusa acted: the pass fails loudly and the next one records the same fact without a second command", async () => {
  const w = world(), once = w.deps.medusa.send.bind(w.deps.medusa);
  const cut: SyncDeps = { ...w.deps, medusa: { async send(command, signal) { const answer = await once(command, signal); if (command.command === "release") w.storeDown = true; return answer; } } };
  assert.equal((await syncOpenReleases(cut, { pageSize: 10, maxPages: 1, maxConsecutiveFailures: 1, after: null, signal: new AbortController().signal })).status, "store_failed");
  assert.ok(w.fulfilment); assert.equal(w.events.size, 0);
  w.storeDown = false;
  assert.deepEqual(await syncOpenReleases(w.deps, { pageSize: 10, maxPages: 1, maxConsecutiveFailures: 1, after: null, signal: new AbortController().signal }), { status: "completed", seen: 1, outcomes: { synced: 1 }, next: null });
  assert.equal(w.sent().filter(c => c === "release").length, 1); assert.equal(w.events.size, 1);
});

test("open releases: pages forward, one bad release never stops the rest, a run of failures does, and `next` continues where it stopped", async () => {
  const w = world(), ids = [1, 2, 3, 4].map(() => randomUUID()).sort(), asked: (string | null)[] = [], bad = new Map<string, "typed" | "medusa" | "store">();
  const release = (releaseId: string): SyncRelease => ({ ...w.release, releaseId, shippedTrackingRefs: [], deliveredTrackingRefs: [] });
  const deps: SyncDeps = { ...w.deps,
    medusa: { async send(command, signal) { return bad.get(command.releaseId) === "medusa" ? { kind: "unavailable" } : w.deps.medusa.send(command, signal); } },
    store: { ...w.deps.store, async release(id) { return release(id); },
      async openReleases(limit, after) { asked.push(after); return ids.filter(id => after === null || id > after).slice(0, limit).map(release); },
      async recordEvidence(e) {
        if (bad.get(e.releaseId) === "typed") throw Object.assign(new Error("x"), { name: "FulfilmentError", code: "FULFILMENT_CONFLICT" });
        if (bad.get(e.releaseId) === "store") throw new Error("connection terminated");
        return { created: true, state: "released_to_partner" }; } } };
  const run = (over: object = {}) => syncOpenReleases(deps, { pageSize: 2, maxPages: 5, maxConsecutiveFailures: 2, after: null, signal: new AbortController().signal, ...over });
  bad.set(ids[0]!, "typed"); bad.set(ids[1]!, "medusa"); bad.set(ids[3]!, "store");
  assert.deepEqual(await run(), { status: "completed", seen: 4, outcomes: { "store_refused:FULFILMENT_CONFLICT": 1, medusa_unavailable: 1, synced: 1, store_failed: 1 }, next: null });
  assert.deepEqual(asked, [null, ids[1], ids[3]]);
  assert.deepEqual(await run({ maxPages: 1 }), { status: "page_limit", seen: 2, outcomes: { "store_refused:FULFILMENT_CONFLICT": 1, medusa_unavailable: 1 }, next: ids[1] });
  assert.equal((await run({ after: ids[1] })).seen, 2, "the next call starts after the page limit");
  bad.set(ids[2]!, "medusa");
  assert.deepEqual(await run(), { status: "medusa_unavailable", seen: 3, outcomes: { "store_refused:FULFILMENT_CONFLICT": 1, medusa_unavailable: 2 }, next: ids[2] });
  for (const over of [{ pageSize: 0 }, { maxPages: 0 }, { maxConsecutiveFailures: 0 }]) await assert.rejects(run(over), /Invalid sync options/);
});

test("a pass that holds an old copy reads the release again before each command: a new hold or a stopped job wins", async () => {
  for (const [outcome, change] of [["withheld_hold", (w: ReturnType<typeof world>) => { w.release.onHold = true; }], ["withheld_state", (w: ReturnType<typeof world>) => { w.release.state = "production_exception"; }]] as const) {
    for (const state of ["released_to_partner", "awaiting_dispatch"]) {
      const w = world({ state });
      if (state === "awaiting_dispatch") { w.fulfilment = { fulfillmentId: "ful_1", createdAt: "2026-01-03T00:00:00.000Z", shippedAt: null, deliveredAt: null, canceledAt: null, trackingRef: null }; await w.carrier("handed_over"); w.release.state = state; }
      const old = (await w.deps.store.release(w.release.releaseId))!;
      change(w);
      if (outcome === "withheld_state" && state === "awaiting_dispatch") w.deps.store.recordEvidence = async () => ({ created: false, state: "awaiting_dispatch" }); // the job stops between the store's answer and the command
      assert.equal((await syncRelease(w.deps, old, new AbortController().signal)).outcome, outcome, `${outcome} ${state}`);
      assert.deepEqual(w.sent(), ["read"]);
    }
  }
});

test("a shipment in Medusa without one tracking number is reported and not stored, so a corrected label still counts", async () => {
  const w = world({ state: "awaiting_dispatch" });
  await w.carrier("handed_over");
  w.fulfilment = { fulfillmentId: "ful_1", createdAt: "2026-01-03T00:00:00.000Z", shippedAt: "2026-01-03T00:00:00.000Z", deliveredAt: null, canceledAt: null, trackingRef: null };
  assert.deepEqual(await w.pass(), { outcome: "tracking_missing", state: "awaiting_dispatch" });
  assert.ok(!w.events.has("medusa:shipped:ful_1")); assert.ok(!w.sent().includes("ship"));
  w.fulfilment = { ...w.fulfilment, trackingRef: TRACKING };
  assert.equal((await w.pass()).state, "shipped");
});

test("a mistyped tracking number in Medusa is reported and never stored, so correcting it finishes the job", async () => {
  const w = world({ state: "awaiting_dispatch" });
  await w.carrier("handed_over");
  w.fulfilment = { fulfillmentId: "ful_1", createdAt: "2026-01-03T00:00:00.000Z", shippedAt: "2026-01-03T00:00:00.000Z", deliveredAt: null, canceledAt: null, trackingRef: "TRK-TYPO" };
  assert.deepEqual(await w.pass(), { outcome: "tracking_mismatch", state: "awaiting_dispatch" });
  assert.ok(!w.events.has("medusa:shipped:ful_1"));
  w.fulfilment = { ...w.fulfilment, trackingRef: TRACKING };
  assert.deepEqual(await w.pass(), { outcome: "synced", state: "shipped" });
});

test("reverseOrder: asks Medusa again, reverses on what it says, and an unreadable Medusa is an error, never `nothing to do`", async () => {
  const w = world({ state: "printing" }), signal = new AbortController().signal;
  assert.equal(await reverseOrder(w.deps, ORDER, signal), null); assert.deepEqual(w.reversals, []);
  w.payment = "down"; await assert.rejects(reverseOrder(w.deps, ORDER, signal), /unavailable/);
  w.payment = paid(refund(1)); assert.equal(await reverseOrder(w.deps, ORDER, signal), "PAYMENT_PARTIALLY_REFUNDED"); assert.deepEqual(w.reversals, ["PAYMENT_PARTIALLY_REFUNDED"]);
});

// ---- the signed inbound door ---------------------------------------------------------------------------------------------------------------
function door(w = world()) {
  const keyRing = ring();
  const deps: UpdateReceiverDeps = { keyRing, skewSeconds: SKEW, storefrontId: "vynvori", now: () => NOW, sync: w.deps };
  const update = (over: object = {}) => ({ schemaVersion: "commerce.fulfillment_updated.v1", eventId: "carrier-event-1", releaseId: w.release.releaseId, source: "carrier", status: "handed_over", trackingRef: TRACKING, occurredAt: "2026-01-04T00:00:00.000Z", ...over });
  const post = (value: unknown, o: { headers?: Record<string, string | null>; keys?: FulfilmentKeyRing; signedAt?: number; audience?: string; direction?: "command" | "update"; method?: string } = {}) => {
    const body = bytes(value), headers = new Headers({ "content-type": "application/json", [FULFILMENT_SIGNATURE_HEADER]: signFulfilment(o.direction ?? "update", o.audience ?? updateAudience("vynvori"), body, o.keys ?? keyRing, o.signedAt ?? NOW) });
    for (const [name, v] of Object.entries(o.headers ?? {})) if (v === null) headers.delete(name); else headers.set(name, v);
    const method = o.method ?? "POST";
    return receiveFulfilmentUpdate(deps, new Request("https://web.example.test/api/internal/commerce/events", { method, headers, ...(method === "POST" ? { body } : {}) })).then(r => r.status);
  };
  return { w, update, post };
}

test("receiver: a wrong signature, a replay outside the window, another brand, a browser and a bad envelope all fail before any state is read", async () => {
  const { w, update, post } = door();
  w.storeDown = true; // any state read would answer 503
  assert.equal(await post(update(), { keys: ring() }), 401);
  assert.equal(await post(update(), { headers: { [FULFILMENT_SIGNATURE_HEADER]: null } }), 401);
  assert.equal(await post(update(), { signedAt: NOW - (SKEW + 1) * 1000 }), 401);
  assert.equal(await post(update(), { audience: updateAudience("memeskins") }), 401);
  assert.equal(await post(update(), { direction: "command" }), 401);
  assert.equal(await post(update(), { headers: { cookie: "a=b" } }), 401);
  assert.equal(await post(update(), { headers: { origin: "https://web.example.test" } }), 401);
  assert.equal(await post(update(), { headers: { "content-type": "text/plain" } }), 415);
  assert.equal(await post(update({ pad: "x".repeat(5000) })), 413);
  assert.equal(await post(update(), { method: "GET" }), 405);
  for (const bad of ["{", "[]", update({ extra: 1 }), update({ status: "shipped" }), update({ trackingRef: null }), update({ source: "medusa" }), update({ occurredAt: "yesterday" }), update({ occurredAt: "2026-02-30T00:00:00.000Z" }), update({ eventId: "short" })]) assert.equal(await post(bad), 400, JSON.stringify(bad));
  assert.equal(w.events.size, 0); assert.deepEqual(w.commands, []);
  assert.ok(parseFulfilmentUpdate(update()));
});

test("receiver: duplicate and out-of-order carrier updates; the same id with other content is a conflict; another release is absent", async () => {
  const { w, update, post } = door();
  w.release.state = "awaiting_dispatch";
  assert.equal(await post(update({ eventId: "carrier-event-3", status: "delivered" })), 202, "delivered arrives first");
  assert.equal(w.release.state, "delivered", "both facts were there, so the pass finished the job");
  const events = w.events.size;
  assert.equal(await post(update({ eventId: "carrier-event-3", status: "delivered" })), 202);
  assert.equal(w.events.size, events, "a duplicate stores nothing");
  const commands = w.commands.length;
  assert.equal(await post(update({ eventId: "carrier-event-1", status: "handed_over" })), 202, "a stale status is accepted and stored");
  assert.equal(w.release.state, "delivered"); assert.equal(w.commands.length, commands, "and starts no pass");
  assert.equal(await post(update({ eventId: "carrier-event-3", status: "in_transit" })), 409);
  assert.equal(await post(update({ eventId: "carrier-event-9", releaseId: randomUUID() })), 404);
});

test("receiver: a Medusa update is only a hint; carrier evidence is acknowledged once stored even while Medusa is down", async () => {
  const { w, update, post } = door();
  const hint = update({ source: "medusa", status: null, trackingRef: null, eventId: "medusa-hint-1" });
  assert.equal(await post(hint), 202);
  assert.deepEqual([...w.events.keys()], ["medusa:created:ful_1"], "what is stored comes from the read, not from the message");
  w.medusa = "down";
  assert.equal(await post(hint), 503, "the sender may try again");
  assert.equal(await post(update()), 202);
  assert.ok(w.events.has("carrier:carrier-event-1"));
  w.storeDown = true;
  assert.equal(await post(update({ eventId: "carrier-event-2", status: "in_transit" })), 503, "never acknowledged when it was not stored");
});

// ---- the Medusa command client -----------------------------------------------------------------------------------------------------------------
test("client: one signed request, no redirect; only a well-formed 200 or a known 409 is an answer", async () => {
  const keyRing = ring(), origin = "http://127.0.0.1:9000", projectId = "synthetic-project";
  const command: FulfilmentCommandV1 = { schemaVersion: "fulfilment-command.v1", command: "release", storefrontId: "vynvori", releaseId: randomUUID(), medusaOrderId: ORDER, medusaLineItemId: LINE, qaDecisionId: randomUUID(), releasedAt: "2026-01-01T00:00:00.000Z" };
  const state: FulfilmentStateV1 = { fulfillmentId: "ful_1", createdAt: "2026-01-01T00:00:00.000Z", shippedAt: null, deliveredAt: null, canceledAt: null, trackingRef: null };
  let calls = 0;
  const run = (respond: (init: RequestInit) => Response | Promise<Response>, c: FulfilmentCommandV1 = command, identity = async () => "synthetic-iam") => fulfilmentMedusaClient({ deployment: "local", origin, projectId, keyRing }, identity, (async (url: URL, init: RequestInit) => {
    calls++;
    assert.equal(String(url), origin + FULFILMENT_COMMAND_PATH); assert.equal(init.redirect, "error"); assert.equal(init.method, "POST");
    const headers = init.headers as Record<string, string>;
    assert.equal(verifyFulfilment("command", commandAudience(origin, projectId), headers[FULFILMENT_SIGNATURE_HEADER], bytes(init.body as string), keyRing, NOW, SKEW), true);
    return respond(init);
  }) as unknown as typeof globalThis.fetch, () => NOW).send(c, new AbortController().signal);
  const json = (status: number, value: unknown) => () => new Response(JSON.stringify(value), { status });
  assert.deepEqual(await run(json(200, { kind: "ok", fulfilment: state })), { kind: "ok", fulfilment: state });
  assert.deepEqual(await run(json(200, { kind: "ok", fulfilment: null }), { ...command, command: "read", qaDecisionId: undefined, releasedAt: undefined } as never), { kind: "ok", fulfilment: null });
  assert.deepEqual(await run(json(409, { kind: "refused", code: "NOT_PAYABLE" })), { kind: "refused", code: "NOT_PAYABLE" });
  calls = 0;
  const unknown = [json(200, { kind: "ok", fulfilment: null }), json(200, { kind: "ok", fulfilment: { ...state, extra: 1 } }), json(409, { kind: "refused", code: "SOMETHING" }), json(404, {}), json(500, {}), json(503, {}),
    () => new Response("<html>", { status: 200 }), () => new Response("x".repeat(20000), { status: 200 }), () => { throw new Error("socket hang up"); }];
  for (const respond of unknown) assert.deepEqual(await run(respond), { kind: "unavailable" });
  assert.equal(calls, unknown.length, "never a retry");
  assert.deepEqual(await run(json(200, {}), command, async () => ""), { kind: "unavailable" });
  assert.equal(calls, unknown.length, "nothing is sent without a service identity");
  for (const bad of [{ deployment: "staging", origin }, { deployment: "local", origin: "https://medusa.example.test" }, { deployment: "staging", origin: "https://medusa.example.test" }, { deployment: "local", origin: origin + "/x" }] as const)
    assert.throws(() => fulfilmentMedusaClient({ projectId, keyRing, ...bad }, async () => "x"), /Invalid fulfilment client configuration/);
});
