// S1 probe 5: addToCartWorkflow takes its own cart lock only when it is the outermost workflow. Nested in a wrapper
// workflow (which M4 S6 needs), the wrapper must take the lock itself or concurrent adds can race.
const assert = require("node:assert/strict");
const { createWorkflow, WorkflowResponse, transform } = require("@medusajs/framework/workflows-sdk");
const { seedSyntheticChannel, flows } = require("./fixture.cjs");
const { fact } = require("./util.cjs");

const wrapper = (id, withLock) => createWorkflow(id, data => {
  if (withLock) flows.acquireLockStep({ key: data.cart_id, timeout: 5, ttl: 30 });
  const nested = transform({ data }, ({ data }) => ({ cart_id: data.cart_id, items: data.items }));
  flows.addToCartWorkflow.runAsStep({ input: nested });
  if (withLock) flows.releaseLockStep({ key: data.cart_id });
  return new WorkflowResponse(void 0);
});

exports.default = async function ({ container }) {
  const query = container.resolve("query");
  const s = await seedSyntheticChannel(container, "P5", "ie");
  const [v1] = s.variants;
  const locked = wrapper("m4-probe-locked-add", true);
  const unlocked = wrapper("m4-probe-unlocked-add", false);
  const newCart = async () => (await flows.createCartWorkflow(container).run({ input: { region_id: s.region.id, sales_channel_id: s.channel.id, currency_code: "usd" } })).result;
  const lines = async cart => (await query.graph({ entity: "cart", filters: { id: cart.id }, fields: ["items.id", "items.quantity"] })).data[0].items;
  const item = { variant_id: v1.id, quantity: 1, unit_price: 29, metadata: { personalization_key: "same" } };
  const burst = (workflow, cart) => Promise.allSettled(Array.from({ length: 6 }, () => workflow(container).run({ input: { cart_id: cart.id, items: [item] } })));

  const lockedCart = await newCart();
  const lockedResults = await burst(locked, lockedCart);
  const lockedLines = await lines(lockedCart);
  assert.equal(lockedResults.filter(r => r.status === "fulfilled").length, 6);
  assert.equal(lockedLines.length, 1);
  assert.equal(Number(lockedLines[0].quantity), 6);
  fact("lock.explicit_wrapper_lock_serialises_concurrent_adds", { fulfilled: 6, lines: lockedLines.length, quantity: Number(lockedLines[0].quantity) });

  const unlockedCart = await newCart();
  const unlockedResults = await burst(unlocked, unlockedCart);
  const unlockedLines = await lines(unlockedCart);
  const total = unlockedLines.reduce((sum, line) => sum + Number(line.quantity), 0);
  // Recorded, not asserted either way: an unlocked nested add may race into duplicate lines or lost quantity, or may not on a given run.
  fact("lock.nested_without_wrapper_lock_observed", { fulfilled: unlockedResults.filter(r => r.status === "fulfilled").length, lines: unlockedLines.length, totalQuantity: total, serialised: unlockedLines.length === 1 && total === 6 });
};
