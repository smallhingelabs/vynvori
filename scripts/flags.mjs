// Flag command line (ADR-0028 D5). Run it through npm so the right loader flags are used:
//   npm run flags                                            status table from the committed snapshot
//   npm run flags -- explain <flag> --brand <id> --env <class>   each check, and the first one that fails
//   npm run flags -- check                                   activation rules, lifecycle and snapshot freshness (exit 1 on a violation)
//   npm run flags -- snapshot                                regenerate the snapshot (refused when CI=true)
// It reads source files and prints flag keys and reason codes only. It never prints an environment value, and it
// evaluates in an empty environment, the same assumption as the snapshot. It changes no flag.
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { validateActivations, validateFlagLifecycle } from "./security/audit-policy.mjs";
import { activations } from "../packages/shared/src/flags/activations.ts";
import { buildEffectiveSnapshot, defaultFlagDeps, isOpen } from "../packages/shared/src/flags/evaluate.ts";
import { FLAG_KEYS, flagRegistry } from "../packages/shared/src/flags/registry.ts";
import { DEPLOYMENT_CLASSES, STOREFRONT_IDS } from "../packages/shared/src/flags/types.ts";

const SNAPSHOT = fileURLToPath(new URL("../packages/shared/src/flags/effective.snapshot.json", import.meta.url));
const CELL = { open: "OPEN", out_of_scope: "scope", not_activated: "off", expired: "expired", prerequisite_missing: "prereq", killed: "killed", error: "error", unknown_flag: "unknown" };
const freshSnapshotText = () => `${JSON.stringify(buildEffectiveSnapshot(), null, 2)}\n`;
const pad = (text, width) => String(text).padEnd(width);

export function statusTable(snapshot, registry = flagRegistry) {
  const lines = [];
  const width = Math.max(...Object.keys(registry).map(key => key.length)) + 2;
  let open = 0;
  for (const [brand, byDeployment] of Object.entries(snapshot.brands)) {
    lines.push("", `brand: ${brand}`, `${pad("flag", width)}${DEPLOYMENT_CLASSES.map(name => pad(name, 12)).join("")}kind / risk / owner / reviewBy`);
    for (const key of Object.keys(registry)) {
      const cells = DEPLOYMENT_CLASSES.map(name => { const state = byDeployment[name]?.[key] ?? "unknown_flag"; if (state === "open") open += 1; return pad(CELL[state] ?? state, 12); });
      const meta = registry[key];
      lines.push(`${pad(key, width)}${cells.join("")}${meta.kind} / ${meta.risk} / ${meta.owner} / ${meta.reviewBy}`);
    }
  }
  lines.push("", `open entries: ${open}. Legend: OPEN, scope = not approved for this brand or deployment, off = no activation row, expired, prereq = prerequisite missing, killed, error.`, `Shown for an empty environment: ${snapshot.assumes}.`);
  return lines.join("\n");
}

/** One entry per check, in the order of ADR-0028 D3. `reason` is the closed reason the evaluator gives when that check fails first. */
export function explainChecks(flag, brand, deployment, now = new Date(), deps = defaultFlagDeps) {
  const context = Object.freeze({ brand, deployment, env: Object.freeze({}), now });
  const definition = Object.hasOwn(deps.registry, flag) ? deps.registry[flag] : undefined;
  const checks = [];
  checks.push({ name: "known", ok: Boolean(definition), reason: "unknown_flag", note: definition ? "in the registry" : "not in the registry" });
  if (definition) {
    const brandOk = definition.brands === "all" || definition.brands.includes(brand), deploymentOk = definition.deployments.includes(deployment);
    const describe = (list, name) => list === "all" ? `${name}: all` : list.length === 0 ? `${name}: none approved yet` : `${name}: ${list.join(", ")}`;
    checks.push({ name: "in scope", ok: brandOk && deploymentOk, reason: "out_of_scope", note: `${describe(definition.brands, "brands")}; ${describe(definition.deployments, "deployments")}` });
    const rows = deps.activations.filter(row => row.flag === flag && row.brand === brand && row.deployment === deployment);
    const opener = Object.hasOwn(deps.envOpeners, flag) ? deps.envOpeners[flag] : undefined;
    // Activation state comes from the evaluator itself, run with every other check satisfied, so it cannot drift.
    const activationOnly = isOpen(flag, context, { ...deps, registry: { [flag]: { ...definition, brands: "all", deployments: [...DEPLOYMENT_CLASSES], requires: { flags: [], config: [] } } }, predicates: {}, envOpeners: {} });
    checks.push({ name: "activated", ok: activationOnly.open, reason: activationOnly.open ? "not_activated" : activationOnly.reason,
      note: rows.length === 0 ? `no activation row for ${brand} on ${deployment}${opener ? `; legacy environment opener ${opener.key} is not evaluated in this view` : ""}` : activationOnly.open ? "an activation row is live" : "a row exists but has expired" });
    const missing = [];
    for (const required of definition.requires.flags) if (!isOpen(required, context, deps).open) missing.push(`flag ${required} is not open`);
    for (const key of definition.requires.config) missing.push(`configuration key ${key} is missing in this empty-environment view`);
    const predicate = Object.hasOwn(deps.predicates, flag) ? deps.predicates[flag] : undefined;
    if (predicate && !predicate(context)) missing.push("its extra prerequisite (for identity, the pinned staging canary) does not hold in this view");
    checks.push({ name: "prerequisites", ok: missing.length === 0, reason: "prerequisite_missing", note: missing.length === 0 ? "none declared, or all hold" : missing.join("; ") });
    checks.push({ name: "not killed", ok: true, reason: "killed", note: "FLAGS_KILL is not set in this view" });
  }
  return { context, checks };
}

function explain(args) {
  const positional = [], options = {};
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === "--brand" || args[index] === "--env") { options[args[index]] = args[index + 1]; index += 1; } else positional.push(args[index]);
  }
  if (positional.length !== 1 || !STOREFRONT_IDS.includes(options["--brand"]) || !DEPLOYMENT_CLASSES.includes(options["--env"])) {
    console.error(`usage: npm run flags -- explain <flag> --brand <${STOREFRONT_IDS.join("|")}> --env <${DEPLOYMENT_CLASSES.join("|")}>`);
    return 2;
  }
  const [flag] = positional, brand = options["--brand"], deployment = options["--env"];
  const { context, checks } = explainChecks(flag, brand, deployment);
  const definition = Object.hasOwn(flagRegistry, flag) ? flagRegistry[flag] : undefined;
  console.log(`${JSON.stringify(flag)} for brand ${brand} on ${deployment}${definition ? ` (${definition.kind}, risk ${definition.risk}, owner ${definition.owner}, review by ${definition.reviewBy})` : ""}`);
  let failed = null;
  const names = ["known", "in scope", "activated", "prerequisites", "not killed"];
  for (const name of names) {
    const check = checks.find(entry => entry.name === name);
    if (!check) { console.log(`  ${pad(name, 14)}not reached`); continue; }
    if (failed) { console.log(`  ${pad(name, 14)}not reached`); continue; }
    console.log(`  ${pad(name, 14)}${check.ok ? "ok    " : "FAIL  "}${check.note}`);
    if (!check.ok) failed = check;
  }
  const decision = isOpen(flag, context);
  console.log(decision.open ? "Result: OPEN" : `Result: closed (${decision.reason})`);
  if ((failed ? failed.reason : null) !== (decision.open ? null : decision.reason)) { console.error("internal mismatch between the explanation and the evaluator"); return 3; }
  return 0;
}

function check() {
  const now = new Date();
  const violations = [
    ...validateActivations({ rows: activations, registry: flagRegistry, storefronts: STOREFRONT_IDS, deployments: DEPLOYMENT_CLASSES, now }),
    ...validateFlagLifecycle({ registry: flagRegistry, now }),
  ];
  let snapshotCurrent = false;
  try { snapshotCurrent = readFileSync(SNAPSHOT, "utf8") === freshSnapshotText(); } catch { snapshotCurrent = false; }
  if (!snapshotCurrent) violations.push({ code: "SNAPSHOT_STALE", flag: null, detail: "run: npm run flags -- snapshot, then review the diff" });
  for (const violation of violations) console.error(`${violation.code}${violation.flag ? ` ${violation.flag}` : ""}${violation.detail ? `: ${violation.detail}` : ""}`);
  if (violations.length > 0) return 1;
  console.log(`flags ok: ${FLAG_KEYS.length} flags, ${activations.length} activation rows, snapshot current`);
  return 0;
}

function main(argv) {
  const [command = "status", ...rest] = argv;
  if (command === "status" && rest.length === 0) {
    const text = readFileSync(SNAPSHOT, "utf8");
    console.log(statusTable(JSON.parse(text)));
    if (text !== freshSnapshotText()) { console.error("WARNING: the committed snapshot is stale. Run: npm run flags -- check"); return 1; }
    return 0;
  }
  if (command === "explain") return explain(rest);
  if (command === "check" && rest.length === 0) return check();
  if (command === "snapshot" && rest.length === 0) {
    if (process.env.CI === "true") { console.error("snapshot is not regenerated when CI=true"); return 1; }
    writeFileSync(SNAPSHOT, freshSnapshotText());
    console.log("snapshot written");
    return 0;
  }
  console.error("usage: npm run flags [-- status | explain <flag> --brand <id> --env <class> | check | snapshot]");
  return 2;
}

// Compare real paths, so a symlinked checkout path cannot make the command do nothing and exit 0.
const invoked = process.argv[1] ? realpathSync(process.argv[1]) : null;
if (invoked && invoked === realpathSync(fileURLToPath(import.meta.url))) process.exitCode = main(process.argv.slice(2));
