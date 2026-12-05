// Payments P1 (ADR-0029): executed facts about Medusa 2.23.1's payment module, with the test-only probe provider
// (probe-provider/index.cjs, provider id pp_vynprobe_probe). Run by the payments section of
// scripts/test-medusa-commerce.mjs through `medusa exec` on a copy of the built server whose config adds the probe
// provider. Every value is SYNTHETIC. Each fact prints one "PROBE <name> <json>" line and is asserted, so a change
// in Medusa's behaviour fails the harness instead of silently invalidating ADR-0029.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { Modules } = require("@medusajs/framework/utils");
const { seedSyntheticChannel, flows } = require("../commerce-surface/probes/fixture.cjs");
const { settle, fact } = require("../commerce-surface/probes/util.cjs");

const PROVIDER = "pp_vynprobe_probe";
const dir = process.env.VYN_PAYPROBE_DIR;
const setMode = mode => fs.writeFileSync(path.join(dir, "control.json"), JSON.stringify({ authorize: mode }));
const calls = () => fs.readFileSync(path.join(dir, "calls.jsonl"), "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
let mark = 0;
const since = () => { const all = calls(); const fresh = all.slice(mark); mark = all.length; return fresh; };

exports.default = async function ({ container }) {
  assert.ok(dir, "VYN_PAYPROBE_DIR is required");
  setMode("captured");
  const query = container.resolve("query");
  const bus = container.resolve(Modules.EVENT_BUS);
  const events = [];
  bus.subscribe("*", async e => { events.push({ name: e.name, data: e.data }); });
  const drain = async () => { await settle(500); return events.splice(0); };

  const usd = await seedSyntheticChannel(container, "PAY", "us");
  await flows.updateRegionsWorkflow(container).run({ input: { selector: { id: usd.region.id }, update: { payment_providers: ["pp_system_default", PROVIDER] } } });
  const { result: [eur] } = await flows.createRegionsWorkflow(container).run({ input: { regions: [{ name: "SYNTHETIC_REGION_PAY_EUR", currency_code: "eur", countries: ["it"], payment_providers: ["pp_system_default"] }] } });
  fs.writeFileSync(path.join(dir, "store-key.json"), JSON.stringify({ key: usd.key.token }));
  const { result: [customer] } = await flows.createCustomersWorkflow(container).run({ input: { customersData: [{ email: "synthetic-pay@example.invalid", has_account: true }] } });

  async function cartReady(region, country, currency) {
    const { result: cart } = await flows.createCartWorkflow(container).run({ input: {
      region_id: region.id, sales_channel_id: usd.channel.id, currency_code: currency, customer_id: customer.id,
      shipping_address: { first_name: "Syn", last_name: "Thetic", address_1: "1 Synthetic Way", city: "Synthetic", country_code: country, postal_code: "00000" },
    } });
    await flows.addToCartWorkflow(container).run({ input: { cart_id: cart.id, items: [{ variant_id: usd.variants[0].id, quantity: 1, unit_price: 29, metadata: { personalization_key: "SYNTHETIC_pay" } }] } });
    if (region.id === usd.region.id) await flows.addShippingMethodToCartWorkflow(container).run({ input: { cart_id: cart.id, options: [{ id: usd.option.id }] } });
    const { result: collection } = await flows.createPaymentCollectionForCartWorkflow(container).run({ input: { cart_id: cart.id } });
    return { cart, collection };
  }
  const browserData = { capture_method: "manual", metadata: { service: "SYNTHETIC_forged" }, statement_descriptor_suffix: "SYNTHETIC_FORGED", brand: "SYNTHETIC_forged_brand", account_id: "ffffffffffffffffffffffff" };
  since();

  // Fact 6: a provider can be enabled on one region only; a session for it in another region is refused.
  {
    const { collection } = await cartReady(eur, "it", "eur");
    let refused;
    try { await flows.createPaymentSessionsWorkflow(container).run({ input: { payment_collection_id: collection.id, provider_id: PROVIDER, data: {} } }); }
    catch (error) { refused = String(error.message); }
    assert.ok(refused, "a provider not enabled on the region must be refused");
    assert.equal(since().filter(c => c.method === "initiatePayment").length, 0, "the provider is never called for a region it is not enabled on");
    fact("pay.provider_is_region_scoped", { refused: true, message: refused.slice(0, 160), providerCalled: false });
  }

  // Facts 3 and 4: what the provider sees at session creation, and what Medusa stores.
  const { cart, collection } = await cartReady(usd.region, "us", "usd");
  const { result: session } = await flows.createPaymentSessionsWorkflow(container).run({ input: { payment_collection_id: collection.id, provider_id: PROVIDER, customer_id: customer.id, data: browserData } });
  {
    const created = since();
    const constructed = calls().find(c => c.method === "constructor");
    const initiate = created.find(c => c.method === "initiatePayment");
    assert.ok(initiate);
    const stored = (await query.graph({ entity: "payment_session", filters: { id: session.id }, fields: ["id", "data", "amount", "currency_code"] })).data[0];
    const browserKeysReachProvider = Object.keys(browserData).filter(k => k in initiate.data);
    const browserKeysStored = Object.keys(browserData).filter(k => k in stored.data && JSON.stringify(stored.data[k]) === JSON.stringify(browserData[k]));
    fact("pay.session_data_merge", {
      providerReceives: Object.keys(initiate.data).sort(), browserKeysReachProvider, storedKeys: Object.keys(stored.data).sort(),
      browserKeysStoredUnchanged: browserKeysStored, providerOverrideWins: stored.data.capture_method === "automatic",
    });
    assert.equal(initiate.data.session_id, session.id, "Medusa adds session_id to the data it passes the provider");
    assert.equal(stored.data.capture_method, "automatic", "a key the provider returns overrides the browser value");
    assert.deepEqual(Object.keys(browserData).filter(k => !(k in initiate.data)), [], "every browser-supplied data key reaches initiatePayment");
    assert.deepEqual(browserKeysStored.sort(), ["account_id", "brand", "metadata", "statement_descriptor_suffix"], "browser keys the provider does not return persist in the stored session data");
    fact("pay.initiate_context", { contextKeys: initiate.contextKeys, idempotencyKeyIsSessionId: initiate.idempotencyKey === session.id, amount: initiate.amount, amountType: typeof initiate.amount, currency: initiate.currency });
    assert.equal(initiate.idempotencyKey, session.id);
    assert.equal(initiate.contextKeys.some(k => ["cart", "cart_id", "sales_channel_id", "region_id"].includes(k)), false, "no cart or channel in the provider context");
    const reachable = (await query.graph({ entity: "payment_collection", filters: { id: collection.id }, fields: ["id", "cart.id", "cart.sales_channel_id", "cart.region_id", "cart.customer_id"] })).data[0];
    assert.equal(reachable.cart.sales_channel_id, usd.channel.id);
    fact("pay.sales_channel_reachable_server_side", {
      inProviderContext: initiate.contextKeys.includes("cart") || initiate.contextKeys.includes("sales_channel_id"),
      viaQueryFromPaymentCollection: reachable.cart.sales_channel_id === usd.channel.id,
      providerContainerHasQuery: constructed?.hasQuery ?? null, providerContainerHasRemoteQuery: constructed?.hasRemoteQuery ?? null,
    });
  }

  // Fact 2: Medusa's own write fails after the provider succeeded -> Medusa calls cancelPayment.
  {
    setMode("poison");
    let failed;
    try { await flows.completeCartWorkflow(container).run({ input: { id: cart.id } }); } catch (error) { failed = String(error.message); }
    const seen = since();
    assert.ok(failed, "the induced write failure must fail completion");
    const authorizeCalls = seen.filter(c => c.method === "authorizePayment").length;
    const cancels = seen.filter(c => c.method === "cancelPayment");
    fact("pay.cancel_after_medusa_write_failure", { completionFailed: true, authorizeCalls, cancelPaymentCalls: cancels.length, cancelSeesProviderData: cancels[0] ? "vyn_probe_poison" in (cancels[0].data ?? {}) : null, order: seen.map(c => c.method) });
    assert.equal(cancels.length, 1, "exactly one cancelPayment after the provider succeeded and Medusa's write failed");
    const left = (await query.graph({ entity: "payment_session", filters: { id: session.id }, fields: ["status", "authorized_at", "payment.id"] })).data;
    fact("pay.session_after_cancel", { sessions: left.map(s => ({ status: s.status, authorized: Boolean(s.authorized_at), payment: Boolean(s.payment?.id) })) });
  }

  // Fact 1: authorizePayment returning `captured` -> one Payment, one Capture; completion is idempotent.
  let paymentId;
  {
    setMode("captured");
    const latest = (await query.graph({ entity: "payment_collection", filters: { id: collection.id }, fields: ["payment_sessions.id", "payment_sessions.status"] })).data[0];
    if (!latest.payment_sessions.some(s => s.status === "pending")) {
      await flows.createPaymentSessionsWorkflow(container).run({ input: { payment_collection_id: collection.id, provider_id: PROVIDER, customer_id: customer.id, data: {} } });
    }
    since(); await drain();
    const { result: order } = await flows.completeCartWorkflow(container).run({ input: { id: cart.id } });
    const completeEvents = await drain();
    const seen = since();
    const again = await flows.completeCartWorkflow(container).run({ input: { id: cart.id } });
    const againSeen = since();
    const againEvents = await drain();
    const o = (await query.graph({ entity: "order", filters: { id: order.id }, fields: ["id", "status", "payment_status", "payment_collections.status", "payment_collections.captured_amount", "payment_collections.payments.id", "payment_collections.payments.captured_at", "payment_collections.payments.captures.id", "payment_collections.payments.captures.amount", "payment_collections.payments.data"] })).data[0];
    const payments = o.payment_collections.flatMap(pc => pc.payments);
    paymentId = payments[0]?.id;
    fact("pay.captured_in_authorize", {
      payments: payments.length, captures: payments[0]?.captures?.length ?? 0, capturedAt: Boolean(payments[0]?.captured_at),
      collectionStatus: o.payment_collections[0].status, paymentStatus: o.payment_status, capturedAmount: Number(o.payment_collections[0].captured_amount),
      providerCalls: seen.map(c => c.method), capturePaymentCalled: seen.some(c => c.method === "capturePayment"),
      events: completeEvents.map(e => e.name).filter(n => n.startsWith("payment") || n.startsWith("order.placed")).sort(),
    });
    const captureCreated = completeEvents.filter(e => e.name === "payment.capture.created");
    fact("pay.captured_in_authorize_events", { workflowPaymentCaptured: completeEvents.some(e => e.name === "payment.captured"), moduleCaptureCreated: captureCreated.map(e => e.data), orderPlaced: completeEvents.filter(e => e.name === "order.placed").map(e => e.data) });
    assert.equal(completeEvents.some(e => e.name === "payment.captured"), false, "a capture inside authorizePayment emits no payment.captured workflow event");
    assert.equal(captureCreated.length, 1);
    assert.equal(seen.some(c => c.method === "capturePayment"), false, "Medusa does not call capturePayment for a payment captured in authorize");
    assert.equal(payments.length, 1);
    assert.equal(payments[0].captures.length, 1);
    assert.ok(payments[0].captured_at);
    fact("pay.completion_idempotent", { sameOrder: again.result.id === order.id, providerCallsOnSecondCompletion: againSeen.map(c => c.method), eventsOnSecond: againEvents.map(e => e.name) });
    assert.equal(again.result.id, order.id);
    assert.equal(againSeen.filter(c => c.method === "authorizePayment").length, 0);
  }

  // Fact 7: refunds for a payment captured inside authorizePayment.
  {
    since();
    await flows.refundPaymentWorkflow(container).run({ input: { payment_id: paymentId, amount: 5, idempotency_key: "SYNTHETIC_refund_1" } });
    const first = since().filter(c => c.method === "refundPayment");
    await flows.refundPaymentWorkflow(container).run({ input: { payment_id: paymentId, amount: 5, idempotency_key: "SYNTHETIC_refund_1" } });
    const replay = since().filter(c => c.method === "refundPayment");
    let over;
    try { await flows.refundPaymentWorkflow(container).run({ input: { payment_id: paymentId, amount: 1000, idempotency_key: "SYNTHETIC_refund_2" } }); } catch (error) { over = String(error.message); }
    const overCalls = since().filter(c => c.method === "refundPayment");
    await flows.refundPaymentWorkflow(container).run({ input: { payment_id: paymentId, amount: 3, idempotency_key: "SYNTHETIC_refund_3" } });
    const second = since().filter(c => c.method === "refundPayment");
    const refunds = (await query.graph({ entity: "payment", filters: { id: paymentId }, fields: ["refunds.id", "refunds.amount", "refunds.idempotency_key"] })).data[0].refunds;
    fact("pay.refund_after_capture_in_authorize", {
      providerRefundCalls: first.length, amountSeen: first[0]?.amount, amountShape: typeof first[0]?.amount === "object" ? Object.keys(first[0].amount).sort() : typeof first[0]?.amount, idempotencyKeySeen: first[0]?.idempotencyKey,
      replaySameKeyProviderCalls: replay.length, overRefundRefused: Boolean(over), overRefundProviderCalls: overCalls.length, overMessage: over?.slice(0, 160),
      partialSecondCalls: second.length, refundRows: refunds.map(r => ({ amount: Number(r.amount), key: r.idempotency_key })),
    });
    assert.equal(first.length, 1);
    assert.equal(first[0].idempotencyKey, "SYNTHETIC_refund_1");
    assert.equal(replay.length, 0, "a refund replay with the same key does not call the provider again");
    assert.ok(over); assert.equal(overCalls.length, 0);
    assert.equal(refunds.length, 2);
  }
};
