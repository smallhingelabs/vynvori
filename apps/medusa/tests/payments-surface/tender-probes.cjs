// Payments P4/P5a (ADR-0029): executed facts for the REAL ctokens provider inside Medusa 2.23.1 against the P3 fake relics,
// with the provider input built by the P5a server code (compiled copy) exactly as the payment-session route builds it.
// Run by tender-harness.mjs through `medusa exec`. Every value is SYNTHETIC. Each fact prints "PROBE <name> <json>" and is
// asserted, so a change fails the harness.
const assert = require("node:assert/strict");
const path = require("node:path");
const { seedSyntheticChannel, flows } = require("../commerce-surface/probes/fixture.cjs");
const { fact } = require("../commerce-surface/probes/util.cjs");

const PROVIDER = "pp_ctokens_ctokens";
const server = process.env.VYN_TENDER_SERVER;
const account = process.env.VYN_TENDER_ACCOUNT;
const issuer = process.env.VYN_TENDER_ISSUER;
const caps = JSON.parse(process.env.VYN_TENDER_CAPS ?? "{}");

exports.default = async function ({ container }) {
  assert.ok(server && account && issuer, "the tender harness environment is required");
  const { sessionData } = require(path.join(server, "src", "payments", "tender.js"));
  const { customerSpentTodayCtokens, cartTotalCtokens, withCtokensCapAtCompletion } = require(path.join(server, "src", "api", "store", "vynvori", "payments-step.js"));
  const locks = container.resolve("locking");
  const { RelicsClient } = require(path.join(server, "src", "modules", "ctokens", "relics-client.js"));
  const query = container.resolve("query");
  const usd = await seedSyntheticChannel(container, "TND", "pa");
  await flows.updateRegionsWorkflow(container).run({ input: { selector: { id: usd.region.id }, update: { payment_providers: ["pp_system_default", PROVIDER] } } });
  const { result: [customer, other] } = await flows.createCustomersWorkflow(container).run({ input: { customersData: [
    { email: "synthetic-tender@example.invalid", has_account: true }, { email: "synthetic-tender-2@example.invalid", has_account: true },
  ] } });
  const enabled = (await query.graph({ entity: "region", fields: ["payment_providers.id"], filters: { id: usd.region.id } })).data[0].payment_providers.map(p => p.id).sort();
  fact("pay5.ctokens_provider_registered_on_region", { providers: enabled });
  assert.deepEqual(enabled, ["pp_ctokens_ctokens", "pp_system_default"]);

  async function readyCart(owner) {
    const { result: cart } = await flows.createCartWorkflow(container).run({ input: {
      region_id: usd.region.id, sales_channel_id: usd.channel.id, currency_code: "usd", customer_id: owner.id,
      shipping_address: { first_name: "Syn", last_name: "Thetic", address_1: "1 Synthetic Way", city: "Synthetic", country_code: "pa", postal_code: "00000" },
    } });
    await flows.addToCartWorkflow(container).run({ input: { cart_id: cart.id, items: [{ variant_id: usd.variants[0].id, quantity: 1, unit_price: 29 }] } });
    await flows.addShippingMethodToCartWorkflow(container).run({ input: { cart_id: cart.id, options: [{ id: usd.option.id }] } });
    const { result: collection } = await flows.createPaymentCollectionForCartWorkflow(container).run({ input: { cart_id: cart.id } });
    return { cart, collection };
  }
  const openSession = async (owner, cart, collection) => {
    const spent = await customerSpentTodayCtokens(query, owner.id, new Date());
    const data = sessionData({ tender: "ctokens", brand: "vynvori", cartId: cart.id, paymentCollectionId: collection.id, identity: { issuer, subject: account }, spentTodayCtokens: spent });
    const { result } = await flows.createPaymentSessionsWorkflow(container).run({ input: { payment_collection_id: collection.id, provider_id: PROVIDER, customer_id: owner.id, data } });
    assert.ok(result?.id, "one session");
    return { spent, result };
  };
  const relics = new RelicsClient(JSON.parse(process.env.VYN_TENDER_RELICS ?? "{}"));
  const balance = async () => { const read = await relics.readCtokensBalance(account); assert.ok(read.ok); return read.value.balance; };

  // 1. A ctokens session from server-built input; no money moves at initiate.
  const first = await readyCart(customer);
  const total = await cartTotalCtokens(query, first.cart.id);
  const before = await balance();
  const { spent: spentBefore, result: session } = await openSession(customer, first.cart, first.collection);
  const stored = (await query.graph({ entity: "payment_session", fields: ["id", "status", "data"], filters: { id: session.id } })).data[0];
  fact("pay5.ctokens_session_from_server_input", { status: stored.status, schemaVersion: stored.data.vynvori?.schemaVersion, totalCtokens: total, spentBefore, balanceUnchanged: (await balance()) === before });
  assert.equal(total, 3600, "29 USD line + 7 USD shipping = 3600 ctokens");
  assert.equal(spentBefore, 0);
  assert.equal(stored.data.vynvori.schemaVersion, "payments-ctokens.v1");
  assert.equal(stored.data.vynvori.amountCtokens, 3600);
  assert.equal(await balance(), before, "initiate makes no money call");

  // A second cart whose session opens BEFORE the first captures: its snapshot of spent-today is 0, so initiate passes.
  const early = await readyCart(customer);
  const { spent: earlySpent } = await openSession(customer, early.cart, early.collection);
  assert.equal(earlySpent, 0);
  const completeUnderCap = (cartId) => withCtokensCapAtCompletion(query, locks, cartId, customer.id, 10, caps,
    async () => (await flows.completeCartWorkflow(container).run({ input: { id: cartId } })).result);

  // 2. Completion (through the route's cap guard) authorizes and captures once; the order holds a captured ctokens payment.
  const order = await completeUnderCap(first.cart.id);
  const paid = (await query.graph({ entity: "order", fields: ["id", "payment_collections.status", "payment_collections.payments.provider_id", "payment_collections.payments.captured_at", "payment_collections.payments.amount"], filters: { id: order.id } })).data[0];
  const payment = paid.payment_collections[0].payments[0];
  const after = await balance();
  fact("pay5.ctokens_completion_captures_once", { provider: payment.provider_id, captured: payment.captured_at !== null, collection: paid.payment_collections[0].status, debited: before - after });
  assert.equal(payment.provider_id, PROVIDER);
  assert.ok(payment.captured_at, "capture happens inside authorize");
  assert.equal(before - after, 3600, "relics debited exactly the cart total, once");

  // 3. The daily cap reads Medusa's own captured ctokens payments for this customer only.
  const spentNow = await customerSpentTodayCtokens(query, customer.id, new Date());
  const spentOther = await customerSpentTodayCtokens(query, other.id, new Date());
  fact("pay5.spent_today_from_medusa", { customer: spentNow, otherCustomer: spentOther });
  assert.equal(spentNow, 3600);
  assert.equal(spentOther, 0);

  // 3b. Security review P5a HIGH 1: the early cart's completion re-reads the caps under the customer lock and is refused, with
  //     relics never called; without the guard both carts would capture.
  let earlyRefused;
  try { await completeUnderCap(early.cart.id); } catch (error) { earlyRefused = error?.code ?? String(error?.message); }
  const earlyOrder = (await query.graph({ entity: "cart", fields: ["id", "completed_at"], filters: { id: early.cart.id } })).data[0];
  fact("pay5.daily_cap_rechecked_at_completion", { refused: earlyRefused, completed: Boolean(earlyOrder.completed_at), balanceUnchanged: (await balance()) === after });
  assert.equal(earlyRefused, "TENDER_UNAVAILABLE");
  assert.equal(earlyOrder.completed_at, null);
  assert.equal(await balance(), after);

  // 4. A second cart the same day goes over the daily cap: the session is refused and relics is never called.
  const second = await readyCart(customer);
  let refused;
  try { await openSession(customer, second.cart, second.collection); } catch (error) { refused = String(error.message); }
  const left = (await query.graph({ entity: "payment_session", fields: ["id"], filters: { payment_collection_id: second.collection.id } })).data;
  fact("pay5.daily_cap_refuses_second_cart", { refused: Boolean(refused), sessionsLeft: left.length, cap: caps.maxPerCustomerPerDay, balanceUnchanged: (await balance()) === after });
  assert.ok(refused, "3600 + 3600 is over the synthetic daily cap");
  assert.equal(left.length, 0);
  assert.equal(await balance(), after);
};
