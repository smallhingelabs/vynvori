import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// F3 (ADR-0028): the flags command line, run the way `npm run flags` runs it, against the real registry and activation file.
const root = fileURLToPath(new URL("../..", import.meta.url));
const SNAPSHOT = new URL("../../packages/shared/src/flags/effective.snapshot.json", import.meta.url);
const LOADER = ["--conditions=react-server", "--import", "tsx"];
const run = (args, env = {}) => spawnSync(process.execPath, [...LOADER, "scripts/flags.mjs", ...args], { cwd: root, encoding: "utf8", env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ...env } });

test("status prints the table from the snapshot, with no open entry", () => {
  const result = run([]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /brand: vynvori/);
  assert.match(result.stdout, /brand: memeskins/);
  const snapshot = JSON.parse(readFileSync(SNAPSHOT, "utf8"));
  const open = Object.values(snapshot.brands).flatMap(byDeployment => Object.values(byDeployment).flatMap(flags => Object.values(flags))).filter(state => state === "open").length;
  assert.match(result.stdout, new RegExp(`open entries: ${open}\\.`));
  assert.equal([...result.stdout.split("\nopen entries")[0].matchAll(/\bOPEN\b/g)].length, open);
  for (const flag of ["identity.central_sso", "payments.live", "shipping.australia_batch"]) assert.ok(result.stdout.includes(flag), flag);
  assert.equal(result.stdout, run(["status"]).stdout);
});

test("explain names the first failing check and its reason code", () => {
  const identity = run(["explain", "identity.central_sso", "--brand", "vynvori", "--env", "preview"]);
  assert.equal(identity.status, 0, identity.stderr);
  assert.match(identity.stdout, /known\s+ok/);
  assert.match(identity.stdout, /in scope\s+ok/);
  assert.match(identity.stdout, /activated\s+FAIL/);
  assert.match(identity.stdout, /prerequisites\s+not reached/);
  assert.match(identity.stdout, /Result: closed \(not_activated\)/);
  const payments = run(["explain", "payments.live", "--brand", "vynvori", "--env", "production"]);
  assert.match(payments.stdout, /in scope\s+FAIL\s+brands: none approved yet/);
  assert.match(payments.stdout, /Result: closed \(out_of_scope\)/);
  const unknown = run(["explain", "payments.liv", "--brand", "vynvori", "--env", "preview"]);
  assert.equal(unknown.status, 0, unknown.stderr);
  assert.match(unknown.stdout, /Result: closed \(unknown_flag\)/);
  const inherited = run(["explain", "constructor", "--brand", "vynvori", "--env", "preview"]);
  assert.match(inherited.stdout, /Result: closed \(unknown_flag\)/);
});

test("explain rejects missing or unknown options with usage and a nonzero status", () => {
  for (const args of [["explain"], ["explain", "payments.live"], ["explain", "payments.live", "--brand", "vynvori"], ["explain", "payments.live", "--brand", "nope", "--env", "preview"],
    ["explain", "payments.live", "--brand", "vynvori", "--env", "staging"], ["explain", "a", "b", "--brand", "vynvori", "--env", "preview"], ["unknown-command"], ["check", "extra"]]) {
    const result = run(args);
    assert.equal(result.status, 2, JSON.stringify(args));
    assert.match(result.stderr, /usage:/);
  }
});

test("check passes on the real registry, empty activation file and current snapshot", () => {
  const result = run(["check"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /flags ok: \d+ flags, \d+ activation rows, snapshot current/);
});

test("snapshot regeneration is refused on CI and leaves the file untouched", () => {
  const before = readFileSync(SNAPSHOT);
  const result = run(["snapshot"], { CI: "true" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /CI=true/);
  assert.deepEqual(readFileSync(SNAPSHOT), before);
  const written = run(["snapshot"]);
  assert.equal(written.status, 0, written.stderr);
  assert.deepEqual(readFileSync(SNAPSHOT), before, "regenerating on a clean tree changes nothing");
});

test("the explanation always agrees with the evaluator, for every flag, brand and deployment, and with synthetic activations", () => {
  const flagCount = Object.keys(JSON.parse(readFileSync(SNAPSHOT, "utf8")).brands.vynvori.local).length;
  const script = `
    import { explainChecks } from "./scripts/flags.mjs";
    import { defaultFlagDeps, isOpen } from "./packages/shared/src/flags/evaluate.ts";
    import { FLAG_KEYS, flagRegistry } from "./packages/shared/src/flags/registry.ts";
    import { DEPLOYMENT_CLASSES, STOREFRONT_IDS } from "./packages/shared/src/flags/types.ts";
    const now = new Date("2026-12-04T12:00:00Z");
    const widened = Object.fromEntries(FLAG_KEYS.map((key, index) => [key, { ...flagRegistry[key], brands: "all", deployments: [...DEPLOYMENT_CLASSES], requires: { flags: index % 3 === 0 && index > 0 ? [FLAG_KEYS[0]] : [], config: index % 2 ? ["SYNTHETIC_KEY"] : [] } }]));
    const row = (flag, brand, deployment, extra = {}) => ({ flag, brand, deployment, decision: "cmsg_synthetic0000001", evidence: ["x"], note: "x", ...extra });
    const variants = [
      defaultFlagDeps,
      { ...defaultFlagDeps, registry: widened, activations: [], predicates: {}, envOpeners: {} },
      { ...defaultFlagDeps, registry: widened, predicates: {}, envOpeners: {}, activations: FLAG_KEYS.flatMap(key => STOREFRONT_IDS.flatMap(brand => DEPLOYMENT_CLASSES.map(deployment => row(key, brand, deployment, key.length % 2 ? { expires: "2020-01-01" } : {})))) },
      { ...defaultFlagDeps, activations: [row("identity.central_sso", "vynvori", "preview")] },
    ];
    let compared = 0, mismatches = [];
    for (const deps of variants) for (const key of [...Object.keys(deps.registry), "unknown.flag", "constructor"]) for (const brand of STOREFRONT_IDS) for (const deployment of DEPLOYMENT_CLASSES) {
      const { context, checks } = explainChecks(key, brand, deployment, now, deps);
      const failed = checks.find(check => !check.ok);
      const decision = isOpen(key, context, deps);
      const expected = decision.open ? null : decision.reason;
      if ((failed ? failed.reason : null) !== expected) mismatches.push([key, brand, deployment, failed?.reason ?? null, expected]);
      compared += 1;
    }
    console.log(JSON.stringify({ compared, mismatches }));`;
  const result = spawnSync(process.execPath, [...LOADER, "--input-type=module", "-e", script], { cwd: root, encoding: "utf8", env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot } });
  assert.equal(result.status, 0, result.stderr);
  const { compared, mismatches } = JSON.parse(result.stdout.trim().split("\n").pop());
  assert.equal(compared, 4 * (flagCount + 2) * 2 * 4);
  assert.deepEqual(mismatches, []);
});

test("the command line never prints an environment value", () => {
  const secret = "synthetic-secret-value-123456";
  for (const args of [[], ["explain", "identity.central_sso", "--brand", "vynvori", "--env", "preview"], ["check"]]) {
    const result = run(args, { SYNTHETIC_API_TOKEN: secret, FLAGS_KILL: secret, VYNVORI_PAYMENTS_LIVE: "true", BRAND: secret });
    assert.ok(!result.stdout.includes(secret) && !result.stderr.includes(secret), JSON.stringify(args));
  }
});

test("the command works when invoked through a symlinked path", async () => {
  const { mkdtempSync, symlinkSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const folder = mkdtempSync(join(tmpdir(), "flags-link-"));
  try {
    symlinkSync(join(root, "scripts"), join(folder, "scripts"));
    const result = spawnSync(process.execPath, [...LOADER, join(folder, "scripts/flags.mjs"), "check"], { cwd: root, encoding: "utf8", env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot } });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /flags ok:/, "the check ran and said so");
  } finally { rmSync(folder, { recursive: true, force: true }); }
});
