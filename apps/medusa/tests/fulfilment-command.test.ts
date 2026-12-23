import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http";
import { POST, fulfilmentCommandSettings, resetFulfilmentCommandSettingsForTests } from "../src/api/vynvori/internal/fulfilment/command/route";
import { DISPUTE_MARKER_KEY } from "../src/payments/reconcile";
import { fulfilmentReleased, parseReleaseMarker } from "../src/workflows/vynvori/commerce-guards";
import { FULFILMENT_RELEASE_KEY, planDeliver, planRead, planRelease, planShip, refusalCodeOf } from "../src/workflows/vynvori/fulfilment-rules";
import { FULFILMENT_COMMAND_PATH, FULFILMENT_SIGNATURE_HEADER, commandAudience, parseFulfilmentCommand, signFulfilment, updateAudience, type FulfilmentCommandV1 } from "../src/workflows/vynvori/fulfilment-signature";
import { PERSONALIZATION_SETTINGS_KEY } from "../src/workflows/vynvori/personalization-settings";

// M5 S12 Medusa side (ADR-0031 S12 addendum): the pure rules and the signed route. SYNTHETIC ids, keys and amounts only. The workflows
// themselves run against a real Medusa in the commerce-surface harness (section 14).
const LINE = "ordli_1", RELEASE = randomUUID(), channels = new Map([["vynvori", "sc_vyn"], ["memeskins", "sc_meme"]]), NOW = new Date("2026-01-05T00:00:00.000Z");
const T = "2026-01-02T00:00:00.000Z";
// An order is payable only with a fresh, clear dispute check (payments P6). The window is SYNTHETIC and set for this process only.
process.env.PAYMENTS_DISPUTE_FRESH_SECONDS = "3600";
const checked = (status: string, checkedAt = "2026-01-04T23:59:00.000Z") => ({ [DISPUTE_MARKER_KEY]: { schemaVersion: "payments-dispute.v1", source: "stripe", status, checkedAt } });
type Row = Record<string, unknown>;
const order = (over: Row = {}): Row => ({
  id: "order_1", customer_id: "cus_1", sales_channel_id: "sc_vyn", region_id: "reg_1", currency_code: "usd", total: 42, status: "pending", canceled_at: null, created_at: T, metadata: { kept: "yes" }, shipping_methods: [], fulfillments: [],
  items: [{ id: LINE, variant_id: "variant_1", quantity: 2, unit_price: 21, is_custom_price: true, metadata: { vynvori: "personalized-line.v1", storefrontId: "vynvori" } }, { id: "ordli_2", variant_id: "variant_2", quantity: 1, unit_price: 0, is_custom_price: false, metadata: null }],
  payment_collections: [{ payments: [{ id: "pay_1", amount: 42, canceled_at: null, metadata: checked("none"), captures: [{ id: "cap_1", amount: 42, created_at: T }], refunds: [] }] }], ...over });
const payments = (over: Row) => ({ payment_collections: [{ payments: [{ id: "pay_1", amount: 42, canceled_at: null, metadata: checked("none"), captures: [{ id: "cap_1", amount: 42, created_at: T }], refunds: [], ...over }] }] });
const fulfilment = (over: Row = {}): Row => ({ id: "ful_1", metadata: { [FULFILMENT_RELEASE_KEY]: RELEASE }, created_at: T, shipped_at: null, delivered_at: null, canceled_at: null, items: [{ line_item_id: LINE }], labels: [], ...over });
const base = { schemaVersion: "fulfilment-command.v1" as const, storefrontId: "vynvori", releaseId: RELEASE, medusaOrderId: "order_1", medusaLineItemId: LINE };
const release = { ...base, command: "release" as const, qaDecisionId: randomUUID(), releasedAt: T }, ship = { ...base, command: "ship" as const, trackingRef: "TRK-1" }, deliver = { ...base, command: "deliver" as const };
const code = (run: () => unknown) => { try { run(); } catch (error) { return refusalCodeOf(error); } return "ok"; };

test("release plan: one line, its whole quantity, and a marker the S6 guard accepts; earlier released lines are kept", () => {
  const plan = planRelease(order(), release, channels, NOW);
  assert.ok(plan.kind === "create");
  const metadata = { vynvori_release_v1: plan.marker };
  assert.equal(plan.quantity, 2); assert.equal(plan.previousMarker, null);
  assert.equal(fulfilmentReleased(metadata, [LINE]), true); assert.equal(fulfilmentReleased(metadata, [LINE, "ordli_2"]), false);
  const earlier = { ...parseReleaseMarker(metadata)!, releasedLineIds: ["ordli_9"] };
  const second = planRelease(order({ metadata: { vynvori_release_v1: earlier } }), release, channels, NOW);
  assert.ok(second.kind === "create"); assert.deepEqual(second.marker.releasedLineIds, ["ordli_9", LINE]); assert.deepEqual(second.previousMarker, earlier, "what the undo puts back");
  assert.equal(code(() => planRelease(order({ metadata: { vynvori_release_v1: { forged: true } } }), release, channels, NOW)), "ORDER_MISMATCH", "a malformed marker is not repaired");
});

test("release plan: idempotent on the release id, also after a cancel; another live fulfilment of the line refuses", () => {
  assert.equal(planRelease(order({ fulfillments: [fulfilment()] }), release, channels, NOW).kind, "exists");
  assert.equal(planRelease(order({ fulfillments: [fulfilment({ canceled_at: T })] }), release, channels, NOW).kind, "exists");
  assert.equal(code(() => planRelease(order({ fulfillments: [fulfilment({ metadata: null })] }), release, channels, NOW)), "ALREADY_FULFILLED");
  assert.equal(planRelease(order({ fulfillments: [fulfilment({ metadata: null, canceled_at: T })] }), release, channels, NOW).kind, "create");
  assert.equal(code(() => planRelease(order({ fulfillments: [fulfilment({ items: [{ line_item_id: "ordli_2" }] })] }), release, channels, NOW)), "ORDER_MISMATCH");
  assert.equal(code(() => planRead(order({ fulfillments: [fulfilment(), fulfilment({ id: "ful_2" })] }), base, channels)), "ORDER_MISMATCH");
});

test("payable: unpaid, partly captured, refunded in any part, cancelled or disputed orders are never released or shipped", () => {
  assert.equal(planRelease(order(), release, channels, NOW).kind, "create", "control: the same order, paid and clear, is released");
  assert.equal(planShip(order({ fulfillments: [fulfilment()] }), ship, channels, NOW).kind, "run", "control: and shipped");
  for (const [label, over] of [
    ["open dispute", payments({ metadata: checked("open") })], ["lost dispute", payments({ metadata: checked("lost") })], ["no dispute check", payments({ metadata: null })], ["stale dispute check", payments({ metadata: checked("none", T) })],
    ["unpaid", payments({ captures: [] })], ["partly captured", payments({ captures: [{ id: "cap_1", amount: 41, created_at: T }] })], ["partial refund", payments({ refunds: [{ id: "ref_1", amount: 1, created_at: T }] })],
    ["full refund", payments({ refunds: [{ id: "ref_1", amount: 42, created_at: T }] })], ["cancelled", { canceled_at: T }], ["cancelled status", { status: "canceled" }],
  ] as const) {
    assert.equal(code(() => planRelease(order(over), release, channels, NOW)), "NOT_PAYABLE", `release ${label}`);
    assert.equal(code(() => planShip(order({ ...over, fulfillments: [fulfilment()] }), ship, channels, NOW)), "NOT_PAYABLE", `ship ${label}`);
  }
});

test("target: a missing order, another brand's order or line and a stock line are one refusal", () => {
  for (const [label, row, target] of [
    ["no order", undefined, base], ["another brand's order", order({ sales_channel_id: "sc_meme" }), base], ["another brand asks", order(), { ...base, storefrontId: "memeskins" }],
    ["an unknown brand", order(), { ...base, storefrontId: "nobody" }], ["a stock line", order(), { ...base, medusaLineItemId: "ordli_2" }], ["no such line", order(), { ...base, medusaLineItemId: "ordli_9" }],
  ] as const) assert.equal(code(() => planRead(row, target, channels)), "NOT_FOUND", label);
  assert.equal(planRead(order(), base, channels), null);
});

test("ship and deliver: idempotent, in order, never over another tracking number and never on a cancelled fulfilment", () => {
  const shipped = fulfilment({ shipped_at: T, labels: [{ tracking_number: "TRK-1" }] });
  assert.equal(code(() => planShip(order(), ship, channels, NOW)), "NOT_FOUND");
  assert.deepEqual(planShip(order({ fulfillments: [fulfilment()] }), ship, channels, NOW), { kind: "run", fulfillmentId: "ful_1" });
  assert.deepEqual(planShip(order({ fulfillments: [shipped] }), ship, channels, NOW), { kind: "done" });
  assert.equal(code(() => planShip(order({ fulfillments: [shipped] }), { ...ship, trackingRef: "TRK-2" }, channels, NOW)), "TRACKING_MISMATCH");
  assert.equal(code(() => planShip(order({ fulfillments: [fulfilment({ canceled_at: T })] }), ship, channels, NOW)), "FULFILMENT_CANCELED");
  assert.equal(code(() => planDeliver(order({ fulfillments: [fulfilment()] }), deliver, channels)), "NOT_SHIPPED");
  assert.deepEqual(planDeliver(order({ fulfillments: [shipped] }), deliver, channels), { kind: "run", fulfillmentId: "ful_1" });
  assert.deepEqual(planDeliver(order({ fulfillments: [{ ...shipped, delivered_at: T }] }), deliver, channels), { kind: "done" });
  assert.equal(code(() => planDeliver(order({ fulfillments: [{ ...shipped, canceled_at: T }] }), deliver, channels)), "FULFILMENT_CANCELED");
  assert.equal(planRead(order({ fulfillments: [fulfilment({ shipped_at: T, labels: [{ tracking_number: "A" }, { tracking_number: "B" }] })] }), base, channels)!.trackingRef, null, "two numbers prove none");
});

test("commands: exact keys and values only", () => {
  for (const good of [{ ...base, command: "read" }, release, ship, deliver]) assert.ok(parseFulfilmentCommand(good));
  for (const bad of [null, [], { ...base, command: "cancel" }, { ...base, command: "toString" }, { ...ship, extra: 1 }, { ...ship, trackingRef: "a b" }, { ...release, releasedAt: "today" }, { ...release, qaDecisionId: "x" }, { ...deliver, medusaOrderId: "cart_1" }, { ...deliver, releaseId: "x" }])
    assert.equal(parseFulfilmentCommand(bad), null, JSON.stringify(bad));
});

// ---- the route -------------------------------------------------------------------------------------------------------------------------------
const ORIGIN = "http://127.0.0.1:9000", PROJECT = "synthetic-project", key = randomBytes(32);
const env = (over: Record<string, string | undefined> = {}) => ({ M2_ENV: "local", M1B_MEDUSA_ORIGIN: ORIGIN, M1B_MEDUSA_PROJECT_ID: PROJECT, M5_FULFILMENT_SIGNATURE_SKEW_SECONDS: "60",
  M5_FULFILMENT_COMMAND_KEYS_JSON: JSON.stringify({ signingKeyId: "k1", keys: { k1: key.toString("base64url") } }), ...over });

test("settings: no value has a default, and production is never configured", () => {
  assert.ok(fulfilmentCommandSettings(env()));
  for (const over of [{ M2_ENV: "production" }, { M2_ENV: undefined }, { M1B_MEDUSA_ORIGIN: undefined }, { M1B_MEDUSA_ORIGIN: ORIGIN + "/" }, { M1B_MEDUSA_PROJECT_ID: undefined }, { M5_FULFILMENT_SIGNATURE_SKEW_SECONDS: undefined }, { M5_FULFILMENT_COMMAND_KEYS_JSON: undefined }])
    assert.equal(fulfilmentCommandSettings(env(over)), null, JSON.stringify(over));
});

test("route: absent while closed and to every unsigned, stale, foreign or browser request; a signed read answers; an unreadable Medusa is unknown, not refused", async () => {
  const ring = { signingKeyId: "k1", keys: new Map([["k1", new Uint8Array(key)]]) }, audience = commandAudience(ORIGIN, PROJECT);
  let graph: () => Row[] = () => [order({ fulfillments: [fulfilment()] })], registered = true, reads = 0;
  const settings = { channelForStorefront: channels, sandbox: true, keyRing: ring, lockTimeoutSeconds: 5, lockTtlSeconds: 30 };
  const scope = { hasRegistration: (name: string) => registered && name === PERSONALIZATION_SETTINGS_KEY, resolve: (name: string) => name === PERSONALIZATION_SETTINGS_KEY ? settings : { graph: async () => { reads++; return { data: graph() }; } } };
  const call = async (command: unknown = { ...base, command: "read" }, o: { headers?: Row; at?: number; audience?: string; direction?: "command" | "update"; raw?: Buffer | null; url?: string } = {}) => {
    const body = Buffer.from(JSON.stringify(command)), out: { status: number; body: unknown } = { status: 0, body: null };
    const res = { setHeader() {}, status(s: number) { out.status = s; return res; }, json(b: unknown) { out.body = b; return res; } };
    const headers = { [FULFILMENT_SIGNATURE_HEADER]: signFulfilment(o.direction ?? "command", o.audience ?? audience, body, ring, o.at ?? Date.now()), ...o.headers };
    await POST({ scope, headers, originalUrl: o.url ?? FULFILMENT_COMMAND_PATH, is: () => true, rawBody: o.raw === undefined ? body : o.raw } as unknown as MedusaRequest, res as unknown as MedusaResponse);
    return out;
  };
  const saved = { ...process.env };
  try {
    for (const name of Object.keys(env())) delete process.env[name];
    resetFulfilmentCommandSettingsForTests();
    assert.equal((await call()).status, 404, "closed");
    Object.assign(process.env, env()); resetFulfilmentCommandSettingsForTests();
    registered = false; assert.equal((await call()).status, 404, "no personalization settings"); registered = true;
    for (const [label, o] of [["no signature", { headers: { [FULFILMENT_SIGNATURE_HEADER]: undefined } }], ["replay outside the window", { at: Date.now() - 120_000 }], ["another deployment", { audience: commandAudience(ORIGIN, "other") }],
      ["an update signature", { direction: "update" as const, audience: updateAudience("vynvori") }], ["a browser", { headers: { origin: ORIGIN } }], ["a cookie", { headers: { cookie: "a=b" } }], ["other bytes", { raw: Buffer.from("{}") }], ["no raw body", { raw: null }], ["a query string", { url: FULFILMENT_COMMAND_PATH + "?a=1" }]] as const)
      assert.deepEqual(await call(undefined, o), { status: 404, body: { code: "NOT_FOUND" } }, label);
    assert.equal(reads, 0, "nothing was read before a signature passed");
    assert.equal((await call({ ...base, command: "cancel" })).status, 400);
    assert.deepEqual(await call(), { status: 200, body: { kind: "ok", fulfilment: { fulfillmentId: "ful_1", createdAt: T, shippedAt: null, deliveredAt: null, canceledAt: null, trackingRef: null } } });
    graph = () => []; assert.deepEqual(await call(), { status: 409, body: { kind: "refused", code: "NOT_FOUND" } });
    graph = () => { throw new Error("connection terminated"); }; assert.deepEqual(await call(), { status: 503, body: { code: "UNAVAILABLE" } });
  } finally {
    for (const name of Object.keys(env())) if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name];
    resetFulfilmentCommandSettingsForTests();
  }
});

test("source: a fulfilment changes only through Medusa's own workflows, and the marker has one writer", () => {
  const code = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const workflow = code("../src/workflows/vynvori/fulfilment-release.ts");
  assert.doesNotMatch(workflow, /Modules\.FULFILLMENT|createFulfillment\(|updateFulfillment/);
  for (const name of ["createOrderFulfillmentWorkflow", "createOrderShipmentWorkflow", "markOrderFulfillmentAsDeliveredWorkflow"]) assert.match(workflow, new RegExp(`${name}\\.runAsStep`));
  assert.equal([...workflow.matchAll(/acquireLockStep\(/g)].length, 3); assert.equal([...workflow.matchAll(/releaseLockStep\(/g)].length, 3);
  const middleware = code("../src/api/middlewares.ts");
  assert.match(middleware, /\/vynvori\/internal\/fulfilment\/command[^}]*preserveRawBody: true/);
});

const _exhaustive: FulfilmentCommandV1["command"][] = ["read", "release", "ship", "deliver"];
void _exhaustive;
