import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { fulfilmentStore, fulfilmentSyncDeps, fulfilmentUpdateHandler, withReleasedJobReversal } from "../src/server/fulfilment-runtime";

// M5 S12 (ADR-0031 S12 addendum): the fulfilment composition root. Keys are SYNTHETIC random bytes.
const keys = () => JSON.stringify({ signingKeyId: "k1", keys: { k1: randomBytes(32).toString("base64url") } });

test("keys alone never open it: without M4's setup (the commerce gate) both halves stay closed", () => {
  const env = { M5_FULFILMENT_COMMAND_KEYS_JSON: keys(), M5_FULFILMENT_UPDATE_KEYS_JSON: keys(), M5_FULFILMENT_SIGNATURE_SKEW_SECONDS: "60" };
  for (const e of [{}, env, { ...env, VERCEL_ENV: "production" }]) { assert.equal(fulfilmentSyncDeps(e, null), null); assert.equal(fulfilmentUpdateHandler(e, null), null); }
});

test("there is no second receiver route (plan S12, C-10 b)", () => {
  assert.equal(existsSync(new URL("../src/app/api/internal/vynvori", import.meta.url)), false);
  const src = new URL("../src/", import.meta.url), users = (name: string) => readdirSync(src, { recursive: true, encoding: "utf8" }).filter(file => /\.tsx?$/.test(file) && readFileSync(new URL(file, src), "utf8").includes(name)).sort();
  assert.deepEqual(users("receiveFulfilmentUpdate"), ["server/fulfilment-runtime.ts"]);
  assert.deepEqual(users("fulfilmentUpdateHandler"), ["server/commerce-events-runtime.ts", "server/fulfilment-runtime.ts"]);
  assert.deepEqual(users("invokeCommerceEventsRoute"), ["app/api/internal/commerce/events/route.ts", "server/commerce-events-runtime.ts"]);
});

test("the store returns its connection on success and on failure, and asks only for this storefront", async () => {
  let open = 0; const asked: unknown[][] = [];
  const pool = (fail: boolean) => ({ async connect() { open++; return { async query(_text: string, values: unknown[]) { asked.push(values); if (fail) throw new Error("connection terminated"); return { rows: [] }; }, release() { open--; } }; } });
  const id = "00000000-0000-4000-8000-000000000001";
  assert.equal(await fulfilmentStore(pool(false) as never, "vynvori").release(id), null);
  await assert.rejects(fulfilmentStore(pool(true) as never, "vynvori").release(id), /connection terminated/);
  assert.equal(open, 0); assert.deepEqual(asked, [[id, "vynvori"], [id, "vynvori"]]);
});

test("a refund or cancel hint stops the released jobs on what Medusa says; other hints do not; M4's answer never changes", async () => {
  const calls: unknown[][] = [], lines: string[] = [];
  let payment: "refunded" | "clean" | "down" = "refunded", storeDown = false, order: string[] = [];
  const setup = {
    medusa: { async fetchPaymentState(id: string) {
      order.push("medusa");
      if (payment === "down") return { kind: "unavailable", reason: "transport" };
      const refunds = payment === "refunded" ? [{ amountMinor: 1, createdAt: "2026-01-02T00:00:00.000Z", medusaPaymentId: "pay_1", medusaRefundId: "ref_1" }] : [];
      return { kind: "found", value: { medusaOrderId: id, capturedMinor: 4200, refundedMinor: refunds.length, refunds, orderCanceled: false, disputeStatus: "none" } };
    } },
    pool: { async connect() { return { async query(text: string, values: unknown[]) { if (storeDown) throw new Error("connection terminated"); assert.match(text, /reverse_released_jobs/); calls.push(values); return { rows: [{ moved: 1, already_stopped: 0, already_delivered: 0 }] }; }, release() {} }; } },
  };
  const m4 = { outcome: "partial_refund" }, handle = withReleasedJobReversal(setup as never, async () => { order.push("m4"); return m4; }, line => lines.push(line));
  const send = (eventName: string) => handle({} as never, { eventName, orderId: "order_1", eventId: "evt-1" } as never, new AbortController().signal);
  for (const name of ["payment.refund.created", "order.canceled"]) assert.equal(await send(name), m4);
  assert.deepEqual(order, ["m4", "medusa", "m4", "medusa"], "M4 first, then a fresh read");
  assert.deepEqual(calls, Array(2).fill(["order_1", "PAYMENT_PARTIALLY_REFUNDED", "medusa-order:order_1"]));
  order = [];
  for (const name of ["order.placed", "payment.captured", "payment.capture.created"]) assert.equal(await send(name), m4);
  assert.deepEqual(order, ["m4", "m4", "m4"]);
  payment = "clean"; assert.equal(await send("order.canceled"), m4); assert.equal(calls.length, 2, "the hint itself is never believed");
  payment = "down"; assert.equal(await send("order.canceled"), m4);
  payment = "refunded"; storeDown = true; assert.equal(await send("payment.refund.created"), m4);
  assert.deepEqual(lines, Array(2).fill('{"event":"fulfilment_reversal_deferred","hintEventId":"evt-1"}'));
  const failing = withReleasedJobReversal(setup as never, async () => { throw new Error("M4 could not record"); });
  await assert.rejects(failing({} as never, { eventName: "order.canceled", orderId: "order_1" } as never, new AbortController().signal), /M4 could not record/);
  storeDown = false; calls.length = 0;
  await assert.rejects(failing({} as never, { eventName: "order.canceled", orderId: "order_1", eventId: "evt-2" } as never, new AbortController().signal), /M4 could not record/);
  assert.equal(calls.length, 1, "the released job stops even when M4 could not record the hint, and M4's error stays the answer");
});
