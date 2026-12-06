import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http";
import { bridgeRequestProof, isBridgePath, isServicePath, serviceReadProof } from "../src/auth/medusa-proof";
import { verifyEventSignature, HINT_EVENT_NAMES, type EventKeyRing } from "../src/commerce/commerce-event-signature";
import { EVENT_SIGNATURE_HEADER, hintPublisherSettings, publishHint, resolveHintTarget, type PublishDeps, type PublishOutcome } from "../src/commerce/hint-publisher";
import { ORDER_READ_FIELDS, orderReadResponse, serviceReadSettings } from "../src/commerce/service-read";
import { POST as readOrder, resetServiceReadSettingsForTests } from "../src/api/vynvori/internal/orders/read/route";
import { POST as changedOrders, resetServiceChangedSettingsForTests } from "../src/api/vynvori/internal/orders/changed/route";
import { config as subscriberConfig } from "../src/subscribers/vynvori-commerce-hints";

// M4 S9 Medusa side (ADR-0030 D8 and the S9 service-read addendum). SYNTHETIC ids, keys and amounts only.
const ROOT = join(import.meta.dirname, "../../..");
const ORIGIN = "http://127.0.0.1:9000", PROJECT = "synthetic-project";
const serviceKey = randomBytes(32), bridgeKey = randomBytes(32);
const serviceEnv = (over: Record<string, string | undefined> = {}) => ({
  M2_ENV: "local", M1B_MEDUSA_ORIGIN: ORIGIN, M1B_MEDUSA_PROJECT_ID: PROJECT, M4_MEDUSA_SERVICE_PROOF_KEY_ID: "svc",
  M4_MEDUSA_SERVICE_PROOF_KEYS_JSON: JSON.stringify({ svc: serviceKey.toString("base64") }), M1B_BRIDGE_PROOF_KEYS_JSON: JSON.stringify({ br: bridgeKey.toString("base64") }), ...over,
});
const USER_ROUTES = ["/auth/customer/tcm/provision", "/auth/customer/tcm/exchange", "/auth/customer/tcm/owned", "/store/vynvori/carts",
  "/store/vynvori/carts/cart_1/personalized-lines", "/store/vynvori/carts/cart_1/shipping", "/store/vynvori/carts/cart_1/payment-session", "/store/vynvori/carts/cart_1/complete"];
const SERVICE_ROUTES = ["/vynvori/internal/orders/read", "/vynvori/internal/orders/changed"];

test("service proof and user-bridge proof never cross: different domain, prefix, key ring and paths, both copies identical", () => {
  assert.equal(readFileSync(join(ROOT, "apps/medusa/src/auth/medusa-proof.ts"), "utf8"), readFileSync(join(ROOT, "packages/commerce/src/medusa-proof-core.ts"), "utf8"));
  for (const path of SERVICE_ROUTES) { assert.equal(isServicePath(path), true, path); assert.equal(isBridgePath(path), false, path); }
  for (const path of USER_ROUTES) { assert.equal(isServicePath(path), false, path); assert.equal(isBridgePath(path), true, path); }
  // Worst case: the SAME key bytes under the same id in both rings. Domain separation alone must still refuse every crossing.
  const shared = { origin: ORIGIN, projectId: PROJECT, keyId: "k", keys: { k: serviceKey } };
  const service = serviceReadProof(shared), bridge = bridgeRequestProof(shared);
  const body = { orderId: "order_1" };
  for (const path of USER_ROUTES) {
    assert.throws(() => service.sign(path, body), /Invalid service request/, `a service proof cannot even be made for ${path}`);
    const userProof = bridge.sign(path, body, "tok");
    assert.equal(service.verify(userProof, SERVICE_ROUTES[0]!, body), false, `a user proof for ${path} never opens the service read`);
    assert.equal(service.verify(userProof, path, body), false);
  }
  for (const path of SERVICE_ROUTES) {
    assert.throws(() => bridge.sign(path, body, "tok"), /Invalid bridge request/, `a user proof cannot be made for ${path}`);
    const serviceProof = service.sign(path, body);
    assert.equal(service.verify(serviceProof, path, body), true);
    for (const userPath of USER_ROUTES) assert.equal(bridge.verify(serviceProof, userPath, body, "tok"), false, `a service proof never opens ${userPath}`);
    assert.equal(bridge.verify(serviceProof.replace(/^s1\./, "v1."), USER_ROUTES[3]!, body, "tok"), false, "re-labelling the prefix does not help");
    assert.equal(service.verify(serviceProof, path, { orderId: "order_2" }), false, "bound to the body");
    assert.equal(serviceReadProof({ ...shared, projectId: "other" }).verify(serviceProof, path, body), false, "bound to the project");
  }
  const stale = serviceReadProof(shared, () => Date.now() - 31_000).sign(SERVICE_ROUTES[0]!, body);
  assert.equal(service.verify(stale, SERVICE_ROUTES[0]!, body), false, "a 31 second old proof is refused");
});

test("service-read settings: off when unset; exact when set; a service key equal to a bridge or event key is refused", () => {
  assert.equal(serviceReadSettings({}), null);
  assert.ok(serviceReadSettings(serviceEnv()));
  assert.ok(serviceReadSettings(serviceEnv({ M4_EVENT_SIGNING_KEYS_JSON: JSON.stringify({ signingKeyId: "e1", keys: { e1: randomBytes(32).toString("base64url") } }) })), "a distinct event ring is fine");
  for (const over of [
    { M2_ENV: "production" }, { M1B_MEDUSA_ORIGIN: "http://10.0.0.1:9000" }, { M4_MEDUSA_SERVICE_PROOF_KEY_ID: undefined }, { M4_MEDUSA_SERVICE_PROOF_KEY_ID: "other" },
    { M4_MEDUSA_SERVICE_PROOF_KEYS_JSON: "{" }, { M4_MEDUSA_SERVICE_PROOF_KEYS_JSON: JSON.stringify({ svc: randomBytes(16).toString("base64") }) },
    { M1B_BRIDGE_PROOF_KEYS_JSON: JSON.stringify({ br: serviceKey.toString("base64") }) },
    // Security review MEDIUM-3: the same bytes under another spelling, or as an event-signing key, are refused too.
    { M1B_BRIDGE_PROOF_KEYS_JSON: JSON.stringify({ br: serviceKey.toString("base64url") }) },
    { M4_EVENT_SIGNING_KEYS_JSON: JSON.stringify({ signingKeyId: "e1", keys: { e1: serviceKey.toString("base64url") } }) },
    { M4_EVENT_SIGNING_KEYS_JSON: JSON.stringify({ signingKeyId: "e1" }) }, { M4_EVENT_SIGNING_KEYS_JSON: "{" },
  ]) assert.throws(() => serviceReadSettings(serviceEnv(over)), /Invalid service read configuration/, JSON.stringify(Object.keys(over)));
});

function orderRow(over: Record<string, unknown> = {}) {
  return {
    id: "order_1", customer_id: "cus_1", sales_channel_id: "sc_1", region_id: "reg_1", currency_code: "usd", total: 36.11, status: "pending", canceled_at: null,
    created_at: new Date("2026-12-06T10:05:00.000Z"), email: "synthetic@example.invalid", shipping_address: { first_name: "Synthetic", address_1: "1 Example St" },
    customer: { email: "synthetic@example.invalid", phone: "000" }, billing_address: { first_name: "Synthetic" },
    items: [{ id: "item_1", variant_id: "variant_1", quantity: 1, unit_price: 36.11, is_custom_price: true, title: "Synthetic tee",
      metadata: { vynvori: "personalized-line.v1", quoteId: "q", personalizationKey: "k", compositionVersionId: "v", sceneSha256: "s", storefrontId: "vynvori", note: "private text" } }],
    shipping_methods: [{ shipping_option_id: "so_1", name: "Synthetic shipping" }],
    payment_collections: [{ payments: [{ id: "pay_1", amount: 36.11, canceled_at: null, data: { client_secret: "SYNTHETIC" }, provider_id: "pp_x",
      captures: [{ id: "capt_1", amount: 36.11, created_at: new Date("2026-12-06T10:06:00.000Z") }], refunds: [] }] }],
    ...over,
  };
}

test("the read answers minimal fields only: ids, amounts and times; no email, address, name, provider data or free text", () => {
  for (const field of ORDER_READ_FIELDS) assert.doesNotMatch(field, /email|address|phone|name|provider|title|note|(^|\.)data$/i, field); // items.metadata is filtered to the personalized keys
  const response = orderReadResponse(orderRow(), new Date("2026-12-06T13:00:00.000Z"));
  const text = JSON.stringify(response);
  for (const leak of ["synthetic@example.invalid", "Synthetic", "Example St", "client_secret", "pp_x", "private text", "\"000\""]) assert.ok(!text.includes(leak), leak);
  assert.equal(response.order.lines[0]!.metadata!.unrecognized, true, "an unknown metadata key is reported, never by value");
  assert.equal(response.order.totalMinor, 3611);
  assert.equal(response.payment.capturedMinor, 3611);
  assert.equal(response.payment.disputeStatus, "unknown", "no dispute source: unknown, never none");
  assert.deepEqual(Object.keys(response.order).sort(), ["currency", "lines", "medusaCustomerId", "medusaOrderId", "medusaRegionId", "medusaSalesChannelId", "placedAt", "shippingOptionIds", "totalMinor"]);
  assert.throws(() => orderReadResponse(orderRow({ currency_code: "US" }), new Date()));
  assert.throws(() => orderReadResponse(orderRow({ items: [] }), new Date()));
});

type Captured = { status: number; body: unknown; headers: Record<string, string> };
type CallInput = { url: string; body: unknown; headers?: Record<string, string>; scope?: Record<string, unknown>; json?: boolean };
async function call(handler: (req: MedusaRequest, res: MedusaResponse) => Promise<unknown>, input: CallInput): Promise<Captured> {
  const out: Captured = { status: 0, body: undefined, headers: {} };
  const res = {
    setHeader(name: string, value: string) { out.headers[name.toLowerCase()] = value; },
    status(code: number) { out.status = code; return { json(body: unknown) { out.body = body; } }; },
  } as unknown as MedusaResponse;
  const req = {
    originalUrl: input.url, body: input.body, headers: { ...(input.headers ?? {}) }, is: (type: string) => (input.json === false ? false : type === "application/json"),
    scope: { resolve: (key: string) => { const value = input.scope?.[key]; if (!value) throw new Error(`unregistered ${key}`); return value; } },
  } as unknown as MedusaRequest;
  await handler(req, res);
  return out;
}
function withEnv(env: Record<string, string | undefined>) {
  const saved = { ...process.env };
  for (const key of Object.keys(process.env)) if (key.startsWith("M4_") || key.startsWith("M1B_") || key === "M2_ENV") delete process.env[key];
  for (const [key, value] of Object.entries(env)) if (value !== undefined) process.env[key] = value;
  return () => { process.env = saved; };
}

test("read route: every refusal is a bare 404 before any read; a valid service proof reads once; failures are 503", async () => {
  let restore = withEnv({});
  try {
    let reads = 0;
    const query = { graph: async (cfg: { filters: { id: string } }) => { reads++; return { data: cfg.filters.id === "order_1" ? [orderRow()] : [] }; } };
    const scope = { query };
    const service = serviceReadProof({ origin: ORIGIN, projectId: PROJECT, keyId: "svc", keys: { svc: serviceKey } });
    const bridge = bridgeRequestProof({ origin: ORIGIN, projectId: PROJECT, keyId: "br", keys: { br: bridgeKey } });
    const url = "/vynvori/internal/orders/read", body = { orderId: "order_1" };
    resetServiceReadSettingsForTests();
    assert.equal((await call(readOrder, { url, body, headers: { "x-vynvori-service": service.sign(url, body) }, scope })).status, 404, "unset settings: closed");
    restore(); restore = withEnv(serviceEnv()); resetServiceReadSettingsForTests();
    const good = () => ({ "x-vynvori-service": service.sign(url, body) });
    const refused: [string, CallInput][] = [
      ["query string", { url: `${url}?x=1`, body, headers: good(), scope }],
      ["cookie", { url, body, headers: { ...good(), cookie: "a=b" }, scope }],
      ["origin", { url, body, headers: { ...good(), origin: "https://evil.example" }, scope }],
      ["not JSON", { url, body, headers: good(), scope, json: false }],
      ["extra body key", { url, body: { ...body, email: "x" }, headers: good(), scope }],
      ["bad id", { url, body: { orderId: "cus_1" }, headers: good(), scope }],
      ["no proof", { url, body, scope }],
      ["user-bridge proof", { url, body, headers: { "x-vynvori-service": bridge.sign("/auth/customer/tcm/owned", body, "tok") }, scope }],
      ["proof for another order", { url, body, headers: { "x-vynvori-service": service.sign(url, { orderId: "order_2" }) }, scope }],
      ["proof for the other route", { url, body, headers: { "x-vynvori-service": service.sign("/vynvori/internal/orders/changed", body) }, scope }],
    ];
    for (const [name, input] of refused) {
      const result = await call(readOrder, input);
      assert.equal(result.status, 404, name); assert.deepEqual(result.body, { code: "NOT_FOUND" }, name);
    }
    assert.equal(reads, 0, "no refusal read anything");
    const found = await call(readOrder, { url, body, headers: good(), scope });
    assert.equal(found.status, 200); assert.equal((found.body as { kind: string }).kind, "found"); assert.equal(reads, 1);
    assert.equal(found.headers["cache-control"], "no-store");
    const missing = await call(readOrder, { url, body: { orderId: "order_9" }, headers: { "x-vynvori-service": service.sign(url, { orderId: "order_9" }) }, scope });
    assert.deepEqual([missing.status, missing.body], [200, { kind: "not_found" }]);
    const down = await call(readOrder, { url, body, headers: good(), scope: { query: { graph: async () => { throw new Error("db down"); } } } });
    assert.deepEqual([down.status, down.body], [503, { code: "UNAVAILABLE" }]);
    const malformed = await call(readOrder, { url, body, headers: good(), scope: { query: { graph: async () => ({ data: [orderRow({ total: "x" })] }) } } });
    assert.equal(malformed.status, 503, "a row that does not map is unavailable, never a partial answer");
  } finally { restore(); resetServiceReadSettingsForTests(); }
});

test("changed route: proof-bound cursor and page size, ids and times only, exact millisecond SQL, refusals are 404", async () => {
  const restore = withEnv(serviceEnv());
  try {
    resetServiceChangedSettingsForTests();
    const service = serviceReadProof({ origin: ORIGIN, projectId: PROJECT, keyId: "svc", keys: { svc: serviceKey } });
    const url = "/vynvori/internal/orders/changed";
    const calls: { sql: string; bindings: readonly unknown[] }[] = [];
    const knex = { raw: async (sql: string, bindings: readonly unknown[]) => { calls.push({ sql, bindings }); return { rows: [
      { id: "order_1", updated_ms: new Date("2026-12-06T10:00:00.001Z"), email: "synthetic@example.invalid" },
      { id: "order_2", updated_ms: new Date("2026-12-06T10:00:00.002Z") }, { id: "order_3", updated_ms: new Date("2026-12-06T10:00:00.003Z") }] }; } };
    const scope = { __pg_connection__: knex };
    const body = { afterUpdatedAt: "2026-12-06T09:00:00.000Z", afterId: "order_0", limit: "2", salesChannelId: "sc_01SYNTHETIC" };
    const ok = await call(changedOrders, { url, body, headers: { "x-vynvori-service": service.sign(url, body) }, scope });
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.body, { orders: [{ orderId: "order_1", updatedAt: "2026-12-06T10:00:00.001Z" }, { orderId: "order_2", updatedAt: "2026-12-06T10:00:00.002Z" }], hasMore: true });
    assert.deepEqual(calls[0]!.bindings, ["sc_01SYNTHETIC", "2026-12-06T09:00:00.000Z", "order_0", 3], "channel first, take + 1 to learn hasMore");
    assert.match(calls[0]!.sql, /o\.sales_channel_id = \?/, "only the deploy's own sales channel is listed");
    assert.match(calls[0]!.sql, /updated_ms < date_trunc\('milliseconds', \(SELECT COALESCE\(min\(xact_start\), statement_timestamp\(\)\) FROM pg_stat_activity/, "safe horizon: nothing at or after the oldest open transaction");
    assert.match(calls[0]!.sql, /\(updated_ms, id\) > \(\?::timestamptz, \?::text\)/);
    assert.match(calls[0]!.sql, /date_trunc\('milliseconds', GREATEST\(o\.updated_at/, "activity includes payments, captures and refunds");
    for (const table of ["order_payment_collection", "payment", "capture", "refund"]) assert.match(calls[0]!.sql, new RegExp(`\\b${table}\\b`));
    assert.doesNotMatch(calls[0]!.sql, /\$\d/, "knex raw binds with ?, never $n");
    assert.match(calls[0]!.sql, /ORDER BY updated_ms ASC, id ASC LIMIT \?$/);
    assert.match(calls[0]!.sql, /o\.deleted_at IS NULL/);
    assert.doesNotMatch(calls[0]!.sql, /\b(INSERT|UPDATE|DELETE|TRUNCATE)\b/i, "read-only");
    const first = { afterUpdatedAt: "", afterId: "", limit: "2", salesChannelId: "sc_01SYNTHETIC" };
    assert.equal((await call(changedOrders, { url, body: first, headers: { "x-vynvori-service": service.sign(url, first) }, scope })).status, 200);
    assert.deepEqual(calls[1]!.bindings, ["sc_01SYNTHETIC", 3], "the first page has no cursor");
    assert.doesNotMatch(calls[1]!.sql, /\?::timestamptz/);
    const before = calls.length;
    for (const bad of [{ ...body, limit: "0" }, { ...body, limit: "501" }, { ...body, afterId: "" }, { afterUpdatedAt: "", afterId: "order_1", limit: "2", salesChannelId: "sc_01SYNTHETIC" }, { ...body, afterUpdatedAt: "2026-12-06" }, { ...body, extra: "x" }, { ...body, salesChannelId: "" }, { ...body, salesChannelId: "sc_x' OR 1=1" }, { afterUpdatedAt: "", afterId: "", limit: "2" }]) {
      let status = 404;
      try { status = (await call(changedOrders, { url, body: bad, headers: { "x-vynvori-service": service.sign(url, bad as Record<string, string>) }, scope })).status; } catch { /* unsignable is refused too */ }
      assert.equal(status, 404, JSON.stringify(bad));
    }
    assert.equal((await call(changedOrders, { url, body, headers: { "x-vynvori-service": service.sign(url, { ...body, limit: "3" }) }, scope })).status, 404, "the page size is proof-bound");
    assert.equal((await call(changedOrders, { url, body, headers: { "x-vynvori-service": service.sign(url, { ...body, salesChannelId: "sc_01OTHERBRAND" }) }, scope })).status, 404, "the sales channel is proof-bound");
    assert.equal(calls.length, before, "no refusal queried");
    const broken = await call(changedOrders, { url, body, headers: { "x-vynvori-service": service.sign(url, body) }, scope: { __pg_connection__: { raw: async () => ({ rows: [{ id: "cus_1", updated_ms: new Date() }] }) } } });
    assert.equal(broken.status, 503, "a row that is not an order id is unavailable, never forwarded");
  } finally { restore(); resetServiceChangedSettingsForTests(); }
});

const eventKey = randomBytes(32).toString("base64url");
const hintEnv = (over: Record<string, string | undefined> = {}) => ({
  M2_ENV: "staging", M4_EVENT_RECEIVER_URL: "https://web.example.test/api/internal/commerce/events",
  M4_EVENT_SIGNING_KEYS_JSON: JSON.stringify({ signingKeyId: "e1", keys: { e1: eventKey } }), ...over,
});

test("hint settings: off when both unset; a partial or invalid value is an error, never a default", () => {
  assert.equal(hintPublisherSettings({}), null);
  assert.equal(hintPublisherSettings(hintEnv())!.receiverUrl, "https://web.example.test/api/internal/commerce/events");
  assert.ok(hintPublisherSettings(hintEnv({ M2_ENV: "local", M4_EVENT_RECEIVER_URL: "http://127.0.0.1:3000/api/internal/commerce/events" })));
  for (const over of [
    { M4_EVENT_RECEIVER_URL: undefined }, { M4_EVENT_SIGNING_KEYS_JSON: undefined }, { M4_EVENT_RECEIVER_URL: "http://web.example.test/x" },
    { M4_EVENT_RECEIVER_URL: "http://127.0.0.1:3000/x" }, { M4_EVENT_RECEIVER_URL: "https://user:pw@web.example.test/x" }, { M4_EVENT_RECEIVER_URL: "https://web.example.test/x?y=1" },
    { M4_EVENT_SIGNING_KEYS_JSON: JSON.stringify({ signingKeyId: "e1", keys: { e1: randomBytes(16).toString("base64url") } }) },
    { M4_EVENT_SIGNING_KEYS_JSON: JSON.stringify({ signingKeyId: "e2", keys: { e1: eventKey } }) },
    { M4_EVENT_SIGNING_KEYS_JSON: JSON.stringify({ signingKeyId: "e1", keys: { e1: eventKey }, extra: true }) },
  ]) assert.throws(() => hintPublisherSettings(hintEnv(over)), /Invalid event hint configuration/, JSON.stringify(over));
});

test("hint targets: each event maps to its order through ids only", async () => {
  const seen: { entity: string; fields: string[] }[] = [];
  const graph = async (cfg: { entity: string; fields: string[]; filters: Record<string, unknown> }) => {
    seen.push({ entity: cfg.entity, fields: cfg.fields });
    if (cfg.entity === "payment") return { data: [{ id: "pay_1", payment_collection: { order: { id: "order_1" } }, captures: [{ id: "capt_old", created_at: "2026-12-06T10:00:00Z" }, { id: "capt_new", created_at: "2026-12-06T11:00:00Z" }] }] };
    if (cfg.entity === "capture" || cfg.entity === "refund") return { data: [{ id: cfg.filters.id, payment: { payment_collection: { order: { id: "order_1" } } } }] };
    return { data: [] };
  };
  assert.deepEqual(await resolveHintTarget(graph, "order.placed", "order_1"), { orderId: "order_1", captureId: null });
  assert.deepEqual(await resolveHintTarget(graph, "order.canceled", "order_1"), { orderId: "order_1", captureId: null });
  assert.deepEqual(await resolveHintTarget(graph, "payment.captured", "pay_1"), { orderId: "order_1", captureId: "capt_new" });
  assert.deepEqual(await resolveHintTarget(graph, "payment.capture.created", "capt_1"), { orderId: "order_1", captureId: "capt_1" });
  assert.deepEqual(await resolveHintTarget(graph, "payment.refund.created", "ref_1"), { orderId: "order_1", captureId: null });
  assert.equal(await resolveHintTarget(graph, "order.placed", "cart_1"), null, "an order event must carry an order id");
  assert.equal(await resolveHintTarget(graph, "order.placed", "order_1; x"), null);
  assert.equal(await resolveHintTarget(async () => ({ data: [] }), "payment.capture.created", "capt_x"), null, "unresolvable: nothing to send");
  for (const { fields } of seen) for (const field of fields) assert.match(field, /(^|\.)(id|created_at)$/, `ids and times only: ${field}`);
  assert.deepEqual([...(subscriberConfig.event as string[])].sort(), [...HINT_EVENT_NAMES].sort());
});

test("publish: one signed id-only hint per event, best effort, never throws, no retry, logs kinds only", async () => {
  const settings = hintPublisherSettings(hintEnv())!;
  const ring: EventKeyRing = settings.keyRing;
  const NOW = Date.parse("2026-12-06T13:00:00.000Z");
  const posts: { url: string; init: RequestInit }[] = [], logs: [PublishOutcome, string, number | undefined][] = [];
  const deps = (over: Partial<PublishDeps> = {}): PublishDeps => ({
    settings: () => settings, graph: async () => ({ data: [] }), now: () => NOW,
    fetch: (async (url: string, init: RequestInit) => { posts.push({ url, init }); return new Response(null, { status: 202 }); }) as unknown as typeof fetch,
    log: (outcome, name, status) => { logs.push([outcome, name, status]); }, ...over,
  });
  assert.equal(await publishHint(deps(), "order.placed", { id: "order_1" }), "posted");
  assert.equal(posts.length, 1);
  const { url, init } = posts[0]!;
  assert.equal(url, settings.receiverUrl);
  assert.equal(init.redirect, "error", "a redirect never forwards a signed hint elsewhere");
  const body = init.body as Uint8Array, header = (init.headers as Record<string, string>)[EVENT_SIGNATURE_HEADER]!;
  assert.deepEqual(verifyEventSignature(header, body, ring, NOW, 30), { ok: true });
  const hint = JSON.parse(Buffer.from(body).toString("utf8"));
  assert.deepEqual(Object.keys(hint).sort(), ["captureId", "eventId", "eventName", "nonce", "occurredAt", "orderId", "producer", "schemaVersion"]);
  assert.deepEqual([hint.producer, hint.eventName, hint.orderId, hint.captureId], ["vynvori-medusa", "order.placed", "order_1", null]);
  assert.match(hint.nonce, /^[A-Za-z0-9_-]{32}$/);
  await publishHint(deps(), "order.placed", { id: "order_1" });
  const second = JSON.parse(Buffer.from(posts[1]!.init.body as Uint8Array).toString("utf8"));
  assert.notEqual(second.eventId, hint.eventId); assert.notEqual(second.nonce, hint.nonce);
  assert.equal(await publishHint(deps({ settings: () => null }), "order.placed", { id: "order_1" }), "off");
  assert.equal(await publishHint(deps(), "order.updated", { id: "order_1" }), "ignored");
  assert.equal(await publishHint(deps(), "payment.capture.created", { id: "capt_1" }), "unresolved");
  assert.equal(await publishHint(deps({ fetch: (async () => new Response(null, { status: 401 })) as unknown as typeof fetch }), "order.placed", { id: "order_1" }), "rejected");
  assert.equal(await publishHint(deps({ fetch: (async () => { throw new Error("network"); }) as unknown as typeof fetch }), "order.placed", { id: "order_1" }), "failed");
  assert.equal(await publishHint(deps({ graph: async () => { throw new Error("db"); } }), "payment.captured", { id: "pay_1" }), "failed");
  assert.equal(await publishHint(deps({ settings: () => { throw new Error("bad"); } }), "order.placed", { id: "order_1" }), "misconfigured");
  assert.equal(await publishHint(deps({ log: () => { throw new Error("logger"); } }), "order.placed", { id: "order_1" }), "posted", "a broken logger changes nothing");
  assert.equal(posts.length, 3, "one post per accepted call, never a retry");
  for (const [, name] of logs) assert.doesNotMatch(name, /order_|capt_|pay_/, "log lines carry event names, never ids");
});
