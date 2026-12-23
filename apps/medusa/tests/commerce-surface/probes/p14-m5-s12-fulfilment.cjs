// M5 S12 probe (ADR-0031 S12 addendum; Root lane grant 2026-12-22). In-process on the disposable harness database: SYNTHETIC paid orders
// are released, shipped and delivered through the signed command route and the real Medusa 2.23.1 workflows. It proves what the docs do
// not say: the order lock spans the nested workflows, a failed fulfilment puts the order's metadata back, and a repeat creates nothing.
// Test-only keys and settings exist in this process only. Every fact it prints is asserted first.
const assert = require("node:assert/strict");
const { randomBytes, randomUUID } = require("node:crypto");
const path = require("node:path");
const express = require("express");
const { ApiLoader } = require("@medusajs/framework/http");
const { asValue } = require("@medusajs/framework/awilix");
const { ContainerRegistrationKeys, Modules } = require("@medusajs/framework/utils");
const { seedSyntheticChannel, flows } = require("./fixture.cjs");
const { fact } = require("./util.cjs");
const { FULFILMENT_COMMAND_PATH, FULFILMENT_SIGNATURE_HEADER, commandAudience, signFulfilment } = require("../../../src/workflows/vynvori/fulfilment-signature");
const { parseReleaseMarker } = require("../../../src/workflows/vynvori/commerce-guards");
const { DISPUTE_MARKER_KEY } = require("../../../src/payments/reconcile");
const route = require("../../../src/api/vynvori/internal/fulfilment/command/route");

exports.default = async function ({ container }) {
  const query = container.resolve(ContainerRegistrationKeys.QUERY), orders = container.resolve(Modules.ORDER), payments = container.resolve(Modules.PAYMENT);
  const s = await seedSyntheticChannel(container, "S12", "cr");
  const shipping = { first_name: "Syn", last_name: "Thetic", address_1: "1 Synthetic Way", city: "Synthetic", country_code: "cr", postal_code: "0000" };

  /** A captured order with one personalized line of quantity 2 and one stock line. The brand settings are registered only afterwards. */
  async function placeOrder() {
    const cart = (await flows.createCartWorkflow(container).run({ input: { region_id: s.region.id, sales_channel_id: s.channel.id, currency_code: "usd", email: "s12@example.invalid", shipping_address: shipping } })).result;
    await flows.addToCartWorkflow(container).run({ input: { cart_id: cart.id, items: [{ variant_id: s.variants[0].id, quantity: 2, unit_price: 29 }, { variant_id: s.variants[1].id, quantity: 1, unit_price: 11 }] } });
    await flows.addShippingMethodToCartWorkflow(container).run({ input: { cart_id: cart.id, options: [{ id: s.option.id }] } });
    const { result: collection } = await flows.createPaymentCollectionForCartWorkflow(container).run({ input: { cart_id: cart.id } });
    await flows.createPaymentSessionsWorkflow(container).run({ input: { payment_collection_id: collection.id, provider_id: "pp_system_default", data: {} } });
    const id = (await flows.completeCartWorkflow(container).run({ input: { id: cart.id } })).result.id;
    const row = (await query.graph({ entity: "order", filters: { id }, fields: ["items.id", "items.variant_id", "payment_collections.payments.id"] })).data[0];
    const line = row.items.find(item => item.variant_id === s.variants[0].id).id, payment = row.payment_collections[0].payments[0].id;
    await flows.capturePaymentWorkflow(container).run({ input: { payment_id: payment } });
    // Stands in for the guarded checkout (proven in p7). query.graph reads a line's metadata from the ORDER item, which is a copy made at
    // completion: updating the line item later does not change what the order shows.
    await orders.updateOrderItem({ item_id: line }, { metadata: { vynvori: "personalized-line.v1", storefrontId: "synthetic-s12" } });
    await orders.updateOrders(id, { metadata: { kept: "SYNTHETIC" } });
    return { id, line, payment, release: randomUUID() };
  }
  const clearDispute = order => payments.updatePayment({ id: order.payment, metadata: { [DISPUTE_MARKER_KEY]: { schemaVersion: "payments-dispute.v1", source: "stripe", status: "none", checkedAt: new Date(Date.now() - 1000).toISOString() } } });
  const seen = async order => (await query.graph({ entity: "order", filters: { id: order.id }, fields: ["metadata", "fulfillments.*", "fulfillments.items.*", "fulfillments.labels.*", "items.id", "items.detail.fulfilled_quantity", "items.detail.shipped_quantity", "items.detail.delivered_quantity"] })).data[0];
  const quantities = (row, line) => { const d = row.items.find(item => item.id === line).detail; return [d.fulfilled_quantity, d.shipped_quantity, d.delivered_quantity].map(Number); };

  const first = await placeOrder(), broken = await placeOrder(), refunded = await placeOrder();
  const key = randomBytes(32), ring = { signingKeyId: "SYN", keys: new Map([["SYN", new Uint8Array(key)]]) }, origin = "http://127.0.0.1:9000", projectId = "synthetic-s12";
  const send = async (order, command, extra = {}, at = Date.now()) => {
    const body = Buffer.from(JSON.stringify({ schemaVersion: "fulfilment-command.v1", command, storefrontId: "synthetic-s12", releaseId: order.release, medusaOrderId: order.id, medusaLineItemId: order.line, ...extra }));
    const out = {}, res = { setHeader() {}, status(code) { out.status = code; return { json(value) { out.body = value; } }; } };
    await route.POST({ scope: container, originalUrl: FULFILMENT_COMMAND_PATH, is: () => true, rawBody: body, headers: { [FULFILMENT_SIGNATURE_HEADER]: signFulfilment("command", commandAudience(origin, projectId), body, ring, at) } }, res);
    return out;
  };
  const release = order => send(order, "release", { qaDecisionId: randomUUID(), releasedAt: new Date().toISOString() });
  const refusal = code => ({ status: 409, body: { kind: "refused", code } });

  // 1. Closed until every value is set, then open only to a fresh signature.
  route.resetFulfilmentCommandSettingsForTests();
  assert.equal((await send(first, "read")).status, 404);
  Object.assign(process.env, { M1B_MEDUSA_ORIGIN: origin, M1B_MEDUSA_PROJECT_ID: projectId, M5_FULFILMENT_SIGNATURE_SKEW_SECONDS: "60", PAYMENTS_DISPUTE_FRESH_SECONDS: "3600",
    M5_FULFILMENT_COMMAND_KEYS_JSON: JSON.stringify({ signingKeyId: "SYN", keys: { SYN: key.toString("base64url") } }) });
  route.resetFulfilmentCommandSettingsForTests();
  assert.equal((await send(first, "read")).status, 404, "no brand settings");
  container.register("vynvoriPersonalizationSettings", asValue({ channelForStorefront: new Map([["synthetic-s12", s.channel.id]]), sandbox: true, keyRing: ring, lockTimeoutSeconds: 20, lockTtlSeconds: 60 }));
  assert.equal((await send(first, "read", {}, Date.now() - 120000)).status, 404);
  assert.deepEqual(await send(first, "read"), { status: 200, body: { kind: "ok", fulfilment: null } });
  fact("m5s12.route_closed_then_signed_only", { closed: 404, stale: 404, signedRead: 200 });

  // 1b. The same through Medusa's own HTTP stack: the real router, boundary, body parser and middleware file must hand the signed bytes over.
  const app = express();
  app.use((req, _res, next) => { req.scope = container.createScope(); next(); });
  await new ApiLoader({ app, sourceDir: path.join(process.cwd(), "src/api"), container }).load();
  const server = await new Promise(resolve => { const listening = app.listen(0, "127.0.0.1", () => resolve(listening)); });
  try {
    const url = `http://127.0.0.1:${server.address().port}${FULFILMENT_COMMAND_PATH}`;
    const body = JSON.stringify({ schemaVersion: "fulfilment-command.v1", command: "read", storefrontId: "synthetic-s12", releaseId: first.release, medusaOrderId: first.id, medusaLineItemId: first.line });
    const sign = text => signFulfilment("command", commandAudience(origin, projectId), Buffer.from(text), ring, Date.now());
    const post = async (text, signature) => { const r = await fetch(url, { method: "POST", body: text, headers: { connection: "close", "content-type": "application/json", ...(signature ? { [FULFILMENT_SIGNATURE_HEADER]: signature } : {}) }, signal: AbortSignal.timeout(8000) }); return { status: r.status, text: await r.text() }; };
    const good = await post(body, sign(body)), unsigned = await post(body), reformatted = await post(body.replace(":", ": "), sign(body));
    assert.deepEqual([good.status, JSON.parse(good.text)], [200, { kind: "ok", fulfilment: null }]);
    assert.equal(unsigned.status, 404); assert.equal(reformatted.status, 404, "the same JSON in other bytes is not what was signed");
    fact("m5s12.http_stack_verifies_exact_bytes", { signed: 200, unsigned: 404, otherBytes: 404 });
  } finally { await new Promise(resolve => server.close(resolve)); }

  // 2. Not payable: a captured order without a clear dispute check is refused and nothing is written.
  assert.deepEqual(await release(first), refusal("NOT_PAYABLE"));
  assert.deepEqual([(await seen(first)).metadata, (await seen(first)).fulfillments.length], [{ kept: "SYNTHETIC" }, 0]);
  fact("m5s12.unchecked_dispute_refuses_release", { fulfilments: 0, metadataUnchanged: true });

  // 3. Two releases at once: the lock serialises them across the nested workflow; one fulfilment, the whole line, only that line.
  await clearDispute(first);
  const both = await Promise.all([release(first), release(first)]);
  assert.deepEqual(both.map(answer => answer.status), [200, 200]);
  const after = await seen(first);
  assert.equal(after.fulfillments.length, 1);
  assert.deepEqual([...new Set(both.map(answer => answer.body.fulfilment.fulfillmentId))], [after.fulfillments[0].id]);
  assert.equal(after.fulfillments[0].metadata.vynvori_release_id, first.release);
  assert.deepEqual([...new Set(after.fulfillments[0].items.map(item => item.line_item_id))], [first.line]);
  assert.deepEqual(quantities(after, first.line), [2, 0, 0]);
  fact("m5s12.concurrent_release_creates_one", { fulfilments: 1, fulfilledQuantity: 2, otherLineTouched: false });
  assert.equal(after.metadata.kept, "SYNTHETIC");
  assert.deepEqual(parseReleaseMarker(after.metadata).releasedLineIds, [first.line]);
  fact("m5s12.marker_written_metadata_kept", { releasedLines: 1, otherMetadataKept: true });
  assert.deepEqual(await send({ ...first, release: randomUUID() }, "release", { qaDecisionId: randomUUID(), releasedAt: new Date().toISOString() }), refusal("ALREADY_FULFILLED"));
  fact("m5s12.second_release_of_a_line_refused", { fulfilments: (await seen(first)).fulfillments.length });

  // 4. The fulfilment fails after the marker was written (no stock reservation): the outcome is unknown to the caller, and undone.
  await clearDispute(broken);
  await flows.deleteReservationsByLineItemsWorkflow(container).run({ input: { ids: [broken.line] } });
  assert.deepEqual(await release(broken), { status: 503, body: { code: "UNAVAILABLE" } });
  const undone = await seen(broken);
  assert.equal(undone.fulfillments.length, 0);
  assert.equal(parseReleaseMarker(undone.metadata), null); assert.equal(undone.metadata.kept, "SYNTHETIC");
  assert.equal((await send(broken, "read")).status, 200);
  assert.equal((await release(broken)).status, 503, "the failed run left no lock behind: this one was tried, not timed out");
  fact("m5s12.failed_fulfilment_restores_metadata", { fulfilments: 0, markerPresent: false, otherMetadataKept: true });

  // 5. Deliver needs a shipment; Medusa itself does not check that.
  assert.deepEqual(await send(first, "deliver"), refusal("NOT_SHIPPED"));
  fact("m5s12.deliver_before_ship_refused", true);

  // 6. Ship once: the whole quantity, one label with the tracking reference; a repeat is a no-op and another number is a mismatch.
  const shipped = await send(first, "ship", { trackingRef: "SYN-TRACK-1" });
  assert.equal(shipped.status, 200); assert.equal(shipped.body.fulfilment.trackingRef, "SYN-TRACK-1"); assert.ok(shipped.body.fulfilment.shippedAt);
  assert.deepEqual(await send(first, "ship", { trackingRef: "SYN-TRACK-1" }), shipped);
  assert.deepEqual(await send(first, "ship", { trackingRef: "SYN-TRACK-2" }), refusal("TRACKING_MISMATCH"));
  const shippedRow = await seen(first);
  assert.deepEqual([quantities(shippedRow, first.line), shippedRow.fulfillments[0].labels.length], [[2, 2, 0], 1]);
  fact("m5s12.ship_once_with_tracking", { shippedQuantity: 2, labels: 1, otherTracking: "TRACKING_MISMATCH" });

  // 7. Deliver once.
  const delivered = await send(first, "deliver");
  assert.equal(delivered.status, 200); assert.ok(delivered.body.fulfilment.deliveredAt);
  assert.deepEqual(await send(first, "deliver"), delivered);
  assert.deepEqual(quantities(await seen(first), first.line), [2, 2, 2]);
  fact("m5s12.deliver_once", { deliveredQuantity: 2 });

  // 8. A partial refund after the release: the fulfilment stays as it is, and it is never shipped.
  await clearDispute(refunded);
  assert.equal((await release(refunded)).status, 200);
  await flows.refundPaymentWorkflow(container).run({ input: { payment_id: refunded.payment, amount: 1 } });
  assert.deepEqual(await send(refunded, "ship", { trackingRef: "SYN-TRACK-3" }), refusal("NOT_PAYABLE"));
  assert.deepEqual(quantities(await seen(refunded), refunded.line), [2, 0, 0]);
  fact("m5s12.partial_refund_blocks_shipment", { shippedQuantity: 0 });

  container.register("vynvoriPersonalizationSettings", asValue(undefined));
};
