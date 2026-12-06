// Payments P4 (ADR-0029 D3, D4, D6, D9): the ctokens payment provider against the fake relics server. No network beyond
// 127.0.0.1. Every value is SYNTHETIC.
import assert from "node:assert/strict";
import test from "node:test";
import { inspect } from "node:util";
import { CtokensPaymentDataV1Schema, PAYMENT_DATA_KEY as CONTRACT_DATA_KEY, PAYMENT_FINDING_CODES } from "../../../packages/contracts/src/commerce-payments";
import CtokensProvider, { CTOKENS_FINDING_CODES, PAYMENT_DATA_KEY, parseCtokensSessionInput, toCtokens } from "../src/modules/ctokens/service";
import type { BridgeSettings } from "../src/auth/bridge-settings";
import { CARD_PROVIDER_ID, CTOKENS_PROVIDER_ID, CTOKENS_PROVIDER_REGISTRATION_ID, paymentProviderRegistrations, regionPaymentProviderIds } from "../src/payments/providers";
import { FakeRelics, SYNTHETIC_ACCOUNT, SYNTHETIC_CLIENT_ID, SYNTHETIC_CLIENT_SECRET, SYNTHETIC_OTHER_ACCOUNT } from "./ctokens/fake-relics";

const ISSUER = "https://portal.example.invalid";
type Params = Record<string, unknown>;

async function setup(options: Partial<{ maxPerOrder: number; maxPerCustomerPerDay: number }> = {}) {
  const relics = await new FakeRelics().start();
  const logs: string[] = [];
  const provider = new CtokensProvider({ logger: { error: (m: string) => logs.push(m) } }, {
    relics: { baseUrl: relics.url, clientId: SYNTHETIC_CLIENT_ID, clientSecret: SYNTHETIC_CLIENT_SECRET, timeoutMs: 1_000 },
    maxPerOrder: options.maxPerOrder ?? 4000, maxPerCustomerPerDay: options.maxPerCustomerPerDay ?? 10_000, portalIssuer: ISSUER,
  });
  return { relics, provider, logs };
}

let n = 0;
const nextSession = () => { n += 1; return `payses_SYNTHETIC${n}`; };
const input = (overrides: Params = {}) => ({ schemaVersion: "payments-ctokens-input.v1", brand: "vynvori", issuer: ISSUER, subject: SYNTHETIC_ACCOUNT, spentTodayCtokens: 0, ...overrides });
// biome-ignore lint/suspicious/noExplicitAny: Medusa's provider return type is loose
async function initiate(provider: CtokensProvider, overrides: Params = {}, amount: unknown = 36, currency = "usd", extra: Params = {}): Promise<any> {
  const sessionId = nextSession();
  return provider.initiatePayment({ amount, currency_code: currency, data: { session_id: sessionId, vynvori_input: input(overrides), ...extra }, context: { idempotency_key: sessionId } });
}
/** Places a hold directly on the fake relics, as another request with the same reference would. */
async function placeHold(relics: FakeRelics, accountId: string, merchantReference: string, amount = 3600): Promise<string> {
  const res = await fetch(`${relics.url}/api/relics/payment-authorizations`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ clientId: SYNTHETIC_CLIENT_ID, clientSecret: SYNTHETIC_CLIENT_SECRET, accountId, amount, relicType: "ctokens", merchantReference }) });
  assert.equal(res.status, 200);
  return (await res.json()).data.authorizationId;
}

test("initiate makes no money call, snapshots the rate, and stores the contract's CtokensPaymentDataV1", async () => {
  const { relics, provider } = await setup();
  try {
    const session = await initiate(provider, { brand: "memeskins" }, 36);
    const stored = session.data[PAYMENT_DATA_KEY];
    assert.ok(CtokensPaymentDataV1Schema.safeParse(stored).success, JSON.stringify(stored));
    assert.equal(stored.amountCtokens, 3600);
    assert.equal(stored.merchantReference, `vyn:${stored.sessionId}:3600`);
    assert.deepEqual(stored.rate, { relicsPerUnit: 100, unitCurrency: "USD" });
    assert.equal(session.status, "pending");
    assert.deepEqual(relics.requests.map(r => r.operation), ["currencies"], "only the public rate is read");
    assert.equal(relics.debits, 0);
  } finally { await relics.stop(); }
});

/** Medusa 2.23.1 deep-merges the request data with the provider's answer (P1 fact pay.session_data_deep_merge). */
function deepMerge(base: Record<string, unknown>, over: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(over)) {
    const prior = out[key];
    out[key] = value && typeof value === "object" && !Array.isArray(value) && prior && typeof prior === "object" && !Array.isArray(prior)
      ? deepMerge(prior as Record<string, unknown>, value as Record<string, unknown>) : value;
  }
  return out;
}

test("the stored session data, deep-merged with the request input as Medusa stores it, still parses and authorizes", async () => {
  const { relics, provider } = await setup();
  try {
    const sessionId = nextSession();
    const request = { session_id: sessionId, vynvori_input: input() };
    const session = await provider.initiatePayment({ amount: 36, currency_code: "usd", data: request, context: { idempotency_key: sessionId } });
    const stored = deepMerge(request, session.data as Record<string, unknown>);
    assert.ok(CtokensPaymentDataV1Schema.safeParse(stored[PAYMENT_DATA_KEY]).success, "the input never lands inside the stored payment data");
    const authorized = await provider.authorizePayment({ data: stored, context: {} });
    assert.equal(authorized.status, "captured");
    assert.equal(relics.debits, 1);
  } finally { await relics.stop(); }
});

test("initiate refuses: non-USD, non-Portal issuer, malformed subject, fractional cents, per-order cap, daily cap, unknown keys", async () => {
  const { relics, provider } = await setup({ maxPerOrder: 4000, maxPerCustomerPerDay: 5000 });
  try {
    await assert.rejects(initiate(provider, {}, 36, "eur"), /USD sessions only/);
    await assert.rejects(initiate(provider, { issuer: "https://other.example.invalid" }), /verified Portal account/);
    await assert.rejects(initiate(provider, { subject: "0123456789ABCDEF01234567" }), /verified Portal account/);
    await assert.rejects(initiate(provider, {}, 36.001), /whole number of cents/);
    await assert.rejects(initiate(provider, {}, 40.01), /per-order cap/);
    await assert.rejects(initiate(provider, { spentTodayCtokens: 1500 }, 36), /daily cap/);
    await assert.rejects(initiate(provider, {}, 36, "usd", { capture_method: "manual" }), /did not build/);
    await assert.rejects(initiate(provider, { forged: true }), /unexpected shape/);
    await assert.rejects(initiate(provider, { brand: "other" }), /unknown brand/);
    assert.equal(relics.requests.length, 0, "every refusal happens before any relics call");
    await initiate(provider, { spentTodayCtokens: 1400 }, 36);
  } finally { await relics.stop(); }
});

test("initiate refuses a rate other than 100 per USD", async () => {
  const { relics, provider } = await setup();
  try {
    relics.ctokensRatio = 99;
    await assert.rejects(initiate(provider), /not 100 per USD/);
    relics.ctokensRatio = 100;
    relics.ctokensPayoutCurrency = "EUR";
    await assert.rejects(initiate(provider), /not 100 per USD/);
  } finally { await relics.stop(); }
});

test("authorize holds, verifies, captures and returns captured; a second authorize does not move money again", async () => {
  const { relics, provider } = await setup();
  try {
    const session = await initiate(provider);
    const result = await provider.authorizePayment({ data: session.data, context: {} });
    assert.equal(result.status, "captured");
    const stored = result.data[PAYMENT_DATA_KEY];
    assert.equal(stored.capturedCtokens, 3600);
    assert.equal(stored.settlementReference, `vyn:settle:${stored.sessionId}`);
    assert.ok(CtokensPaymentDataV1Schema.safeParse(stored).success);
    assert.equal(relics.debits, 1);
    assert.equal(relics.balances.get(SYNTHETIC_ACCOUNT), 5000 - 3600);
    assert.equal((await provider.authorizePayment({ data: result.data, context: {} })).status, "captured");
    assert.equal(relics.debits, 1);
  } finally { await relics.stop(); }
});

test("a rate change between initiate and authorize refuses with no hold", async () => {
  const { relics, provider } = await setup();
  try {
    const session = await initiate(provider);
    relics.ctokensRatio = 50;
    assert.equal((await provider.authorizePayment({ data: session.data, context: {} })).status, "error");
    assert.equal(relics.calls("authorize"), 0);
  } finally { await relics.stop(); }
});

test("a replayed hold for another account refuses with a finding; a captured replay is never captured again", async () => {
  const { relics, provider, logs } = await setup();
  try {
    relics.balances.set(SYNTHETIC_OTHER_ACCOUNT, 10_000);
    const session = await initiate(provider);
    const stored = session.data[PAYMENT_DATA_KEY];
    await placeHold(relics, SYNTHETIC_OTHER_ACCOUNT, stored.merchantReference);
    assert.equal((await provider.authorizePayment({ data: session.data, context: {} })).status, "error");
    assert.ok(logs.some(line => line.includes('"code":"relics_replay_mismatch"') && line.includes(stored.sessionId)));
    assert.equal(relics.debits, 0, "a mismatched replay is never captured");

    const other = await initiate(provider);
    assert.equal((await provider.authorizePayment({ data: other.data, context: {} })).status, "captured");
    // Completing the same session again from its pre-capture data replays a confirmed hold: refused, not re-captured.
    assert.equal((await provider.authorizePayment({ data: other.data, context: {} })).status, "error");
    assert.equal(relics.debits, 1);
    assert.ok(logs.some(line => line.includes(other.data[PAYMENT_DATA_KEY].sessionId) && line.includes("replayed hold is confirmed")));
  } finally { await relics.stop(); }
});

test("insufficient funds at authorize refuses; insufficient at capture reverses the hold and refuses", async () => {
  const { relics, provider } = await setup({ maxPerOrder: 10_000, maxPerCustomerPerDay: 20_000 });
  try {
    const big = await initiate(provider, {}, 60);
    assert.equal((await provider.authorizePayment({ data: big.data, context: {} })).status, "error");
    assert.equal(relics.calls("capture"), 0);

    const session = await initiate(provider, {}, 36);
    relics.inject("capture", { status: 400, body: JSON.stringify({ success: false, error: "Insufficient relics to confirm reservation" }) });
    assert.equal((await provider.authorizePayment({ data: session.data, context: {} })).status, "error");
    assert.equal(relics.calls("reversal"), 1);
    assert.equal([...relics.reservations.values()].at(-1)?.status, "released");
    assert.equal(relics.debits, 0);
  } finally { await relics.stop(); }
});

test("a timeout at authorize or capture leaves the session non-authorized with no second call", async () => {
  const { relics, provider, logs } = await setup();
  try {
    const a = await initiate(provider);
    relics.inject("authorize", { delayMs: 2_500 });
    assert.equal((await provider.authorizePayment({ data: a.data, context: {} })).status, "pending");
    assert.equal(relics.calls("authorize"), 1);
    assert.equal(relics.calls("capture"), 0);

    const b = await initiate(provider);
    relics.inject("capture", { delayMs: 2_500 });
    assert.equal((await provider.authorizePayment({ data: b.data, context: {} })).status, "pending");
    assert.equal(relics.calls("capture"), 1);
    assert.equal(relics.calls("reversal"), 0, "an unknown capture is never reversed blindly");
    assert.equal(logs.filter(line => line.includes('"code":"unknown_outcome"')).length, 2);
  } finally { await relics.stop(); }
});

test("Medusa write failure after capture: cancelPayment makes exactly one refund with vyn:cancel:<session_id>; an uncaptured hold is reversed", async () => {
  const { relics, provider } = await setup();
  try {
    const session = await initiate(provider);
    const captured = await provider.authorizePayment({ data: session.data, context: {} });
    await provider.cancelPayment({ data: captured.data, context: { idempotency_key: "pay_SYNTHETIC" } });
    const refunds = relics.requests.filter(r => r.operation === "refund");
    assert.equal(refunds.length, 1);
    const body = JSON.parse(refunds[0]!.body);
    assert.equal(body.refundReference, `vyn:cancel:${captured.data[PAYMENT_DATA_KEY].sessionId}`);
    assert.equal(body.amount, 3600);
    assert.equal(relics.balances.get(SYNTHETIC_ACCOUNT), 5000);

    const held = await initiate(provider);
    const stored = held.data[PAYMENT_DATA_KEY];
    const authorizationId = await placeHold(relics, SYNTHETIC_ACCOUNT, stored.merchantReference);
    await provider.cancelPayment({ data: { [PAYMENT_DATA_KEY]: { ...stored, authorizationId } }, context: {} });
    assert.equal(relics.reservations.get(authorizationId)?.status, "released");
    assert.equal(relics.calls("refund"), 1, "an uncaptured hold is reversed, not refunded");
  } finally { await relics.stop(); }
});

test("refunds: partial refunds add up with vyn:refund:<key>; over-refund and paid-out refusals raise findings with no retry", async () => {
  const { relics, provider, logs } = await setup();
  try {
    const session = await initiate(provider);
    let data = (await provider.authorizePayment({ data: session.data, context: {} })).data;
    data = (await provider.refundPayment({ amount: 10, data, context: { idempotency_key: "SYNTHETIC_r1" } })).data;
    data = (await provider.refundPayment({ amount: 5.5, data, context: { idempotency_key: "SYNTHETIC_r2" } })).data;
    assert.equal(data[PAYMENT_DATA_KEY].refundedCtokens, 1550);
    const bodies = relics.requests.filter(r => r.operation === "refund").map(r => JSON.parse(r.body));
    assert.deepEqual(bodies.map(b => [b.refundReference, b.amount]), [["vyn:refund:SYNTHETIC_r1", 1000], ["vyn:refund:SYNTHETIC_r2", 550]]);

    await assert.rejects(provider.refundPayment({ amount: 30, data, context: { idempotency_key: "SYNTHETIC_r3" } }), /refund failed/);
    assert.ok(logs.some(line => line.includes('"code":"refund_refused"')));

    for (const reservation of relics.reservations.values()) reservation.paidOut = true;
    const before = relics.calls("refund");
    await assert.rejects(provider.refundPayment({ amount: 1, data, context: { idempotency_key: "SYNTHETIC_r4" } }), /refund failed/);
    assert.equal(relics.calls("refund"), before + 1, "no retry");
    assert.ok(logs.some(line => line.includes('"code":"refund_after_payout"')));
    await assert.rejects(provider.refundPayment({ amount: 0.001, data, context: { idempotency_key: "SYNTHETIC_r5" } }), /whole number of cents/);
  } finally { await relics.stop(); }
});

test("50 concurrent authorizations of one session produce one capture", async () => {
  const { relics, provider } = await setup();
  try {
    const session = await initiate(provider);
    const results = await Promise.all(Array.from({ length: 50 }, () => provider.authorizePayment({ data: session.data, context: {} })));
    assert.ok(results.some(r => r.status === "captured"));
    assert.equal(relics.debits, 1);
    assert.equal(relics.balances.get(SYNTHETIC_ACCOUNT), 5000 - 3600);
  } finally { await relics.stop(); }
});

test("no secret or balance in data, findings or an inspected provider; contract pins hold", async () => {
  const { relics, provider, logs } = await setup();
  try {
    const session = await initiate(provider);
    relics.inject("authorize", { status: 500, body: "SYNTHETIC upstream" });
    await provider.authorizePayment({ data: session.data, context: {} });
    for (const text of [JSON.stringify(session.data), logs.join("\n"), inspect(provider, { depth: 5 }), JSON.stringify(provider)]) {
      assert.equal(text.includes(SYNTHETIC_CLIENT_SECRET), false);
      assert.equal(text.includes("5000"), false, "no balance");
    }
    assert.equal(PAYMENT_DATA_KEY, CONTRACT_DATA_KEY);
    for (const code of CTOKENS_FINDING_CODES) assert.ok((PAYMENT_FINDING_CODES as readonly string[]).includes(code), code);
    assert.equal(toCtokens(36), 3600);
    assert.equal(toCtokens({ value: "5", precision: 20 }), 500);
    assert.equal(toCtokens(0.105), undefined);
    assert.throws(() => parseCtokensSessionInput({ session_id: "payses_x", vynvori_input: input(), extra: 1 }));
  } finally { await relics.stop(); }
});

test("registration: ctokens registers only on the sandbox with full config and the Portal bridge, and only USD regions get it", () => {
  const env = {
    M4_MEDUSA_COMMERCE_SANDBOX: "true",
    PAYMENTS_RELICS_BASE_URL: "https://relics.example.invalid",
    PAYMENTS_RELICS_CLIENT_ID: "synthetic_client",
    PAYMENTS_RELICS_CLIENT_SECRET: "SYNTHETIC-relics-secret-not-real",
    PAYMENTS_CTOKENS_MAX_PER_ORDER: "100",
    PAYMENTS_CTOKENS_MAX_PER_CUSTOMER_PER_DAY: "200",
  };
  const bridge = { enabled: true, issuer: "https://issuer.example.invalid" } as unknown as BridgeSettings;
  const closedBridge = { enabled: false } as const;
  const ids = (e: Record<string, string>, b: BridgeSettings) => paymentProviderRegistrations(e, undefined, b).map(r => r.id);
  assert.deepEqual(ids({ ...env, M4_MEDUSA_COMMERCE_SANDBOX: "1" }, bridge), [], "not the sandbox");
  assert.deepEqual(ids(env, closedBridge), [], "no Portal bridge, no ctokens");
  assert.deepEqual(ids({ ...env, PAYMENTS_CTOKENS_MAX_PER_ORDER: "" }, bridge), [], "a missing cap keeps ctokens closed");
  const [ctokens] = paymentProviderRegistrations(env, undefined, bridge);
  assert.equal(ctokens?.resolve, "./src/modules/ctokens");
  assert.equal(ctokens?.id, CTOKENS_PROVIDER_REGISTRATION_ID);
  assert.equal(`pp_${CtokensProvider.identifier}_${ctokens?.id}`, CTOKENS_PROVIDER_ID);
  assert.equal(ctokens?.options.portalIssuer, "https://issuer.example.invalid");
  assert.equal(ctokens?.options.maxPerOrder, 100);
  assert.ok(!JSON.stringify(ctokens).includes("SYNTHETIC-relics-secret-not-real"), "the registration never serialises the relics secret");
  const registered = ["pp_system_default", CARD_PROVIDER_ID, CTOKENS_PROVIDER_ID];
  assert.deepEqual(regionPaymentProviderIds("usd", registered), [CARD_PROVIDER_ID, CTOKENS_PROVIDER_ID]);
  assert.deepEqual(regionPaymentProviderIds("USD", [CTOKENS_PROVIDER_ID]), [CTOKENS_PROVIDER_ID]);
  assert.deepEqual(regionPaymentProviderIds("eur", registered), [CARD_PROVIDER_ID], "ctokens are USD only");
  assert.deepEqual(regionPaymentProviderIds("usd", ["pp_system_default"]), []);
});
