// Payments P2 (ADR-0029 D2): the vynvori-stripe card provider against an injected fake Stripe client. No network.
// Every value is SYNTHETIC; Stripe-shaped strings are assembled at runtime so no key-shaped literal sits in the repository.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { inspect } from "node:util";
import type Stripe from "stripe";
import { PAYMENT_DATA_KEY as CONTRACT_DATA_KEY, PAYMENT_FINDING_CODES, CardPaymentDataV1Schema } from "../../../packages/contracts/src/commerce-payments";
import { parsePaymentsConfig } from "../src/payments/config";
import { CARD_PROVIDER_ID, paymentProviderRegistrations, regionPaymentProviderIds } from "../src/payments/providers";
import VynvoriStripe, { CARD_FINDING_CODES, PAYMENT_DATA_KEY, parseCardSessionInput } from "../src/modules/vynvori-stripe/service";

const shaped = (...parts: string[]) => parts.join("_");
const SECRET = shaped("sk", "test", "SYNTHETIC0000000000secret");
const WEBHOOK = shaped("whsec", "SYNTHETIC0000000000hook");
const SERVICE = "synthetic-vynvori";
const SUFFIXES = { vynvori: "SYNTHETIC VYN", memeskins: "SYNTHETIC MEME" };

type Params = Record<string, unknown>;
type Call = { method: string; params?: Params; id?: string; idempotencyKey?: string };
type Intent = Params & { id: string; status: string; metadata: Params; amount: number; currency: string };

class FakeStripe {
  calls: Call[] = [];
  intents = new Map<string, Intent>();
  byKey = new Map<string, Intent>();
  refundLog: Array<{ params: Params; idempotencyKey?: string }> = [];
  failCreate: Error | null = null;
  failCancel: Error | null = null;
  failRefund: Error | null = null;
  constructor(readonly webhooks: unknown) {}
  paymentIntents = {
    create: async (params: Params, options: { idempotencyKey?: string }) => {
      this.calls.push({ method: "paymentIntents.create", params, idempotencyKey: options.idempotencyKey });
      if (this.failCreate) throw this.failCreate;
      const replay = options.idempotencyKey ? this.byKey.get(options.idempotencyKey) : undefined;
      if (replay) return { ...replay };
      const intent: Intent = { id: `pi_SYNTHETIC${this.intents.size + 1}`, object: "payment_intent", status: "requires_payment_method", client_secret: "pi_SYNTHETIC_secret_x",
        amount: params.amount as number, currency: params.currency as string, metadata: params.metadata as Params, capture_method: params.capture_method };
      this.intents.set(intent.id, intent);
      if (options.idempotencyKey) this.byKey.set(options.idempotencyKey, intent);
      return { ...intent };
    },
    retrieve: async (id: string) => {
      this.calls.push({ method: "paymentIntents.retrieve", id });
      const intent = this.intents.get(id);
      if (!intent) throw new Error("no such intent");
      return { ...intent };
    },
    cancel: async (id: string, _params: undefined, options: { idempotencyKey?: string }) => {
      this.calls.push({ method: "paymentIntents.cancel", id, idempotencyKey: options.idempotencyKey });
      if (this.failCancel) throw this.failCancel;
      const intent = this.intents.get(id)!;
      intent.status = "canceled";
      return { ...intent };
    },
  };
  refunds = {
    create: async (params: Params, options: { idempotencyKey?: string }) => {
      this.calls.push({ method: "refunds.create", params, idempotencyKey: options.idempotencyKey });
      if (this.failRefund) throw this.failRefund;
      this.refundLog.push({ params, idempotencyKey: options.idempotencyKey });
      return { id: `re_SYNTHETIC${this.refundLog.length}`, status: "succeeded" };
    },
  };
}

function makeProvider(overrides: Partial<{ serviceTag: string; suffixes: Record<string, string> }> = {}) {
  const logs: string[] = [];
  const logger = { error: (m: string) => logs.push(m), warn: (m: string) => logs.push(m), info: (m: string) => logs.push(m) };
  const provider = new VynvoriStripe({ logger }, { apiKey: SECRET, webhookSecret: WEBHOOK, serviceTag: overrides.serviceTag ?? SERVICE, suffixes: overrides.suffixes ?? SUFFIXES });
  const real = (provider as unknown as { stripe_: Stripe }).stripe_;
  const fake = new FakeStripe(real.webhooks);
  Object.defineProperty(provider, "stripe_", { value: fake, enumerable: false, writable: true });
  return { provider, fake, logs, real };
}

let n = 0;
type Ids = { sessionId: string; cartId: string; collectionId: string };
const ids = (): Ids => { n += 1; return { sessionId: `payses_SYNTHETIC${n}`, cartId: `cart_SYNTHETIC${n}`, collectionId: `pay_col_SYNTHETIC${n}` }; };
const serverInput = (brand: string, id: Ids) => ({ schemaVersion: "payments-card-input.v1", brand, cartId: id.cartId, paymentCollectionId: id.collectionId });
// biome-ignore lint/suspicious/noExplicitAny: Medusa's provider return type is loose
const initiate = (provider: VynvoriStripe, id: Ids, data: Params, amount = 36): Promise<any> =>
  provider.initiatePayment({ amount, currency_code: "usd", data: { ...data, session_id: id.sessionId }, context: { idempotency_key: id.sessionId, customer: { id: "cus_SYNTHETIC" } } });

test("initiate builds the PaymentIntent from server values only, with Medusa's idempotency key", async () => {
  const { provider, fake } = makeProvider();
  const id = ids();
  const session = await initiate(provider, id, { vynvori_input: serverInput("vynvori", id) });
  const create = fake.calls.find(c => c.method === "paymentIntents.create")!;
  assert.equal(create.idempotencyKey, id.sessionId);
  assert.deepEqual(create.params, {
    amount: 3600, currency: "usd", capture_method: "automatic", payment_method_types: ["card"], statement_descriptor_suffix: "SYNTHETIC VYN",
    metadata: { service: SERVICE, brand: "vynvori", cart_id: id.cartId, payment_collection_id: id.collectionId, session_id: id.sessionId },
  });
  assert.equal(session.status, "pending");
  assert.ok(CardPaymentDataV1Schema.safeParse(session.data[PAYMENT_DATA_KEY]).success, "stored data is the contract's CardPaymentDataV1");
});

test("browser money and routing fields never reach Stripe: any key the server did not build refuses", async () => {
  const { provider, fake } = makeProvider();
  for (const forged of [
    { capture_method: "manual" }, { metadata: { service: "relics" } }, { statement_descriptor_suffix: "FORGED" }, { statement_descriptor: "FORGED" },
    { payment_method_options: {} }, { confirm: true }, { off_session: true }, { return_url: "https://example.invalid" }, { payment_method_configuration: "pmc_x" },
    { client: { capture_method: "manual" } }, { vynvori: { schemaVersion: "payments-card.v1" } },
  ]) {
    const id = ids();
    await assert.rejects(initiate(provider, id, { vynvori_input: serverInput("vynvori", id), ...forged }), /did not build/, JSON.stringify(forged));
  }
  for (const badInput of [
    (id: Ids) => ({ ...serverInput("vynvori", id), forged: true }),
    (id: Ids) => ({ ...serverInput("vynvori", id), schemaVersion: "payments-card-input.v2" }),
    (id: Ids) => ({ ...serverInput("vynvori", id), cartId: "not-a-cart" }),
    () => undefined,
  ]) {
    const id = ids();
    await assert.rejects(initiate(provider, id, { vynvori_input: badInput(id) }));
  }
  assert.equal(fake.calls.length, 0, "no refused initiation calls Stripe");
});

test("suffix per brand; an unknown brand or an unset suffix refuses; two brands get distinct metadata and suffix", async () => {
  const { provider, fake } = makeProvider({ suffixes: { vynvori: "SYNTHETIC VYN" } });
  const a = ids();
  await initiate(provider, a, { vynvori_input: serverInput("vynvori", a) });
  const b = ids();
  await assert.rejects(initiate(provider, b, { vynvori_input: serverInput("memeskins", b) }), /not configured for this brand/);
  const c = ids();
  await assert.rejects(initiate(provider, c, { vynvori_input: serverInput("other-brand", c) }), /unknown brand/);
  assert.equal(fake.calls.length, 1);

  const both = makeProvider();
  const x = ids(); const y = ids();
  await initiate(both.provider, x, { vynvori_input: serverInput("vynvori", x) });
  await initiate(both.provider, y, { vynvori_input: serverInput("memeskins", y) });
  const [first, second] = both.fake.calls.map(call => call.params!);
  assert.notEqual(first!.statement_descriptor_suffix, second!.statement_descriptor_suffix);
  assert.equal((first!.metadata as Params).brand, "vynvori");
  assert.equal((second!.metadata as Params).brand, "memeskins");
});

test("the same session twice makes one PaymentIntent with the same idempotency key", async () => {
  const { provider, fake } = makeProvider();
  const id = ids();
  const first = await initiate(provider, id, { vynvori_input: serverInput("vynvori", id) });
  const second = await initiate(provider, id, { vynvori_input: serverInput("vynvori", id) });
  assert.equal(first.id, second.id);
  assert.equal(fake.intents.size, 1);
  assert.deepEqual(fake.calls.map(c => c.idempotencyKey), [id.sessionId, id.sessionId]);
  const other = ids();
  await assert.rejects(provider.initiatePayment({ amount: 36, currency_code: "usd", data: { vynvori_input: serverInput("vynvori", other), session_id: other.sessionId }, context: { idempotency_key: "something-else" } }), /idempotency key/);
});

test("a Stripe failure at initiate makes one call and throws (no retry loop)", async () => {
  const { provider, fake } = makeProvider();
  fake.failCreate = Object.assign(new Error("SYNTHETIC connection reset"), { type: "StripeConnectionError" });
  const id = ids();
  await assert.rejects(initiate(provider, id, { vynvori_input: serverInput("vynvori", id) }));
  assert.equal(fake.calls.length, 1);
});

async function created(provider: VynvoriStripe, fake: FakeStripe, status = "succeeded") {
  const id = ids();
  const session = await initiate(provider, id, { vynvori_input: serverInput("vynvori", id) });
  fake.intents.get(session.id)!.status = status;
  return { id, data: session.data as Params };
}

test("authorize returns captured for a succeeded intent and refuses an intent that is not this session's", async () => {
  const { provider, fake, logs } = makeProvider();
  const { data } = await created(provider, fake);
  assert.equal((await provider.authorizePayment({ data, context: {} })).status, "captured");
  const other = await created(provider, fake);
  const otherIntent = fake.intents.get(other.data.id as string)!;
  otherIntent.metadata = { ...otherIntent.metadata, service: "relics" };
  assert.equal((await provider.authorizePayment({ data: other.data, context: {} })).status, "error");
  const third = await created(provider, fake);
  fake.intents.get(third.data.id as string)!.amount = 1;
  assert.equal((await provider.authorizePayment({ data: third.data, context: {} })).status, "error");
  assert.equal(logs.filter(line => line.includes('"code":"amount_mismatch"')).length, 2);
  await assert.rejects(provider.authorizePayment({ data: { ...data, vynvori: { ...(data.vynvori as object), forged: true } }, context: {} }), /unexpected shape/);
});

test("cancel after Medusa's write failed refunds a succeeded intent with vyn:cancel:<session_id>; a failed refund raises a finding and throws", async () => {
  const { provider, fake, logs } = makeProvider();
  const pending = await created(provider, fake, "requires_payment_method");
  await provider.cancelPayment({ data: pending.data, context: { idempotency_key: "pay_SYNTHETIC" } });
  assert.equal(fake.intents.get(pending.data.id as string)!.status, "canceled");
  assert.equal(fake.refundLog.length, 0);

  const paid = await created(provider, fake);
  fake.failCancel = Object.assign(new Error("SYNTHETIC cannot cancel"), { payment_intent: { ...fake.intents.get(paid.data.id as string)! } });
  const result = await provider.cancelPayment({ data: paid.data, context: { idempotency_key: "pay_SYNTHETIC" } });
  assert.equal(fake.refundLog.length, 1);
  assert.equal(fake.refundLog[0]!.idempotencyKey, `vyn:cancel:${paid.id.sessionId}`);
  assert.deepEqual(fake.refundLog[0]!.params, { payment_intent: paid.data.id });
  assert.equal((result.data as Params).vyn_compensation_refunded, true);

  const failing = await created(provider, fake);
  fake.failCancel = Object.assign(new Error("SYNTHETIC cannot cancel"), { payment_intent: { ...fake.intents.get(failing.data.id as string)! } });
  fake.failRefund = new Error("SYNTHETIC refund failed");
  await assert.rejects(provider.cancelPayment({ data: failing.data, context: {} }), /compensation refund failed/);
  assert.ok(logs.some(line => line.includes('"code":"refund_refused"') && line.includes(failing.id.sessionId)));

  const unknown = await created(provider, fake);
  fake.failRefund = null;
  fake.failCancel = new Error("SYNTHETIC timeout");
  const refundsBefore = fake.refundLog.length;
  await assert.rejects(provider.cancelPayment({ data: unknown.data, context: {} }), /outcome is unknown/);
  assert.equal(fake.refundLog.length, refundsBefore, "an unknown cancel state is never refunded blindly");
  assert.ok(logs.some(line => line.includes('"code":"unknown_outcome"')));
});

test("refund and partial refund pass Medusa's idempotency key, one call each", async () => {
  const { provider, fake } = makeProvider();
  const { data } = await created(provider, fake);
  await provider.refundPayment({ amount: 10, data, context: { idempotency_key: "SYNTHETIC_refund_a" } });
  await provider.refundPayment({ amount: 5.5, data, context: { idempotency_key: "SYNTHETIC_refund_b" } });
  const refunds = fake.calls.filter(c => c.method === "refunds.create");
  assert.deepEqual(refunds.map(r => [r.params!.amount, r.idempotencyKey]), [[1000, "SYNTHETIC_refund_a"], [550, "SYNTHETIC_refund_b"]]);
});

function signed(real: Stripe, body: Params, secret = WEBHOOK) {
  const rawData = JSON.stringify(body);
  const header = real.webhooks.generateTestHeaderString({ payload: rawData, secret });
  return { data: body, rawData, headers: { "stripe-signature": header } };
}
const event = (service: unknown) => ({
  id: "evt_SYNTHETIC", object: "event", type: "payment_intent.succeeded",
  data: { object: { id: "pi_SYNTHETIC_hook", object: "payment_intent", amount: 3600, amount_received: 3600, currency: "usd",
    metadata: service === undefined ? { session_id: "payses_SYNTHETIC_hook" } : { service, session_id: "payses_SYNTHETIC_hook" } } },
});

test("webhooks: ours is handled; another service on the shared account is ignored; a forged signature is rejected", async () => {
  const { provider, real } = makeProvider();
  const ours = await provider.getWebhookActionAndData(signed(real, event(SERVICE)));
  assert.equal(ours.action, "captured");
  assert.equal(ours.data?.session_id, "payses_SYNTHETIC_hook");
  for (const other of ["relics", "lucky-little-devil", undefined]) {
    assert.equal((await provider.getWebhookActionAndData(signed(real, event(other)))).action, "not_supported", String(other));
  }
  await assert.rejects(provider.getWebhookActionAndData(signed(real, event(SERVICE), shaped("whsec", "SYNTHETIC0000000000other"))));
  const tampered = signed(real, event("relics"));
  tampered.rawData = JSON.stringify(event(SERVICE));
  await assert.rejects(provider.getWebhookActionAndData(tampered));
});

test("no secret appears in session data, logs, errors or an inspected provider", async () => {
  const { provider, fake, logs } = makeProvider();
  const { data } = await created(provider, fake);
  fake.failCancel = Object.assign(new Error("x"), { payment_intent: { ...fake.intents.get(data.id as string)! } });
  fake.failRefund = new Error("x");
  const error = await provider.cancelPayment({ data, context: {} }).catch((e: unknown) => e);
  for (const text of [JSON.stringify(data), logs.join("\n"), String(error), inspect(provider, { depth: 4 }), JSON.stringify(provider)]) {
    for (const secret of [SECRET, WEBHOOK]) assert.equal(text.includes(secret), false);
  }
  const source = readFileSync(join(__dirname, "../src/modules/vynvori-stripe/service.ts"), "utf8");
  assert.equal(/console\.|\.(info|warn|debug|log)\(/.test(source), false, "the provider writes nothing but findings");
});

test("parseCardSessionInput is strict and contract pins hold", () => {
  const id = ids();
  assert.equal(parseCardSessionInput({ session_id: id.sessionId, vynvori_input: serverInput("memeskins", id) }).input.brand, "memeskins");
  assert.equal(PAYMENT_DATA_KEY, CONTRACT_DATA_KEY);
  for (const code of CARD_FINDING_CODES) assert.ok((PAYMENT_FINDING_CODES as readonly string[]).includes(code), code);
});

test("registration: only on the commerce sandbox with complete card configuration; regions get the card provider only when registered", () => {
  const full = { PAYMENTS_STRIPE_SECRET_KEY: SECRET, PAYMENTS_STRIPE_WEBHOOK_SECRET: WEBHOOK, PAYMENTS_SERVICE_TAG: SERVICE, PAYMENTS_STRIPE_SUFFIX_VYNVORI: "SYNTHETIC VYN" };
  assert.deepEqual(paymentProviderRegistrations(full), [], "not the sandbox");
  assert.deepEqual(paymentProviderRegistrations({ ...full, M4_MEDUSA_COMMERCE_SANDBOX: "1" }), []);
  assert.deepEqual(paymentProviderRegistrations({ M4_MEDUSA_COMMERCE_SANDBOX: "true", PAYMENTS_STRIPE_SECRET_KEY: SECRET }), [], "partial card config");
  const [card] = paymentProviderRegistrations({ ...full, M4_MEDUSA_COMMERCE_SANDBOX: "true" });
  assert.equal(card?.resolve, "./src/modules/vynvori-stripe");
  assert.equal(card?.id, "card");
  assert.equal(CARD_PROVIDER_ID, "pp_vynvori-stripe_card");
  assert.throws(() => paymentProviderRegistrations({ M4_MEDUSA_COMMERCE_SANDBOX: "true", PAYMENTS_STRIPE_SECRET_KEY: shaped("sk", "live", "SYNTHETIC0000000000secret") }), /PAYMENTS_STRIPE_SECRET_KEY/, "a live key stops startup");
  assert.ok(parsePaymentsConfig(full).card.open);
  assert.deepEqual(regionPaymentProviderIds("usd", ["pp_system_default"]), []);
  assert.deepEqual(regionPaymentProviderIds("eur", ["pp_system_default", CARD_PROVIDER_ID]), [CARD_PROVIDER_ID]);
});

test("the provider module is only registered through paymentProviderRegistrations", () => {
  const medusa = join(__dirname, "..");
  const config = readFileSync(join(medusa, "medusa-config.ts"), "utf8");
  assert.equal(config.includes("vynvori-stripe"), false, "medusa-config.ts registers providers only through src/payments/providers.ts");
  assert.ok(config.includes("paymentProviderRegistrations(process.env)"));
  assert.deepEqual(readdirSync(join(medusa, "src/modules/vynvori-stripe")).sort(), ["index.ts", "service.ts"]);
});

test("no Stripe Customer (founder 2026-12-07): account holders answer empty with no Stripe call; saved payment methods are refused", async () => {
  const { provider, fake } = makeProvider();
  const tripwire = new Proxy({}, { get: (_target, name) => { throw new Error(`Stripe customers.${String(name)} must not be called`); } });
  (fake as unknown as { customers: unknown; setupIntents: unknown; paymentMethods: unknown }).customers = tripwire;
  (fake as unknown as { setupIntents: unknown }).setupIntents = tripwire;
  (fake as unknown as { paymentMethods: unknown }).paymentMethods = tripwire;
  const customer = { id: "cus_SYNTHETIC", email: "synthetic@example.invalid", first_name: "Syn", last_name: "Thetic", phone: "000", billing_address: { city: "Synthetic", country_code: "us" } };
  assert.deepEqual(await provider.createAccountHolder({ context: { customer, idempotency_key: "cus_SYNTHETIC" } } as never), {}, "empty: Medusa keeps no account holder");
  assert.deepEqual(await provider.updateAccountHolder({ context: { customer, account_holder: { data: { id: "cus_SYNTHETICstripe" } } } } as never), {});
  assert.deepEqual(await provider.deleteAccountHolder({ context: { account_holder: { data: { id: "cus_SYNTHETICstripe" } } } } as never), {});
  assert.deepEqual(await provider.listPaymentMethods({ context: { account_holder: { data: { id: "cus_SYNTHETICstripe" } } } } as never), []);
  await assert.rejects(provider.savePaymentMethod({ context: { account_holder: { data: { id: "cus_SYNTHETICstripe" } } }, data: {} } as never), /does not save payment methods/);
  await assert.rejects(provider.deletePaymentMethod({ context: {}, data: { id: "pm_SYNTHETIC" } } as never), /does not save payment methods/);
  assert.deepEqual(fake.calls, [], "nothing reached Stripe");
  // The PaymentIntent names no Stripe customer either.
  const id = ids();
  await initiate(provider, id, { vynvori_input: serverInput("vynvori", id) });
  assert.equal((fake.calls[0]!.params as Params).customer, undefined);
});
