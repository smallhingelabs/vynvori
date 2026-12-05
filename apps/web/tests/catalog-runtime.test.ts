import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { type ActivationRow, defaultFlagDeps, type FlagDeps } from "@vynvori/shared/flags";
import { flagRegistry } from "../../../packages/shared/src/flags/registry";
import { catalogGateOpen, invokeCatalogRoute } from "../src/server/catalog-runtime";

// M4 S5: the catalogue route opens only through the registry flag commerce.sandbox (ADR-0028; ADR-0030 D14 as amended).
// SYNTHETIC activation rows and a SYNTHETIC scoped registry stand in for founder decisions that do not exist.
const row: ActivationRow = { flag: "commerce.sandbox", brand: "vynvori", deployment: "preview", decision: "cmsg_SyntheticFounderDecision0000000000000000001", evidence: ["synthetic"], note: "synthetic" };
const withRow: FlagDeps = { ...defaultFlagDeps, activations: [row] };
/** A registry in which commerce.sandbox has a scope and no prerequisite: only for proving the wiring past the gate. */
const scoped: FlagDeps = {
  ...defaultFlagDeps,
  registry: { ...flagRegistry, "commerce.sandbox": { ...flagRegistry["commerce.sandbox"], brands: ["vynvori"], deployments: ["preview"], requires: { flags: [], config: [] } } },
  activations: [row],
};
const PREVIEW = { VERCEL: "1", VERCEL_ENV: "preview", BRAND: "vynvori" };
const request = () => new Request("http://localhost/api/v1/catalog/black-oversized-tee");
const code = async (response: Response) => ((await response.json()) as { error: { code: string } }).error.code;

test("commerce.sandbox is registered closed: no brand, no deployment, needs the identity canary", () => {
  const flag = flagRegistry["commerce.sandbox"];
  assert.deepEqual({ brands: flag.brands, deployments: flag.deployments, requires: flag.requires.flags, owner: flag.owner }, { brands: [], deployments: [], requires: ["identity.central_sso"], owner: "M4" });
  const activations = readFileSync(new URL("../../../packages/shared/src/flags/activations.ts", import.meta.url), "utf8");
  assert.doesNotMatch(activations, /commerce\.sandbox/, "no activation row exists");
});

test("the gate is closed by default, with a row but no approved scope, and always in production", () => {
  assert.equal(catalogGateOpen({}), false);
  assert.equal(catalogGateOpen(PREVIEW), false);
  assert.equal(catalogGateOpen(PREVIEW, withRow), false, "a row cannot open a flag whose scope is not approved");
  assert.equal(catalogGateOpen(PREVIEW, scoped), true, "synthetic scope plus row opens: the wiring is real");
  assert.equal(catalogGateOpen({ ...PREVIEW, VERCEL_ENV: "production" }, scoped), false);
  assert.equal(catalogGateOpen({ ...PREVIEW, FLAGS_KILL: "commerce.sandbox" }, scoped), false, "environment can close it");
  for (const opener of ["M4_COMMERCE_SANDBOX_ENABLED", "VYNVORI_COMMERCE_SANDBOX"]) assert.equal(catalogGateOpen({ ...PREVIEW, [opener]: "true" }), false, `${opener} opens nothing`);
});

test("the route answers 503 CATALOG_DISABLED while closed and never calls Medusa", async () => {
  let calls = 0;
  const fetcher = (async () => { calls += 1; return Response.json({ products: [] }); }) as unknown as typeof fetch;
  const response = await invokeCatalogRoute(request(), "black-oversized-tee", PREVIEW, { fetcher, storefrontId: "vynvori" });
  assert.equal(response.status, 503);
  assert.equal(await code(response), "CATALOG_DISABLED");
  assert.equal(calls, 0);
});

test("past the gate, the deploy has no price policy until S4, so the route answers 503 PRICE_POLICY_NOT_CONFIGURED", async () => {
  const env = { ...PREVIEW, M2_ENV: "local", M2_MEDUSA_ORIGIN: "http://127.0.0.1:19002/", M4_MEDUSA_PUBLISHABLE_KEY: "pk_SYNTHETIC0000000000000000000000" };
  assert.equal(await code(await invokeCatalogRoute(request(), "black-oversized-tee", env, { flags: scoped, storefrontId: "vynvori" })), "PRICE_POLICY_NOT_CONFIGURED");
  assert.equal(await code(await invokeCatalogRoute(request(), "black-oversized-tee", PREVIEW, { flags: scoped, storefrontId: "vynvori" })), "CATALOG_NOT_CONFIGURED");
});

test("the route file reads only the fixed handle and the runtime", () => {
  const route = readFileSync(new URL("../src/app/api/v1/catalog/black-oversized-tee/route.ts", import.meta.url), "utf8");
  assert.match(route, /invokeCatalogRoute\(request, "black-oversized-tee"\)/);
  assert.doesNotMatch(route, /export (async function|const) (POST|PUT|PATCH|DELETE)/);
});
