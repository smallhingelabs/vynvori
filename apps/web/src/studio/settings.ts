// The closure switch of the M6a mock Studio (ADR-0026 D0, constraint 1 of M6a-Plan), now a registry flag (`studio.mock`, ADR-0028 F4).
//
// Closed by default. The mock is open only when ALL of these hold:
//   1. the flag evaluator opens `studio.mock`: through its environment opener (M6A_STUDIO_MOCK is exactly the string "true",
//      so "TRUE" and " true" are closed) or a live activation row, on a non-hosted run only (registry scope: local and ci);
//   2. the host is not a deployment: VERCEL_ENV is unset or "development". "production", "preview" and any other value are
//      closed, so the switch cannot open on any hosted deploy by accident (a deliberate tightening of the plan's wording);
//   3. the second off-switch marker is absent (ADR-0026, SM0 follow-up): `M6A_STUDIO_MOCK_DEPLOYED` is for a host that is not Vercel
//      (a container, a VM, any other platform) and is set on every such deploy. ANY defined value closes the mock, the empty string,
//      "false" and "0" included, because the marker is a presence test and not a boolean. Local runs and CI never set it;
//   4. the active brand's search state is not launch-approved (`seo.launchApproved` is false); and
//   5. the brand id is a valid storefront id.
// FLAGS_KILL closes it too. Anything else, including an environment object that cannot be read, is closed. A closed deployment
// behaves exactly as main does today: every mock page calls notFound() and every mock route answers the same uniform 404.
//
// The result and its reason codes are the same as before ADR-0028, plus `deploy_marker_set`. The reason of a closed result is
// chosen in the old order: a missing switch first, then the kill list, then hosting, then the marker, then the brand. Pure apart from the clock the evaluator reads for expiry dates: no
// randomness, no network, no import of identity, database, commerce or provider code.
// Only M6A_STUDIO_MOCK opens the mock from the environment; a prefixed spelling of the switch is not honoured.
import { contextFromEnv, defaultFlagDeps, type FlagContext, type FlagDeps, isOpen } from "@vynvori/shared/flags";
import { BRANDS } from "../brands";
import { isStorefrontId } from "./scope";

type Env = Readonly<Record<string, string | undefined>>;
type BrandLike = Readonly<{ id: string; seo: Readonly<{ launchApproved: boolean }> }>;

export const STUDIO_MOCK_ENV_KEY = "M6A_STUDIO_MOCK" as const;
// The second off-switch marker: presence of the key, whatever its value, closes the mock. It is never an opener.
export const STUDIO_MOCK_DEPLOYED_ENV_KEY = "M6A_STUDIO_MOCK_DEPLOYED" as const;

export type StudioMockClosedReason = "switch_not_true" | "hosted_deployment" | "deploy_marker_set" | "brand_launch_approved" | "invalid_brand" | "unreadable_environment" | "killed";
export type StudioMockSettings =
  | Readonly<{ open: false; reason: StudioMockClosedReason }>
  | Readonly<{ open: true; storefrontId: string }>;

const closed = (reason: StudioMockClosedReason): StudioMockSettings => Object.freeze({ open: false as const, reason });

// The evaluator knows only the registered storefronts (the keys of the brand registry); the mock's own brand check (valid id,
// not launch-approved) stays here.
const registeredBrand = (id: unknown): FlagContext["brand"] => typeof id === "string" && Object.hasOwn(BRANDS, id) ? (id as NonNullable<FlagContext["brand"]>) : null;

export function studioMockSettings(env: Env, brand: BrandLike, flags: FlagDeps = defaultFlagDeps): StudioMockSettings {
  try {
    const switchOn = env[STUDIO_MOCK_ENV_KEY] === "true";
    const brandId = registeredBrand(brand.id);
    const context: FlagContext = { ...contextFromEnv(env), brand: brandId };
    const decision = isOpen("studio.mock", context, flags);
    const hosting = env.VERCEL_ENV, hosted = hosting !== undefined && hosting !== "development";
    const marked = env[STUDIO_MOCK_DEPLOYED_ENV_KEY] !== undefined;
    if (!decision.open) {
      // The old order of answers: no switch first, then hosting, then the brand. Anything else the evaluator closes is closed too.
      if (!switchOn) return closed("switch_not_true");
      if (decision.reason === "killed") return closed("killed");
      if (hosted) return closed("hosted_deployment");
      if (marked) return closed("deploy_marker_set");
      if (brand.seo.launchApproved !== false) return closed("brand_launch_approved");
      return closed(brandId === null ? "invalid_brand" : "unreadable_environment");
    }
    if (hosted) return closed("hosted_deployment");
    if (marked) return closed("deploy_marker_set");
    if (brand.seo.launchApproved !== false) return closed("brand_launch_approved");
    if (!isStorefrontId(brand.id)) return closed("invalid_brand");
    return Object.freeze({ open: true as const, storefrontId: brand.id });
  } catch {
    return closed("unreadable_environment");
  }
}
