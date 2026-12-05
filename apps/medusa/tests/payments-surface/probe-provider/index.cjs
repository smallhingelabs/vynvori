// Payments P1: a test-only Medusa payment provider that records every call Medusa makes to it, so the probes can
// state executed facts about Medusa 2.23.1's payment module (ADR-0029 P1). It moves no money and calls nothing.
// It is never in src/ and never registered by medusa-config.ts: the payments-surface harness section writes a
// wrapper config around a copy of the built server for the probe run only. Every value is SYNTHETIC.
const fs = require("node:fs");
const path = require("node:path");
const { AbstractPaymentProvider, ModuleProvider, Modules, PaymentSessionStatus, PaymentActions } = require("@medusajs/framework/utils");

const dir = () => {
  const value = process.env.VYN_PAYPROBE_DIR;
  if (!value) throw new Error("VYN_PAYPROBE_DIR is required for the probe provider");
  return value;
};
const control = () => {
  try { return JSON.parse(fs.readFileSync(path.join(dir(), "control.json"), "utf8")); } catch { return {}; }
};
const record = (method, input, extra = {}) => {
  const entry = { method, pid: process.pid, data: input?.data ?? null, contextKeys: Object.keys(input?.context ?? {}).sort(), idempotencyKey: input?.context?.idempotency_key ?? null, amount: input?.amount ?? null, currency: input?.currency_code ?? null, ...extra };
  fs.appendFileSync(path.join(dir(), "calls.jsonl"), `${JSON.stringify(entry)}\n`);
};

const throwIfAsked = method => {
  if ((control().throw ?? []).includes(method)) throw new Error(`SYNTHETIC_probe ${method} failed`);
};

class VynPaymentProbe extends AbstractPaymentProvider {
  static identifier = "vynprobe";

  constructor(container, options) {
    super(container, options);
    let hasQuery = false;
    try { hasQuery = Boolean(container.query); } catch { hasQuery = false; }
    let hasRemoteQuery = false;
    try { hasRemoteQuery = Boolean(container.remoteQuery); } catch { hasRemoteQuery = false; }
    record("constructor", undefined, { hasQuery, hasRemoteQuery });
  }

  async initiatePayment(input) {
    record("initiatePayment", input);
    throwIfAsked("initiatePayment");
    // The server-owned part of the session data lives under one key the provider controls.
    // `vynvori` is the contract's PAYMENT_DATA_KEY: the real providers return it, so the probes can show the provider's
    // value replaces a browser-sent one.
    const owned = { set_by: "provider", session_id: input.data?.session_id ?? null };
    return { id: `SYNTHETIC_probe_${input.data?.session_id ?? "none"}`, data: { vyn_probe: owned, vynvori: owned, capture_method: "automatic" } };
  }

  async authorizePayment(input) {
    const mode = control().authorize ?? "captured";
    record("authorizePayment", input, { mode });
    if (mode === "poison") {
      // A NUL character cannot be stored in Postgres jsonb, so Medusa's own write after this answer fails.
      return { status: PaymentSessionStatus.CAPTURED, data: { ...input.data, vyn_probe_poison: "SYNTHETIC\u0000" } };
    }
    if (mode === "error") return { status: PaymentSessionStatus.ERROR, data: input.data };
    if (mode === "pending") return { status: PaymentSessionStatus.PENDING, data: input.data };
    return { status: mode === "authorized" ? PaymentSessionStatus.AUTHORIZED : PaymentSessionStatus.CAPTURED, data: { ...input.data, vyn_probe_authorized: true } };
  }

  // control.json `throw: ["capturePayment", ...]` makes those methods throw after recording the call, standing in for a
  // provider error or a timeout whose outcome is unknown.
  async capturePayment(input) { record("capturePayment", input); throwIfAsked("capturePayment"); return { data: input.data }; }
  async cancelPayment(input) { record("cancelPayment", input); throwIfAsked("cancelPayment"); return { data: input.data }; }
  async deletePayment(input) { record("deletePayment", input); return { data: input.data }; }
  async getPaymentStatus(input) { record("getPaymentStatus", input); return { status: PaymentSessionStatus.CAPTURED, data: input.data }; }
  async refundPayment(input) { record("refundPayment", input); throwIfAsked("refundPayment"); return { data: { ...input.data, vyn_probe_last_refund: input.amount } }; }
  async retrievePayment(input) { record("retrievePayment", input); return { data: input.data }; }
  async updatePayment(input) { record("updatePayment", input); return { data: input.data }; }
  async getWebhookActionAndData(payload) {
    record("getWebhookActionAndData", undefined, { bodyKeys: Object.keys(payload?.data ?? {}).sort() });
    return { action: PaymentActions.NOT_SUPPORTED };
  }
}

module.exports = ModuleProvider(Modules.PAYMENT, { services: [VynPaymentProbe] });
