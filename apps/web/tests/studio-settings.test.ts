import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createElement, Fragment, isValidElement, type ReactNode } from "react";
import { type ActivationRow, defaultFlagDeps, type FlagDeps } from "@vynvori/shared/flags";
import { featureDefaults } from "@vynvori/shared/public";
import { BRANDS } from "../src/brands";
import { STUDIO_MOCK_FRAME } from "../src/lib/spec-copy";
import { SimulationFrame } from "../src/studio/frame";
import { GOLDEN_SCREENS, SCENARIOS } from "../src/studio/fixtures";
import { SCREEN_REGISTRY } from "../src/studio/screens/registry";
import { idempotencyScope, isStorefrontId, quoteIdBelongsToStorefront, quoteIdFor, recordKey, studioScope } from "../src/studio/scope";
import { STUDIO_MOCK_DEPLOYED_ENV_KEY, STUDIO_MOCK_ENV_KEY, studioMockSettings } from "../src/studio/settings";

// M6a SM0. The closure switch, the storefront scope, the simulation frame and the closed-by-default evidence. Pure and deterministic: no
// network, no database, no identity. Every value below is SYNTHETIC.
const repo = resolve(import.meta.dirname, "../../..");
const brand = BRANDS.vynvori!;
const OPEN_ENV = { M6A_STUDIO_MOCK: "true" } as const;

// react-dom/server refuses to load under the react-server condition these tests run with, so this walks the element tree instead. It
// expands function components, drops nothing, and serializes tags and string/number/boolean props, which is all a stub or the frame uses.
function renderToStaticMarkup(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(renderToStaticMarkup).join("");
  if (!isValidElement(node)) return "";
  const { type, props } = node as { type: unknown; props: Record<string, unknown> };
  if (type === Fragment) return renderToStaticMarkup(props.children as ReactNode);
  if (typeof type === "function") return renderToStaticMarkup((type as (p: unknown) => ReactNode)(props));
  const attrs = Object.entries(props).filter(([key, value]) => key !== "children" && value !== undefined && value !== null && typeof value !== "function" && typeof value !== "object")
    .map(([key, value]) => value === true ? ` ${key === "className" ? "class" : key}` : ` ${key === "className" ? "class" : key}="${String(value)}"`).join("");
  return `<${String(type)}${attrs}>${renderToStaticMarkup(props.children as ReactNode)}</${String(type)}>`;
}

test("closure switch: unset, empty and every value other than exactly \"true\" is closed", () => {
  for (const env of [{}, { M6A_STUDIO_MOCK: undefined }, { M6A_STUDIO_MOCK: "" }, { M6A_STUDIO_MOCK: "TRUE" }, { M6A_STUDIO_MOCK: "True" }, { M6A_STUDIO_MOCK: " true" },
    { M6A_STUDIO_MOCK: "true " }, { M6A_STUDIO_MOCK: "1" }, { M6A_STUDIO_MOCK: "yes" }, { M6A_STUDIO_MOCK: "false" }, { M6A_STUDIO_MOCK: "tru" }, { M6A_STUDIO_MOCK: "true\n" }]) {
    assert.deepEqual(studioMockSettings(env, brand), { open: false, reason: "switch_not_true" }, JSON.stringify(env));
  }
});

test("closure switch: opens only on exactly \"true\" off a hosted deploy for a brand that is not launch-approved", () => {
  for (const id of Object.keys(BRANDS)) assert.deepEqual(studioMockSettings(OPEN_ENV, BRANDS[id]!), { open: true, storefrontId: id }, id);
  assert.deepEqual(studioMockSettings({ ...OPEN_ENV, VERCEL_ENV: "development" }, brand), { open: true, storefrontId: "vynvori" }, "a local Vercel dev server is not a deployment");
});

test("closure switch: closed on production and on every other hosted environment, even with the switch true", () => {
  for (const hosting of ["production", "preview", "staging", "Production", "", "unknown"]) {
    assert.deepEqual(studioMockSettings({ ...OPEN_ENV, VERCEL_ENV: hosting }, brand), { open: false, reason: "hosted_deployment" }, JSON.stringify(hosting));
  }
});

test("closure switch: closed for a launch-approved brand and for an invalid brand id", () => {
  assert.deepEqual(studioMockSettings(OPEN_ENV, { id: "vynvori", seo: { launchApproved: true } }), { open: false, reason: "brand_launch_approved" });
  assert.deepEqual(studioMockSettings(OPEN_ENV, { id: "vynvori", seo: { launchApproved: "yes" as unknown as boolean } }), { open: false, reason: "brand_launch_approved" }, "anything but literal false closes");
  for (const id of ["", "A", "x", "1abc", "has space", "a:b", "a".repeat(40), "UPPER"]) assert.deepEqual(studioMockSettings(OPEN_ENV, { id, seo: { launchApproved: false } }), { open: false, reason: "invalid_brand" }, JSON.stringify(id));
});

test("closure switch: an unreadable environment or brand closes instead of throwing", () => {
  const hostile = new Proxy({}, { get() { throw new Error("denied"); } }) as Record<string, string | undefined>;
  assert.deepEqual(studioMockSettings(hostile, brand), { open: false, reason: "unreadable_environment" });
  assert.deepEqual(studioMockSettings(OPEN_ENV, undefined as never), { open: false, reason: "unreadable_environment" });
});

test("closure switch: the result is frozen, and the mock is a registry dev flag opened only by M6A_STUDIO_MOCK", () => {
  assert.ok(Object.isFrozen(studioMockSettings({}, brand)) && Object.isFrozen(studioMockSettings(OPEN_ENV, brand)));
  assert.equal(defaultFlagDeps.registry["studio.mock"]?.kind, "dev", "ADR-0028 F4 registered the mock as a dev flag");
  assert.equal(featureDefaults["studio.mock"], false, "closed in the public defaults");
  assert.equal(defaultFlagDeps.envOpeners["studio.mock"]?.key, "M6A_STUDIO_MOCK", "the only environment opener");
  for (const [feature, value] of Object.entries(featureDefaults)) assert.equal(value, false, `${feature} stays false`);
  // A VYNVORI_* spelling of the switch is not honoured.
  assert.equal(studioMockSettings({ VYNVORI_STUDIO_MOCK: "true", VYNVORI_M6A_STUDIO_MOCK: "true" }, brand).open, false);
});

test("closure switch: FLAGS_KILL closes the mock even with the switch true", () => {
  assert.deepEqual(studioMockSettings({ ...OPEN_ENV, FLAGS_KILL: "studio.mock" }, brand), { open: false, reason: "killed" });
  assert.deepEqual(studioMockSettings({ ...OPEN_ENV, FLAGS_KILL: " payments.live , studio.mock " }, brand), { open: false, reason: "killed" });
  assert.equal(studioMockSettings({ ...OPEN_ENV, FLAGS_KILL: "payments.live" }, brand).open, true, "killing another flag leaves the mock alone");
  assert.equal(studioMockSettings({ ...OPEN_ENV, FLAGS_KILL: "studio.mocks" }, brand).open, false, "an unknown kill key fails closed");
});

test("closure switch: an activation row alone opens the mock on local and ci, never on a hosted run, and the kill list still wins", () => {
  const rowFor = (deployment: "local" | "ci"): ActivationRow => ({ flag: "studio.mock", brand: "vynvori", deployment, decision: "cmsg_SyntheticFounderDecision0000000000000000001", evidence: ["synthetic"], expires: "2999-01-01", note: "synthetic" });
  const deps: FlagDeps = { ...defaultFlagDeps, activations: [rowFor("local"), rowFor("ci")] };
  assert.deepEqual(studioMockSettings({}, brand, deps), { open: true, storefrontId: "vynvori" });
  assert.deepEqual(studioMockSettings({ CI: "true" }, brand, deps), { open: true, storefrontId: "vynvori" });
  assert.equal(studioMockSettings({ VERCEL: "1", VERCEL_ENV: "preview" }, brand, deps).open, false);
  assert.equal(studioMockSettings({ VERCEL: "1", VERCEL_ENV: "production" }, brand, deps).open, false);
  assert.equal(studioMockSettings({ FLAGS_KILL: "studio.mock" }, brand, deps).open, false);
  assert.equal(studioMockSettings({}, { id: "vynvori", seo: { launchApproved: true } }, deps).open, false, "a launch-approved brand stays closed");
});

test("closure switch: VERCEL=1 without VERCEL_ENV closes the mock (an unknown host is not local)", () => {
  assert.equal(studioMockSettings({ ...OPEN_ENV, VERCEL: "1" }, brand).open, false);
});

// The second off-switch marker (ADR-0026, SM0 follow-up): for a host that is not Vercel. Presence closes, whatever the value.
test("second marker: any defined value closes the mock, the empty string, \"false\" and \"0\" included", () => {
  assert.equal(STUDIO_MOCK_DEPLOYED_ENV_KEY, "M6A_STUDIO_MOCK_DEPLOYED");
  assert.ok(!STUDIO_MOCK_DEPLOYED_ENV_KEY.startsWith("VYNVORI_"), "packages/shared rejects unknown VYNVORI_* keys");
  for (const value of ["", " ", "1", "0", "true", "false", "no", "TRUE", "deployed", "x".repeat(300)]) {
    assert.deepEqual(studioMockSettings({ ...OPEN_ENV, [STUDIO_MOCK_DEPLOYED_ENV_KEY]: value }, brand), { open: false, reason: "deploy_marker_set" }, JSON.stringify(value.slice(0, 12)));
  }
  assert.deepEqual(studioMockSettings({ ...OPEN_ENV, VERCEL_ENV: "development", [STUDIO_MOCK_DEPLOYED_ENV_KEY]: "1" }, brand), { open: false, reason: "deploy_marker_set" }, "a marker beats a local Vercel dev host");
});

test("second marker: absent or undefined leaves the switch as before, and it never opens anything by itself", () => {
  assert.deepEqual(studioMockSettings({ ...OPEN_ENV, [STUDIO_MOCK_DEPLOYED_ENV_KEY]: undefined }, brand), { open: true, storefrontId: "vynvori" });
  for (const env of [{ [STUDIO_MOCK_DEPLOYED_ENV_KEY]: "true" }, { [STUDIO_MOCK_DEPLOYED_ENV_KEY]: "" }, { [STUDIO_MOCK_DEPLOYED_ENV_KEY]: "false" }, { [STUDIO_MOCK_DEPLOYED_ENV_KEY]: undefined }]) {
    assert.deepEqual(studioMockSettings(env, brand), { open: false, reason: "switch_not_true" }, JSON.stringify(env));
  }
  assert.equal(studioMockSettings({ ...OPEN_ENV, M6A_STUDIO_MOCK_DEPLOY: "1", STUDIO_MOCK_DEPLOYED: "1", VYNVORI_M6A_STUDIO_MOCK_DEPLOYED: "1" }, brand).open, true, "only the exact key is read");
});

test("second marker: the reason follows the old order (switch, kill list, hosting, marker, brand)", () => {
  const marker = { [STUDIO_MOCK_DEPLOYED_ENV_KEY]: "1" };
  assert.deepEqual(studioMockSettings({ ...marker }, brand), { open: false, reason: "switch_not_true" });
  assert.deepEqual(studioMockSettings({ ...OPEN_ENV, ...marker, FLAGS_KILL: "studio.mock" }, brand), { open: false, reason: "killed" });
  assert.deepEqual(studioMockSettings({ ...OPEN_ENV, ...marker, VERCEL_ENV: "production" }, brand), { open: false, reason: "hosted_deployment" });
  assert.deepEqual(studioMockSettings({ ...OPEN_ENV, ...marker }, { id: "vynvori", seo: { launchApproved: true } }), { open: false, reason: "deploy_marker_set" });
  assert.deepEqual(studioMockSettings({ ...OPEN_ENV, ...marker }, { id: "Not A Brand", seo: { launchApproved: false } }), { open: false, reason: "deploy_marker_set" });
  assert.ok(Object.isFrozen(studioMockSettings({ ...OPEN_ENV, ...marker }, brand)));
});

test("second marker: a live activation row cannot open the mock past the marker", () => {
  const rowFor = (deployment: "local" | "ci"): ActivationRow => ({ flag: "studio.mock", brand: "vynvori", deployment, decision: "cmsg_SyntheticFounderDecision0000000000000000001", evidence: ["synthetic"], expires: "2999-01-01", note: "synthetic" });
  const deps: FlagDeps = { ...defaultFlagDeps, activations: [rowFor("local"), rowFor("ci")] };
  assert.equal(studioMockSettings({}, brand, deps).open, true, "the row alone opens a plain local run");
  for (const env of [{ [STUDIO_MOCK_DEPLOYED_ENV_KEY]: "1" }, { CI: "true", [STUDIO_MOCK_DEPLOYED_ENV_KEY]: "" }]) {
    assert.equal(studioMockSettings(env, brand, deps).open, false, JSON.stringify(env));
  }
});

test("second marker: the source reads the marker and the switch from the environment and from no other place", () => {
  const source = readFileSync(resolve(repo, "apps/web/src/studio/settings.ts"), "utf8");
  assert.deepEqual([...new Set([...source.matchAll(/\bprocess\.env\b/g)].map(match => match[0]))], [], "the environment is passed in, never read globally");
  assert.equal(STUDIO_MOCK_ENV_KEY, "M6A_STUDIO_MOCK");
});

test(".env.example holds one commented key name for the switch and no value", () => {
  const lines = readFileSync(resolve(repo, ".env.example"), "utf8").split("\n");
  const mentions = lines.filter(line => line.includes("M6A_STUDIO_MOCK"));
  assert.ok(mentions.some(line => line === "# M6A_STUDIO_MOCK="), "the key name is present, commented, with no value");
  for (const line of mentions) assert.ok(line.trim().startsWith("#"), `commented: ${line}`);
  assert.equal(lines.some(line => /^\s*M6A_STUDIO_MOCK\s*=/.test(line)), false, "never an active assignment");
  assert.equal(lines.some(line => /VYNVORI_\w*(STUDIO_MOCK|M6A)/.test(line)), false, "never a VYNVORI_ key");
});

test("scope: a storefront id and an owner key are strict, separator-free and brand-keyed", () => {
  assert.ok(isStorefrontId("vynvori") && isStorefrontId("memeskins") && !isStorefrontId("Vynvori") && !isStorefrontId("v") && !isStorefrontId(7));
  const scope = studioScope("vynvori", "owner_key_0001");
  assert.deepEqual(scope, { storefrontId: "vynvori", ownerKey: "owner_key_0001" });
  assert.ok(Object.isFrozen(scope));
  for (const bad of ["", "short", "has:colon_000", "has space 0001", "x".repeat(65)]) assert.throws(() => studioScope("vynvori", bad), /Invalid owner key/, bad);
  assert.throws(() => studioScope("Not A Brand", "owner_key_0001"), /Invalid storefront id/);
  assert.equal(recordKey(scope, "project", "mock-project-1"), "vynvori:owner_key_0001:project:mock-project-1");
  assert.equal(idempotencyScope(scope, "authorize_bundle"), "vynvori:owner_key_0001:authorize_bundle");
  for (const kind of ["", "has:colon", "UPPER", "a b"]) assert.throws(() => idempotencyScope(scope, kind), /Invalid command kind/, kind);
  assert.throws(() => recordKey(scope, "project", "id:with:colons"), /Invalid record id/);
});

test("scope: the same owner under another brand gets a different record key, idempotency scope and quote id", () => {
  const a = studioScope("vynvori", "owner_key_0001"), b = studioScope("memeskins", "owner_key_0001");
  assert.notEqual(recordKey(a, "project", "p1"), recordKey(b, "project", "p1"));
  assert.notEqual(idempotencyScope(a, "authorize_bundle"), idempotencyScope(b, "authorize_bundle"));
  const input = { projectId: "mock-project-1", planHash: "a".repeat(64), pricePolicyVersion: "mock-price-policy-0" };
  const qa = quoteIdFor({ storefrontId: "vynvori", ...input }), qb = quoteIdFor({ storefrontId: "memeskins", ...input });
  assert.notEqual(qa, qb);
  assert.equal(quoteIdFor({ storefrontId: "vynvori", ...input }), qa, "deterministic");
  assert.ok(quoteIdBelongsToStorefront(qa, "vynvori") && !quoteIdBelongsToStorefront(qa, "memeskins") && !quoteIdBelongsToStorefront(qb, "vynvori"));
  assert.notEqual(quoteIdFor({ storefrontId: "vynvori", ...input, planHash: "b".repeat(64) }), qa, "a changed plan changes the quote id");
  assert.notEqual(quoteIdFor({ storefrontId: "vynvori", ...input, pricePolicyVersion: "mock-price-policy-1" }), qa, "a changed price version changes the quote id");
  // Fields are encoded so no separator can blur two fields together.
  assert.notEqual(quoteIdFor({ storefrontId: "vynvori", projectId: "ab", planHash: "c", pricePolicyVersion: "d" }), quoteIdFor({ storefrontId: "vynvori", projectId: "a", planHash: "bc", pricePolicyVersion: "d" }));
  assert.equal(quoteIdBelongsToStorefront("mq-vynvori-x-" + "0".repeat(32), "vynvori"), false, "a longer brand id cannot pass for a shorter one");
  assert.equal(quoteIdBelongsToStorefront(qa, "bad brand!"), false);
});

test("frame: every golden screen and scenario variant renders inside the simulation frame, before its first heading, with no way to dismiss it", () => {
  const screens = [...Object.values(GOLDEN_SCREENS), ...SCENARIOS.flatMap(scenario => scenario.variants.map(variant => variant.screen))];
  assert.ok(screens.length >= 18 + 30);
  for (const screen of screens) {
    const entry = SCREEN_REGISTRY[screen.screenId]!, { Component } = entry;
    const html = renderToStaticMarkup(createElement(SimulationFrame, null, createElement(Component, { screen })));
    const frame = html.indexOf('data-studio-simulation="true"'), heading = html.search(/<h[1-6][\s>]/);
    assert.ok(frame >= 0, `${screen.screenId} has the frame`);
    assert.ok(heading < 0 || frame < heading, `${screen.screenId}: the frame comes before the first heading`);
    assert.ok(html.includes(STUDIO_MOCK_FRAME.statement), "the fixed statement is shown");
    assert.ok(!/<button|<a\s|role="dialog"|aria-hidden|hidden|onclick|aria-expanded/i.test(html.slice(frame, frame + 600)), "no close or hide control in the frame");
    // SM0 to SM4-7 transition: each UI step replaces one group stub with its built screen, whose group root carries data-st-screen="ST-NN". A screen must
    // still render exactly one of the two for ITS OWN id, so a screen that renders nothing, or another screen's markup, fails.
    assert.ok(/data-st-stub="(entry|planning|concepts|finish)"/.test(html) || html.includes(`data-st-screen="${screen.screenId}"`), `${screen.screenId} renders its group stub or its built screen`);
  }
});

test("frame: the wording is fixed in code, names the four things nothing happens, and carries the controls slot", () => {
  assert.match(STUDIO_MOCK_FRAME.statement, /simulation/i);
  for (const word of ["generated", "charged", "saved to an account", "sent to a provider"]) assert.ok(STUDIO_MOCK_FRAME.statement.includes(word), word);
  assert.match(STUDIO_MOCK_FRAME.amount, /Sample amount/);
  const html = renderToStaticMarkup(createElement(SimulationFrame, { controls: createElement("span", { "data-slot": "advance" }, "Advance simulation") }));
  assert.ok(html.includes('data-slot="advance"') && html.includes("st-sim-controls"));
  assert.ok(!renderToStaticMarkup(createElement(SimulationFrame)).includes("st-sim-controls"), "no empty slot is rendered");
});
