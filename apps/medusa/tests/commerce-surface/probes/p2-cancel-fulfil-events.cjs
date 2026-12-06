// S1 probe 2: a variant without a catalogue price, cancel with and without a captured payment, the fulfilment-creation
// hook as a guard, and the local event bus's loss behaviour.
const assert = require("node:assert/strict");
const { Modules } = require("@medusajs/framework/utils");
const { seedSyntheticChannel, flows } = require("./fixture.cjs");
const { settle, fact, expectError } = require("./util.cjs");

exports.default = async function ({ container }) {
  const query = container.resolve("query");
  const bus = container.resolve(Modules.EVENT_BUS);
  const events = [];
  bus.subscribe("*", async e => { events.push(`${e.name} ${JSON.stringify(e.data)}`); });
  const drain = async () => { await settle(); return events.splice(0); };
  const s = await seedSyntheticChannel(container, "P2", "ca");
  const [v1, v2] = s.variants;
  const shipping = { first_name: "Syn", last_name: "Thetic", address_1: "1 Synthetic Way", city: "Synthetic", country_code: "ca", postal_code: "0000" };
  const newCart = async customer => (await flows.createCartWorkflow(container).run({ input: { region_id: s.region.id, sales_channel_id: s.channel.id, currency_code: "usd", email: customer ?? "synthetic@example.invalid", shipping_address: shipping } })).result;
  async function placeOrder(variant, unitPrice) {
    const cart = await newCart();
    await flows.addToCartWorkflow(container).run({ input: { cart_id: cart.id, items: [{ variant_id: variant.id, quantity: 1, unit_price: unitPrice, metadata: { personalization_key: `k-${cart.id}` } }] } });
    await flows.addShippingMethodToCartWorkflow(container).run({ input: { cart_id: cart.id, options: [{ id: s.option.id }] } });
    const { result: collection } = await flows.createPaymentCollectionForCartWorkflow(container).run({ input: { cart_id: cart.id } });
    await flows.createPaymentSessionsWorkflow(container).run({ input: { payment_collection_id: collection.id, provider_id: "pp_system_default", data: {} } });
    return (await flows.completeCartWorkflow(container).run({ input: { id: cart.id } })).result.id;
  }
  const snapshot = async id => (await query.graph({ entity: "order", filters: { id }, fields: ["id", "status", "fulfillments.id", "items.id", "items.quantity", "items.detail.fulfilled_quantity", "payment_collections.payments.id", "payment_collections.payments.captured_at", "payment_collections.payments.canceled_at", "payment_collections.payments.refunds.id", "payment_collections.payments.refunds.amount"] })).data[0];

  // 1. Catalogue price absent: the stock add fails, a server price works. A variant with no catalogue price is
  //    therefore a purchasable-only-through-a-quote variant, and the repository needs no second price source.
  const [bare] = (await flows.createProductsWorkflow(container).run({ input: { products: [{
    title: "SYNTHETIC_UNPRICED", status: "published", options: [{ title: "Size", values: ["S1"] }], shipping_profile_id: s.profile.id, sales_channels: [{ id: s.channel.id }],
    variants: [{ title: "S1", sku: `SYNTHETIC-UNPRICED-${Date.now()}`, options: { Size: "S1" }, prices: [] }] }] } })).result;
  const { data: items } = await query.graph({ entity: "inventory_item", fields: ["id", "sku"] });
  await flows.createInventoryLevelsWorkflow(container).run({ input: { inventory_levels: items.filter(i => i.sku?.startsWith("SYNTHETIC-UNPRICED-")).map(i => ({ location_id: s.location.id, stocked_quantity: 10, inventory_item_id: i.id })) } });
  const stockCart = await newCart();
  await expectError(flows.addToCartWorkflow(container).run({ input: { cart_id: stockCart.id, items: [{ variant_id: bare.variants[0].id, quantity: 1 }] } }), /do not have a price/, "unpriced_variant.stock_add_fails");
  await placeOrder(bare.variants[0], 29);
  fact("unpriced_variant.server_price_add_and_order_succeed", true);

  // 2. Cancel with a captured payment: Medusa refunds in full by itself and does NOT emit payment.refunded.
  const capturedOrder = await placeOrder(v1, 29);
  const pay = (await snapshot(capturedOrder)).payment_collections[0].payments[0];
  await flows.capturePaymentWorkflow(container).run({ input: { payment_id: pay.id } });
  await drain();
  await flows.cancelOrderWorkflow(container).run({ input: { order_id: capturedOrder } });
  const cancelEvents = await drain();
  const after = await snapshot(capturedOrder);
  assert.equal(after.status, "canceled");
  assert.equal(after.payment_collections[0].payments[0].refunds.length, 1);
  assert.equal(Number(after.payment_collections[0].payments[0].refunds[0].amount), 36);
  assert.ok(cancelEvents.some(e => e === `order.canceled ${JSON.stringify({ id: capturedOrder })}`));
  assert.ok(cancelEvents.some(e => e.startsWith("payment.refund.created ")));
  assert.ok(!cancelEvents.some(e => e.startsWith("payment.refunded ")), "cancel does not emit payment.refunded");
  fact("cancel.captured_payment", { status: after.status, autoRefundedAmount: 36, emitsOrderCanceled: true, emitsPaymentRefundCreated: true, emitsPaymentRefunded: false });

  // 3. Cancel with an authorized payment: the payment is canceled, nothing is refunded.
  const authOrder = await placeOrder(v1, 29);
  await drain();
  await flows.cancelOrderWorkflow(container).run({ input: { order_id: authOrder } });
  const authEvents = await drain();
  const authAfter = await snapshot(authOrder);
  assert.equal(authAfter.status, "canceled");
  assert.ok(authAfter.payment_collections[0].payments[0].canceled_at);
  assert.equal(authAfter.payment_collections[0].payments[0].refunds.length, 0);
  assert.ok(authEvents.some(e => e.startsWith("order.canceled ")));
  assert.ok(!authEvents.some(e => e.startsWith("payment.refund")));
  fact("cancel.authorized_payment", { status: authAfter.status, paymentCanceled: true, refunds: 0 });

  // 4. Fulfilment guard. createOrderFulfillmentWorkflow has only an after-the-fact hook (fulfillmentCreated); a throw there
  //    must roll the fulfilment back. Since M4 S6 (founder grant 2026-12-06) the hook belongs to the production guard (one
  //    handler per hook), so this proves the facts through it: the probe's channel is registered as a brand channel, which
  //    makes the order guarded, and the release marker is written through the order module, standing in for M5 S12.
  //    With the manual provider no external call exists to leak; a real provider call would already have happened.
  const fOrder = await placeOrder(v2, 29);
  const fo = await snapshot(fOrder);
  const levels = async () => (await query.graph({ entity: "inventory_level", fields: ["id", "stocked_quantity", "reserved_quantity"] })).data.sort((a, b) => a.id.localeCompare(b.id));
  const levelsBefore = await levels();
  const { asValue } = require("@medusajs/framework/awilix");
  const { randomBytes } = require("node:crypto");
  container.register("vynvoriPersonalizationSettings", asValue({ channelForStorefront: new Map([["synthetic-p2", s.channel.id]]), sandbox: true,
    keyRing: { signingKeyId: "SYN", keys: new Map([["SYN", randomBytes(32)]]) }, lockTimeoutSeconds: 5, lockTtlSeconds: 30 }));
  await drain();
  const run = () => flows.createOrderFulfillmentWorkflow(container).run({ input: { order_id: fOrder, items: fo.items.map(i => ({ id: i.id, quantity: Number(i.quantity) })) } });
  await expectError(run(), /not released for fulfilment/, "fulfilment.hook_throw_aborts_workflow");
  const guardedEvents = await drain();
  const guarded = await snapshot(fOrder);
  assert.deepEqual(guarded.fulfillments, []);
  assert.equal(Number(guarded.items[0].detail.fulfilled_quantity), 0);
  assert.deepEqual(await levels(), levelsBefore);
  assert.equal(guardedEvents.filter(e => /fulfillment|reservation|inventory/.test(e)).length, 0, "no fulfilment, reservation or inventory event after a blocked attempt");
  fact("fulfilment.guard_rolls_back", { fulfillments: 0, fulfilledQuantity: 0, inventoryUnchanged: true, eventsReleased: 0 });
  await container.resolve(Modules.ORDER).updateOrders(fOrder, { metadata: { vynvori_release_v1: { schemaVersion: "vynvori-release.v1",
    releasedLineIds: fo.items.map(i => i.id), qaDecisionId: "SYNTHETIC_QA", releasedAt: new Date().toISOString() } } });
  await run();
  assert.equal((await snapshot(fOrder)).fulfillments.length, 1);
  fact("fulfilment.allowed_when_marker_present", { fulfillments: 1 });
  container.register("vynvoriPersonalizationSettings", asValue(undefined));

  // 5. Local event bus: a failing subscriber is not retried, and an event nobody listens to is dropped, not queued.
  let calls = 0;
  bus.subscribe("m4.probe.failing", async () => { calls += 1; throw new Error("SYNTHETIC_SUBSCRIBER_FAILURE"); });
  await bus.emit({ name: "m4.probe.failing", data: { id: "x" } }); await settle(800);
  assert.equal(calls, 1);
  await bus.emit({ name: "m4.probe.nobody", data: { id: "x" } }); await settle();
  let late = 0; bus.subscribe("m4.probe.nobody", async () => { late += 1; }); await settle();
  assert.equal(late, 0);
  assert.equal(bus.constructor.name, "LocalEventBusService");
  fact("bus.local_in_process_no_retry_no_queue", { implementation: bus.constructor.name, failingSubscriberCalls: calls, lateSubscriberReceived: late });
};
