import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";
import { type ActivationRow, activations } from "../src/flags/activations";
import { assertNoRetiredOpeners, buildEffectiveSnapshot, contextFromEnv, defaultFlagDeps, evaluateAll, type FlagContext, type FlagDeps, isOpen, parseKillList, pinnedIdentityCanary } from "../src/flags/evaluate";
import { FLAG_KEYS, type FlagKey, flagRegistry } from "../src/flags/registry";
import { DEPLOYMENT_CLASSES, type DeploymentClass, type FlagDefinition, STOREFRONT_IDS, type StorefrontId } from "../src/flags/types";
import { parseServerConfig } from "../src/server";

const NOW = new Date("2026-12-04T12:00:00Z");
const CANARY = { M1B_DEPLOYMENT: "staging", VERCEL: "1", VERCEL_ENV: "preview", M1B_APP_ORIGIN: "https://staging.vynvori.com", M1B_ISOLATED_STAGING_PROJECT_ID: "prj_synthetic_private", VERCEL_PROJECT_ID: "prj_synthetic_private" };
const ctx = (brand: StorefrontId | null, deployment: DeploymentClass | null, env: Record<string, string | undefined> = {}, now = NOW): FlagContext => Object.freeze({ brand, deployment, env, now });
const row = (flag: FlagKey, brand: StorefrontId, deployment: DeploymentClass, extra: Partial<ActivationRow> = {}): ActivationRow =>
  ({ flag, brand, deployment, decision: "synthetic-decision", evidence: ["ACC-00"], note: "synthetic", ...extra });
const withFlag = (patch: Partial<FlagDefinition>): FlagDefinition =>
  ({ kind: "launch-gate", risk: "ux", owner: "M9", description: "synthetic", brands: "all", deployments: [...DEPLOYMENT_CLASSES], requires: { flags: [], config: [] }, evidence: [], reviewBy: "2027-06-30", ...patch });
const deps = (registry: Record<string, FlagDefinition>, rows: readonly ActivationRow[] = [], extra: Partial<FlagDeps> = {}): FlagDeps =>
  ({ registry, activations: rows, predicates: {}, envOpeners: {}, ...extra });

// A copy of the real registry with every flag opened to every brand and deployment and one required config key each,
// so the combination tests exercise the rules on all 13 real flag keys.
const widened: Record<string, FlagDefinition> = Object.fromEntries(FLAG_KEYS.map((key, index) => [key, { ...flagRegistry[key], brands: "all", deployments: [...DEPLOYMENT_CLASSES], requires: { flags: [], config: [`SYNTHETIC_CONFIG_${index}`] } } as FlagDefinition]));
const configEnv = Object.fromEntries(FLAG_KEYS.map((_, index) => [`SYNTHETIC_CONFIG_${index}`, "synthetic-present"]));

test("the real activation file is empty, so every flag is closed for every brand and deployment", () => {
  assert.deepEqual([...activations], []);
  assert.ok(Object.isFrozen(activations));
  const snapshot = buildEffectiveSnapshot(defaultFlagDeps, NOW);
  for (const [brand, byDeployment] of Object.entries(snapshot.brands)) for (const [deployment, flags] of Object.entries(byDeployment)) for (const [flag, state] of Object.entries(flags)) assert.notEqual(state, "open", `${flag} ${brand} ${deployment}`);
});

test("combinations: every flag x brand x deployment x {no row, expired row, killed, missing prerequisite, prerequisite present}", () => {
  let checked = 0;
  for (const key of FLAG_KEYS) for (const brand of STOREFRONT_IDS) for (const deployment of DEPLOYMENT_CLASSES) {
    const other = STOREFRONT_IDS.find(candidate => candidate !== brand) as StorefrontId;
    const dated = flagRegistry[key].kind === "dev" || flagRegistry[key].kind === "release" ? { expires: "2099-12-31" } : {};
    const valid = row(key, brand, deployment, dated);
    const index = FLAG_KEYS.indexOf(key);
    const env = { [`SYNTHETIC_CONFIG_${index}`]: "synthetic-present" };
    const decide = (rows: readonly ActivationRow[], environment: Record<string, string | undefined>) => isOpen(key, ctx(brand, deployment, environment), deps(widened, rows));
    assert.deepEqual(decide([], env), { open: false, reason: "not_activated" }, `${key} no row`);
    assert.deepEqual(decide([row(key, other, deployment)], env), { open: false, reason: "not_activated" }, `${key} other brand`);
    assert.deepEqual(decide([row(key, brand, DEPLOYMENT_CLASSES.find(candidate => candidate !== deployment) as DeploymentClass)], env), { open: false, reason: "not_activated" }, `${key} other deployment`);
    assert.deepEqual(decide([row(key, brand, deployment, { expires: "2026-12-03" })], env), { open: false, reason: "expired" }, `${key} expired`);
    assert.deepEqual(decide([valid], { ...env, FLAGS_KILL: ` ${key} ` }), { open: false, reason: "killed" }, `${key} killed`);
    assert.deepEqual(decide([valid], {}), { open: false, reason: "prerequisite_missing" }, `${key} missing config`);
    assert.deepEqual(decide([valid], { [`SYNTHETIC_CONFIG_${index}`]: "  " }), { open: false, reason: "prerequisite_missing" }, `${key} blank config`);
    assert.deepEqual(decide([valid], env), { open: true }, `${key} open`);
    checked += 1;
  }
  assert.equal(checked, FLAG_KEYS.length * STOREFRONT_IDS.length * DEPLOYMENT_CLASSES.length);
  // Opening one flag opens no other.
  const all = evaluateAll(ctx("vynvori", "preview", configEnv), deps(widened, [row("payments.live", "vynvori", "preview")]));
  assert.deepEqual(Object.entries(all).filter(([, open]) => open).map(([key]) => key), ["payments.live"]);
  assert.ok(Object.isFrozen(all));
});

test("scope: the registry decides where a flag may open, even with a matching row", () => {
  const scoped = { gate: withFlag({ brands: ["vynvori"], deployments: ["preview"] }), empty: withFlag({ brands: [], deployments: [] }), noBrand: withFlag({ brands: [] }), noDeployment: withFlag({ deployments: [] }) };
  const rows = [row("gate" as FlagKey, "vynvori", "preview"), row("gate" as FlagKey, "memeskins", "preview"), row("gate" as FlagKey, "vynvori", "production"), row("empty" as FlagKey, "vynvori", "preview"), row("noBrand" as FlagKey, "vynvori", "preview"), row("noDeployment" as FlagKey, "vynvori", "preview")];
  const d = deps(scoped, rows);
  assert.deepEqual(isOpen("gate", ctx("vynvori", "preview"), d), { open: true });
  assert.deepEqual(isOpen("gate", ctx("memeskins", "preview"), d), { open: false, reason: "out_of_scope" });
  assert.deepEqual(isOpen("gate", ctx("vynvori", "production"), d), { open: false, reason: "out_of_scope" });
  for (const flag of ["empty", "noBrand", "noDeployment"]) assert.deepEqual(isOpen(flag, ctx("vynvori", "preview"), d), { open: false, reason: "out_of_scope" }, flag);
  // An unknown brand or deployment is closed, never defaulted.
  assert.deepEqual(isOpen("gate", ctx(null, "preview"), d), { open: false, reason: "out_of_scope" });
  assert.deepEqual(isOpen("gate", ctx("vynvori", null), d), { open: false, reason: "out_of_scope" });
});

test("expiry: a row is valid through the end of its UTC day; release and dev kinds require one; a malformed date is expired", () => {
  const registry = { gate: withFlag({}), rel: withFlag({ kind: "release" }), dev: withFlag({ kind: "dev" }) };
  const at = (iso: string) => ctx("vynvori", "preview", {}, new Date(iso));
  const dated = (flag: string, expires?: string) => deps(registry, [row(flag as FlagKey, "vynvori", "preview", expires === undefined ? {} : { expires })]);
  assert.deepEqual(isOpen("gate", at("2026-12-04T23:59:59.999Z"), dated("gate", "2026-12-04")), { open: true });
  assert.deepEqual(isOpen("gate", at("2026-12-05T00:00:00Z"), dated("gate", "2026-12-04")), { open: false, reason: "expired" });
  assert.deepEqual(isOpen("gate", at("2026-12-04T00:00:00Z"), dated("gate")), { open: true }, "launch gates may omit expires");
  for (const flag of ["rel", "dev"]) assert.deepEqual(isOpen(flag, at("2026-12-04T00:00:00Z"), dated(flag)), { open: false, reason: "expired" }, `${flag} needs expires`);
  assert.deepEqual(isOpen("rel", at("2026-12-04T00:00:00Z"), dated("rel", "2026-12-31")), { open: true });
  for (const bad of ["tomorrow", "2026-13-45", "2026-12-04T00:00:00Z", "", "12/04/2026", "2026-02-30", "2026-04-31", "2026-12-00", "2027-02-29"]) assert.deepEqual(isOpen("gate", at("2026-12-04T00:00:00Z"), dated("gate", bad)), { open: false, reason: "expired" }, JSON.stringify(bad));
  // An invalid clock never keeps an expiring row alive.
  assert.deepEqual(isOpen("gate", at("not a date"), dated("gate", "2026-12-31")), { open: false, reason: "expired" });
  assert.deepEqual(isOpen("gate", ctx("vynvori", "preview", {}, new Date(Number.NaN)), dated("gate", "2020-01-01")), { open: false, reason: "expired" });
  assert.deepEqual(isOpen("gate", at("2028-02-29T12:00:00Z"), dated("gate", "2028-02-29")), { open: true }, "a real leap day is valid");
  // A live row still opens when an older row for the same flag has expired.
  const two = deps(registry, [row("gate" as FlagKey, "vynvori", "preview", { expires: "2020-01-01" }), row("gate" as FlagKey, "vynvori", "preview")]);
  assert.deepEqual(isOpen("gate", at("2026-12-04T00:00:00Z"), two), { open: true });
});

test("prerequisites: required flags must be open for the same brand and deployment; cycles never open", () => {
  const registry = {
    base: withFlag({}),
    child: withFlag({ requires: { flags: ["base"], config: [] } }),
    loopA: withFlag({ requires: { flags: ["loopB"], config: [] } }),
    loopB: withFlag({ requires: { flags: ["loopA"], config: [] } }),
    self: withFlag({ requires: { flags: ["self"], config: [] } }),
    ghost: withFlag({ requires: { flags: ["missing"], config: [] } }),
  };
  const key = (flag: string) => flag as FlagKey;
  const onlyChild = deps(registry, [row(key("child"), "vynvori", "preview")]);
  assert.deepEqual(isOpen("child", ctx("vynvori", "preview"), onlyChild), { open: false, reason: "prerequisite_missing" });
  const both = deps(registry, [row(key("child"), "vynvori", "preview"), row(key("base"), "vynvori", "preview")]);
  assert.deepEqual(isOpen("child", ctx("vynvori", "preview"), both), { open: true });
  assert.deepEqual(isOpen("child", ctx("vynvori", "preview", { FLAGS_KILL: "base" }), both), { open: false, reason: "prerequisite_missing" }, "killing the prerequisite closes the child");
  assert.deepEqual(isOpen("child", ctx("memeskins", "preview"), deps(registry, [row(key("child"), "memeskins", "preview"), row(key("base"), "vynvori", "preview")])), { open: false, reason: "prerequisite_missing" });
  for (const flag of ["loopA", "loopB", "self", "ghost"]) {
    const everything = deps(registry, ["loopA", "loopB", "self", "ghost"].map(name => row(key(name), "vynvori", "preview")));
    assert.equal(isOpen(flag, ctx("vynvori", "preview"), everything).open, false, flag);
  }
});

test("unknown flags and inherited property names are closed with unknown_flag", () => {
  for (const flag of ["", "unknown.flag", "constructor", "__proto__", "toString", "hasOwnProperty", "PAYMENTS.LIVE", "payments.live "]) assert.deepEqual(isOpen(flag, ctx("vynvori", "preview")), { open: false, reason: "unknown_flag" }, JSON.stringify(flag));
  assert.deepEqual(isOpen("payments.live", ctx("vynvori", "preview"), deps({}, [])), { open: false, reason: "unknown_flag" });
});

test("a thrown error inside any check closes the flag with reason error and leaks nothing", () => {
  const secret = "synthetic-secret-value";
  const registry = { gate: withFlag({ requires: { flags: [], config: ["SYNTHETIC_CONFIG"] } }) };
  const rows = [row("gate" as FlagKey, "vynvori", "preview")];
  const boom = deps(registry, rows, { predicates: { gate: () => { throw new Error(secret); } } });
  const decision = isOpen("gate", ctx("vynvori", "preview", { SYNTHETIC_CONFIG: "present" }), boom);
  assert.deepEqual(decision, { open: false, reason: "error" });
  assert.ok(!JSON.stringify(decision).includes(secret));
  const hostile = new Proxy({}, { get() { throw new Error(secret); } }) as Record<string, string | undefined>;
  assert.deepEqual(isOpen("gate", ctx("vynvori", "preview", hostile), deps(registry, rows)), { open: false, reason: "error" });
  assert.deepEqual(isOpen("gate", ctx("vynvori", "preview", { SYNTHETIC_CONFIG: "present", FLAGS_KILL: "not-a-flag" }), deps(registry, rows)), { open: false, reason: "error" });
  const brokenRows = deps(registry, [null as unknown as ActivationRow]);
  assert.deepEqual(isOpen("gate", ctx("vynvori", "preview"), brokenRows), { open: false, reason: "error" });
  assert.ok(Object.isFrozen(decision));
});

test("an environment opener works only where its predicate allows it, and only for the flag that has one", () => {
  const openers = { gate: { key: "SYNTHETIC_OPENER", allowed: (c: FlagContext) => c.env.SYNTHETIC_ALLOW === "yes" } };
  const registry = { gate: withFlag({}), other: withFlag({}) };
  const d = deps(registry, [], { envOpeners: openers });
  assert.deepEqual(isOpen("gate", ctx("vynvori", "preview", { SYNTHETIC_OPENER: "true", SYNTHETIC_ALLOW: "yes" }), d), { open: true });
  for (const env of [{ SYNTHETIC_OPENER: "true" }, { SYNTHETIC_OPENER: "TRUE", SYNTHETIC_ALLOW: "yes" }, { SYNTHETIC_OPENER: "1", SYNTHETIC_ALLOW: "yes" }, { SYNTHETIC_ALLOW: "yes" }]) assert.deepEqual(isOpen("gate", ctx("vynvori", "preview", env), d), { open: false, reason: "not_activated" }, JSON.stringify(env));
  assert.deepEqual(isOpen("other", ctx("vynvori", "preview", { SYNTHETIC_OPENER: "true", SYNTHETIC_ALLOW: "yes" }), d), { open: false, reason: "not_activated" });
  assert.deepEqual(isOpen("gate", ctx("vynvori", "preview", { SYNTHETIC_OPENER: "true", SYNTHETIC_ALLOW: "yes", FLAGS_KILL: "gate" }), d), { open: false, reason: "killed" });
});

test("identity.central_sso: the pinned canary is its prerequisite and its only environment opener, with the old behaviour", () => {
  const preview = (env: Record<string, string | undefined>) => ctx("vynvori", "preview", env);
  // Environment opener, as before ADR-0028.
  assert.deepEqual(isOpen("identity.central_sso", preview({ ...CANARY, VYNVORI_IDENTITY_CENTRAL_SSO: "true" })), { open: true });
  for (const patch of [{ VERCEL_PROJECT_ID: "prj_public_other" }, { M1B_APP_ORIGIN: "https://www.vynvori.com" }, { M1B_DEPLOYMENT: "production" }, { M1B_ISOLATED_STAGING_PROJECT_ID: "" }, { VERCEL: "0" }, { VERCEL_ENV: "production" }])
    assert.equal(isOpen("identity.central_sso", preview({ ...CANARY, ...patch, VYNVORI_IDENTITY_CENTRAL_SSO: "true" })).open, false, JSON.stringify(patch));
  assert.deepEqual(isOpen("identity.central_sso", preview({ ...CANARY })), { open: false, reason: "not_activated" });
  assert.deepEqual(isOpen("identity.central_sso", preview({ ...CANARY, VYNVORI_IDENTITY_CENTRAL_SSO: "false" })), { open: false, reason: "not_activated" });
  // A row opens it only with the canary present.
  const rows = [row("identity.central_sso", "vynvori", "preview")];
  const withRow = { ...defaultFlagDeps, activations: rows };
  assert.deepEqual(isOpen("identity.central_sso", preview({}), withRow), { open: false, reason: "prerequisite_missing" });
  assert.deepEqual(isOpen("identity.central_sso", preview(CANARY), withRow), { open: true });
  assert.deepEqual(isOpen("identity.central_sso", preview({ ...CANARY, FLAGS_KILL: "identity.central_sso" }), withRow), { open: false, reason: "killed" });
  // Scope: other brands and deployments stay out of scope.
  assert.deepEqual(isOpen("identity.central_sso", ctx("memeskins", "preview", CANARY), withRow), { open: false, reason: "out_of_scope" });
  assert.deepEqual(isOpen("identity.central_sso", ctx("vynvori", "production", CANARY), withRow), { open: false, reason: "out_of_scope" });
  assert.equal(pinnedIdentityCanary(CANARY), true);
  assert.equal(pinnedIdentityCanary({}), false);
});

test("parseServerConfig routes every feature through the evaluator and keeps the startup guard", () => {
  const closed = parseServerConfig({});
  assert.ok(Object.values(closed.features).every(value => value === false));
  const enrolled = parseServerConfig({ ...CANARY, VYNVORI_IDENTITY_CENTRAL_SSO: "true" });
  assert.deepEqual(Object.entries(enrolled.features).filter(([, open]) => open).map(([key]) => key), ["identity.central_sso"]);
  assert.throws(() => parseServerConfig({ ...CANARY, VYNVORI_IDENTITY_CENTRAL_SSO: "true", VYNVORI_PAYMENTS_LIVE: "true" }), /activation is unavailable/);
  // The kill list closes an open flag.
  const killed = parseServerConfig({ ...CANARY, VYNVORI_IDENTITY_CENTRAL_SSO: "true", FLAGS_KILL: "identity.central_sso" });
  assert.equal(killed.features["identity.central_sso"], false);
  // Environment can never open a flag by itself.
  for (const flag of FLAG_KEYS) assert.equal(parseServerConfig({ FLAGS_KILL: flag }).features[flag], false);
  assert.ok(Object.isFrozen(enrolled.features));
});

test("an environment value alone never opens any flag in the evaluator, with or without the canary", () => {
  for (const flag of FLAG_KEYS) {
    const key = `VYNVORI_${flag.replaceAll(".", "_").toUpperCase()}`;
    for (const brand of STOREFRONT_IDS) for (const deployment of DEPLOYMENT_CLASSES) for (const base of [{}, CANARY, configEnv]) {
      const decision = isOpen(flag, ctx(brand, deployment, { ...base, [key]: "true" }));
      assert.equal(decision.open, flag === "identity.central_sso" && brand === "vynvori" && deployment === "preview" && base === CANARY, `${flag} ${brand} ${deployment}`);
    }
  }
});

test("FLAGS_KILL: whitespace and an empty list are fine, an unknown key throws without echoing it", () => {
  for (const value of ["", "   ", ",", " , ,"]) assert.equal(parseKillList({ FLAGS_KILL: value }).size, 0, JSON.stringify(value));
  assert.equal(parseKillList({}).size, 0);
  assert.deepEqual([...parseKillList({ FLAGS_KILL: " payments.live , credits.purchasing,payments.live" })].sort(), ["credits.purchasing", "payments.live"]);
  const secret = "synthetic-typo-flag";
  for (const bad of [secret, "payments.live,synthetic-typo", "PAYMENTS.LIVE", "constructor", "__proto__", "payments.live;credits.purchasing"]) {
    assert.throws(() => parseKillList({ FLAGS_KILL: bad }), error => error instanceof Error && /Unknown FLAGS_KILL/.test(error.message) && !error.message.includes(bad), bad);
    assert.throws(() => parseServerConfig({ FLAGS_KILL: bad }), /Unknown FLAGS_KILL/, bad);
  }
});

test("deployment class and brand come from the environment, and anything unknown closes", () => {
  const cases: [Record<string, string>, DeploymentClass | null][] = [
    [{}, "local"], [{ VERCEL_ENV: "development" }, "local"], [{ CI: "true" }, "ci"], [{ CI: "true", VERCEL_ENV: "development" }, "local"],
    [{ CI: "1" }, "local"], [{ CI: "TRUE" }, "local"], [{ CI: "true", VERCEL: "1", VERCEL_ENV: "preview" }, "preview"],
    [{ VERCEL: "1", VERCEL_ENV: "preview" }, "preview"], [{ VERCEL: "1", VERCEL_ENV: "production" }, "production"],
    [{ VERCEL: "1" }, null], [{ VERCEL_ENV: "staging" }, null], [{ CI: "true", VERCEL: "1" }, null],
  ];
  for (const [env, expected] of cases) assert.equal(contextFromEnv(env, NOW).deployment, expected, JSON.stringify(env));
  assert.equal(contextFromEnv({}, NOW).brand, "vynvori");
  assert.equal(contextFromEnv({ BRAND: "memeskins" }, NOW).brand, "memeskins");
  for (const bad of ["", "VYNVORI", "unknown", "constructor", "vynvori "]) assert.equal(contextFromEnv({ BRAND: bad }, NOW).brand, null, JSON.stringify(bad));
  assert.deepEqual(isOpen("identity.central_sso", contextFromEnv({ ...CANARY, BRAND: "unknown", VYNVORI_IDENTITY_CENTRAL_SSO: "true" }, NOW)), { open: false, reason: "out_of_scope" });
  assert.ok(Object.isFrozen(contextFromEnv({}, NOW)));
});

// ---- F4: the folded switches ----
const UPLOAD_CONFIG = Object.fromEntries(flagRegistry["composition.uploads"].requires.config.map(key => [key, "synthetic-present"]));
const COMPOSITION_CANARY = { ...CANARY, VYNVORI_IDENTITY_CENTRAL_SSO: "true" };
const withRows = (...flags: FlagKey[]): FlagDeps => ({ ...defaultFlagDeps, activations: flags.map(flag => row(flag, "vynvori", "preview")) });

test("retired environment openers: setting M3_COMPOSITION_ENABLED or M3_COMPOSITION_UPLOADS to anything is an error that names the key and never its value", () => {
  for (const key of ["M3_COMPOSITION_ENABLED", "M3_COMPOSITION_UPLOADS"]) for (const value of ["true", "false", "", "1", "synthetic-secret-value"]) {
    const env = { [key]: value };
    for (const run of [() => assertNoRetiredOpeners(env), () => parseServerConfig(env)]) assert.throws(run, error => error instanceof Error && error.message.includes(key) && /activation row \(ADR-0028\)/.test(error.message) && !error.message.includes("synthetic-secret-value"), `${key}=${JSON.stringify(value)}`);
  }
  assert.doesNotThrow(() => assertNoRetiredOpeners({}));
  assert.doesNotThrow(() => parseServerConfig({ M3_SCAN_ADAPTER: "structural-inspect", M3_LIMIT_IMAGE_MAX_BYTES: "13" }));
  // The retired keys open nothing, even where they would have opened before: the throw comes first.
  assert.throws(() => parseServerConfig({ ...COMPOSITION_CANARY, M3_COMPOSITION_ENABLED: "true" }), /retired/);
});

test("composition.enabled and composition.uploads: activation rows plus the staging canary and every upload key, never production or another brand", () => {
  const at = (env: Record<string, string>, flag: FlagKey, deps: FlagDeps, brand: StorefrontId = "vynvori", deployment: DeploymentClass = "preview") => isOpen(flag, ctx(brand, deployment, env), deps);
  const both = withRows("composition.enabled", "composition.uploads");
  assert.deepEqual(at(COMPOSITION_CANARY, "composition.enabled", both), { open: true });
  assert.deepEqual(at({ ...COMPOSITION_CANARY, ...UPLOAD_CONFIG }, "composition.uploads", both), { open: true });
  // No row, no opening, and the retired environment keys cannot stand in for one.
  assert.deepEqual(at(COMPOSITION_CANARY, "composition.enabled", defaultFlagDeps), { open: false, reason: "not_activated" });
  assert.deepEqual(at({ ...COMPOSITION_CANARY, ...UPLOAD_CONFIG }, "composition.uploads", withRows("composition.enabled")), { open: false, reason: "not_activated" });
  // Without the identity canary the API stays closed, row or not.
  assert.deepEqual(at({}, "composition.enabled", both), { open: false, reason: "prerequisite_missing" });
  // Uploads need the API flag, and each one of the upload keys.
  assert.deepEqual(at({ ...COMPOSITION_CANARY, ...UPLOAD_CONFIG }, "composition.uploads", withRows("composition.uploads")), { open: false, reason: "prerequisite_missing" });
  for (const key of Object.keys(UPLOAD_CONFIG)) assert.deepEqual(at({ ...COMPOSITION_CANARY, ...UPLOAD_CONFIG, [key]: undefined as unknown as string }, "composition.uploads", both), { open: false, reason: "prerequisite_missing" }, `${key} unset`);
  assert.ok(Object.keys(UPLOAD_CONFIG).includes("M3_SCAN_ADAPTER"));
  // Never production, never another brand or class.
  for (const flag of ["composition.enabled", "composition.uploads"] as const) {
    for (const deployment of ["local", "ci", "production"] as const) assert.deepEqual(at({ ...COMPOSITION_CANARY, ...UPLOAD_CONFIG }, flag, { ...both, activations: [row(flag, "vynvori", deployment)] }, "vynvori", deployment), { open: false, reason: "out_of_scope" }, `${flag} ${deployment}`);
    assert.deepEqual(at({ ...COMPOSITION_CANARY, ...UPLOAD_CONFIG }, flag, both, "memeskins"), { open: false, reason: "out_of_scope" });
  }
  // The kill list closes each, and killing the API closes uploads with it.
  assert.deepEqual(at({ ...COMPOSITION_CANARY, FLAGS_KILL: "composition.enabled" }, "composition.enabled", both), { open: false, reason: "killed" });
  assert.deepEqual(at({ ...COMPOSITION_CANARY, ...UPLOAD_CONFIG, FLAGS_KILL: "composition.enabled" }, "composition.uploads", both), { open: false, reason: "prerequisite_missing" });
  assert.deepEqual(at({ ...COMPOSITION_CANARY, ...UPLOAD_CONFIG, FLAGS_KILL: "composition.uploads" }, "composition.uploads", both), { open: false, reason: "killed" });
});

test("studio.mock: the M6A_STUDIO_MOCK opener works only on a non-hosted run and only for exactly \"true\"", () => {
  const opens = (env: Record<string, string | undefined>, deployment: DeploymentClass | null) => isOpen("studio.mock", ctx("vynvori", deployment, env));
  for (const deployment of ["local", "ci"] as const) assert.deepEqual(opens({ M6A_STUDIO_MOCK: "true" }, deployment), { open: true }, deployment);
  for (const deployment of ["preview", "production", null] as const) assert.equal(opens({ M6A_STUDIO_MOCK: "true" }, deployment).open, false, String(deployment));
  for (const value of [undefined, "", "TRUE", "True", " true", "true ", "1", "yes", "false", "true\n"]) assert.deepEqual(opens({ M6A_STUDIO_MOCK: value }, "local"), { open: false, reason: "not_activated" }, JSON.stringify(value));
  assert.deepEqual(opens({ M6A_STUDIO_MOCK: "true", FLAGS_KILL: "studio.mock" }, "local"), { open: false, reason: "killed" });
  // A VYNVORI_ spelling is not an opener, and is rejected at startup like any other flag value.
  assert.deepEqual(opens({ VYNVORI_STUDIO_MOCK: "true" }, "local"), { open: false, reason: "not_activated" });
  assert.throws(() => parseServerConfig({ VYNVORI_STUDIO_MOCK: "true" }), /activation is unavailable/);
  // A dev flag opens through a row only with an expiry.
  const dev = (extra: Partial<ActivationRow>): FlagDeps => ({ ...defaultFlagDeps, activations: [row("studio.mock", "memeskins", "ci", extra)] });
  assert.deepEqual(isOpen("studio.mock", ctx("memeskins", "ci"), dev({})), { open: false, reason: "expired" });
  assert.deepEqual(isOpen("studio.mock", ctx("memeskins", "ci"), dev({ expires: "2026-12-31" })), { open: true });
  assert.deepEqual(isOpen("studio.mock", ctx("memeskins", "ci"), dev({ expires: "2026-12-03" })), { open: false, reason: "expired" });
  // parseServerConfig shows the mock as a derived boolean on a local run, and never on a hosted one.
  assert.equal(parseServerConfig({ M6A_STUDIO_MOCK: "true" }).features["studio.mock"], true);
  assert.equal(parseServerConfig({ M6A_STUDIO_MOCK: "true", VERCEL: "1", VERCEL_ENV: "preview" }).features["studio.mock"], false);
});

// ---- Isolation: nothing that ships to the browser may import the registry, the activation file or the evaluator ----
const ROOT = resolve(import.meta.dirname, "../../..");
const SOURCE_ROOTS = ["apps/web/src", "packages/shared/src", "packages/contracts/src", "packages/commerce/src", "packages/db/src"].map(path => join(ROOT, path));
const isSource = (name: string) => /\.(ts|tsx)$/.test(name) && !name.endsWith(".d.ts");
function walk(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out); else if (isSource(name)) out.push(full);
  }
  return out;
}
const stripComments = (source: string) => source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
const specifiers = (source: string) => [...stripComments(source).matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)["']([^"']+)["']/g)].map(match => match[1] as string);
const reachesFlags = (file: string, specifier: string) => /(^|\/)flags(\/|$)/.test(specifier) || /^@vynvori\/shared\/(public|server|flags)/.test(specifier) ||
  (specifier.startsWith(".") && /(^|\/)flags(\/|$)/.test(relative(ROOT, resolve(dirname(file), specifier)).replaceAll("\\", "/")));

test("no client component imports the registry, the activation file, the evaluator, or shared/public or shared/server", () => {
  const files = SOURCE_ROOTS.flatMap(dir => walk(dir));
  assert.ok(files.length > 50, "the scan found the sources");
  const clientFiles = files.filter(file => /^\s*["']use client["']/.test(readFileSync(file, "utf8").replace(/^﻿/, "").replace(/^(\s*\/\/.*\n|\s*\/\*[\s\S]*?\*\/\s*)*/, "")));
  assert.ok(clientFiles.length > 0, "the scan found client components");
  for (const file of clientFiles) for (const specifier of specifiers(readFileSync(file, "utf8"))) assert.equal(reachesFlags(file, specifier), false, `${relative(ROOT, file)} imports ${specifier}`);
});

test("only the shared server config reaches the evaluator, and only through server-only modules", () => {
  const importers = SOURCE_ROOTS.flatMap(dir => walk(dir)).filter(file => specifiers(readFileSync(file, "utf8")).some(specifier => /(^|\/)flags\/(evaluate|activations)$/.test(specifier)) && !relative(ROOT, file).replaceAll("\\", "/").startsWith("packages/shared/src/flags/"));
  assert.deepEqual(importers.map(file => relative(ROOT, file).replaceAll("\\", "/")), ["packages/shared/src/server.ts"]);
  const server = readFileSync(join(ROOT, "packages/shared/src/server.ts"), "utf8");
  assert.match(server, /^import "server-only";/);
  assert.match(readFileSync(join(ROOT, "packages/shared/src/flags/evaluate.ts"), "utf8"), /^import "server-only";/);
  // The activation file carries data only: type imports and one frozen list.
  const activationsSource = stripComments(readFileSync(join(ROOT, "packages/shared/src/flags/activations.ts"), "utf8"));
  assert.deepEqual([...activationsSource.matchAll(/^import .*$/gm)].map(match => match[0].startsWith("import type")), [true, true]);
  assert.doesNotMatch(activationsSource, /process\.env|fetch\(|require\(/);
  assert.equal(readFileSync(join(ROOT, "packages/shared/src/public.ts"), "utf8").includes("flags/evaluate"), false);
});
