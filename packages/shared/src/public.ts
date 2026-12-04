/** Deliberately contains no environment reads or server credentials. */
import { FLAG_KEYS, type FlagKey } from "./flags/registry";

/** A frozen view derived from the flag registry (ADR-0028 D1). Every value is false, in the registry's key order. */
export const featureDefaults = Object.freeze(
  Object.fromEntries(FLAG_KEYS.map(key => [key, false])) as { readonly [Key in FlagKey]: false },
);

export type Feature = keyof typeof featureDefaults;
/** Effective flag state for one request. Built by the server-side evaluator only; never sent to the browser as a whole. */
export type FeatureFlags = Readonly<Record<Feature, boolean>>;
/** Carries no flag state. Pages receive derived booleans as props (ADR-0028 D3). */
export const publicConfig = Object.freeze({ release: "M0 preview" });
