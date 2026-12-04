/** Deliberately contains no environment reads or server credentials. */
import { FLAG_KEYS, type FlagKey } from "./flags/registry";

/** A frozen view derived from the flag registry (ADR-0028 D1). Every value is false, in the registry's key order. */
export const featureDefaults = Object.freeze(
  Object.fromEntries(FLAG_KEYS.map(key => [key, false])) as { readonly [Key in FlagKey]: false },
);

export type Feature = keyof typeof featureDefaults;
export type FeatureFlags = Readonly<Omit<Record<Feature, false>, "identity.central_sso"> & { "identity.central_sso": boolean }>;
export const publicConfig = Object.freeze({ release: "M0 preview", features: featureDefaults });
