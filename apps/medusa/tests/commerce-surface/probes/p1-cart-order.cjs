// S1 probe 1: cart lines, the merge rule, custom price, hooks, completion, capture, partial refund and event payloads
// on Medusa 2.23.1 with the built-in system payment provider.
const assert = require("node:assert/strict");
const { Modules } = require("@medusajs/framework/utils");
const { seedSyntheticChannel, flows } = require("./fixture.cjs");
const { settle, fact, expectError } = require("./util.cjs");

exports.default = async function ({ container }) {
  const query = container.resolve("query");
  const bus = container.resolve(Modules.EVENT_BUS);
  const events = [];
  bus.subscribe("*", async e => { events.push({ name: e.name, data: e.data }); });
  const drain = async () => { await settle(); return events.splice(0); };

  const s = await seedSyntheticChannel(container, "P1", "au");
  const [v1] = s.variants;
  const hooks = [];
  flows.addToCartWorkflow.hooks.validate(async ({ input, cart }) => { hooks.push({ hook: "addToCart.validate", cart: cart.id, items: input.items.length }); });
  // M4 S6 (founder grant 2026-12-06): completeCart.validate now belongs to the production guard (src/workflows/hooks), and 2.23.1
  // takes ONE handler per hook, so this probe no longer observes it. The s6 harness facts prove the guard runs before payment
  // authorization and sees line metadata and custom prices.
  await expectError(Promise.resolve().then(() => flows.completeCartWorkflow.hooks.validate(async () => {})), /Cannot define multiple hook handlers/, "hook.single_handler_per_hook");
  flows.completeCartWorkflow.hooks.beforePaymentAuthorization(async () => { hooks.push({ hook: "completeCart.beforePaymentAuthorization" }); });
  flows.completeCartWorkflow.hooks.orderCreated(async ({ order_id }) => { hooks.push({ hook: "completeCart.orderCreated", order_id }); });

  // A cart is bound to a customer by customer_id. An email alone silently creates a guest customer (D5 must pass customer_id).
  const { result: [customer] } = await flows.createCustomersWorkflow(container).run({ input: { customersData: [{ email: "synthetic-mapped@example.invalid", has_account: true }] } });
  const base = { region_id: s.region.id, sales_channel_id: s.channel.id, currency_code: "usd", shipping_address: { first_name: "Syn", last_name: "Thetic", address_1: "1 Synthetic Way", city: "Synthetic", country_code: "au", postal_code: "0000" } };
  const { result: emailCart } = await flows.createCartWorkflow(container).run({ input: { ...base, email: "synthetic-guest@example.invalid" } });
  assert.ok(emailCart.customer_id, "a cart created with only an email gets an implicit customer");
  assert.notEqual(emailCart.customer_id, customer.id);
  fact("cart.email_only_creates_implicit_customer", { implicit: true });
  const { result: cart } = await flows.createCartWorkflow(container).run({ input: { ...base, customer_id: customer.id } });
  assert.equal(cart.customer_id, customer.id);
  assert.equal(cart.sales_channel_id, s.channel.id);
  fact("cart.bound_by_customer_id", { bound: true });

  const add = items => flows.addToCartWorkflow(container).run({ input: { cart_id: cart.id, items } });
  const lines = async () => (await query.graph({ entity: "cart", filters: { id: cart.id }, fields: ["items.id", "items.quantity", "items.unit_price", "items.is_custom_price", "items.metadata"] })).data[0].items;
  // Amounts are decimals in the currency's major unit (29.99 means USD 29.99), not minor units.
  await add([{ variant_id: v1.id, quantity: 1, unit_price: 29.99, metadata: { personalization_key: "k1" } }]);
  let l = await lines();
  assert.equal(l.length, 1); assert.equal(Number(l[0].unit_price), 29.99); assert.equal(l[0].is_custom_price, true); assert.deepEqual(l[0].metadata, { personalization_key: "k1" });
  fact("line.server_unit_price_is_major_unit_decimal", { unit_price: Number(l[0].unit_price), is_custom_price: l[0].is_custom_price });
  await add([{ variant_id: v1.id, quantity: 1, unit_price: 29.99, metadata: { personalization_key: "k1" } }]);
  l = await lines();
  assert.equal(l.length, 1); assert.equal(Number(l[0].quantity), 2);
  fact("line.same_variant_metadata_price_merges_quantity", { lines: l.length, quantity: Number(l[0].quantity) });
  await add([{ variant_id: v1.id, quantity: 1, unit_price: 29.99, metadata: { personalization_key: "k2" } }]);
  l = await lines();
  assert.equal(l.length, 2);
  fact("line.different_metadata_makes_distinct_lines", { lines: l.length });
  await add([{ variant_id: v1.id, quantity: 1, unit_price: 39.99, metadata: { personalization_key: "k1" } }]);
  assert.equal((await lines()).length, 3);
  fact("line.different_price_same_metadata_makes_distinct_line", { lines: 3 });
  assert.equal(hooks.filter(h => h.hook === "addToCart.validate").length, 4);
  fact("hook.addToCart.validate_runs_per_call", { calls: 4 });

  // Reduce to one quote-bound line so the order is small and deterministic.
  const cartModule = container.resolve(Modules.CART);
  for (const line of await cartModule.listLineItems({ cart_id: cart.id })) if (!(line.metadata?.personalization_key === "k1" && Number(line.unit_price) === 29.99)) await cartModule.deleteLineItems([line.id]);
  const [keep] = await cartModule.listLineItems({ cart_id: cart.id });
  await cartModule.updateLineItems(keep.id, { quantity: 1 });

  await flows.addShippingMethodToCartWorkflow(container).run({ input: { cart_id: cart.id, options: [{ id: s.option.id }] } });
  const { result: collection } = await flows.createPaymentCollectionForCartWorkflow(container).run({ input: { cart_id: cart.id } });
  const { result: session } = await flows.createPaymentSessionsWorkflow(container).run({ input: { payment_collection_id: collection.id, provider_id: "pp_system_default", data: {} } });
  assert.equal(session.provider_id, "pp_system_default"); assert.equal(session.status, "pending");
  await drain();
  hooks.length = 0;
  const { result: completed } = await flows.completeCartWorkflow(container).run({ input: { id: cart.id } });
  const completeEvents = await drain();
  assert.deepEqual(hooks.map(h => h.hook), ["completeCart.beforePaymentAuthorization", "completeCart.orderCreated"]);
  assert.equal(hooks[1].order_id, completed.id);
  fact("hook.completeCart.order_and_payload", { order: ["beforePaymentAuthorization", "orderCreated"], validate: "owned by the S6 guard; see s6 facts" });
  const placed = completeEvents.filter(e => e.name === "order.placed");
  assert.deepEqual(placed.map(e => e.data), [{ id: completed.id }]);
  fact("event.order.placed", { data: placed[0].data });

  const orderFields = ["id", "status", "total", "currency_code", "sales_channel_id", "customer_id", "items.metadata", "items.unit_price", "items.is_custom_price", "payment_collections.status", "payment_collections.payments.id", "payment_collections.payments.amount", "payment_collections.payments.captured_at", "shipping_methods.shipping_option_id"];
  const order = (await query.graph({ entity: "order", filters: { id: completed.id }, fields: orderFields })).data[0];
  assert.equal(order.customer_id, customer.id); assert.equal(order.sales_channel_id, s.channel.id);
  assert.equal(Number(order.total), 36.99); assert.equal(order.status, "pending");
  assert.equal(order.payment_collections[0].status, "authorized");
  assert.equal(order.payment_collections[0].payments[0].captured_at, null);
  fact("order.after_complete", { status: order.status, total: Number(order.total), collection: order.payment_collections[0].status, captured: false, customerKept: true, channelKept: true, lineMetadataKept: order.items[0].metadata });
  const payment = order.payment_collections[0].payments[0];

  await flows.capturePaymentWorkflow(container).run({ input: { payment_id: payment.id } });
  const captureEvents = await drain();
  const captured = captureEvents.filter(e => e.name === "payment.captured");
  assert.deepEqual(captured.map(e => e.data), [{ id: payment.id }]);
  fact("event.payment.captured", { data: captured[0].data, namesSeen: captureEvents.map(e => e.name).filter(n => n.startsWith("payment.")) });
  const afterCapture = (await query.graph({ entity: "order", filters: { id: order.id }, fields: ["status", "payment_status", "payment_collections.status", "payment_collections.captured_amount"] })).data[0];
  fact("order.after_capture", afterCapture);

  await flows.refundPaymentWorkflow(container).run({ input: { payment_id: payment.id, amount: 5 } });
  const refundEvents = await drain();
  const refunded = refundEvents.filter(e => e.name === "payment.refunded");
  assert.deepEqual(refunded.map(e => e.data), [{ id: payment.id }]);
  fact("event.payment.refunded", { data: refunded[0].data, carriesAmountOrRefundId: false });
  const afterRefund = (await query.graph({ entity: "order", filters: { id: order.id }, fields: ["status", "payment_collections.status", "payment_collections.refunded_amount", "payment_collections.payments.refunds.id", "payment_collections.payments.refunds.amount"] })).data[0];
  assert.equal(Number(afterRefund.payment_collections[0].refunded_amount), 5);
  fact("order.after_partial_refund", { status: afterRefund.status, refunded_amount: Number(afterRefund.payment_collections[0].refunded_amount), refunds: afterRefund.payment_collections[0].payments[0].refunds.length });
  for (const e of [...captureEvents, ...refundEvents, ...completeEvents]) assert.deepEqual(Object.keys(e.data ?? {}).filter(k => !["id", "order_id"].includes(k)), [], `event ${e.name} must carry ids only`);
  fact("events.payloads_carry_ids_only", true);
};
