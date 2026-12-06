// Payments P6 (ADR-0029 D10, D5): the payments reconciliation pass, the dispute marker in the M4 service read, the Stripe read
// port, the admin route bodies, and the operator refund checks. Fake Stripe client and fake relics on 127.0.0.1 only. Every
// value is SYNTHETIC; Stripe-shaped strings are assembled at runtime so no key-shaped literal sits in the repository.
import assert from "node:assert/strict";
import test from "node:test";
import { PAYMENT_FINDING_CODES } from "../../../packages/contracts/src/commerce-payments";
import { orderReadResponse } from "../src/commerce/service-read";
import CtokensProvider from "../src/modules/ctokens/service";
import VynvoriStripe, { intentView } from "../src/modules/vynvori-stripe/service";
import { CARD_PROVIDER_ID, CTOKENS_PROVIDER_ID } from "../src/payments/providers";
import {
  DISPUTE_MARKER_KEY, foldDisputes, orderDisputeStatus, RECONCILE_FINDING_CODES, reconcilePayments,
  disputeFreshSeconds, type CardIntentView, type DisputeMarker, type MedusaReconcilePort, type PaymentRow, type SessionRow, type StripeReconcilePort,
} from "../src/payments/reconcile";
import { parseRefundInput, planRefund, RESUME_WINDOW_MS, type RefundInput, type RefundOrderView } from "../src/payments/refund";
import { parseReconcileBody, relicsReconcilePort } from "../src/api/admin/vynvori/payments/reconcile/route";
import { FakeRelics, SYNTHETIC_ACCOUNT, SYNTHETIC_CLIENT_ID, SYNTHETIC_CLIENT_SECRET } from "./ctokens/fake-relics";

const SERVICE = "synthetic-vynvori";
const NOW = new Date("2026-12-06T12:00:00.000Z");
const SINCE = new Date("2026-12-01T00:00:00.000Z");
const OLD = new Date("2026-12-05T00:00:00.000Z");
const options = (mode: "report" | "apply" = "apply", now = NOW) => ({ mode, since: SINCE, now, minAgeSeconds: 900, maxPages: 2, pageSize: 50, refreshSeconds: 3600 });
const cardData = (sessionId: string, intentId: string) => ({ id: intentId, vynvori: { schemaVersion: "payments-card.v1", tender: "card", service: SERVICE, sessionId } });

function cardPayment(n: number, overrides: Partial<PaymentRow> = {}): PaymentRow {
  return { id: `pay_SYN${n}`, providerId: CARD_PROVIDER_ID, sessionId: `payses_SYN${n}`, currency: "usd", capturedMinor: 3600, refundedMinor: 0, canceled: false,
    createdAt: OLD, data: cardData(`payses_SYN${n}`, `pi_SYN${n}`), metadata: null, ...overrides };
}
function intent(n: number, overrides: Partial<CardIntentView> = {}): CardIntentView {
  return { id: `pi_SYN${n}`, status: "succeeded", service: SERVICE, sessionId: `payses_SYN${n}`, currency: "usd", receivedMinor: 3600, refundedMinor: 0, createdAt: OLD, ...overrides };
}

class FakeMedusa implements MedusaReconcilePort {
  writes: Array<{ id: string; metadata: Record<string, unknown> }> = [];
  paidSessions = new Set<string>();
  constructor(public paymentRows: PaymentRow[], public sessionRows: SessionRow[] = []) {}
  async sessionHasPayment(id: string) { return this.paidSessions.has(id); }
  async sessionsWithoutPayment() { return { rows: this.sessionRows, complete: true }; }
  async payments() { return { rows: this.paymentRows, complete: true }; }
  async writeDisputeMarker(id: string, marker: DisputeMarker) {
    const metadata = { ...(this.paymentRows.find(row => row.id === id)?.metadata ?? {}), [DISPUTE_MARKER_KEY]: marker };
    this.writes.push({ id, metadata });
    this.paymentRows = this.paymentRows.map(row => (row.id === id ? { ...row, metadata } : row));
  }
}
class FakeStripePort implements StripeReconcilePort {
  retrieved: string[] = [];
  constructor(public intents: CardIntentView[], public disputes: { paymentIntentId: string; status: string }[] = [], public extra: CardIntentView[] = []) {}
  async listServiceIntents() { return { ok: true as const, value: { intents: this.intents, complete: true } }; }
  async retrieveIntent(id: string) { this.retrieved.push(id); return { ok: true as const, value: this.extra.find(row => row.id === id) ?? null }; }
  async listDisputes() { return { ok: true as const, value: { disputes: this.disputes, complete: true } }; }
}
const codes = (report: { findings: { code: string }[] }) => report.findings.map(finding => finding.code).sort();

test("the pass's finding codes are contracts PAYMENT_FINDING_CODES", () => {
  for (const code of RECONCILE_FINDING_CODES) assert.ok((PAYMENT_FINDING_CODES as readonly string[]).includes(code), code);
});

test("card: matching intent and payment raise nothing and mark the payment 'none' once", async () => {
  const medusa = new FakeMedusa([cardPayment(1)]);
  const stripe = new FakeStripePort([intent(1)]);
  const first = await reconcilePayments({ medusa, stripe }, options());
  assert.deepEqual(first.findings, []);
  assert.equal(first.status, "completed");
  assert.equal(first.actions.disputeMarkersWritten, 1);
  assert.deepEqual(medusa.writes[0]!.metadata[DISPUTE_MARKER_KEY], { schemaVersion: "payments-dispute.v1", source: "stripe", status: "none", checkedAt: NOW.toISOString() });
  const second = await reconcilePayments({ medusa, stripe }, options("apply", new Date(NOW.getTime() + 60_000)));
  assert.equal(second.actions.disputeMarkersWritten, 0, "a second run soon after with nothing new writes nothing");
  assert.equal(medusa.writes.length, 1);
  const later = await reconcilePayments({ medusa, stripe }, options("apply", new Date(NOW.getTime() + 3_600_000)));
  assert.equal(later.actions.disputeMarkersWritten, 1, "a clear marker older than refreshSeconds is checked again");
});

test("card: every card finding class", async () => {
  const medusa = new FakeMedusa([
    cardPayment(2, { capturedMinor: 3500 }), // amount_mismatch
    cardPayment(3, { refundedMinor: 1000 }), // refund_refused (Medusa records a refund Stripe did not make)
    cardPayment(4), // Stripe refunded more: amount_mismatch
    cardPayment(5, { data: cardData("payses_SYN5", "pi_SYNGONE") }), // medusa_payment_without_stripe_intent
    cardPayment(6), // intent not succeeded: unknown_outcome
    cardPayment(7, { data: { vynvori: { tender: "card", service: SERVICE, sessionId: "payses_SYN7" } } }), // no intent id
    cardPayment(8), // dispute open
  ]);
  const stripe = new FakeStripePort([
    intent(2), intent(3), intent(4, { refundedMinor: 500 }), intent(6, { status: "processing" }), intent(8),
    intent(9), // stripe_intent_without_medusa_payment
    intent(10, { refundedMinor: 3600 }), // fully compensated: converged, no finding
    intent(11, { createdAt: new Date(NOW.getTime() - 60_000) }), // too young: not yet
    intent(12, { status: "requires_payment_method", receivedMinor: 0 }), // never paid: nothing
  ], [{ paymentIntentId: "pi_SYN8", status: "needs_response" }, { paymentIntentId: "pi_OTHERSERVICE", status: "needs_response" }]);
  const report = await reconcilePayments({ medusa, stripe }, options("report"));
  assert.deepEqual(codes(report), [
    "amount_mismatch", "amount_mismatch", "dispute_opened", "medusa_payment_without_stripe_intent", "medusa_payment_without_stripe_intent",
    "refund_refused", "stripe_intent_without_medusa_payment", "unknown_outcome",
  ]);
  assert.deepEqual(stripe.retrieved, ["pi_SYNGONE"], "an intent outside the listing is looked up once by id");
  assert.equal(report.actions.disputeMarkersWritten, 0, "report mode writes nothing");
  assert.equal(medusa.writes.length, 0);
  assert.ok(!JSON.stringify(report).includes("3600"), "no amount of money in the report");
});

test("card: a dispute raises the marker, a lost dispute stays open in the service read, a won one reads none", async () => {
  const medusa = new FakeMedusa([cardPayment(20), cardPayment(21), cardPayment(22)]);
  const stripe = new FakeStripePort([intent(20), intent(21), intent(22)],
    [{ paymentIntentId: "pi_SYN20", status: "lost" }, { paymentIntentId: "pi_SYN21", status: "won" }, { paymentIntentId: "pi_SYN22", status: "SYNTHETIC_new_state" }]);
  await reconcilePayments({ medusa, stripe }, options());
  const status = (id: string) => (medusa.paymentRows.find(row => row.id === id)!.metadata as Record<string, { status: string }>)[DISPUTE_MARKER_KEY]!.status;
  assert.equal(status("pay_SYN20"), "lost");
  assert.equal(status("pay_SYN21"), "won");
  assert.equal(status("pay_SYN22"), "open", "an unknown dispute state is open (fail closed)");
  const read = (row: PaymentRow) => orderDisputeStatus([{ canceled: false, metadata: row.metadata }], NOW, 3600);
  assert.equal(read(medusa.paymentRows[0]!), "open", "lost reads open");
  assert.equal(read(medusa.paymentRows[1]!), "none");
  assert.deepEqual(foldDisputes(["won", "needs_response"]), "open");
  assert.deepEqual(foldDisputes([]), "none");
});

test("service read: disputeStatus comes from a fresh marker, lost reads open, ctokens, unmarked or stale reads unknown, no metadata crosses", () => {
  const marker = (status: string, checkedAt = NOW.toISOString()) => ({ [DISPUTE_MARKER_KEY]: { schemaVersion: "payments-dispute.v1", source: "stripe", status, checkedAt }, SYNTHETIC_private: "x" });
  const order = (payments: Record<string, unknown>[]) => ({
    id: "order_SYN1", customer_id: "cus_SYN1", sales_channel_id: "sc_SYN1", region_id: "reg_SYN1", currency_code: "usd", total: 36, status: "pending", created_at: OLD,
    items: [{ id: "ordli_SYN1", variant_id: "variant_SYN1", quantity: 1, unit_price: 36, is_custom_price: true, metadata: null }],
    payment_collections: [{ payments: payments.map((payment, i) => ({ id: `pay_SYN${i}`, amount: 36, canceled_at: null, captures: [], refunds: [], ...payment })) }],
  });
  const status = (payments: Record<string, unknown>[], at = NOW) => orderReadResponse(order(payments), at).payment.disputeStatus;
  const saved = process.env.PAYMENTS_DISPUTE_FRESH_SECONDS;
  try {
    delete process.env.PAYMENTS_DISPUTE_FRESH_SECONDS;
    assert.equal(status([{ metadata: marker("lost") }]), "open", "lost reads open even with no freshness value");
    assert.equal(status([{ metadata: marker("none") }]), "unknown", "no founder freshness value: a clear marker never reads none");
    process.env.PAYMENTS_DISPUTE_FRESH_SECONDS = "3600";
    assert.equal(status([{ metadata: marker("lost") }]), "open");
    assert.equal(status([{ metadata: marker("open") }]), "open");
    assert.equal(status([{ metadata: marker("won") }]), "none");
    assert.equal(status([{ metadata: marker("none") }]), "none");
    assert.equal(status([{ metadata: marker("none") }], new Date(NOW.getTime() + 3_600_001)), "unknown", "a stale check reads unknown");
    assert.equal(status([{ metadata: null }]), "unknown", "ctokens or an unchecked card payment");
    assert.equal(status([{ metadata: marker("none") }, { metadata: null }]), "unknown");
    assert.equal(status([{ metadata: marker("lost"), canceled_at: OLD }, { metadata: marker("none") }]), "none", "a canceled payment does not count");
    assert.equal(status([{ metadata: { [DISPUTE_MARKER_KEY]: { status: "none" } } }]), "unknown", "a malformed marker reads absent");
    const response = JSON.stringify(orderReadResponse(order([{ metadata: marker("none") }]), NOW));
    assert.ok(!response.includes("SYNTHETIC_private") && !response.includes(DISPUTE_MARKER_KEY), "payment metadata never crosses the boundary");
  } finally {
    if (saved === undefined) delete process.env.PAYMENTS_DISPUTE_FRESH_SECONDS; else process.env.PAYMENTS_DISPUTE_FRESH_SECONDS = saved;
  }
  for (const bad of ["0", "59", "2592001", "1e3", " 60", "-60"]) assert.equal(disputeFreshSeconds({ PAYMENTS_DISPUTE_FRESH_SECONDS: bad }), undefined, bad);
  assert.equal(disputeFreshSeconds({}), undefined);
  assert.equal(disputeFreshSeconds({ PAYMENTS_DISPUTE_FRESH_SECONDS: "86400" }), 86400);
});

test("ctokens payments: captured and refunded ctokens are compared with Medusa's captures and refunds", async () => {
  const data = (extra: Record<string, unknown>) => ({ vynvori: { tender: "ctokens", sessionId: "payses_SYC1", accountId: SYNTHETIC_ACCOUNT, amountCtokens: 3600, merchantReference: "vyn:payses_SYC1:3600", ...extra } });
  const row = (n: number, extra: Record<string, unknown>, over: Partial<PaymentRow> = {}): PaymentRow => ({ ...cardPayment(n), providerId: CTOKENS_PROVIDER_ID, data: data(extra), ...over });
  const medusa = new FakeMedusa([
    row(30, { capturedCtokens: 3600 }),
    row(31, { capturedCtokens: 3600, refundedCtokens: 600 }),
    row(32, {}),
    row(33, { capturedCtokens: 3600 }, { capturedMinor: 3000 }),
  ]);
  const report = await reconcilePayments({ medusa }, options("report"));
  assert.deepEqual(codes(report), ["amount_mismatch", "amount_mismatch", "unknown_outcome"]);
});

async function relicsSetup() {
  const relics = await new FakeRelics().start();
  const config = { baseUrl: relics.url, clientId: SYNTHETIC_CLIENT_ID, clientSecret: SYNTHETIC_CLIENT_SECRET, timeoutMs: 1_000 };
  const provider = new CtokensProvider({ logger: { error: () => undefined } }, { relics: config, maxPerOrder: 4000, maxPerCustomerPerDay: 10_000, portalIssuer: "https://portal.example.invalid" });
  return { relics, provider, port: relicsReconcilePort(config) };
}
let n = 0;
// biome-ignore lint/suspicious/noExplicitAny: Medusa's provider return type is loose
async function pendingSession(provider: CtokensProvider): Promise<{ sessionId: string; data: any }> {
  n += 1;
  const sessionId = `payses_SYNREC${n}`;
  const session = await provider.initiatePayment({ amount: 36, currency_code: "usd",
    data: { session_id: sessionId, vynvori_input: { schemaVersion: "payments-ctokens-input.v1", brand: "vynvori", issuer: "https://portal.example.invalid", subject: SYNTHETIC_ACCOUNT, spentTodayCtokens: 0 } },
    context: { idempotency_key: sessionId } } as never);
  return { sessionId, data: session.data };
}
const sessionRow = (sessionId: string, data: unknown, createdAt = OLD): SessionRow => ({ id: sessionId, providerId: CTOKENS_PROVIDER_ID, status: "pending", createdAt, data });

test("ctokens unknown at authorize: the provider records the derived id, report mode calls relics for nothing, apply reverses the hold and never captures", async () => {
  const { relics, provider, port } = await relicsSetup();
  try {
    const { sessionId, data } = await pendingSession(provider);
    relics.inject("authorize", { delayMs: 2_500 }); // relics places the hold, the answer is lost
    const pending = await provider.authorizePayment({ data, context: {} } as never);
    assert.equal(pending.status, "pending");
    assert.match(pending.data.vynvori.authorizationId, /^pay_auth_/);
    await new Promise(resolve => setTimeout(resolve, 1_800));
    assert.equal([...relics.reservations.values()][0]?.status, "active", "the lost call did place a hold");
    const medusa = new FakeMedusa([], [sessionRow(sessionId, pending.data), sessionRow("payses_SYNYOUNG", pending.data, new Date(NOW.getTime() - 1_000))]);
    const before = relics.requests.length;
    const reported = await reconcilePayments({ medusa, relics: port }, options("report"));
    assert.deepEqual(codes(reported), ["unknown_outcome"]);
    assert.equal(relics.requests.length, before, "report mode makes no relics call");
    const applied = await reconcilePayments({ medusa, relics: port }, options("apply"));
    assert.deepEqual(codes(applied), ["orphan_hold_reversed"]);
    assert.equal(applied.actions.holdsReversed, 1);
    assert.equal([...relics.reservations.values()][0]?.status, "released");
    const again = await reconcilePayments({ medusa, relics: port }, options("apply"));
    assert.deepEqual(again.findings, [], "converged: the second apply run finds and changes nothing");
    assert.equal(again.actions.holdsReversed, 0);
    assert.equal(relics.calls("capture"), 0, "nothing was captured");
    assert.equal(relics.debits, 0);
  } finally { await relics.stop(); }
});

test("ctokens unknown at capture that did go through: the pass never captures again and asks a human", async () => {
  const { relics, provider, port } = await relicsSetup();
  try {
    const { sessionId, data } = await pendingSession(provider);
    relics.inject("capture", { delayMs: 2_500 });
    const pending = await provider.authorizePayment({ data, context: {} } as never);
    assert.equal(pending.status, "pending");
    await new Promise(resolve => setTimeout(resolve, 1_800));
    const captures = relics.calls("capture");
    const authorizes = relics.calls("authorize");
    const medusa = new FakeMedusa([], [sessionRow(sessionId, pending.data)]);
    const report = await reconcilePayments({ medusa, relics: port }, options("apply"));
    assert.deepEqual(codes(report), ["unknown_outcome"]);
    assert.match(report.findings[0]!.detail, /a human checks relics/);
    assert.equal(relics.calls("authorize"), authorizes, "a hold whose capture was sent is not even replayed");
    assert.equal(relics.calls("capture"), captures, "no second capture");
    assert.equal(relics.calls("reversal"), 0, "a captured hold is never reversed");
    assert.equal(relics.calls("refund"), 0, "and never refunded by the pass");
  } finally { await relics.stop(); }
});

test("a session that became a payment since the listing is never reversed", async () => {
  const { relics, provider, port } = await relicsSetup();
  try {
    const { sessionId, data } = await pendingSession(provider);
    relics.inject("authorize", { delayMs: 2_500 });
    const pending = await provider.authorizePayment({ data, context: {} } as never);
    await new Promise(resolve => setTimeout(resolve, 1_800));
    const medusa = new FakeMedusa([], [sessionRow(sessionId, pending.data)]);
    medusa.paidSessions.add(sessionId);
    const report = await reconcilePayments({ medusa, relics: port }, options("apply"));
    assert.deepEqual(report.findings, []);
    assert.equal(relics.calls("reversal"), 0);
    assert.equal([...relics.reservations.values()][0]?.status, "active");
  } finally { await relics.stop(); }
});

test("ctokens replay mismatch and a failed release are findings", async () => {
  const { relics, port } = await relicsSetup();
  try {
    const stored = (sessionId: string, amount: number) => ({ vynvori: { tender: "ctokens", sessionId, accountId: SYNTHETIC_ACCOUNT, amountCtokens: amount, merchantReference: `vyn:${sessionId}:${amount}`, authorizationId: "pay_auth_SYN" } });
    // Another request placed a hold under the same reference for a different amount (relics replays without comparing).
    await fetch(`${relics.url}/api/relics/payment-authorizations`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ clientId: SYNTHETIC_CLIENT_ID, clientSecret: SYNTHETIC_CLIENT_SECRET, accountId: SYNTHETIC_ACCOUNT, amount: 100, relicType: "ctokens", merchantReference: "vyn:payses_SYNMM:3600" }) });
    relics.inject("reversal", { status: 500, body: "SYNTHETIC upstream" });
    const medusa = new FakeMedusa([], [sessionRow("payses_SYNMM", stored("payses_SYNMM", 3600)), sessionRow("payses_SYNRF", stored("payses_SYNRF", 3600))]);
    const report = await reconcilePayments({ medusa, relics: port }, options("apply"));
    assert.deepEqual(codes(report), ["orphan_hold_reversal_failed", "relics_replay_mismatch"]);
  } finally { await relics.stop(); }
});

test("an unavailable source makes the pass partial, never silently complete", async () => {
  const medusa = new FakeMedusa([cardPayment(40)]);
  const down: StripeReconcilePort = { listServiceIntents: async () => ({ ok: false }), retrieveIntent: async () => ({ ok: false }), listDisputes: async () => ({ ok: false }) };
  const report = await reconcilePayments({ medusa, stripe: down }, options());
  assert.equal(report.status, "partial");
  assert.deepEqual(report.incomplete, ["stripe_intents"]);
  assert.equal(medusa.writes.length, 0);
  const none = await reconcilePayments({ medusa }, options());
  assert.deepEqual(none.incomplete, ["stripe_not_configured"]);
  await assert.rejects(reconcilePayments({ medusa }, { ...options(), mode: "SYNTHETIC" as never }));
  await assert.rejects(reconcilePayments({ medusa }, { ...options(), since: NOW }));
});

test("Stripe read port: searches by this service only, pages within the bound, maps no secret", async () => {
  const shaped = (...parts: string[]) => parts.join("_");
  const provider = new VynvoriStripe({}, { apiKey: shaped("sk", "test", "SYNTHETIC0000000000secret"), webhookSecret: shaped("whsec", "SYNTHETIC0"), serviceTag: SERVICE, suffixes: {} });
  const searches: Record<string, unknown>[] = [];
  const raw = (id: string, service: string) => ({ id, status: "succeeded", currency: "usd", amount_received: 3600, created: 1_765_000_000, client_secret: "pi_SYN_secret_x",
    metadata: { service, session_id: "payses_SYN1" }, latest_charge: { id: "ch_SYN", amount_refunded: 0 } });
  (provider as unknown as { stripe_: unknown }).stripe_ = {
    paymentIntents: {
      search: async (params: Record<string, unknown>) => { searches.push(params); return searches.length === 1
        ? { data: [raw("pi_SYNA", SERVICE), raw("pi_SYNB", "other-service")], has_more: true, next_page: "SYNPAGE" } : { data: [raw("pi_SYNC", SERVICE)], has_more: true, next_page: "SYNPAGE2" }; },
      retrieve: async () => { throw Object.assign(new Error("SYNTHETIC missing"), { statusCode: 404 }); },
    },
    disputes: { list: async () => ({ data: [{ id: "dp_SYN", status: "needs_response", payment_intent: "pi_SYNA" }], has_more: false }) },
  };
  const port = provider.reconcilePort();
  const listed = await port.listServiceIntents(SINCE, 2);
  assert.ok(listed.ok);
  assert.deepEqual(listed.value.intents.map(view => view.id), ["pi_SYNA", "pi_SYNC"], "another service's intent is dropped");
  assert.equal(listed.value.complete, false, "the page bound stopped it");
  assert.equal(searches[0]!.query, `metadata['service']:'${SERVICE}' AND created>=${Math.floor(SINCE.getTime() / 1000)}`);
  assert.equal(searches[1]!.page, "SYNPAGE");
  assert.ok(!JSON.stringify(listed).includes("secret"));
  assert.deepEqual(await port.retrieveIntent("pi_SYNMISSING"), { ok: true, value: null });
  assert.deepEqual(await port.retrieveIntent("not-an-intent"), { ok: true, value: null });
  const disputes = await port.listDisputes(SINCE, 1);
  assert.deepEqual(disputes, { ok: true, value: { disputes: [{ paymentIntentId: "pi_SYNA", status: "needs_response" }], complete: true } });
  assert.equal(intentView({ id: "pi_SYND", status: "succeeded", currency: "usd", amount_received: 100, created: 1, latest_charge: "ch_unexpanded" }), null, "an unexpanded charge is unreadable");
});

test("reconcile route body: exactly six keys, an orphan age of at least 15 minutes, bounded values, a window that ends before now", () => {
  const good = { mode: "apply", since: "2026-12-01T00:00:00Z", minAgeSeconds: 900, maxPages: 5, pageSize: 100, refreshSeconds: 3600 };
  assert.ok(parseReconcileBody(good, NOW));
  for (const bad of [
    { ...good, extra: 1 }, { ...good, mode: "capture" }, { ...good, since: "2026-12-07T00:00:00Z" }, { ...good, since: "2026-01-01T00:00:00Z" },
    { ...good, minAgeSeconds: 0 }, { ...good, minAgeSeconds: 899 }, { ...good, refreshSeconds: 0 }, { ...good, maxPages: 101 }, { ...good, pageSize: 1.5 }, { ...good, since: "yesterday" },
  ]) assert.equal(parseReconcileBody(bad, NOW), null, JSON.stringify(bad));
});

const refundInput = (over: Partial<RefundInput> = {}): RefundInput => ({ orderId: "order_SYN1", tender: "card", amountMinor: 1000, reason: "SYNTHETIC damaged in transit", operatorKey: "SYNTHETICopkey0001", ...over });
function refundOrder(over: Partial<RefundOrderView> = {}, refunds: RefundOrderView["payments"][number]["refunds"] = []): RefundOrderView {
  return { id: "order_SYN1", currency: "usd", releaseMarked: false, keyHolders: refunds.filter(r => r.idempotencyKey).map(() => "pay_SYN1"),
    payments: [{ id: "pay_SYN1", providerId: CARD_PROVIDER_ID, canceled: false, capturedMinor: 3600, refunds }], ...over };
}

test("refund command input: exactly five keys, a whole positive amount, a printable reason, an operator key", () => {
  assert.deepEqual(parseRefundInput({ ...refundInput() }), refundInput());
  for (const bad of [
    { ...refundInput(), extra: true }, { ...refundInput(), tender: "sandbox" }, { ...refundInput(), amountMinor: 0 }, { ...refundInput(), amountMinor: 10.5 },
    { ...refundInput(), reason: "" }, { ...refundInput(), reason: "line\nbreak" }, { ...refundInput(), operatorKey: "short" }, { ...refundInput(), orderId: "cart_SYN" },
  ]) assert.equal(parseRefundInput(bad), null, JSON.stringify(bad));
});

test("refund plan: same tender only, no over-refund, one live payment, never after release, key rules", () => {
  const at = NOW;
  assert.deepEqual(planRefund(refundOrder(), refundInput(), at), { kind: "refund", paymentId: "pay_SYN1", amountMinor: 1000, idempotencyKey: "vyn-op:SYNTHETICopkey0001", note: "SYNTHETIC damaged in transit" });
  assert.deepEqual(planRefund(refundOrder(), refundInput({ tender: "ctokens" }), at), { kind: "refuse", code: "TENDER_MISMATCH" }, "no ctokens refund of a card order");
  const ctokensOrder = refundOrder({ payments: [{ id: "pay_SYN1", providerId: CTOKENS_PROVIDER_ID, canceled: false, capturedMinor: 3600, refunds: [] }] });
  assert.deepEqual(planRefund(ctokensOrder, refundInput(), at), { kind: "refuse", code: "TENDER_MISMATCH" }, "no card refund of a ctokens order");
  assert.equal(planRefund(ctokensOrder, refundInput({ tender: "ctokens" }), at).kind, "refund");
  assert.deepEqual(planRefund(refundOrder(), refundInput({ amountMinor: 3601 }), at), { kind: "refuse", code: "OVER_REFUND" });
  const partly = refundOrder({}, [{ id: "refund_SYN0", amountMinor: 3000, idempotencyKey: null, status: "succeeded", deleted: false, createdAt: OLD }]);
  assert.deepEqual(planRefund(partly, refundInput({ amountMinor: 601 }), at), { kind: "refuse", code: "OVER_REFUND" });
  assert.equal(planRefund(partly, refundInput({ amountMinor: 600 }), at).kind, "refund");
  const failedOnly = refundOrder({}, [{ id: "refund_SYN0", amountMinor: 3000, idempotencyKey: null, status: "failed", deleted: true, createdAt: OLD }]);
  assert.equal(planRefund(failedOnly, refundInput({ amountMinor: 3600 }), at).kind, "refund", "a failed refund moved nothing");
  assert.deepEqual(planRefund(refundOrder({ releaseMarked: true }), refundInput(), at), { kind: "refuse", code: "RELEASED_ESCALATE" });
  assert.deepEqual(planRefund(null, refundInput(), at), { kind: "refuse", code: "ORDER_NOT_FOUND" });
  const two = refundOrder({ payments: [refundOrder().payments[0]!, { ...refundOrder().payments[0]!, id: "pay_SYN2" }] });
  assert.deepEqual(planRefund(two, refundInput(), at), { kind: "refuse", code: "MULTIPLE_PAYMENTS" });
  const canceled = refundOrder({ payments: [{ ...refundOrder().payments[0]!, canceled: true }] });
  assert.deepEqual(planRefund(canceled, refundInput(), at), { kind: "refuse", code: "NO_LIVE_PAYMENT" });

  const key = "vyn-op:SYNTHETICopkey0001";
  const done = refundOrder({}, [{ id: "refund_SYN1", amountMinor: 1000, idempotencyKey: key, status: "succeeded", deleted: false, createdAt: OLD }]);
  assert.deepEqual(planRefund(done, refundInput(), at), { kind: "replay", paymentId: "pay_SYN1", refundId: "refund_SYN1" }, "same key, same amount: replay, no provider call");
  assert.deepEqual(planRefund(done, refundInput({ amountMinor: 999 }), at), { kind: "refuse", code: "KEY_REUSED" });
  const failedRecent = refundOrder({}, [{ id: "refund_SYN1", amountMinor: 1000, idempotencyKey: key, status: "failed", deleted: true, createdAt: new Date(at.getTime() - 3_600_000) }]);
  assert.equal(planRefund(failedRecent, refundInput(), at).kind, "refund", "a recent failed attempt resumes with the same provider key");
  const failedOld = refundOrder({}, [{ id: "refund_SYN1", amountMinor: 1000, idempotencyKey: key, status: "failed", deleted: true, createdAt: new Date(at.getTime() - RESUME_WINDOW_MS - 1) }]);
  assert.deepEqual(planRefund(failedOld, refundInput(), at), { kind: "refuse", code: "RESUME_WINDOW_PASSED" });
  assert.deepEqual(planRefund(refundOrder({ keyHolders: ["pay_SYNOTHERORDER"] }), refundInput(), at), { kind: "refuse", code: "KEY_REUSED" }, "a key used on another order's payment");
});
