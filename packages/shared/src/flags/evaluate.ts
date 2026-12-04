import "server-only";
import { type ActivationRow, activations as realActivations } from "./activations";
import { FLAG_KEYS, type FlagKey, flagRegistry } from "./registry";
import { DEPLOYMENT_CLASSES, type DeploymentClass, type FlagDefinition, STOREFRONT_IDS, type StorefrontId } from "./types";

// The one place that decides whether a flag is open (ADR-0028 D3). It fails closed: any unknown input, missing
// prerequisite, unreadable value or thrown error resolves to closed with a reason code. Reasons and errors never carry
// an environment value.

type Env = Readonly<Record<string, string | undefined>>;

export type { ActivationRow };
export type ClosedReason = "unknown_flag" | "out_of_scope" | "not_activated" | "expired" | "prerequisite_missing" | "killed" | "error";
export type FlagDecision = Readonly<{ open: true }> | Readonly<{ open: false; reason: ClosedReason }>;

/** What a decision is made against. `brand` and `deployment` are null when the environment names none we know. */
export type FlagContext = Readonly<{ brand: StorefrontId | null; deployment: DeploymentClass | null; env: Env; now: Date }>;

/** Everything the evaluator reads besides the context. Tests pass synthetic values; production uses the real ones. */
export type FlagDeps = Readonly<{
  registry: Readonly<Record<string, FlagDefinition>>;
  activations: readonly ActivationRow[];
  /** Extra prerequisite checks per flag. They run after the registry's own `requires`. */
  predicates: Readonly<Record<string, (ctx: FlagContext) => boolean>>;
  /**
   * Flags that keep an environment opener. The opener is honoured only when `allowed` passes, and never replaces the
   * registry scope check for flags that have a row. Only existing openers belong here (ADR-0028 D4).
   */
  envOpeners: Readonly<Record<string, Readonly<{ key: string; allowed: (ctx: FlagContext) => boolean }>>>;
}>;

const DAY_MS = 86_400_000;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * The pinned isolated staging preview that may enroll central identity. This is the predicate parseServerConfig used
 * before ADR-0028, unchanged. Production and every other deployment stay closed.
 */
export function pinnedIdentityCanary(env: Env): boolean {
  return env.M1B_DEPLOYMENT === "staging" && env.VERCEL === "1" && env.VERCEL_ENV === "preview" &&
    env.M1B_APP_ORIGIN === "https://staging.vynvori.com" && /^[A-Za-z0-9_-]{8,256}$/.test(env.M1B_ISOLATED_STAGING_PROJECT_ID ?? "") &&
    env.M1B_ISOLATED_STAGING_PROJECT_ID === env.VERCEL_PROJECT_ID;
}

/** The default dependencies. The identity canary is the prerequisite of identity.central_sso and its only environment opener. */
export const defaultFlagDeps: FlagDeps = Object.freeze({
  registry: flagRegistry,
  activations: realActivations,
  predicates: Object.freeze({ "identity.central_sso": (ctx: FlagContext) => pinnedIdentityCanary(ctx.env) }),
  // The identity opener predates ADR-0028: VYNVORI_IDENTITY_CENTRAL_SSO=true opens it, but only under the pinned canary.
  envOpeners: Object.freeze({
    "identity.central_sso": Object.freeze({ key: "VYNVORI_IDENTITY_CENTRAL_SSO", allowed: (ctx: FlagContext) => pinnedIdentityCanary(ctx.env) }),
    // The M6a mock keeps its opener (ADR-0026 D0, ADR-0028 D4): exactly "true", and only on a non-hosted run. The registry scope
    // (local and ci) already excludes every hosted deploy; this predicate says so a second time.
    "studio.mock": Object.freeze({ key: "M6A_STUDIO_MOCK", allowed: (ctx: FlagContext) => ctx.deployment === "local" || ctx.deployment === "ci" }),
  }),
});

/**
 * Environment keys that used to open a flag and no longer do. Setting one to anything, even "false", is an error, so a
 * deploy cannot silently change from open to closed (ADR-0028 F4). The message names the key and never its value.
 */
export const RETIRED_ENV_OPENERS: Readonly<Record<string, string>> = Object.freeze({
  M3_COMPOSITION_ENABLED: "composition.enabled",
  M3_COMPOSITION_UPLOADS: "composition.uploads",
});
export function assertNoRetiredOpeners(env: Env): void {
  for (const [key, flag] of Object.entries(RETIRED_ENV_OPENERS)) {
    if (env[key] !== undefined) throw new Error(`${key} is retired and no longer opens ${flag}. Remove it and use an activation row (ADR-0028).`);
  }
}

/** Brand of this deploy, from BRAND. Unset means the default brand. Any other value must be a known brand, else null (closed). */
function brandFrom(env: Env): StorefrontId | null {
  const raw = env.BRAND;
  if (raw === undefined) return "vynvori";
  return (STOREFRONT_IDS as readonly string[]).includes(raw) ? (raw as StorefrontId) : null;
}

/**
 * Deployment class, from the same keys parseServerConfig reads. Hosted deploys use VERCEL_ENV. A non-hosted run is
 * `ci` when CI is exactly "true", otherwise `local`. A value we do not know is null (closed).
 */
function deploymentFrom(env: Env): DeploymentClass | null {
  const vercelEnv = env.VERCEL_ENV;
  if (vercelEnv === "preview" || vercelEnv === "production") return vercelEnv;
  if (vercelEnv !== undefined && vercelEnv !== "development") return null;
  if (env.VERCEL === "1" && vercelEnv === undefined) return null;
  return vercelEnv === undefined && env.VERCEL !== "1" && env.CI === "true" ? "ci" : "local";
}

export function contextFromEnv(env: Env, now: Date = new Date()): FlagContext {
  return Object.freeze({ brand: brandFrom(env), deployment: deploymentFrom(env), env, now });
}

/**
 * FLAGS_KILL: comma-separated registry keys. Whitespace and an empty list are allowed. An unknown key throws, the same
 * way a mistyped flag does. The message never includes the supplied text.
 */
export function parseKillList(env: Env, registry: Readonly<Record<string, FlagDefinition>> = flagRegistry): ReadonlySet<string> {
  const raw = env.FLAGS_KILL;
  const killed = new Set<string>();
  if (raw === undefined) return killed;
  for (const part of raw.split(",")) {
    const key = part.trim();
    if (key === "") continue;
    if (!Object.hasOwn(registry, key)) throw new Error("Unknown FLAGS_KILL flag key.");
    killed.add(key);
  }
  return killed;
}

function activationState(flag: FlagDefinition, key: string, ctx: FlagContext, rows: readonly ActivationRow[]): "active" | "expired" | "none" {
  let sawExpired = false;
  for (const row of rows) {
    if (row.flag !== key || row.brand !== ctx.brand || row.deployment !== ctx.deployment) continue;
    const needsExpiry = flag.kind === "release" || flag.kind === "dev";
    if (row.expires === undefined) {
      if (needsExpiry) { sawExpired = true; continue; }
      return "active";
    }
    // A malformed date is treated as expired. A row is valid through the end of its `expires` day in UTC.
    // An impossible calendar day (2026-02-30) is malformed, not rolled forward. An invalid `now` also counts as expired.
    const start = ISO_DATE.test(row.expires) ? Date.parse(`${row.expires}T00:00:00Z`) : Number.NaN;
    const valid = !Number.isNaN(start) && new Date(start).toISOString().slice(0, 10) === row.expires;
    if (!valid || !(ctx.now.getTime() < start + DAY_MS)) { sawExpired = true; continue; }
    return "active";
  }
  return sawExpired ? "expired" : "none";
}

function prerequisitesMet(key: string, flag: FlagDefinition, ctx: FlagContext, deps: FlagDeps, seen: ReadonlySet<string>): boolean {
  for (const configKey of flag.requires.config) {
    const value = ctx.env[configKey];
    if (typeof value !== "string" || value.trim() === "") return false;
  }
  const predicate = Object.hasOwn(deps.predicates, key) ? deps.predicates[key] : undefined;
  if (predicate && !predicate(ctx)) return false;
  for (const required of flag.requires.flags) {
    if (seen.has(required)) return false; // a cycle never opens
    if (!decide(required, ctx, deps, new Set([...seen, key])).open) return false;
  }
  return true;
}

function decide(key: string, ctx: FlagContext, deps: FlagDeps, seen: ReadonlySet<string>): FlagDecision {
  if (!Object.hasOwn(deps.registry, key)) return { open: false, reason: "unknown_flag" };
  const flag = deps.registry[key] as FlagDefinition;
  if (ctx.brand === null || ctx.deployment === null) return { open: false, reason: "out_of_scope" };
  if ((flag.brands !== "all" && !flag.brands.includes(ctx.brand)) || !flag.deployments.includes(ctx.deployment)) return { open: false, reason: "out_of_scope" };
  const state = activationState(flag, key, ctx, deps.activations);
  let viaEnvOpener = false;
  if (state !== "active") {
    const opener = Object.hasOwn(deps.envOpeners, key) ? deps.envOpeners[key] : undefined;
    viaEnvOpener = opener !== undefined && ctx.env[opener.key] === "true" && opener.allowed(ctx);
    if (!viaEnvOpener) return { open: false, reason: state === "expired" ? "expired" : "not_activated" };
  }
  if (!prerequisitesMet(key, flag, ctx, deps, seen)) return { open: false, reason: "prerequisite_missing" };
  if (parseKillList(ctx.env, deps.registry).has(key)) return { open: false, reason: "killed" };
  return { open: true };
}

/** Whether `flag` is open for this context. Any error resolves to closed. */
export function isOpen(flag: string, ctx: FlagContext, deps: FlagDeps = defaultFlagDeps): FlagDecision {
  try {
    return Object.freeze(decide(flag, ctx, deps, new Set()));
  } catch {
    return Object.freeze({ open: false, reason: "error" } as const);
  }
}

/** Every registered flag, as booleans. A flag that is not open is false. */
export function evaluateAll(ctx: FlagContext, deps: FlagDeps = defaultFlagDeps): Readonly<Record<FlagKey, boolean>> {
  return Object.freeze(Object.fromEntries(FLAG_KEYS.map(key => [key, isOpen(key, ctx, deps).open])) as Record<FlagKey, boolean>);
}

export type EffectiveSnapshot = Readonly<{
  schema: 1;
  assumes: string;
  brands: Readonly<Record<string, Readonly<Record<string, Readonly<Record<string, string>>>>>>;
}>;

/**
 * The effective state of every flag for every brand and deployment class, as `open` or the closed reason. It is
 * computed in an empty environment, so a flag that needs configuration shows `prerequisite_missing` once activated.
 */
export function buildEffectiveSnapshot(deps: FlagDeps = defaultFlagDeps, now: Date = new Date()): EffectiveSnapshot {
  const brands: Record<string, Record<string, Record<string, string>>> = {};
  for (const brand of STOREFRONT_IDS) {
    const byDeployment: Record<string, Record<string, string>> = {};
    for (const deployment of DEPLOYMENT_CLASSES) {
      const ctx: FlagContext = Object.freeze({ brand, deployment, env: Object.freeze({}), now });
      const flags: Record<string, string> = {};
      for (const key of Object.keys(deps.registry)) {
        const decision = isOpen(key, ctx, deps);
        flags[key] = decision.open ? "open" : decision.reason;
      }
      byDeployment[deployment] = flags;
    }
    brands[brand] = byDeployment;
  }
  return { schema: 1, assumes: "no configuration keys are present and no FLAGS_KILL is set", brands };
}
