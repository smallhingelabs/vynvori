import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { BRANDS } from "../../../apps/web/src/brands";
import { featureDefaults } from "../src/public";
import { FLAG_KEYS, flagRegistry, isFlagKey } from "../src/flags/registry";
import { DEPLOYMENT_CLASSES, FLAG_KINDS, FLAG_OWNERS, FLAG_RISKS, STOREFRONT_IDS } from "../src/flags/types";

// The exact JSON that featureDefaults produced on main before the registry existed (starting commit 9cb552d).
const ORIGINAL_FEATURE_DEFAULTS = '{"identity.central_sso":false,"commerce.checkout_live":false,"payments.live":false,"studio.ai_generation_paid":false,"studio.premium_final":false,"studio.advanced_model_selector":false,"studio.free_promo":false,"credits.purchasing":false,"exports.paid":false,"production.print_release":false,"gallery.publication":false,"assets.production_uploads":false,"shipping.australia_batch":false}';
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

// F4 folded three ad-hoc switches into the registry. They are appended, so the original 13 keys keep their exact text and order.
const FOLDED = ["studio.mock", "composition.enabled", "composition.uploads"];
// Flags added after F4, appended in this order (M4 S5: the sandbox commerce gate, ADR-0030 D14 as amended; Payments P0: the two closed ctokens flags, ADR-0029).
const APPENDED = ["commerce.sandbox", "payments.ctokens_live", "payments.ctokens_purchase", "support.routes", "production.customer_routes"];
test("featureDefaults keeps its original 13 entries byte for byte, then the folded switches and the appended flags; frozen, and all false", () => {
  const original = Object.fromEntries(Object.entries(featureDefaults).slice(0, 13));
  assert.equal(JSON.stringify(original), ORIGINAL_FEATURE_DEFAULTS);
  assert.deepEqual(Object.keys(featureDefaults).slice(13), [...FOLDED, ...APPENDED]);
  assert.ok(Object.isFrozen(featureDefaults));
  for (const [flag, value] of Object.entries(featureDefaults)) assert.equal(value, false, flag);
});

test("registry keys equal featureDefaults keys, in the same order, with no duplicates", () => {
  assert.deepEqual(Object.keys(flagRegistry), Object.keys(featureDefaults));
  assert.deepEqual([...FLAG_KEYS], Object.keys(featureDefaults));
  assert.equal(new Set(FLAG_KEYS).size, FLAG_KEYS.length);
  assert.equal(FLAG_KEYS.length, 13 + FOLDED.length + APPENDED.length);
});

test("every flag defines every field with a valid value", () => {
  for (const key of FLAG_KEYS) {
    const flag = flagRegistry[key];
    assert.deepEqual(Object.keys(flag).sort(), ["brands", "deployments", "description", "evidence", "kind", "owner", "requires", "reviewBy", "risk"], key);
    assert.ok(FLAG_KINDS.includes(flag.kind), `${key} kind`);
    assert.ok(FLAG_RISKS.includes(flag.risk), `${key} risk`);
    assert.ok(FLAG_OWNERS.includes(flag.owner), `${key} owner`);
    assert.ok(flag.description.trim().length > 0, `${key} description`);
    assert.ok(flag.brands === "all" || Array.isArray(flag.brands), `${key} brands`);
    if (flag.brands !== "all") for (const brand of flag.brands) assert.ok(STOREFRONT_IDS.includes(brand), `${key} brand ${brand}`);
    for (const deployment of flag.deployments) assert.ok(DEPLOYMENT_CLASSES.includes(deployment), `${key} deployment ${deployment}`);
    assert.deepEqual(Object.keys(flag.requires).sort(), ["config", "flags"], key);
    for (const required of flag.requires.flags) assert.ok(isFlagKey(required) && required !== key, `${key} requires ${required}`);
    for (const configKey of flag.requires.config) assert.match(configKey, /^[A-Z][A-Z0-9_]*$/, `${key} config key name`);
    assert.ok(ISO_DATE.test(flag.reviewBy) && !Number.isNaN(Date.parse(flag.reviewBy)), `${key} reviewBy`);
  }
});

// Scopes that already exist in code: the identity canary (preview on staging.vynvori.com), the composition API on that same
// canary, and the mock, which runs only off a hosted deploy. Every other flag has no approved scope yet.
const SCOPED_IN_CODE: Record<string, { brands: unknown; deployments: unknown }> = {
  "identity.central_sso": { brands: ["vynvori"], deployments: ["preview"] },
  "composition.enabled": { brands: ["vynvori"], deployments: ["preview"] },
  "composition.uploads": { brands: ["vynvori"], deployments: ["preview"] },
  "studio.mock": { brands: "all", deployments: ["local", "ci"] },
};
test("scope stays empty unless the scope already exists in code, and no flag may open in production", () => {
  for (const key of FLAG_KEYS) {
    const flag = flagRegistry[key];
    const expected = SCOPED_IN_CODE[key] ?? { brands: [], deployments: [] };
    assert.deepEqual({ brands: flag.brands, deployments: flag.deployments }, expected, key);
    assert.ok(!flag.deployments.includes("production"), `${key} is not scoped to production`);
  }
});

test("evidence lists only acceptance rows that exist in doc 20", () => {
  const matrix = readFileSync(new URL("../../../docs/technical/20-acceptance-matrix.md", import.meta.url), "utf8");
  const rows = new Set([...matrix.matchAll(/^\| (ACC-\d+) \|/gm)].map(match => match[1]));
  assert.ok(rows.size >= 27);
  for (const key of FLAG_KEYS) for (const row of flagRegistry[key].evidence) assert.ok(rows.has(row), `${key} cites ${row}`);
});

test("StorefrontId list equals the brand registry in apps/web", () => {
  assert.deepEqual([...STOREFRONT_IDS].sort(), Object.keys(BRANDS).sort());
});

test("the registry is deeply frozen and resolves only its own keys", () => {
  assert.ok(Object.isFrozen(flagRegistry));
  for (const key of FLAG_KEYS) {
    const flag = flagRegistry[key];
    assert.ok(Object.isFrozen(flag) && Object.isFrozen(flag.requires) && Object.isFrozen(flag.requires.flags) && Object.isFrozen(flag.evidence), key);
    assert.throws(() => { (flag as { kind: string }).kind = "dev"; }, TypeError);
    assert.equal(isFlagKey(key), true);
  }
  for (const unknown of ["", "constructor", "__proto__", "toString", "hasOwnProperty", "studio.mocks", "PAYMENTS.LIVE"]) assert.equal(isFlagKey(unknown), false, unknown);
});

test("the registry module reads no environment and imports only its types", () => {
  for (const file of ["registry.ts", "types.ts"]) {
    const source = readFileSync(new URL(`../src/flags/${file}`, import.meta.url), "utf8");
    assert.doesNotMatch(source, /process\.env|import\.meta\.env|\bfetch\(|node:/, file);
  }
  const registry = readFileSync(new URL("../src/flags/registry.ts", import.meta.url), "utf8");
  assert.deepEqual([...registry.matchAll(/^import .* from "(.+)";$/gm)].map(match => match[1]), ["./types"]);
});
