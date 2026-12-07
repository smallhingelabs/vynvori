// Payments P8 (ADR-0029): test-only registration of the REAL vynvori-stripe provider (the compiled copy of the probe server,
// VYN_TENDER_SERVER) with its Stripe client swapped for the in-process fake. Every line of provider logic is the product's;
// only the transport is fake. Loaded only by tender-harness.mjs with `card: true`.
const path = require("node:path");
const { ModuleProvider, Modules } = require("@medusajs/framework/utils");
const { fakeStripe } = require("../fake-stripe.cjs");

const server = process.env.VYN_TENDER_SERVER;
if (!server) throw new Error("fake-card-provider: VYN_TENDER_SERVER is required");
const VynvoriStripe = require(path.join(server, "src", "modules", "vynvori-stripe", "service.js")).default;

class FakeTransportVynvoriStripe extends VynvoriStripe {
  constructor(cradle, options) {
    super(cradle, options);
    this.stripe_ = fakeStripe();
  }
}

module.exports = ModuleProvider(Modules.PAYMENT, { services: [FakeTransportVynvoriStripe] });
