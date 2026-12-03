// The closure switch of the M6a mock Studio (ADR-0026 D0, constraint 1 of M6a-Plan).
//
// Closed by default. The mock is open only when ALL of these hold:
//   1. M6A_STUDIO_MOCK is exactly the string "true" (any other value, "TRUE" and " true" included, is closed);
//   2. the host is not a deployment: VERCEL_ENV is unset or "development". "production" is closed as the plan says; "preview" and
//      any other value are closed too, so the switch cannot open on any hosted deploy by accident (a deliberate tightening of the
//      plan's wording, recorded in the ADR);
//   3. the active brand's search state is not launch-approved (`seo.launchApproved` is false); and
//   4. the brand id is a valid storefront id.
// Anything else, including an environment object that cannot be read, is closed. A closed deployment behaves exactly as main does today:
// every mock page calls notFound() and every mock route answers the same uniform 404.
//
// Pure and deterministic: no clock, no randomness, no network, no import of identity, database, commerce or provider code.
// It is not one of the project's feature flags: packages/shared rejects unknown keys of the flag prefix and requires the real flags to equal false.
import { isStorefrontId } from "./scope";

type Env = Readonly<Record<string, string | undefined>>;
type BrandLike = Readonly<{ id: string; seo: Readonly<{ launchApproved: boolean }> }>;

export const STUDIO_MOCK_ENV_KEY = "M6A_STUDIO_MOCK" as const;

export type StudioMockClosedReason = "switch_not_true" | "hosted_deployment" | "brand_launch_approved" | "invalid_brand" | "unreadable_environment";
export type StudioMockSettings =
  | Readonly<{ open: false; reason: StudioMockClosedReason }>
  | Readonly<{ open: true; storefrontId: string }>;

const closed = (reason: StudioMockClosedReason): StudioMockSettings => Object.freeze({ open: false as const, reason });

export function studioMockSettings(env: Env, brand: BrandLike): StudioMockSettings {
  try {
    if (env[STUDIO_MOCK_ENV_KEY] !== "true") return closed("switch_not_true");
    const hosting = env.VERCEL_ENV;
    if (hosting !== undefined && hosting !== "development") return closed("hosted_deployment");
    if (brand.seo.launchApproved !== false) return closed("brand_launch_approved");
    if (!isStorefrontId(brand.id)) return closed("invalid_brand");
    return Object.freeze({ open: true as const, storefrontId: brand.id });
  } catch {
    return closed("unreadable_environment");
  }
}
