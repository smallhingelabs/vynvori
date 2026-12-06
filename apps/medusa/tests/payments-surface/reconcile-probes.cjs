// Payments P6 (ADR-0029 D10, D5): executed facts for the payments reconcile pass and the operator refund route inside Medusa
// 2.23.1, with the REAL ctokens provider against the P3 fake relics (its own process, with a loopback control server). The
// compiled P6 code of the probe copy runs on the real container: the reconcile port over Query and the payment module, the
// refund route handler with a synthetic admin actor, and the M4 service read's dispute status. Run by tender-harness.mjs
// through `medusa exec`. Every value is SYNTHETIC. Each fact prints "PROBE <name> <json>" and is asserted.
const assert = require("node:assert/strict");
const path = require("node:path");
const { seedSyntheticChannel, flows } = require("../commerce-surface/probes/fixture.cjs");
const { fact, settle } = require("../commerce-surface/probes/util.cjs");

const PROVIDER = "pp_ctokens_ctokens";
const server = process.env.VYN_TENDER_SERVER;
const account = process.env.VYN_TENDER_ACCOUNT;
const issuer = process.env.VYN_TENDER_ISSUER;
const control = process.env.VYN_TENDER_CONTROL;
const relicsConfig = JSON.parse(process.env.VYN_TENDER_RELICS ?? "{}");

const state = async () => (await fetch(`${control}/state`)).json();
const fault = (operation, value) => fetch(`${control}/fault`, { method: "POST", body: JSON.stringify({ operation, fault: value }) });

exports.default = async function ({ container }) {
  assert.ok(server && account && issuer && control, "the tender harness environment is required");
  // The P6 admin routes answer only on the commerce sandbox Medusa; this probe process is one.
  process.env.M4_MEDUSA_COMMERCE_SANDBOX = "true";
  const { sessionData } = require(path.join(server, "src", "payments", "tender.js"));
  const { reconcilePayments } = require(path.join(server, "src", "payments", "reconcile.js"));
  const { medusaReconcilePort, relicsReconcilePort } = require(path.join(server, "src", "api", "admin", "vynvori", "payments", "reconcile", "route.js"));
  const refundRoute = require(path.join(server, "src", "api", "admin", "vynvori", "payments", "refund", "route.js"));
  const { ORDER_READ_FIELDS, orderReadResponse } = require(path.join(server, "src", "commerce", "service-read.js"));
  const query = container.resolve("query");
  const paymentModule = container.resolve("payment");
  const started = new Date(Date.now() - 60_000);

  const usd = await seedSyntheticChannel(container, "RCN", "py");
  await flows.updateRegionsWorkflow(container).run({ input: { selector: { id: usd.region.id }, update: { payment_providers: ["pp_system_default", PROVIDER] } } });
  const { result: [customer] } = await flows.createCustomersWorkflow(container).run({ input: { customersData: [{ email: "synthetic-reconcile@example.invalid", has_account: true }] } });

  async function ctokensCart() {
    const { result: cart } = await flows.createCartWorkflow(container).run({ input: {
      region_id: usd.region.id, sales_channel_id: usd.channel.id, currency_code: "usd", customer_id: customer.id,
      shipping_address: { first_name: "Syn", last_name: "Thetic", address_1: "1 Synthetic Way", city: "Synthetic", country_code: "py", postal_code: "00000" },
    } });
    await flows.addToCartWorkflow(container).run({ input: { cart_id: cart.id, items: [{ variant_id: usd.variants[0].id, quantity: 1, unit_price: 1 }] } });
    await flows.addShippingMethodToCartWorkflow(container).run({ input: { cart_id: cart.id, options: [{ id: usd.option.id }] } });
    const { result: collection } = await flows.createPaymentCollectionForCartWorkflow(container).run({ input: { cart_id: cart.id } });
    const data = sessionData({ tender: "ctokens", brand: "vynvori", cartId: cart.id, paymentCollectionId: collection.id, identity: { issuer, subject: account }, spentTodayCtokens: 0 });
    const { result: session } = await flows.createPaymentSessionsWorkflow(container).run({ input: { payment_collection_id: collection.id, provider_id: PROVIDER, customer_id: customer.id, data } });
    return { cart, session };
  }
  const medusa = medusaReconcilePort(query, paymentModule);
  const relics = relicsReconcilePort(relicsConfig);
  const pass = mode => reconcilePayments({ medusa, relics }, { mode, since: started, now: new Date(), minAgeSeconds: 1, maxPages: 10, pageSize: 200, refreshSeconds: 3600 });
  const mine = (report, sessionId) => report.findings.filter(finding => finding.sessionId === sessionId).map(finding => finding.code);

  // 1. relics places the hold but the answer is lost: completion fails, and Medusa keeps the session data the provider returned
  //    with `pending`, including the derived authorization id that marks the session for the pass.
  const lost = await ctokensCart();
  await fault("authorize", { delayMs: 7000 }); // the provider's client times out at 5000 ms
  let failed;
  try { await flows.completeCartWorkflow(container).run({ input: { id: lost.cart.id } }); } catch (error) { failed = String(error?.message ?? error); }
  const keptSession = (await query.graph({ entity: "payment_session", fields: ["id", "status", "data", "payment.id"], filters: { id: lost.session.id } })).data[0];
  await settle(2500); // the fake places the hold when its delayed answer fires
  const held = await state();
  const reference = keptSession.data?.vynvori?.merchantReference;
  fact("pay6.pending_authorize_keeps_derived_id", { completionFailed: Boolean(failed), status: keptSession.status, hasAuthorizationId: /^pay_auth_/.test(keptSession.data?.vynvori?.authorizationId ?? ""), payment: keptSession.payment?.id ?? null, hold: held.holds[reference] });
  assert.ok(failed, "an unknown authorize does not complete the cart");
  assert.equal(keptSession.status, "pending");
  assert.match(keptSession.data.vynvori.authorizationId, /^pay_auth_/);
  assert.equal(keptSession.payment?.id ?? null, null);
  assert.equal(held.holds[reference], "active", "the lost call did place a hold");

  // 2. report mode calls relics for nothing; apply replays authorize by reference and REVERSES the orphan hold, never captures.
  await settle(1100);
  const callsBefore = (await state()).calls;
  const reported = await pass("report");
  const callsAfterReport = (await state()).calls;
  const applied = await pass("apply");
  const afterApply = await state();
  fact("pay6.apply_reverses_orphan_hold", { report: mine(reported, lost.session.id), reportCalls: callsAfterReport.authorize - callsBefore.authorize, apply: mine(applied, lost.session.id), hold: afterApply.holds[reference], captures: afterApply.calls.capture - callsBefore.capture });
  assert.deepEqual(mine(reported, lost.session.id), ["unknown_outcome"]);
  assert.deepEqual(callsAfterReport, callsBefore, "report mode makes no relics call");
  assert.deepEqual(mine(applied, lost.session.id), ["orphan_hold_reversed"]);
  assert.equal(afterApply.holds[reference], "released");
  assert.equal(afterApply.calls.capture, callsBefore.capture, "nothing captured");

  // 3. A second apply run changes nothing more for that session.
  const again = await pass("apply");
  const afterAgain = await state();
  fact("pay6.second_run_changes_nothing", { findings: mine(again, lost.session.id), reversals: afterAgain.calls.reversal - afterApply.calls.reversal, captures: afterAgain.calls.capture - afterApply.calls.capture });
  assert.deepEqual(mine(again, lost.session.id), []);
  assert.equal(afterAgain.calls.reversal, afterApply.calls.reversal);
  assert.equal(afterAgain.calls.capture, afterApply.calls.capture);

  // 4. A paid ctokens order; the pass reads it through Query (session link, captures, refunds) and finds it consistent.
  const paid = await ctokensCart();
  const { result: order } = await flows.completeCartWorkflow(container).run({ input: { id: paid.cart.id } });
  const rows = (await medusa.payments(started, 200)).rows.filter(row => row.sessionId === paid.session.id);
  const clean = await pass("apply");
  fact("pay6.query_reads_ctokens_payment", { rows: rows.length, capturedMinor: rows[0]?.capturedMinor, findings: mine(clean, paid.session.id) });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].capturedMinor, 800, "1 USD line + 7 USD shipping");
  assert.deepEqual(mine(clean, paid.session.id), []);

  // 5. The refund route: another tender and an over-refund are refused before any money call; one refund with an operator key
  //    reaches relics once; the same key and amount replays with no second call; the same key with another amount is refused.
  const call = async body => {
    const res = { statusCode: 200, body: undefined, setHeader() {}, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; return this; } };
    await refundRoute.POST({ body, headers: { "content-type": "application/json" }, scope: container, auth_context: { actor_type: "user", actor_id: "user_SYNTHETIC" } }, res);
    return { status: res.statusCode, code: res.body?.code };
  };
  const base = { orderId: order.id, tender: "ctokens", amountMinor: 300, reason: "SYNTHETIC probe refund", operatorKey: "SYNTHETICprobeKey0001" };
  const before = await state();
  const wrongTender = await call({ ...base, tender: "card" });
  const over = await call({ ...base, amountMinor: 801 });
  const afterRefusals = await state();
  const first = await call(base);
  const afterFirst = await state();
  const replay = await call(base);
  const reused = await call({ ...base, amountMinor: 200 });
  const afterReplay = await state();
  fact("pay6.refund_route", { wrongTender, over, first, replay, reused, refundCalls: afterReplay.calls.refund - before.calls.refund, refusalsCalls: afterRefusals.calls.refund - before.calls.refund, credited: afterFirst.balance - before.balance });
  assert.deepEqual(wrongTender, { status: 409, code: "TENDER_MISMATCH" });
  assert.deepEqual(over, { status: 409, code: "OVER_REFUND" });
  assert.equal(afterRefusals.calls.refund, before.calls.refund, "a refused refund calls relics for nothing");
  assert.deepEqual(first, { status: 200, code: "REFUNDED" });
  assert.equal(afterFirst.balance - before.balance, 300, "the same tender got the 300 ctokens back");
  assert.deepEqual(replay, { status: 200, code: "REPLAYED" });
  assert.deepEqual(reused, { status: 409, code: "KEY_REUSED" });
  assert.equal(afterReplay.calls.refund - before.calls.refund, 1, "one relics refund call in all");

  // 6. After the refund the pass still finds the order consistent (provider data and Medusa's refund agree).
  const afterRefundPass = await pass("apply");
  fact("pay6.refund_reconciles", { findings: mine(afterRefundPass, paid.session.id) });
  assert.deepEqual(mine(afterRefundPass, paid.session.id), []);

  // 7. The dispute marker persists in payment metadata (re-read before the write, so another key survives) and the M4 service
  //    read folds it: lost reads open; a clear marker reads none only with a freshness value set; no marker reads unknown.
  const read = async () => orderReadResponse((await query.graph({ entity: "order", fields: [...ORDER_READ_FIELDS], filters: { id: order.id } })).data[0], new Date()).payment.disputeStatus;
  const unmarked = await read();
  await paymentModule.updatePayment({ id: rows[0].id, metadata: { synthetic_other_key: "kept" } });
  const marker = status => ({ schemaVersion: "payments-dispute.v1", source: "stripe", status, checkedAt: new Date().toISOString() });
  await medusa.writeDisputeMarker(rows[0].id, marker("lost"));
  const lostRead = await read();
  await medusa.writeDisputeMarker(rows[0].id, marker("none"));
  delete process.env.PAYMENTS_DISPUTE_FRESH_SECONDS;
  const noneWithoutFreshness = await read();
  process.env.PAYMENTS_DISPUTE_FRESH_SECONDS = "3600";
  const noneRead = await read();
  const kept = (await paymentModule.retrievePayment(rows[0].id, { select: ["id", "metadata"] })).metadata;
  fact("pay6.dispute_marker_service_read", { unmarked, lost: lostRead, noneWithoutFreshness, none: noneRead, otherKeyKept: kept?.synthetic_other_key === "kept" });
  assert.equal(unmarked, "unknown");
  assert.equal(lostRead, "open");
  assert.equal(noneWithoutFreshness, "unknown", "no freshness value: never none");
  assert.equal(noneRead, "none");
  assert.equal(kept?.synthetic_other_key, "kept");
};
