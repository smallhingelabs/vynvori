// Flag registry types (ADR-0028 D1). Pure data types: no environment reads, no I/O.

/**
 * Every storefront brand the codebase can build. This list is repeated here because packages/shared must not import
 * apps/web. packages/shared/tests/flags-registry.test.ts fails when it differs from the keys of apps/web/src/brands.
 */
export const STOREFRONT_IDS = ["vynvori", "memeskins"] as const;
export type StorefrontId = (typeof STOREFRONT_IDS)[number];

/** Deployment classes a flag may be scoped to (ADR-0028 D1). The evaluator maps the runtime onto one of these. */
export const DEPLOYMENT_CLASSES = ["local", "ci", "preview", "production"] as const;
export type DeploymentClass = (typeof DEPLOYMENT_CLASSES)[number];

export const FLAG_KINDS = ["launch-gate", "release", "ops", "dev"] as const;
export type FlagKind = (typeof FLAG_KINDS)[number];

export const FLAG_RISKS = ["financial", "legal", "rights", "provider", "identity", "ux"] as const;
export type FlagRisk = (typeof FLAG_RISKS)[number];

/** The milestone that owns the flag. */
export const FLAG_OWNERS = ["M1b", "M3", "M4", "M5", "M6a", "M6b", "M7", "M8a", "M8b", "M9"] as const;
export type FlagOwner = (typeof FLAG_OWNERS)[number];

/** Acceptance-matrix row id, as it appears in docs/technical/20-acceptance-matrix.md. */
export type AcceptanceRow = `ACC-${number}`;

/**
 * What must hold before a flag can open, besides an activation row.
 * An empty list means "none declared yet", never "none needed": owning steps add prerequisites as they land.
 */
export type FlagRequirements<Key extends string = string> = Readonly<{
  /** Other flags that must be open for the same brand and deployment. */
  flags: readonly Key[];
  /** Named configuration keys that must be present and valid. Key names only, never values. */
  config: readonly string[];
}>;

export type FlagDefinition<Key extends string = string> = Readonly<{
  kind: FlagKind;
  risk: FlagRisk;
  owner: FlagOwner;
  description: string;
  /**
   * Brands the flag may open on. An empty list means "no brand approved yet", so the flag cannot open anywhere.
   * The founder scopes a flag in a PR of its own; a thread never invents a scope.
   */
  brands: "all" | readonly StorefrontId[];
  /** Deployment classes the flag may open on. An empty list means "none approved yet". */
  deployments: readonly DeploymentClass[];
  requires: FlagRequirements<Key>;
  /** Acceptance rows an activation must cite. Only rows that exist in doc 20. */
  evidence: readonly AcceptanceRow[];
  /** ISO date (YYYY-MM-DD). A review prompt for the flag, not a business value. CI fails after it (F3). */
  reviewBy: string;
}>;
