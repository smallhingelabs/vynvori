// Payments P8 (ADR-0029): the payments acceptance facts, run by tender-harness.mjs (`card: true`) through `medusa exec`.
// Both REAL providers inside Medusa 2.23.1 on two brands: vynvori-stripe over the in-process fake Stripe transport (test mode;
// the browser's confirmation with a test card is the fake's `confirm`), and ctokens against the P3 fake relics process. The
// brand comes from each cart's sales channel through the P5a server code, exactly as the payment-session route derives it.
// Every value is SYNTHETIC. Each fact prints "PROBE <name> <json>" and is asserted, so a change fails the harness.
const assert = require("node:assert/strict");
const path = require("node:path");
const { Modules } = require("@medusajs/framework/utils");
const { seedSyntheticChannel, flows } = require("../commerce-surface/probes/fixture.cjs");
const { fact, settle } = require("../commerce-surface/probes/util.cjs");
const { fakeStripe, SYNTHETIC_WEBHOOK_SECRET } = require("./fake-stripe.cjs");

const CARD = "pp_vynvori-stripe_card";
const CTOKENS = "pp_ctokens_ctokens";
const server = process.env.VYN_TENDER_SERVER;
const account = process.env.VYN_TENDER_ACCOUNT;
const issuer = process.env.VYN_TENDER_ISSUER;
const control = process.env.VYN_TENDER_CONTROL;
const card = JSON.parse(process.env.VYN_TENDER_CARD || "null");
const relicsConfig = JSON.parse(process.env.VYN_TENDER_RELICS ?? "{}");
const relicsState = async () => (await fetch(`${control}/state`)).json();

exports.default = async function ({ container }) {
  assert.ok(server && account && issuer && control && card, "the acceptance harness environment (card: true) is required");
  process.env.M4_MEDUSA_COMMERCE_SANDBOX = "true"; // the P6 admin route answers only on the commerce sandbox Medusa; this process is one
  const { brandForChannel, sessionData } = require(path.join(server, "src", "payments", "tender.js"));
  const { reconcilePayments } = require(path.join(server, "src", "payments", "reconcile.js"));
  const { medusaReconcilePort, relicsReconcilePort } = require(path.join(server, "src", "api", "admin", "vynvori", "payments", "reconcile", "route.js"));
  const refundRoute = require(path.join(server, "src", "api", "admin", "vynvori", "payments", "refund", "route.js"));
  const VynvoriStripe = require(path.join(server, "src", "modules", "vynvori-stripe", "service.js")).default;
  const query = container.resolve("query");
  const paymentModule = container.resolve("payment");
  const bus = container.resolve(Modules.EVENT_BUS);
  const events = [];
  bus.subscribe("*", async e => { events.push({ name: e.name, data: e.data }); });
  const drain = async () => { await settle(500); return events.splice(0); };
  const stripe = fakeStripe();
  const started = new Date(Date.now() - 60_000);

  // Two brands: one synthetic channel and USD region each. The storefront-to-channel map is what the route reads from settings.
  const brands = { vynvori: await seedSyntheticChannel(container, "ACV", "fj"), memeskins: await seedSyntheticChannel(container, "ACM", "ws") };
  const channelForStorefront = new Map(Object.entries(brands).map(([brand, seeded]) => [brand, seeded.channel.id]));
  for (const seeded of Object.values(brands)) {
    await flows.updateRegionsWorkflow(container).run({ input: { selector: { id: seeded.region.id }, update: { payment_providers: ["pp_system_default", CARD, CTOKENS] } } });
  }
  const { result: customers } = await flows.createCustomersWorkflow(container).run({ input: { customersData: ["a", "b", "c", "d"].map(x => ({ email: `synthetic-acceptance-${x}@example.invalid`, has_account: true })) } });

  async function openCart(seeded, owner, unitPrice) {
    const { result: cart } = await flows.createCartWorkflow(container).run({ input: {
      region_id: seeded.region.id, sales_channel_id: seeded.channel.id, currency_code: "usd", customer_id: owner.id,
      shipping_address: { first_name: "Syn", last_name: "Thetic", address_1: "1 Synthetic Way", city: "Synthetic", country_code: seeded.country, postal_code: "00000" },
    } });
    await flows.addToCartWorkflow(container).run({ input: { cart_id: cart.id, items: [{ variant_id: seeded.variants[0].id, quantity: 1, unit_price: unitPrice }] } });
    await flows.addShippingMethodToCartWorkflow(container).run({ input: { cart_id: cart.id, options: [{ id: seeded.option.id }] } });
    const { result: collection } = await flows.createPaymentCollectionForCartWorkflow(container).run({ input: { cart_id: cart.id } });
    return { cart, collection, brand: brandForChannel(channelForStorefront, cart.sales_channel_id) };
  }
  async function openSession(tender, owner, open) {
    const data = sessionData({ tender, brand: open.brand, cartId: open.cart.id, paymentCollectionId: open.collection.id, identity: { issuer, subject: account }, spentTodayCtokens: 0 });
    const { result } = await flows.createPaymentSessionsWorkflow(container).run({ input: { payment_collection_id: open.collection.id, provider_id: tender === "card" ? CARD : CTOKENS, customer_id: owner.id, data } });
    assert.ok(result?.id, "one session");
    return result;
  }
  const complete = async cartId => (await flows.completeCartWorkflow(container).run({ input: { id: cartId } })).result;
  const paymentOf = async orderId => (await query.graph({ entity: "order", fields: ["id", "sales_channel_id", "payment_collections.status", "payment_collections.payments.id", "payment_collections.payments.provider_id", "payment_collections.payments.captured_at", "payment_collections.payments.amount"], filters: { id: orderId } })).data[0];
  const named = (list, prefix) => list.map(e => e.name).filter(n => n.startsWith(prefix));

  // 1. A card order on each brand: the PaymentIntent carries this deployment's service tag, the cart's own brand (from its sales
  //    channel) and that brand's statement suffix; the confirmed intent completes as one captured card payment.
  await drain();
  const cardOrders = {};
  for (const [index, brand] of ["vynvori", "memeskins"].entries()) {
    const open = await openCart(brands[brand], customers[index], 29);
    const session = await openSession("card", customers[index], open);
    const intent = stripe.intentForSession(session.id);
    stripe.confirm(intent.id, "succeeded");
    const order = await complete(open.cart.id);
    const paid = await paymentOf(order.id);
    const payment = paid.payment_collections[0].payments[0];
    cardOrders[brand] = { brand: open.brand, cartId: open.cart.id, sessionId: session.id, orderId: order.id, paymentId: payment.id, intentId: intent.id, channel: paid.sales_channel_id,
      service: intent.metadata.service, metaBrand: intent.metadata.brand, suffix: intent.statement_descriptor_suffix, amountMinor: intent.amount, provider: payment.provider_id, captured: payment.captured_at !== null };
  }
  const cardEvents = await drain();
  // Fact found here (P8): Medusa's stock Stripe base, which vynvori-stripe extends, creates a Stripe Customer as the payment account
  // holder for the session's Medusa customer, sending the customer's email (and name, phone, billing address when present) to the
  // shared Stripe account. P2 did not override it. Asserted as observed so a change is seen; escalated in ADR-0029 P8.
  const stripeCustomers = stripe.customersCreated();
  fact("pay8.card_session_creates_stripe_customer", { created: stripeCustomers.length, fields: [...new Set(stripeCustomers.flatMap(c => c.fields))].sort(), withIdempotencyKey: stripeCustomers.every(c => c.idempotencyKey) });
  assert.equal(stripeCustomers.length, 2, "one Stripe Customer per Medusa customer that paid by card");
  assert.ok(stripeCustomers.every(c => c.fields.includes("email")), "the customer's email is sent to Stripe");
  const cardView = Object.fromEntries(Object.entries(cardOrders).map(([b, o]) => [b, { brand: o.brand, metaBrand: o.metaBrand, suffix: o.suffix, service: o.service, provider: o.provider, captured: o.captured, amountMinor: o.amountMinor }]));
  fact("pay8.card_orders_two_brands", { orders: cardView, stripeCreates: stripe.calls().create, captureCreated: named(cardEvents, "payment.capture.created").length, orderPlaced: named(cardEvents, "order.placed").length });
  for (const brand of ["vynvori", "memeskins"]) {
    const o = cardOrders[brand];
    assert.equal(o.brand, brand, "the brand comes from the cart's sales channel");
    assert.equal(o.channel, brands[brand].channel.id);
    assert.equal(o.metaBrand, brand);
    assert.equal(o.suffix, card.suffixes[brand], "each brand's own statement suffix");
    assert.equal(o.service, card.serviceTag);
    assert.equal(o.provider, CARD);
    assert.ok(o.captured, "capture inside authorize");
    assert.equal(o.amountMinor, 3600, "29 USD line + 7 USD shipping, in cents");
  }
  assert.equal(stripe.calls().create, 2, "one PaymentIntent per order");
  assert.equal(named(cardEvents, "payment.capture.created").length, 2, "one capture event per order");
  assert.equal(named(cardEvents, "order.placed").length, 2);

  // 2. A ctokens order on each brand (USD regions), each debited once from the fake relics.
  const relicsBefore = await relicsState();
  const ctokensOrders = {};
  for (const [index, brand] of ["vynvori", "memeskins"].entries()) {
    const owner = customers[index + 2];
    const open = await openCart(brands[brand], owner, 1);
    const session = await openSession("ctokens", owner, open);
    const order = await complete(open.cart.id);
    const payment = (await paymentOf(order.id)).payment_collections[0].payments[0];
    const stored = (await query.graph({ entity: "payment_session", fields: ["id", "data"], filters: { id: session.id } })).data[0];
    ctokensOrders[brand] = { brand: open.brand, cartId: open.cart.id, storedBrand: stored.data?.vynvori?.brand, provider: payment.provider_id, captured: payment.captured_at !== null, orderId: order.id, sessionId: session.id };
  }
  const relicsAfter = await relicsState();
  const ctokensEvents = await drain();
  fact("pay8.ctokens_orders_two_brands", { orders: Object.fromEntries(Object.entries(ctokensOrders).map(([b, o]) => [b, { brand: o.brand, storedBrand: o.storedBrand, provider: o.provider, captured: o.captured }])),
    captures: relicsAfter.calls.capture - relicsBefore.calls.capture, debited: relicsBefore.balance - relicsAfter.balance, captureCreated: named(ctokensEvents, "payment.capture.created").length });
  for (const brand of ["vynvori", "memeskins"]) {
    assert.equal(ctokensOrders[brand].brand, brand);
    assert.equal(ctokensOrders[brand].storedBrand, brand, "the stored ctokens data names the cart's brand");
    assert.equal(ctokensOrders[brand].provider, CTOKENS);
    assert.ok(ctokensOrders[brand].captured);
  }
  assert.equal(relicsAfter.calls.capture - relicsBefore.calls.capture, 2, "one relics capture per order");
  assert.equal(relicsBefore.balance - relicsAfter.balance, 1600, "2 x (1 USD line + 7 USD shipping) = 1600 ctokens, once each");
  assert.equal(named(ctokensEvents, "payment.capture.created").length, 2);

  // 3. Replay: completing each paid cart again returns the same order, calls neither Stripe nor relics, and emits nothing, so
  //    M4's intake (which reads order.placed and payment.capture.created, plus its pull) sees one capture per order.
  const stripeBeforeReplay = stripe.calls();
  const relicsBeforeReplay = await relicsState();
  const replays = [];
  for (const o of [...Object.values(cardOrders), ...Object.values(ctokensOrders)]) replays.push((await complete(o.cartId)).id === o.orderId);
  const replayEvents = (await drain()).map(e => e.name).filter(n => n.startsWith("payment") || n.startsWith("order"));
  const relicsAfterReplay = await relicsState();
  fact("pay8.completion_replay_is_inert", { replays: replays.length, sameOrder: replays.every(Boolean), stripeCalls: { create: stripe.calls().create - stripeBeforeReplay.create, retrieve: stripe.calls().retrieve - stripeBeforeReplay.retrieve },
    relicsCalls: { authorize: relicsAfterReplay.calls.authorize - relicsBeforeReplay.calls.authorize, capture: relicsAfterReplay.calls.capture - relicsBeforeReplay.calls.capture }, events: replayEvents });
  assert.equal(replays.length, 4);
  assert.ok(replays.every(Boolean), "the same order comes back");
  assert.equal(stripe.calls().create, stripeBeforeReplay.create);
  assert.equal(stripe.calls().retrieve, stripeBeforeReplay.retrieve, "no authorize on a replay");
  assert.deepEqual(relicsAfterReplay.calls, relicsBeforeReplay.calls);
  assert.deepEqual(replayEvents, [], "no second capture or order event");

  // 4. Unknown on card: a confirmation left open (3DS not finished) does not complete the cart and creates no payment; once the
  //    same intent succeeds, the same session completes. No second PaymentIntent is made.
  const pending = await openCart(brands.vynvori, customers[0], 29);
  const pendingSession = await openSession("card", customers[0], pending);
  const pendingIntent = stripe.intentForSession(pendingSession.id);
  stripe.confirm(pendingIntent.id, "requires_action");
  let refusedOpen;
  try { await complete(pending.cart.id); } catch (error) { refusedOpen = String(error?.message ?? error).slice(0, 120); }
  const afterOpen = (await query.graph({ entity: "cart", fields: ["id", "completed_at", "payment_collection.payments.id"], filters: { id: pending.cart.id } })).data[0];
  stripe.confirm(pendingIntent.id, "succeeded");
  const createsBefore = stripe.calls().create;
  const lateOrder = await complete(pending.cart.id);
  const late = (await paymentOf(lateOrder.id)).payment_collections[0].payments[0];
  fact("pay8.card_open_confirmation_is_not_paid", { refused: Boolean(refusedOpen), completed: Boolean(afterOpen.completed_at), payments: afterOpen.payment_collection?.payments?.length ?? 0, laterCaptured: late.captured_at !== null, newIntents: stripe.calls().create - createsBefore });
  assert.ok(refusedOpen, "an open confirmation does not complete");
  assert.equal(afterOpen.completed_at, null);
  assert.equal(afterOpen.payment_collection?.payments?.length ?? 0, 0, "no payment row for an open intent");
  assert.ok(late.captured_at, "the same intent, once succeeded, completes");
  assert.equal(stripe.calls().create, createsBefore, "no second PaymentIntent");
  await drain();

  // 5. Card refund and partial refund through the operator refund route: a partial refund, then the rest under another key, one
  //    Stripe refund each; the same key replays with no call; more than what is left is refused before any call.
  const call = async body => {
    const res = { statusCode: 200, body: undefined, setHeader() {}, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; return this; } };
    await refundRoute.POST({ body, headers: { "content-type": "application/json" }, scope: container, auth_context: { actor_type: "user", actor_id: "user_SYNTHETIC" } }, res);
    return { status: res.statusCode, code: res.body?.code };
  };
  const refunded = cardOrders.memeskins;
  const refundBase = { orderId: refunded.orderId, tender: "card", reason: "SYNTHETIC acceptance refund" };
  const refundsBefore = stripe.calls().refund;
  const partial = await call({ ...refundBase, amountMinor: 1000, operatorKey: "SYNTHETICacceptKey0001" });
  const partialReplay = await call({ ...refundBase, amountMinor: 1000, operatorKey: "SYNTHETICacceptKey0001" });
  const over = await call({ ...refundBase, amountMinor: 2601, operatorKey: "SYNTHETICacceptKey0002" });
  const rest = await call({ ...refundBase, amountMinor: 2600, operatorKey: "SYNTHETICacceptKey0003" });
  const stripeRefunds = stripe.refundsOf(refunded.intentId).map(r => r.amount);
  fact("pay8.card_partial_then_full_refund", { partial, partialReplay, over, rest, stripeRefunds, refundCalls: stripe.calls().refund - refundsBefore });
  assert.deepEqual(partial, { status: 200, code: "REFUNDED" });
  assert.deepEqual(partialReplay, { status: 200, code: "REPLAYED" });
  assert.deepEqual(over, { status: 409, code: "OVER_REFUND" });
  assert.deepEqual(rest, { status: 200, code: "REFUNDED" });
  assert.deepEqual(stripeRefunds, [1000, 2600], "one Stripe refund per accepted request, nothing for the replay or the refusal");

  // 6. A ctokens partial refund through the same route reaches relics once.
  const ctRefund = ctokensOrders.vynvori;
  const relicsBeforeRefund = await relicsState();
  const ctPartial = await call({ orderId: ctRefund.orderId, tender: "ctokens", amountMinor: 300, reason: "SYNTHETIC acceptance refund", operatorKey: "SYNTHETICacceptKey0004" });
  const relicsAfterRefund = await relicsState();
  fact("pay8.ctokens_partial_refund", { result: ctPartial, relicsRefunds: relicsAfterRefund.calls.refund - relicsBeforeRefund.calls.refund, credited: relicsAfterRefund.balance - relicsBeforeRefund.balance });
  assert.deepEqual(ctPartial, { status: 200, code: "REFUNDED" });
  assert.equal(relicsAfterRefund.calls.refund - relicsBeforeRefund.calls.refund, 1);
  assert.equal(relicsAfterRefund.balance - relicsBeforeRefund.balance, 300);

  // 7. Webhooks on the shared account: a correctly signed event for another service's intent is not acted on; this deployment's
  //    own succeeded intent is; a body with a wrong signature throws.
  const provider = new VynvoriStripe({ logger: { error() {} } }, { ...card, webhookSecret: SYNTHETIC_WEBHOOK_SECRET });
  provider.stripe_ = stripe;
  const own = stripe.intent(cardOrders.vynvori.intentId);
  const foreign = { ...own, id: "pi_SYNTHETICforeign0001", metadata: { ...own.metadata, service: "another-tcm-service" } };
  const foreignAction = (await provider.getWebhookActionAndData(stripe.signedEvent("payment_intent.succeeded", foreign))).action;
  const ownAction = (await provider.getWebhookActionAndData(stripe.signedEvent("payment_intent.succeeded", own))).action;
  let unsigned;
  try { await provider.getWebhookActionAndData({ ...stripe.signedEvent("payment_intent.succeeded", own), headers: { "stripe-signature": "t=1,v1=00" } }); } catch { unsigned = "refused"; }
  fact("pay8.webhook_foreign_service_ignored", { foreign: foreignAction, own: ownAction, unsigned });
  assert.equal(foreignAction, "not_supported");
  assert.equal(ownAction, "captured");
  assert.equal(unsigned, "refused");

  // 8. After all of the above, one reconcile pass over both tenders finds nothing for these orders.
  await settle(1100);
  const report = await reconcilePayments({ medusa: medusaReconcilePort(query, paymentModule), stripe: provider.reconcilePort(), relics: relicsReconcilePort(relicsConfig) },
    { mode: "report", since: started, now: new Date(), minAgeSeconds: 1, maxPages: 10, pageSize: 200, refreshSeconds: 3600 });
  const ours = new Set([...Object.values(cardOrders), ...Object.values(ctokensOrders)].map(o => o.sessionId).concat(pendingSession.id));
  const findings = report.findings.filter(f => ours.has(f.sessionId)).map(f => f.code);
  fact("pay8.reconcile_finds_nothing", { findings });
  assert.deepEqual(findings, [], "both tenders reconcile after orders, a late confirmation and refunds");
};
