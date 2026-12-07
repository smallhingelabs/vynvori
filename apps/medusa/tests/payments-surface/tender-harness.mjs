// Payments P4/P5a (ADR-0029): the tender section of the M4 commerce harness (scripts/test-medusa-commerce.mjs). It runs the
// P3 fake relics in its own process, copies the built server, wraps its config to register the REAL ctokens provider
// against that fake, and runs tender-probes.cjs through `medusa exec`. Synthetic only; the copy is removed after.
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startProcess, stopProcess, waitProcess } from "../../../../scripts/process-lifecycle.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const medusaDir = path.resolve(here, "../..");
const repo = path.resolve(medusaDir, "../..");
const cli = path.resolve(repo, "node_modules/@medusajs/cli/cli.js");
/** SYNTHETIC caps for the probe only (not product values): one 36 USD cart fits, two in one day do not. */
export const PROBE_CAPS = Object.freeze({ maxPerOrder: 4000, maxPerCustomerPerDay: 5000 });
export const PROBE_ISSUER = "https://issuer.synthetic.invalid";
/** SYNTHETIC card options for the P8 acceptance section only (not product values): a fake transport, so no key is real. */
export const PROBE_CARD = Object.freeze({ apiKey: "sk_test_SYNTHETIC_acceptance_only", serviceTag: "vyn-synthetic-acceptance", suffixes: Object.freeze({ vynvori: "SYNVYN", memeskins: "SYNMEME" }) });

/**
 * Runs the tender facts (P5a) or, with `probe: "reconcile-probes.cjs"`, the P6 reconcile and refund facts. With `card: true`
 * (P8 acceptance) the REAL vynvori-stripe provider is registered too, over the in-process fake Stripe transport. `env` must be
 * the commerce harness environment. Returns the facts it recorded.
 */
export async function runTenderSurface({ env, onLog = () => {}, probe = "tender-probes.cjs", card = false }) {
  const facts = [];
  const relics = startProcess(process.execPath, ["--import", "tsx", path.join(here, "fake-relics-main.ts")], { cwd: repo, env: { ...process.env } });
  let relicsLine = "";
  const seen = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("fake relics did not start")), 60000);
    relics.child.stdout.on("data", bytes => {
      relicsLine += bytes; onLog(String(bytes));
      const match = /^FAKE_RELICS (.*)$/m.exec(relicsLine);
      if (match) { clearTimeout(timer); resolve(JSON.parse(match[1])); }
    });
    relics.child.stderr.on("data", bytes => onLog(String(bytes)));
  });
  const built = path.join(medusaDir, ".medusa", "server");
  const copy = path.join(medusaDir, ".medusa", "payments-tender-server");
  try {
    const fake = await seen;
    await fs.rm(copy, { recursive: true, force: true });
    await fs.cp(built, copy, { recursive: true });
    await fs.rename(path.join(copy, "medusa-config.js"), path.join(copy, "medusa-config.base.js"));
    const options = { relics: { baseUrl: fake.url, clientId: fake.clientId, clientSecret: fake.clientSecret, timeoutMs: 5000 }, ...PROBE_CAPS, portalIssuer: PROBE_ISSUER };
    const { SYNTHETIC_WEBHOOK_SECRET } = await import("./fake-stripe.cjs");
    const cardProvider = card ? `, { resolve: ${JSON.stringify(path.join(here, "fake-card-provider", "index.cjs"))}, id: "card", options: ${JSON.stringify({ ...PROBE_CARD, webhookSecret: SYNTHETIC_WEBHOOK_SECRET })} }` : "";
    await fs.writeFile(path.join(copy, "medusa-config.js"), `"use strict";
// Test-only wrapper written by apps/medusa/tests/payments-surface/tender-harness.mjs: the built config plus the real ctokens
// provider pointed at the synthetic fake relics${card ? ", and the real card provider over the fake Stripe transport" : ""}.
const config = require("./medusa-config.base.js");
config.modules.payment = { resolve: "@medusajs/medusa/payment", options: { providers: [{ resolve: ${JSON.stringify(path.join(copy, "src", "modules", "ctokens"))}, id: "ctokens", options: ${JSON.stringify(options)} }${cardProvider}] } };
module.exports = config;
`);
    const probeEnv = { ...env, VYN_TENDER_SERVER: copy, VYN_TENDER_ACCOUNT: fake.account, VYN_TENDER_ISSUER: PROBE_ISSUER, VYN_TENDER_CAPS: JSON.stringify(PROBE_CAPS), VYN_TENDER_RELICS: JSON.stringify(options.relics), VYN_TENDER_CONTROL: fake.controlUrl, VYN_TENDER_CARD: card ? JSON.stringify(PROBE_CARD) : "" };
    const handle = startProcess(process.execPath, [cli, "exec", path.join(here, probe)], { cwd: copy, env: probeEnv });
    let output = "";
    for (const stream of [handle.child.stdout, handle.child.stderr]) stream.on("data", bytes => { output += bytes; onLog(String(bytes)); });
    try { await waitProcess(handle, 240000, `medusa exec ${probe}`); } finally { await stopProcess(handle); }
    for (const line of output.split("\n")) {
      const match = /^PROBE (\S+) (.*)$/.exec(line);
      if (match) { facts.push({ name: match[1], value: JSON.parse(match[2]) }); console.log(line); }
    }
    return facts;
  } finally {
    await stopProcess(relics);
    await fs.rm(copy, { recursive: true, force: true });
  }
}
