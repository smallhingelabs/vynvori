// Payments P8 (ADR-0029): an in-process fake of the Stripe calls the vynvori-stripe provider makes, for the acceptance section
// of the M4 commerce harness. Test-only and SYNTHETIC: no network, no key, no card data. One instance per process
// (globalThis), so the probe and the provider Medusa loads share it. `confirm` stands in for the browser's Stripe.js
// confirmation with a test card; it is a control call, not a Stripe API. Webhook signatures use the real stripe library.
const Stripe = require("stripe");

const SYNTHETIC_WEBHOOK_SECRET = "whsec_SYNTHETIC_acceptance_only";

function createFakeStripe() {
  const intents = new Map();
  const intentByKey = new Map();
  const refundByKey = new Map();
  const refunds = [];
  const calls = { create: 0, retrieve: 0, cancel: 0, refund: 0, search: 0, disputes: 0, customer: 0 };
  const customers = [];
  let seq = 0;
  const next = prefix => `${prefix}_SYNTHETIC${String(++seq).padStart(8, "0")}`;
  const copy = value => JSON.parse(JSON.stringify(value));
  const refundedOf = id => refunds.filter(r => r.payment_intent === id).reduce((sum, r) => sum + r.amount, 0);
  const withCharge = intent => ({ ...copy(intent), latest_charge: intent.amount_received > 0 ? { id: `ch_${intent.id.slice(3)}`, amount_refunded: refundedOf(intent.id) } : null });
  const missing = id => Object.assign(new Error(`No such payment_intent: '${id}'`), { type: "StripeInvalidRequestError", statusCode: 404 });
  const real = new Stripe("sk_test_SYNTHETIC_acceptance_only");

  const fake = {
    paymentIntents: {
      async create(params, options = {}) {
        calls.create++;
        const key = options.idempotencyKey;
        if (key && intentByKey.has(key)) return copy(intents.get(intentByKey.get(key)));
        const id = next("pi");
        const intent = {
          id, object: "payment_intent", amount: params.amount, currency: params.currency, status: "requires_payment_method",
          capture_method: params.capture_method, payment_method_types: params.payment_method_types,
          statement_descriptor_suffix: params.statement_descriptor_suffix ?? null, metadata: { ...(params.metadata ?? {}) },
          amount_received: 0, created: Math.floor(Date.now() / 1000), client_secret: `${id}_secret_SYNTHETIC`,
          last_payment_error: null, payment_method: null,
        };
        intents.set(id, intent);
        if (key) intentByKey.set(key, id);
        return copy(intent);
      },
      async retrieve(id, params = {}) {
        calls.retrieve++;
        const intent = intents.get(id);
        if (!intent) throw missing(id);
        return (params.expand ?? []).includes("latest_charge") ? withCharge(intent) : copy(intent);
      },
      async cancel(id) {
        calls.cancel++;
        const intent = intents.get(id);
        if (!intent) throw missing(id);
        if (intent.status === "succeeded") throw Object.assign(new Error("This PaymentIntent cannot be canceled"), { payment_intent: copy(intent), raw: { payment_intent: copy(intent) } });
        intent.status = "canceled";
        return copy(intent);
      },
      async search({ query }) {
        calls.search++;
        const tag = /metadata\['service'\]:'([^']+)'/.exec(query)?.[1];
        return { data: [...intents.values()].filter(i => i.metadata.service === tag).map(withCharge), has_more: false, next_page: null };
      },
    },
    refunds: {
      async create(params, options = {}) {
        calls.refund++;
        const key = options.idempotencyKey;
        if (key && refundByKey.has(key)) return copy(refundByKey.get(key));
        const intent = intents.get(params.payment_intent);
        if (!intent) throw missing(params.payment_intent);
        const left = intent.amount_received - refundedOf(intent.id);
        const amount = params.amount ?? left;
        if (intent.status !== "succeeded" || amount <= 0 || amount > left) throw Object.assign(new Error("Refund amount is greater than the unrefunded amount"), { type: "StripeInvalidRequestError", code: "amount_too_large" });
        const refund = { id: next("re"), object: "refund", payment_intent: intent.id, amount, status: "succeeded" };
        refunds.push(refund);
        if (key) refundByKey.set(key, refund);
        return copy(refund);
      },
    },
    // Medusa's stock Stripe base creates a Stripe Customer as the payment account holder when a session names a Medusa
    // customer. Only the field NAMES are kept here, never the values.
    customers: {
      async create(params, options = {}) {
        calls.customer++;
        const customer = { id: next("cus"), object: "customer" };
        customers.push({ id: customer.id, fields: Object.keys(params).filter(k => params[k] !== undefined).sort(), idempotencyKey: Boolean(options.idempotencyKey) });
        return customer;
      },
    },
    disputes: { async list() { calls.disputes++; return { data: [], has_more: false }; } },
    webhooks: real.webhooks,

    // ---- test control (not Stripe API) ----
    /** The browser confirmation with a test card: `succeeded`, `requires_action` (3DS left open) or `declined`. */
    confirm(id, outcome) {
      const intent = intents.get(id);
      if (!intent) throw missing(id);
      if (outcome === "succeeded") Object.assign(intent, { status: "succeeded", amount_received: intent.amount, last_payment_error: null });
      else if (outcome === "requires_action") intent.status = "requires_action";
      else if (outcome === "declined") Object.assign(intent, { status: "requires_payment_method", last_payment_error: { code: "card_declined" } });
      else throw new Error(`unknown outcome ${outcome}`);
    },
    intent: id => (intents.has(id) ? copy(intents.get(id)) : null),
    intentForSession: sessionId => copy([...intents.values()].find(i => i.metadata.session_id === sessionId) ?? null),
    refundsOf: id => copy(refunds.filter(r => r.payment_intent === id)),
    calls: () => ({ ...calls }),
    customersCreated: () => copy(customers),
    /** A signed webhook request as Medusa's webhook route hands it to the provider. */
    signedEvent(type, object) {
      const rawData = JSON.stringify({ id: next("evt"), object: "event", type, data: { object } });
      const signature = real.webhooks.generateTestHeaderString({ payload: rawData, secret: SYNTHETIC_WEBHOOK_SECRET });
      return { data: JSON.parse(rawData), rawData: Buffer.from(rawData), headers: { "stripe-signature": signature } };
    },
  };
  return fake;
}

function fakeStripe() {
  globalThis.__vynvoriFakeStripe ??= createFakeStripe();
  return globalThis.__vynvoriFakeStripe;
}

module.exports = { fakeStripe, SYNTHETIC_WEBHOOK_SECRET };
