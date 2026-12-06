// M4 S9 probe (ADR-0030 D8 and the S9 service-read addendum; Root grant 2026-12-06 under the founder's delegated go). In-process
// on the disposable harness database: it places, captures and cancels a SYNTHETIC order, feeds every real event of the hint set
// to the real subscriber, receives the posted hints on a loopback stub, and calls the two service-read routes with the real
// container. Test-only keys and URL are set in this process's environment only. Every fact it prints is asserted first.
const assert = require("node:assert/strict");
const http = require("node:http");
const { randomBytes } = require("node:crypto");
const { ContainerRegistrationKeys, Modules } = require("@medusajs/framework/utils");
const { seedSyntheticChannel, flows } = require("./fixture.cjs");
const { settle, fact } = require("./util.cjs");
const { verifyEventSignature, HINT_EVENT_NAMES } = require("../../../src/commerce/commerce-event-signature");
const { serviceReadProof, bridgeRequestProof } = require("../../../src/auth/medusa-proof");

function call(handler, { url, body, headers = {}, scope }) {
  const out = { status: 0, body: undefined };
  const res = { setHeader() {}, status(code) { out.status = code; return { json(value) { out.body = value; } }; } };
  const req = { originalUrl: url, body, headers, is: type => type === "application/json", scope };
  return Promise.resolve(handler(req, res)).then(() => out);
}

exports.default = async function ({ container }) {
  const query = container.resolve(ContainerRegistrationKeys.QUERY);
  const bus = container.resolve(Modules.EVENT_BUS);
  const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION);

  // Loopback receiver stub: records the exact bytes and the signature header, answers 202.
  const posts = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", c => chunks.push(c));
    req.on("end", () => { posts.push({ path: req.url, type: req.headers["content-type"], signature: req.headers["x-vynvori-event-signature"], body: Buffer.concat(chunks) }); res.writeHead(202).end(); });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const eventKey = randomBytes(32), serviceKey = randomBytes(32), bridgeKey = randomBytes(32);
  const origin = "http://127.0.0.1:9000", projectId = "synthetic-s9";
  Object.assign(process.env, {
    M4_EVENT_RECEIVER_URL: `http://127.0.0.1:${server.address().port}/api/internal/commerce/events`,
    M4_EVENT_SIGNING_KEYS_JSON: JSON.stringify({ signingKeyId: "SYN", keys: { SYN: eventKey.toString("base64url") } }),
    M1B_MEDUSA_ORIGIN: origin, M1B_MEDUSA_PROJECT_ID: projectId, M4_MEDUSA_SERVICE_PROOF_KEY_ID: "SVC",
    M4_MEDUSA_SERVICE_PROOF_KEYS_JSON: JSON.stringify({ SVC: serviceKey.toString("base64") }), M1B_BRIDGE_PROOF_KEYS_JSON: JSON.stringify({ BR: bridgeKey.toString("base64") }),
  });
  const subscriber = require("../../../src/subscribers/vynvori-commerce-hints");
  const readRoute = require("../../../src/api/vynvori/internal/orders/read/route");
  const changedRoute = require("../../../src/api/vynvori/internal/orders/changed/route");
  subscriber.resetHintSettingsForTests(); readRoute.resetServiceReadSettingsForTests(); changedRoute.resetServiceChangedSettingsForTests();
  const ring = { signingKeyId: "SYN", keys: new Map([["SYN", new Uint8Array(eventKey)]]) };

  const events = [];
  bus.subscribe("*", async e => { events.push({ name: e.name, data: e.data }); });
  const drain = async () => { await settle(); return events.splice(0); };
  const s = await seedSyntheticChannel(container, "S9", "mx");
  const shipping = { first_name: "Syn", last_name: "Thetic", address_1: "1 Synthetic Way", city: "Synthetic", country_code: "mx", postal_code: "0000" };
  const cart = (await flows.createCartWorkflow(container).run({ input: { region_id: s.region.id, sales_channel_id: s.channel.id, currency_code: "usd", email: "s9@example.invalid", shipping_address: shipping } })).result;
  await flows.addToCartWorkflow(container).run({ input: { cart_id: cart.id, items: [{ variant_id: s.variants[0].id, quantity: 1, unit_price: 29 }] } });
  await flows.addShippingMethodToCartWorkflow(container).run({ input: { cart_id: cart.id, options: [{ id: s.option.id }] } });
  const { result: collection } = await flows.createPaymentCollectionForCartWorkflow(container).run({ input: { cart_id: cart.id } });
  await flows.createPaymentSessionsWorkflow(container).run({ input: { payment_collection_id: collection.id, provider_id: "pp_system_default", data: {} } });
  await drain();
  const orderId = (await flows.completeCartWorkflow(container).run({ input: { id: cart.id } })).result.id;
  const placed = await drain();
  const updatedMs = async () => (await knex.raw(changedRoute.CHANGED_FIRST_SQL, [s.channel.id, 100000])).rows.find(r => r.id === orderId)?.updated_ms;
  const rowUpdated = async () => String((await knex.raw('SELECT updated_at FROM "order" WHERE id = ?', [orderId])).rows[0].updated_at.toISOString());
  const beforeCapture = await updatedMs(), rowBefore = await rowUpdated();
  const payment = (await query.graph({ entity: "order", filters: { id: orderId }, fields: ["payment_collections.payments.id"] })).data[0].payment_collections[0].payments[0];
  await settle(50);
  await flows.capturePaymentWorkflow(container).run({ input: { payment_id: payment.id } });
  const captured = await drain();
  const afterCapture = await updatedMs(), rowAfter = await rowUpdated();
  const capture = (await query.graph({ entity: "payment", filters: { id: payment.id }, fields: ["captures.id"] })).data[0].captures[0];

  // 1. The events Medusa really emits for place and capture, and what the hint set sees of them.
  const names = list => list.map(e => e.name).filter(n => HINT_EVENT_NAMES.includes(n)).sort();
  assert.deepEqual(names(placed), ["order.placed"]);
  assert.deepEqual(names(captured), ["payment.capture.created", "payment.captured"]);
  fact("s9.hint_events_on_place_and_capture", { placed: names(placed), captured: names(captured) });
  // 2. Late capture and the pull cursor. On 2.23.1 a capture after placement does not move the order row's updated_at, so the
  //    changed-orders cursor is keyed on the order's last ACTIVITY (order, payments, captures, refunds), which must move.
  fact("s9.capture_moves_order_updated_at", { moved: rowBefore !== rowAfter });
  assert.ok(new Date(afterCapture) > new Date(beforeCapture), "a capture moves the order's activity time");
  fact("s9.capture_moves_order_activity", { moved: true });

  // 3. Each real event through the real subscriber: one signed id-only hint naming the order (and the capture where known).
  posts.length = 0;
  for (const e of [...placed, ...captured].filter(e => HINT_EVENT_NAMES.includes(e.name))) await subscriber.default({ event: e, container, pluginOptions: {} });
  assert.equal(posts.length, 3);
  const hints = posts.map(p => {
    assert.equal(p.path, "/api/internal/commerce/events"); assert.equal(p.type, "application/json");
    assert.deepEqual(verifyEventSignature(p.signature, new Uint8Array(p.body), ring, Date.now(), 30), { ok: true });
    const hint = JSON.parse(p.body.toString("utf8"));
    assert.deepEqual(Object.keys(hint).sort(), ["captureId", "eventId", "eventName", "nonce", "occurredAt", "orderId", "producer", "schemaVersion"]);
    assert.equal(hint.orderId, orderId);
    return hint;
  });
  const byName = Object.fromEntries(hints.map(h => [h.eventName, h.captureId]));
  assert.deepEqual(byName, { "order.placed": null, "payment.capture.created": capture.id, "payment.captured": capture.id });
  fact("s9.subscriber_hints_resolve_order", { hints: hints.length, captureIdOnCaptureEvents: true, signed: true });

  // 4. Service read: the real route on the real container. Found with the capture; a user proof and a wrong body are 404.
  const service = serviceReadProof({ origin, projectId, keyId: "SVC", keys: { SVC: serviceKey } });
  const bridge = bridgeRequestProof({ origin, projectId, keyId: "BR", keys: { BR: bridgeKey } });
  const readUrl = "/vynvori/internal/orders/read", body = { orderId };
  const found = await call(readRoute.POST, { url: readUrl, body, headers: { "x-vynvori-service": service.sign(readUrl, body) }, scope: container });
  assert.equal(found.status, 200); assert.equal(found.body.kind, "found");
  assert.equal(found.body.payment.capturedMinor, found.body.order.totalMinor);
  assert.equal(found.body.payment.captures[0].medusaCaptureId, capture.id);
  const text = JSON.stringify(found.body);
  for (const leak of ["s9@example.invalid", "Synthetic Way", "Thetic"]) assert.ok(!text.includes(leak), leak);
  const userProof = await call(readRoute.POST, { url: readUrl, body, headers: { "x-vynvori-service": bridge.sign("/auth/customer/tcm/owned", body, "tok") }, scope: container });
  assert.equal(userProof.status, 404);
  const missing = await call(readRoute.POST, { url: readUrl, body: { orderId: "order_SYNTHETICMISSING" }, headers: { "x-vynvori-service": service.sign(readUrl, { orderId: "order_SYNTHETICMISSING" }) }, scope: container });
  assert.deepEqual([missing.status, missing.body], [200, { kind: "not_found" }]);
  fact("s9.service_read_route", { found: true, capturedEqualsTotal: true, noCustomerText: true, userProofRefused: true, missingIsNotFound: true });

  // 5. Changed orders: the real SQL pages by (millisecond, id) with no repeat and no skip, and includes the new order.
  const changedUrl = "/vynvori/internal/orders/changed";
  const page = async (after, limit) => {
    const b = { afterUpdatedAt: after?.updatedAt ?? "", afterId: after?.orderId ?? "", limit: String(limit), salesChannelId: s.channel.id };
    const r = await call(changedRoute.POST, { url: changedUrl, body: b, headers: { "x-vynvori-service": service.sign(changedUrl, b) }, scope: container });
    assert.equal(r.status, 200); return r.body;
  };
  const seen = []; let after = null, pages = 0;
  for (;;) { const p = await page(after, 2); pages++; seen.push(...p.orders); if (!p.hasMore) break; after = p.orders.at(-1); assert.ok(pages < 10000); }
  assert.equal(new Set(seen.map(o => o.orderId)).size, seen.length, "no order is returned twice");
  const all = (await knex.raw(changedRoute.CHANGED_FIRST_SQL, [s.channel.id, 100000])).rows.length;
  // The cancel below adds a refund: the order must come back after the cursor that has already passed it.
  assert.equal(seen.length, all, "no order is skipped");
  assert.ok(seen.some(o => o.orderId === orderId));
  const tail = await page(seen.at(-1), 2);
  assert.deepEqual(tail, { orders: [], hasMore: false }, "past the last order the page is empty: the reconciler cannot stall on its own row");
  fact("s9.changed_orders_cursor_exact", { pages, orders: seen.length, duplicates: 0, skipped: 0 });
  const otherChannel = { afterUpdatedAt: "", afterId: "", limit: "500", salesChannelId: "sc_01SYNTHETICOTHERBRAND" };
  const foreign = await call(changedRoute.POST, { url: changedUrl, body: otherChannel, headers: { "x-vynvori-service": service.sign(changedUrl, otherChannel) }, scope: container });
  assert.equal(foreign.status, 200);
  assert.ok(!foreign.body.orders.some(o => o.orderId === orderId), "another sales channel never lists this deploy's order");
  fact("s9.changed_orders_channel_scoped", { foreignChannelSeesOrder: false });

  // 6. Cancel with the captured payment: refund and cancel hints name the order; the read shows the refund and the cancel.
  // A transaction left open from before the cancel holds the horizon: the refund's activity is not listed until it ends.
  let releaseHeld; const heldDone = new Promise(resolve => { releaseHeld = resolve; });
  let heldReady; const ready = new Promise(resolve => { heldReady = resolve; });
  const held = knex.transaction(async trx => { await trx.raw("select 1"); heldReady(); await heldDone; });
  await ready;
  await flows.cancelOrderWorkflow(container).run({ input: { order_id: orderId } });
  const whileHeld = await page(seen.at(-1), 2);
  releaseHeld(); await held;
  assert.deepEqual(whileHeld, { orders: [], hasMore: false }, "activity newer than an open transaction waits for a later page");
  fact("s9.changed_orders_horizon_holds", { listedWhileOlderTransactionOpen: false });
  const canceled = await drain();
  assert.deepEqual(names(canceled), ["order.canceled", "payment.refund.created"]);
  posts.length = 0;
  for (const e of canceled.filter(e => HINT_EVENT_NAMES.includes(e.name))) await subscriber.default({ event: e, container, pluginOptions: {} });
  assert.deepEqual(posts.map(p => JSON.parse(p.body.toString("utf8"))).map(h => [h.eventName, h.orderId, h.captureId]).sort(),
    [["order.canceled", orderId, null], ["payment.refund.created", orderId, null]]);
  const again = await page(seen.at(-1), 2);
  assert.deepEqual(again.orders.map(o => o.orderId), [orderId], "the refund moved the order past the cursor, and nothing else came back");
  fact("s9.refund_returns_order_to_pull", { returned: true });
  const reread = await call(readRoute.POST, { url: readUrl, body, headers: { "x-vynvori-service": service.sign(readUrl, body) }, scope: container });
  assert.equal(reread.body.payment.orderCanceled, true);
  assert.equal(reread.body.payment.refundedMinor, reread.body.payment.capturedMinor);
  fact("s9.cancel_refund_hints_and_read", { hints: ["order.canceled", "payment.refund.created"], orderCanceled: true, fullyRefunded: true });

  // 7. Publishing off: with both hint settings unset the subscriber posts nothing.
  delete process.env.M4_EVENT_RECEIVER_URL; delete process.env.M4_EVENT_SIGNING_KEYS_JSON;
  subscriber.resetHintSettingsForTests(); posts.length = 0;
  await subscriber.default({ event: { name: "order.placed", data: { id: orderId } }, container, pluginOptions: {} });
  assert.equal(posts.length, 0);
  fact("s9.subscriber_off_when_unset", { posts: 0 });
  await new Promise(resolve => server.close(resolve));
};
