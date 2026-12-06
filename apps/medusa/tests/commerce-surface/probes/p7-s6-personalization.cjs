// M4 S6 probe (ADR-0030; founder grant 2026-12-06): personalized checkout on the disposable harness database, in-process.
// It seeds its own SYNTHETIC channels (a brand pair plus one unmapped) and registers TEST-ONLY settings in this process's
// container; nothing here is a product value. Every fact it prints is asserted first.
const assert = require("node:assert/strict");
const { randomBytes, randomUUID } = require("node:crypto");
const { Modules } = require("@medusajs/framework/utils");
const { asValue } = require("@medusajs/framework/awilix");
const { seedSyntheticChannel, flows } = require("./fixture.cjs");
const { fact, expectError } = require("./util.cjs");
const { signQuote } = require("../../../src/commerce/commerce-quote-core");
const { addPersonalizedLineWorkflow } = require("../../../src/workflows/vynvori/add-personalized-line");
const { PERSONALIZATION_SETTINGS_KEY } = require("../../../src/workflows/vynvori/personalization-settings");

exports.default = async function ({ container }) {
  const query = container.resolve("query");
  const a = await seedSyntheticChannel(container, "S6A", "cl");
  const b = await seedSyntheticChannel(container, "S6B", "pe");
  const [v1, v2] = a.variants;
  const address = country => ({ first_name: "Syn", last_name: "Thetic", address_1: "1 Synthetic Way", city: "Synthetic", country_code: country, postal_code: "0000" });
  const newCustomer = async tag => (await flows.createCustomersWorkflow(container).run({ input: { customersData: [{ email: `s6-${tag}-${randomUUID()}@example.invalid`, has_account: true }] } })).result[0];
  const customer = await newCustomer("a"), other = await newCustomer("b");
  const newCart = async (who = customer, s = a, country = "cl") => (await flows.createCartWorkflow(container).run({ input: { region_id: s.region.id, sales_channel_id: s.channel.id, currency_code: "usd", customer_id: who.id, shipping_address: address(country) } })).result;
  const pay = async (cartId, s = a) => {
    await flows.addShippingMethodToCartWorkflow(container).run({ input: { cart_id: cartId, options: [{ id: s.option.id }] } });
    const { result: collection } = await flows.createPaymentCollectionForCartWorkflow(container).run({ input: { cart_id: cartId } });
    await flows.createPaymentSessionsWorkflow(container).run({ input: { payment_collection_id: collection.id, provider_id: "pp_system_default", data: {} } });
  };
  const cartState = async id => (await query.graph({ entity: "cart", filters: { id }, fields: ["completed_at", "items.id", "items.quantity", "items.unit_price", "items.is_custom_price", "items.metadata", "items.variant_id", "payment_collection.payment_sessions.status"] })).data[0];
  const fulfil = async orderId => {
    const o = (await query.graph({ entity: "order", filters: { id: orderId }, fields: ["items.id", "items.quantity"] })).data[0];
    return flows.createOrderFulfillmentWorkflow(container).run({ input: { order_id: orderId, items: o.items.map(i => ({ id: i.id, quantity: Number(i.quantity) })) } });
  };
  const fulfilments = async orderId => (await query.graph({ entity: "order", filters: { id: orderId }, fields: ["fulfillments.id"] })).data[0].fulfillments.length;

  // 1. No settings: a stock cart in a synthetic channel keeps stock behaviour; a personalized-tagged cart cannot complete.
  const stock = await newCart();
  await flows.addToCartWorkflow(container).run({ input: { cart_id: stock.id, items: [{ variant_id: v1.id, quantity: 1, unit_price: 29 }] } });
  await pay(stock.id);
  const stockOrder = (await flows.completeCartWorkflow(container).run({ input: { id: stock.id } })).result.id;
  await fulfil(stockOrder);
  assert.equal(await fulfilments(stockOrder), 1);
  fact("s6.unguarded_stock_cart_completes_and_fulfils", { completed: true, fulfillments: 1 });
  const tagged = await newCart();
  await flows.addToCartWorkflow(container).run({ input: { cart_id: tagged.id, items: [{ variant_id: v1.id, quantity: 1, unit_price: 29, metadata: { vynvori: "personalized-line.v1" } }] } });
  await pay(tagged.id);
  await expectError(flows.completeCartWorkflow(container).run({ input: { id: tagged.id } }), /^Personalized checkout is not available$/, "s6.personalized_cart_without_settings_refused");
  assert.equal((await cartState(tagged.id)).completed_at, null);
  await expectError(addPersonalizedLineWorkflow(container).run({ input: { cartId: tagged.id, quote: {}, customerId: customer.id, ownerUserId: randomUUID(), publishableChannelIds: [a.channel.id] } }),
    /^Personalized checkout is not available$/, "s6.add_without_settings_refused");

  // 2. Test-only settings: brand "synthetic-a" sells in channel A, "synthetic-b" in channel B.
  const ring = { signingKeyId: "SYN", keys: new Map([["SYN", randomBytes(32)]]) };
  container.register(PERSONALIZATION_SETTINGS_KEY, asValue({ channelForStorefront: new Map([["synthetic-a", a.channel.id], ["synthetic-b", b.channel.id]]), sandbox: true, keyRing: ring, lockTimeoutSeconds: 5, lockTtlSeconds: 30 }));
  const owner = randomUUID(), now = Date.now();
  const quoteFor = (over = {}, keyRing = ring) => {
    const fields = { schemaVersion: "commerce-quote.v1", quoteId: randomUUID(), ownerUserId: owner, storefrontId: "synthetic-a", medusaSalesChannelId: a.channel.id,
      compositionId: randomUUID(), compositionVersionId: randomUUID(), sceneSha256: "a".repeat(64), printProfileId: "synthetic-tee", printProfileVersion: "1",
      profileStatus: "sandbox_quote_only", medusaVariantId: v1.id, zones: ["front"], medusaRegionId: a.region.id, currency: "usd",
      components: [{ kind: "print_option", policyLineId: "SYN", zoneId: null, amountMinor: 2222 }], unitPriceMinor: 2222, quantity: 1,
      pricePolicyVersion: "SYN-1", taxPolicyVersion: "SYN-tax-1", issuedAt: new Date(now - 1000).toISOString(), expiresAt: new Date(now + 600000).toISOString(), keyId: keyRing.signingKeyId, ...over };
    return { ...fields, ...signQuote(fields, keyRing) };
  };
  const add = (cart, quote, over = {}) => addPersonalizedLineWorkflow(container).run({ input: { cartId: cart.id, quote, customerId: customer.id, ownerUserId: owner, publishableChannelIds: [a.channel.id], ...over } });

  const cart = await newCart(), q1 = quoteFor();
  const first = (await add(cart, q1)).result;
  let lines = (await cartState(cart.id)).items;
  assert.equal(lines.length, 1); assert.equal(Number(lines[0].quantity), 1); assert.equal(Number(lines[0].unit_price), 22.22); assert.equal(lines[0].is_custom_price, true);
  assert.equal(lines[0].variant_id, v1.id); assert.equal(lines[0].metadata.quoteId, q1.quoteId); assert.equal(lines[0].metadata.vynvori, "personalized-line.v1");
  assert.deepEqual(Object.keys(lines[0].metadata).sort(), ["compositionVersionId", "personalizationKey", "quoteId", "sceneSha256", "storefrontId", "vynvori"]);
  fact("s6.add_line_is_server_built", { quantity: 1, unit_price: 22.22, is_custom_price: true, metadataKeys: 6 });
  assert.equal((await add(cart, q1)).result.lineId, first.lineId);
  const burst = await Promise.allSettled(Array.from({ length: 5 }, () => add(cart, q1)));
  lines = (await cartState(cart.id)).items;
  assert.equal(lines.length, 1); assert.equal(Number(lines[0].quantity), 1);
  fact("s6.readd_is_idempotent_under_concurrency", { sequential: "same line", concurrent: burst.length, lines: 1, quantity: 1 });
  const q2 = quoteFor();
  await add(cart, q2);
  lines = (await cartState(cart.id)).items;
  assert.equal(lines.length, 2); assert.ok(lines.every(line => line.variant_id === v1.id && Number(line.quantity) === 1));
  fact("s6.two_compositions_on_one_variant_make_two_lines", { lines: 2 });

  // 3. Every binding failure is the same refusal and adds nothing.
  const refusals = {
    tampered_price: () => add(cart, { ...quoteFor(), unitPriceMinor: 1, components: [{ kind: "print_option", policyLineId: "SYN", zoneId: null, amountMinor: 1 }] }),
    unknown_key: () => add(cart, quoteFor({}, { signingKeyId: "SYN", keys: new Map([["SYN", randomBytes(32)]]) })),
    expired: () => add(cart, quoteFor({ issuedAt: new Date(now - 20000).toISOString(), expiresAt: new Date(now - 10000).toISOString() })),
    foreign_owner: () => add(cart, quoteFor(), { ownerUserId: randomUUID() }),
    foreign_cart: async () => add(await newCart(other), quoteFor()),
    foreign_brand: () => add(cart, quoteFor({ storefrontId: "synthetic-b", medusaSalesChannelId: b.channel.id })),
    foreign_publishable_key: () => add(cart, quoteFor(), { publishableChannelIds: [b.channel.id] }),
    other_region: () => add(cart, quoteFor({ medusaRegionId: b.region.id })),
  };
  for (const [name, attempt] of Object.entries(refusals)) await expectError(attempt(), /^Quote rejected$/, `s6.rejected.${name}`);
  assert.equal((await cartState(cart.id)).items.length, 2, "no refused attempt added a line");
  fact("s6.rejections_are_uniform_and_add_nothing", { attempts: Object.keys(refusals).length, message: "Quote rejected", linesAfter: 2 });

  // 4. Completion: the guard runs before payment authorization and needs every quote; a line edited after the add is refused.
  await pay(cart.id);
  // M4 S11c: the proof also carries the total the customer confirmed (read here from Medusa, in minor units); see section 11.
  const totalMinor = async id => { const [row] = (await query.graph({ entity: "cart", filters: { id }, fields: ["total"] })).data; return Math.round(Number(row.total) * 100); };
  // M4 S11b-2: the customer confirms the total the summary step shows; it is the summary route's own mapping over Medusa's cart.
  const { cartSummaryView, SUMMARY_FIELDS } = require("../../../src/api/store/vynvori/carts/[id]/summary/route");
  const summary = cartSummaryView((await query.graph({ entity: "cart", filters: { id: cart.id }, fields: SUMMARY_FIELDS })).data[0]);
  assert.equal(summary.totalMinor, await totalMinor(cart.id), "the summary total is Medusa's cart total");
  assert.equal(summary.itemTotalMinor + summary.shippingTotalMinor + summary.taxTotalMinor, summary.totalMinor, "the parts add up in the sandbox (no discounts)");
  assert.deepEqual(summary.lines.map(line => line.quoteId).sort(), [q1.quoteId, q2.quoteId].sort(), "each personalized line names its quote");
  const confirmed = summary.totalMinor;
  const proof = (quotes, expectedTotalMinor = confirmed) => ({ id: cart.id, vynvori: { quotes, customerId: customer.id, ownerUserId: owner, publishableChannelIds: [a.channel.id], expectedTotalMinor, currencyCode: "usd" } });
  await expectError(flows.completeCartWorkflow(container).run({ input: { id: cart.id } }), /^Cart cannot be completed$/, "s6.complete_without_proof_refused");
  await expectError(flows.completeCartWorkflow(container).run({ input: proof([q1]) }), /^Cart cannot be completed$/, "s6.complete_missing_a_quote_refused");
  const state = await cartState(cart.id);
  assert.equal(state.completed_at, null);
  assert.ok(state.payment_collection.payment_sessions.every(session => session.status === "pending"), "no session was authorized");
  fact("s6.completion_guard_runs_before_payment_authorization", { orderCreated: false, sessionsAuthorized: 0 });
  const cartModule = container.resolve(Modules.CART);
  await cartModule.updateLineItems(first.lineId, { unit_price: 0.01 });
  await expectError(flows.completeCartWorkflow(container).run({ input: proof([q1, q2]) }), /^Cart cannot be completed$/, "s6.complete_with_edited_price_refused");
  await cartModule.updateLineItems(first.lineId, { unit_price: 22.22 });
  const [adjustment] = await cartModule.addLineItemAdjustments([{ item_id: first.lineId, amount: 5, code: "SYNTHETIC_PROMO" }]);
  await expectError(flows.completeCartWorkflow(container).run({ input: proof([q1, q2]) }), /^Cart cannot be completed$/, "s6.complete_with_line_adjustment_refused");
  await cartModule.softDeleteLineItemAdjustments([adjustment.id]);
  // M4 S11c facts (harness section 11): a total other than the cart's is refused under the completion lock, before payment.
  await expectError(flows.completeCartWorkflow(container).run({ input: proof([q2, q1], confirmed + 1) }), /^Cart total changed$/, "s11c.complete_with_changed_total_refused");
  const unchanged = await cartState(cart.id);
  assert.equal(unchanged.completed_at, null);
  assert.ok(unchanged.payment_collection.payment_sessions.every(session => session.status === "pending"), "a changed total authorizes nothing");
  fact("s11c.changed_total_authorizes_nothing", { orderCreated: false, sessionsAuthorized: 0, confirmedTotalMinor: confirmed });
  const order = (await flows.completeCartWorkflow(container).run({ input: proof([q2, q1]) })).result.id;
  const { orderForCart } = require("../../../src/api/store/vynvori/carts/[id]/order/route");
  assert.equal(await orderForCart(query, cart.id, customer.id), order);
  assert.equal(await orderForCart(query, cart.id, other.id), null, "another customer never learns the order id");
  fact("s11c.order_for_cart_owner_only", { found: true, otherCustomer: null });
  fact("s11b2.summary_total_is_the_total_completion_accepts", { totalMinor: summary.totalMinor, itemTotalMinor: summary.itemTotalMinor, shippingTotalMinor: summary.shippingTotalMinor, taxTotalMinor: summary.taxTotalMinor, lines: summary.lines.length, completed: true });
  const placed = (await query.graph({ entity: "order", filters: { id: order }, fields: ["sales_channel_id", "customer_id", "items.id", "items.unit_price", "items.metadata"] })).data[0];
  assert.equal(placed.customer_id, customer.id); assert.equal(placed.sales_channel_id, a.channel.id);
  assert.ok(placed.items.every(item => Number(item.unit_price) === 22.22 && item.metadata.vynvori === "personalized-line.v1"));
  fact("s6.complete_with_every_quote_succeeds", { lines: placed.items.length, unitPrice: 22.22, metadataKept: true });

  // 5. Fulfilment: refused and rolled back without a release marker or with a partial one; a covering marker releases it.
  await expectError(fulfil(order), /^Order is not released for fulfilment$/, "s6.fulfilment_without_marker_refused");
  assert.equal(await fulfilments(order), 0);
  const orders = container.resolve(Modules.ORDER);
  const marker = ids => ({ metadata: { vynvori_release_v1: { schemaVersion: "vynvori-release.v1", releasedLineIds: ids, qaDecisionId: "SYNTHETIC_QA", releasedAt: new Date().toISOString() } } });
  await orders.updateOrders(order, marker([placed.items[0].id]));
  await expectError(fulfil(order), /^Order is not released for fulfilment$/, "s6.fulfilment_with_partial_marker_refused");
  assert.equal(await fulfilments(order), 0);
  await orders.updateOrders(order, marker(placed.items.map(i => i.id)));
  await fulfil(order);
  assert.equal(await fulfilments(order), 1);
  fact("s6.fulfilment_with_covering_marker_allowed", { fulfillments: 1, writer: "order module (stand-in for M5 S12)" });

  // 6. A stock cart in a brand channel is guarded too; a stock cart in an unmapped channel is not.
  const brandStock = await newCart();
  await flows.addToCartWorkflow(container).run({ input: { cart_id: brandStock.id, items: [{ variant_id: v2.id, quantity: 1, unit_price: 29 }] } });
  await pay(brandStock.id);
  await expectError(flows.completeCartWorkflow(container).run({ input: { id: brandStock.id } }), /^Cart cannot be completed$/, "s6.brand_channel_stock_cart_refused");
  const c = await seedSyntheticChannel(container, "S6C", "uy");
  const free = await newCart(customer, c, "uy");
  await flows.addToCartWorkflow(container).run({ input: { cart_id: free.id, items: [{ variant_id: c.variants[0].id, quantity: 1, unit_price: 29 }] } });
  await pay(free.id, c);
  const freeOrder = (await flows.completeCartWorkflow(container).run({ input: { id: free.id } })).result.id;
  await fulfil(freeOrder);
  assert.equal(await fulfilments(freeOrder), 1);
  fact("s6.unmapped_channel_keeps_stock_behaviour", { completed: true, fulfillments: 1 });
  container.register(PERSONALIZATION_SETTINGS_KEY, asValue(undefined));
};
