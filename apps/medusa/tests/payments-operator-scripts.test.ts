// Payments P6: the operator commands scripts/payments-reconcile.mjs and scripts/payments-refund.mjs. A fake fetch only; no
// network. Every value is SYNTHETIC.
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import test from "node:test";
// @ts-expect-error plain ESM operator script without type declarations
import { main as reconcileMain, medusaOrigin, readPassword } from "../../../scripts/payments-reconcile.mjs";
// @ts-expect-error plain ESM operator script without type declarations
import { main as refundMain } from "../../../scripts/payments-refund.mjs";

const ENV = { M1B_MEDUSA_ORIGIN: "http://127.0.0.1:9000", PAYMENTS_OPERATOR_EMAIL: "operator@example.invalid" };
const PASSWORD = "SYNTHETIC-operator-password";
type Call = { url: string; init: RequestInit };

function fakeFetch(answer: { status: number; body: unknown }, calls: Call[]) {
  return async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    if (url.endsWith("/auth/user/emailpass")) return new Response(JSON.stringify({ token: "SYNTHETIC.jwt.token" }), { status: 200 });
    return new Response(JSON.stringify(answer.body), { status: answer.status });
  };
}
function io() {
  const lines: string[] = [];
  return { lines, out: (line: string) => lines.push(line), err: (line: string) => lines.push(line) };
}

test("reconcile: signs in with the stdin password, posts the five options, prints the report without the token", async () => {
  const calls: Call[] = [];
  const { lines, out, err } = io();
  const code = await reconcileMain(["--mode", "apply", "--since", "2026-12-01T00:00:00Z", "--min-age-seconds", "900", "--max-pages", "5", "--page-size", "100", "--refresh-seconds", "3600"], ENV,
    { read: async () => PASSWORD, fetchImpl: fakeFetch({ status: 200, body: { version: 1, status: "completed", findings: [] } }, calls), out, err });
  assert.equal(code, 0);
  assert.equal(calls[0]!.url, "http://127.0.0.1:9000/auth/user/emailpass");
  assert.deepEqual(JSON.parse(String(calls[0]!.init.body)), { email: ENV.PAYMENTS_OPERATOR_EMAIL, password: PASSWORD });
  assert.equal(calls[1]!.url, "http://127.0.0.1:9000/admin/vynvori/payments/reconcile");
  assert.equal((calls[1]!.init.headers as Record<string, string>).authorization, "Bearer SYNTHETIC.jwt.token");
  assert.deepEqual(JSON.parse(String(calls[1]!.init.body)), { mode: "apply", since: "2026-12-01T00:00:00Z", minAgeSeconds: 900, maxPages: 5, pageSize: 100, refreshSeconds: 3600 });
  assert.equal(calls[1]!.init.redirect, "error");
  assert.ok(!lines.join("\n").includes("SYNTHETIC.jwt.token") && !lines.join("\n").includes(PASSWORD), "never prints the token or password");
});

test("reconcile: a partial pass exits 2; a missing option, the password in argv, or a bad origin exits 1 before any call", async () => {
  const calls: Call[] = [];
  const { out, err } = io();
  const args = ["--mode", "report", "--since", "2026-12-01T00:00:00Z", "--min-age-seconds", "900", "--max-pages", "5", "--page-size", "100", "--refresh-seconds", "3600"];
  assert.equal(await reconcileMain(args, ENV, { read: async () => PASSWORD, fetchImpl: fakeFetch({ status: 200, body: { status: "partial" } }, calls), out, err }), 2);
  const before = calls.length;
  assert.equal(await reconcileMain(args.slice(0, -2), ENV, { read: async () => PASSWORD, fetchImpl: fakeFetch({ status: 200, body: {} }, calls), out, err }), 1);
  assert.equal(await reconcileMain([...args, "--password", PASSWORD], ENV, { read: async () => PASSWORD, fetchImpl: fakeFetch({ status: 200, body: {} }, calls), out, err }), 1);
  assert.equal(await reconcileMain(args, { ...ENV, M1B_MEDUSA_ORIGIN: "http://medusa.example.invalid" }, { read: async () => PASSWORD, fetchImpl: fakeFetch({ status: 200, body: {} }, calls), out, err }), 1);
  assert.equal(await reconcileMain(args, ENV, { read: async () => "", fetchImpl: fakeFetch({ status: 200, body: {} }, calls), out, err }), 1, "no password: no call");
  assert.equal(calls.length, before);
  assert.equal(medusaOrigin({ M1B_MEDUSA_ORIGIN: "https://medusa.example.invalid/path" }), undefined);
  assert.equal(medusaOrigin({ M1B_MEDUSA_ORIGIN: "https://medusa.example.invalid" }), "https://medusa.example.invalid");
});

test("refund: posts exactly the five fields and exits 0 only on REFUNDED or REPLAYED", async () => {
  const calls: Call[] = [];
  const { out, err } = io();
  const args = ["--order", "order_SYN1", "--tender", "ctokens", "--amount-minor", "600", "--reason", "SYNTHETIC wrong size", "--operator-key", "SYNTHETICopkey0001"];
  assert.equal(await refundMain(args, ENV, { read: async () => PASSWORD, fetchImpl: fakeFetch({ status: 200, body: { code: "REFUNDED", refundId: "refund_SYN" } }, calls), out, err }), 0);
  assert.deepEqual(JSON.parse(String(calls[1]!.init.body)), { orderId: "order_SYN1", tender: "ctokens", amountMinor: 600, reason: "SYNTHETIC wrong size", operatorKey: "SYNTHETICopkey0001" });
  assert.equal(await refundMain(args, ENV, { read: async () => PASSWORD, fetchImpl: fakeFetch({ status: 409, body: { code: "TENDER_MISMATCH" } }, calls), out, err }), 2);
  assert.equal(await refundMain(args, ENV, { read: async () => PASSWORD, fetchImpl: fakeFetch({ status: 409, body: { code: "OVER_REFUND" } }, calls), out, err }), 2);
  for (const bad of [
    ["--tender", "sandbox"], ["--amount-minor", "0"], ["--amount-minor", "1.5"], ["--operator-key", "short"], ["--order", "cart_SYN"],
  ]) {
    const changed = [...args];
    changed[changed.indexOf(bad[0]!) + 1] = bad[1]!;
    assert.equal(await refundMain(changed, ENV, { read: async () => PASSWORD, fetchImpl: fakeFetch({ status: 200, body: {} }, calls), out, err }), 1, bad.join(" "));
  }
});

test("readPassword reads one line from a pipe and stops there", async () => {
  const stdin = new PassThrough();
  const pending = readPassword(stdin as never, new PassThrough() as never);
  stdin.write("SYNTHETIC\u001b[A-line\nsecond-line\n");
  assert.equal(await pending, "SYNTHETIC[A-line", "the escape byte is dropped");
});
