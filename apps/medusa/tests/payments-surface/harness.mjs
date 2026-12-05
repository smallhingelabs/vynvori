// Payments P1 (ADR-0029): the payments-surface section of the M4 commerce harness (scripts/test-medusa-commerce.mjs).
// It copies the built server, wraps its config to register the test-only probe provider, runs probes.cjs through
// `medusa exec`, then boots the copy to state the webhook-route facts. Synthetic only; the copy is removed after.
// The Medusa database must be the same disposable one the commerce harness uses.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startProcess, stopProcess, waitProcess } from "../../../../scripts/process-lifecycle.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const medusaDir = path.resolve(here, "../..");
const cli = path.resolve(medusaDir, "../../node_modules/@medusajs/cli/cli.js");
export const PROBE_PROVIDER_ID = "pp_vynprobe_probe";

/** Runs the payments-surface facts. `env` must be the commerce harness environment. Returns the facts it recorded. */
export async function runPaymentsSurface({ env, port = 19003, onLog = () => {} }) {
  const facts = [];
  const take = output => {
    for (const line of output.split("\n")) {
      const match = /^PROBE (\S+) (.*)$/.exec(line);
      if (match) { facts.push({ name: match[1], value: JSON.parse(match[2]) }); console.log(line); }
    }
  };
  const record = (name, value) => { facts.push({ name, value }); console.log(`PROBE ${name} ${JSON.stringify(value)}`); };
  const built = path.join(medusaDir, ".medusa", "server");
  const copy = path.join(medusaDir, ".medusa", "payments-probe-server");
  const probeDir = await fs.mkdtemp(path.join(os.tmpdir(), "VYNVORI-payments-probe-"));
  await fs.writeFile(path.join(probeDir, "calls.jsonl"), "");
  await fs.rm(copy, { recursive: true, force: true });
  await fs.cp(built, copy, { recursive: true });
  await fs.rename(path.join(copy, "medusa-config.js"), path.join(copy, "medusa-config.base.js"));
  await fs.writeFile(path.join(copy, "medusa-config.js"), `"use strict";
// Test-only wrapper written by apps/medusa/tests/payments-surface/harness.mjs: the built config plus the probe provider.
const config = require("./medusa-config.base.js");
config.modules.payment = { resolve: "@medusajs/medusa/payment", options: { providers: [{ resolve: ${JSON.stringify(path.join(here, "probe-provider", "index.cjs"))}, id: "probe" }] } };
module.exports = config;
`);
  const probeEnv = { ...env, VYN_PAYPROBE_DIR: probeDir, PORT: String(port) };
  async function run(args, label, timeout = 240000) {
    const handle = startProcess(process.execPath, args, { cwd: copy, env: probeEnv });
    let output = "";
    for (const stream of [handle.child.stdout, handle.child.stderr]) stream.on("data", bytes => { output += bytes; onLog(String(bytes)); });
    try { await waitProcess(handle, timeout, label); } finally { await stopProcess(handle); }
    take(output);
    return output;
  }
  let server;
  try {
    await run([cli, "db:migrate"], "medusa db:migrate (payments probe copy)");
    await run([cli, "exec", path.join(here, "probes.cjs")], "medusa exec payments probes");

    // Fact 5: the webhook route for a custom provider, on the booted server with VYNVORI's own middlewares.
    server = startProcess(process.execPath, [cli, "start", "--port", String(port)], { cwd: copy, env: { ...probeEnv, NODE_ENV: "production" } });
    for (const stream of [server.child.stdout, server.child.stderr]) stream.on("data", bytes => onLog(String(bytes)));
    const base = `http://127.0.0.1:${port}`;
    const request = async (url, { method = "GET", body, key } = {}) => {
      const response = await fetch(base + url, { method, signal: AbortSignal.timeout(8000), redirect: "error", headers: { connection: "close", ...(key ? { "x-publishable-api-key": key } : {}), ...(body ? { "content-type": "application/json" } : {}) }, body });
      return { status: response.status, text: await response.text() };
    };
    let ready = false;
    const deadline = Date.now() + 120000;
    while (Date.now() < deadline && !server.closed) {
      try { ready = (await request("/health")).status === 200; } catch {}
      if (ready) break;
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    assert.ok(ready, "the payments probe server must boot");
    const before = (await fs.readFile(path.join(probeDir, "calls.jsonl"), "utf8")).split("\n").filter(Boolean).length;
    const short = await request("/hooks/payment/vynprobe_probe", { method: "POST", body: JSON.stringify({ synthetic: true }) });
    const prefixed = await request(`/hooks/payment/${PROBE_PROVIDER_ID}`, { method: "POST", body: JSON.stringify({ synthetic: true }) });
    const unknown = await request("/hooks/payment/vynprobe_missing", { method: "POST", body: JSON.stringify({ synthetic: true }) });
    let handled = false;
    const until = Date.now() + 15000;
    while (Date.now() < until && !handled) {
      const lines = (await fs.readFile(path.join(probeDir, "calls.jsonl"), "utf8")).split("\n").filter(Boolean).slice(before).map(line => JSON.parse(line));
      handled = lines.some(entry => entry.method === "getWebhookActionAndData");
      if (!handled) await new Promise(resolve => setTimeout(resolve, 500));
    }
    const { key } = JSON.parse(await fs.readFile(path.join(probeDir, "store-key.json"), "utf8"));
    const storeSession = await request("/store/payment-collections/pay_col_SYNTHETIC/payment-sessions", { method: "POST", key, body: JSON.stringify({ provider_id: PROBE_PROVIDER_ID, data: { capture_method: "manual" } }) });
    record("pay.webhook_route", {
      path: "/hooks/payment/<identifier>_<id>", shortStatus: short.status, prefixedStatus: prefixed.status, unknownStatus: unknown.status,
      providerHandlerCalledWithinSeconds: handled, foundationBoundaryAllowsHooks: short.status === 200,
    });
    assert.equal(short.status, 200);
    assert.equal(prefixed.status, 200);
    assert.equal(unknown.status, 400);
    record("pay.stock_store_session_route_blocked", { status: storeSession.status, consequence: "only a server-owned route allowed by M4 S6 can create a payment session" });
    assert.equal(storeSession.status, 403);
  } finally {
    if (server) await stopProcess(server);
    await fs.rm(copy, { recursive: true, force: true });
    await fs.rm(probeDir, { recursive: true, force: true });
  }
  return facts;
}

// Standalone run for local feedback: `node apps/medusa/tests/payments-surface/harness.mjs` with the harness env.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { randomBytes } = await import("node:crypto");
  const env = { ...process.env, NODE_ENV: "test", MEDUSA_DISABLE_TELEMETRY: "true", M2_ENV: "local", M2_MEDUSA_DATABASE_NAME: "vynvori_medusa_staging",
    M2_MEDUSA_JWT_SECRET: randomBytes(32).toString("hex"), M2_MEDUSA_COOKIE_SECRET: randomBytes(32).toString("hex"),
    M2_MEDUSA_STORE_CORS: "http://localhost:3000", M2_MEDUSA_ADMIN_CORS: "http://localhost:19003", M2_MEDUSA_AUTH_CORS: "http://localhost:19003" };
  let log = "";
  try { await runPaymentsSurface({ env, onLog: text => { log += text; } }); }
  catch (error) { console.error(log.slice(-6000)); throw error; }
}
