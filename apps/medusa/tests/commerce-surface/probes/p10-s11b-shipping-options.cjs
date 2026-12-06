// M4 S11b probe (ADR-0030 D15; Root grant 2026-12-06): the delivery-option read on the disposable harness database, in-process.
// It seeds its own SYNTHETIC channels (countries ec and bo, used by no other probe) and runs the route's own mapping over Medusa
// 2.23.1's real listShippingOptionsForCartWorkflow. Nothing here is a product value. Every fact it prints is asserted first.
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { seedSyntheticChannel, flows } = require("./fixture.cjs");
const { fact } = require("./util.cjs");
const { shippingOptionViews } = require("../../../src/api/store/vynvori/carts/[id]/shipping-options/route");

exports.default = async function ({ container }) {
  const a = await seedSyntheticChannel(container, "S11BA", "ec");
  const b = await seedSyntheticChannel(container, "S11BB", "bo");
  const address = country => ({ first_name: "Syn", last_name: "Thetic", address_1: "1 Synthetic Way", city: "Synthetic", country_code: country, postal_code: "0000" });
  const customer = (await flows.createCustomersWorkflow(container).run({ input: { customersData: [{ email: `s11b-${randomUUID()}@example.invalid`, has_account: true }] } })).result[0];
  const newCart = async (s, withAddress) => (await flows.createCartWorkflow(container).run({ input: {
    region_id: s.region.id, sales_channel_id: s.channel.id, currency_code: "usd", customer_id: customer.id, ...(withAddress ? { shipping_address: address(s.country) } : {}),
  } })).result;
  const list = async cartId => (await flows.listShippingOptionsForCartWorkflow(container).run({ input: { cart_id: cartId, is_return: false, enabled_in_store: true } })).result;

  // 1. The raw answer carries what the route must drop; the mapped view keeps only id, name, flat minor amount and stock flag.
  const cart = await newCart(a, true);
  const raw = await list(cart.id);
  const rawOption = raw.find(option => option.id === a.option.id);
  assert.ok(rawOption, "the cart's own channel option is listed");
  assert.equal(rawOption.price_type, "flat");
  assert.equal(typeof rawOption.provider_id, "string", "Medusa's raw answer carries the provider id");
  const views = shippingOptionViews(raw, cart.currency_code);
  const mine = views.find(view => view.id === a.option.id);
  assert.ok(mine);
  assert.deepEqual(Object.keys(mine).sort(), ["amountMinor", "id", "insufficientInventory", "name"]);
  assert.equal(mine.amountMinor, 700, "the fixture's flat 7 usd is 700 minor units, read from Medusa, not computed from anything else");
  assert.equal(typeof mine.insufficientInventory, "boolean");
  fact("s11b.options_are_medusa_flat_amounts_minimal_fields", { listed: views.length, amountMinor: mine.amountMinor, keys: Object.keys(mine).length, providerIdDropped: true });

  // 2. Scoped to the cart's own sales channel and zone: the other channel's option never appears.
  assert.equal(raw.some(option => option.id === b.option.id), false);
  assert.equal(views.some(view => view.id === b.option.id), false);
  fact("s11b.options_scoped_to_cart_channel", { otherChannelListed: false });

  // 3. A listed option is one the existing S6 shipping step can set (the payment route's shippingOptionId).
  await flows.addShippingMethodToCartWorkflow(container).run({ input: { cart_id: cart.id, options: [{ id: mine.id }] } });
  const query = container.resolve("query");
  const [after] = (await query.graph({ entity: "cart", filters: { id: cart.id }, fields: ["shipping_methods.shipping_option_id", "shipping_methods.amount"] })).data;
  assert.deepEqual(after.shipping_methods.map(method => method.shipping_option_id), [mine.id]);
  assert.equal(Math.round(Number(after.shipping_methods[0].amount) * 100), mine.amountMinor, "the method Medusa sets costs exactly the amount it listed");
  fact("s11b.listed_option_sets_same_amount", { methods: 1, amountMinor: mine.amountMinor });

  // 4. Before an address exists, what Medusa lists is recorded, so the website never assumes an answer either way.
  const bare = await newCart(a, false);
  const bareViews = shippingOptionViews(await list(bare.id), bare.currency_code);
  assert.ok(Array.isArray(bareViews));
  fact("s11b.no_address_listing_recorded", { listed: bareViews.length, ownOptionListed: bareViews.some(view => view.id === a.option.id) });
};
