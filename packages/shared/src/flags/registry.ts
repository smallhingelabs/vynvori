// The one definition of every flag (ADR-0028 D1). Pure data: no environment reads, no I/O, no activation state.
// A flag opens only through a row in activations.ts (F2), and every flag is off in this step.
//
// Values the founder has not supplied stay empty and keep the flag closed:
// - `brands` and `deployments` are empty for every flag whose scope has not been approved. The one exception is
//   identity.central_sso, whose scope is already fixed in code by the pinned staging canary in server.ts
//   (preview deployment on staging.vynvori.com). F2 turns that predicate into this flag's prerequisite.
// - `requires` is empty until the owning step declares prerequisites. Empty means "none declared yet". F4 declares the
//   composition prerequisites.
// - `evidence` lists acceptance rows from docs/technical/20-acceptance-matrix.md that an activation must cite. It is a
//   proposal for the founder to review when the flag is first activated, and it adds no pass status.
// - `reviewBy` is a review prompt, not a business value (proposed 2027-06-30, registry decisions log 2026-12-04).
import type { FlagDefinition } from "./types";

/** Registry keys in their historical order. featureDefaults keeps this order byte for byte. */
export const FLAG_KEYS = [
  "identity.central_sso",
  "commerce.checkout_live",
  "payments.live",
  "studio.ai_generation_paid",
  "studio.premium_final",
  "studio.advanced_model_selector",
  "studio.free_promo",
  "credits.purchasing",
  "exports.paid",
  "production.print_release",
  "gallery.publication",
  "assets.production_uploads",
  "shipping.australia_batch",
  // F4 (ADR-0028): the ad-hoc switches, folded in. Appended so the original 13 keys keep their order.
  "studio.mock",
  "composition.enabled",
  "composition.uploads",
  // M4 S5 (ADR-0030 D14 as amended): the sandbox commerce gate. Appended; closed, with no approved scope.
  "commerce.sandbox",
  // Payments P0 (ADR-0029): the two ctokens flags, appended after the F4 switches. Both are closed with no scope and no activation.
  "payments.ctokens_live",
  "payments.ctokens_purchase",
  // M8a SA10 (ADR-0027 D11): the closed support routes (customer cases now, staff routes next). Appended; closed, with no approved scope.
  "support.routes",
  // M5 S8 (ADR-0031 D11, S8 addendum; Root grant 2026-12-20): the closed staff QA API. Appended; closed, with no approved scope.
  "production.qa_routes",
] as const;
export type FlagKey = (typeof FLAG_KEYS)[number];
export type RegisteredFlag = FlagDefinition<FlagKey>;

const REVIEW_BY = "2027-06-30";
const NO_REQUIREMENTS = { flags: [], config: [] } as const;

const definitions: Record<FlagKey, RegisteredFlag> = {
  "identity.central_sso": {
    kind: "launch-gate", risk: "identity", owner: "M1b",
    description: "Central SSO enrollment. Opens only on the pinned isolated staging preview.",
    brands: ["vynvori"], deployments: ["preview"], requires: NO_REQUIREMENTS,
    evidence: ["ACC-03", "ACC-22"], reviewBy: REVIEW_BY,
  },
  "commerce.checkout_live": {
    kind: "launch-gate", risk: "financial", owner: "M4",
    description: "Live checkout. Stays closed while required evidence is absent (doc 17).",
    brands: [], deployments: [], requires: NO_REQUIREMENTS,
    evidence: ["ACC-09", "ACC-10", "ACC-25", "ACC-27"], reviewBy: REVIEW_BY,
  },
  "payments.live": {
    kind: "launch-gate", risk: "financial", owner: "M4",
    description: "Live payment capture with an authorized merchant and legal seller.",
    brands: [], deployments: [], requires: NO_REQUIREMENTS,
    evidence: ["ACC-10", "ACC-25", "ACC-27"], reviewBy: REVIEW_BY,
  },
  "studio.ai_generation_paid": {
    kind: "launch-gate", risk: "provider", owner: "M6b",
    description: "Billable AI generation through a provider adapter. Separate from the mock studio.",
    brands: [], deployments: [], requires: NO_REQUIREMENTS,
    evidence: ["ACC-14", "ACC-15", "ACC-26"], reviewBy: REVIEW_BY,
  },
  "studio.premium_final": {
    kind: "launch-gate", risk: "provider", owner: "M6b",
    description: "Separately quoted premium final render. Stays off until model qualification is proven.",
    brands: [], deployments: [], requires: NO_REQUIREMENTS,
    evidence: ["ACC-14"], reviewBy: REVIEW_BY,
  },
  "studio.advanced_model_selector": {
    kind: "launch-gate", risk: "provider", owner: "M6b",
    description: "Customer-facing selection among qualified models.",
    brands: [], deployments: [], requires: NO_REQUIREMENTS,
    evidence: ["ACC-14"], reviewBy: REVIEW_BY,
  },
  "studio.free_promo": {
    kind: "launch-gate", risk: "provider", owner: "M6b",
    description: "Free promotional preview, separate from paid packages.",
    brands: [], deployments: [], requires: NO_REQUIREMENTS,
    evidence: ["ACC-15"], reviewBy: REVIEW_BY,
  },
  "credits.purchasing": {
    kind: "launch-gate", risk: "financial", owner: "M7",
    description: "Customer credit top-up purchases.",
    brands: [], deployments: [], requires: NO_REQUIREMENTS,
    evidence: ["ACC-11", "ACC-25"], reviewBy: REVIEW_BY,
  },
  "exports.paid": {
    kind: "launch-gate", risk: "financial", owner: "M7",
    description: "Paid licensed digital exports tied to an owner entitlement.",
    brands: [], deployments: [], requires: NO_REQUIREMENTS,
    evidence: ["ACC-12"], reviewBy: REVIEW_BY,
  },
  "production.print_release": {
    kind: "launch-gate", risk: "rights", owner: "M5",
    description: "Release of a paid order to a print partner. Needs human pre-print QA (doc 17).",
    brands: [], deployments: [], requires: NO_REQUIREMENTS,
    evidence: ["ACC-16", "ACC-17", "ACC-18"], reviewBy: REVIEW_BY,
  },
  "gallery.publication": {
    kind: "launch-gate", risk: "rights", owner: "M8b",
    description: "Public gallery publication of consented, moderated designs.",
    brands: [], deployments: [], requires: NO_REQUIREMENTS,
    evidence: ["ACC-21"], reviewBy: REVIEW_BY,
  },
  "assets.production_uploads": {
    kind: "launch-gate", risk: "rights", owner: "M3",
    description: "Customer artwork uploads to production storage.",
    brands: [], deployments: [], requires: NO_REQUIREMENTS,
    evidence: ["ACC-07", "ACC-22"], reviewBy: REVIEW_BY,
  },
  "shipping.australia_batch": {
    kind: "launch-gate", risk: "financial", owner: "M5",
    description: "Australian consolidated batch shipping.",
    brands: [], deployments: [], requires: NO_REQUIREMENTS,
    evidence: ["ACC-20"], reviewBy: REVIEW_BY,
  },
  // F4. Scopes below already exist in code: the mock runs only off a hosted deploy (ADR-0026 D0), and the composition API
  // runs only on the pinned isolated staging preview and never in production (ADR-0018, ADR-0022).
  "studio.mock": {
    kind: "dev", risk: "ux", owner: "M6a",
    description: "Simulated Studio (M6a mock). Local and CI only; its environment opener is M6A_STUDIO_MOCK on a non-hosted run. Brand launch approval is checked by the switch itself.",
    brands: "all", deployments: ["local", "ci"], requires: NO_REQUIREMENTS,
    evidence: [], reviewBy: REVIEW_BY,
  },
  "composition.enabled": {
    kind: "launch-gate", risk: "identity", owner: "M3",
    description: "Composition API and editor persistence. Needs the staging identity canary and is never open in production.",
    brands: ["vynvori"], deployments: ["preview"], requires: { flags: ["identity.central_sso"], config: [] },
    evidence: ["ACC-04", "ACC-05", "ACC-06"], reviewBy: REVIEW_BY,
  },
  "composition.uploads": {
    kind: "launch-gate", risk: "rights", owner: "M3",
    description: "Customer artwork uploads to private storage. Needs the composition API, a scan adapter and every upload and scan limit.",
    brands: ["vynvori"], deployments: ["preview"],
    requires: { flags: ["composition.enabled"], config: [
      "M3_SCAN_ADAPTER", "M3_LIMIT_JSON_MAX_BYTES", "M3_LIMIT_IMAGE_MAX_BYTES", "M3_LIMIT_IMAGE_MAX_PIXELS", "M3_LIMIT_IMAGE_MAX_SIDE_PX",
      "M3_LIMIT_MAX_ASSETS_PER_COMPOSITION", "M3_LIMIT_MAX_BYTES_PER_COMPOSITION", "M3_LIMIT_SCAN_TIMEOUT_SECONDS", "M3_LIMIT_SCAN_LEASE_SECONDS",
    ] },
    evidence: ["ACC-07"], reviewBy: REVIEW_BY,
  },
  // M4 S5. ADR-0030 D14 first named an environment opener (M4_COMMERCE_SANDBOX_ENABLED); ADR-0028 lets environment only
  // close a flag, so the gate is this flag instead. No brand or deployment is approved yet, so it cannot open anywhere.
  "commerce.sandbox": {
    kind: "launch-gate", risk: "financial", owner: "M4",
    description: "Sandbox commerce (M4): the public sandbox catalogue and, later, sandbox cart and checkout. Never live payment.",
    brands: [], deployments: [], requires: { flags: ["identity.central_sso"], config: [] },
    evidence: ["ACC-08", "ACC-09"], reviewBy: REVIEW_BY,
  },
  // Payments P0 (ADR-0029 D11). `brands` and `deployments` are empty: no scope is approved. The prerequisites are TCM patches and values the
  // repository cannot test, so they are written in the description and the activation review, not as `requires` entries.
  "payments.ctokens_live": {
    kind: "launch-gate", risk: "financial", owner: "M4",
    description: "Live ctokens tender through service.relics. Opens only after TCM patches TP-1, TP-3 and TP-4 and the TP-6 confirmation are done and the PAYMENTS_CTOKENS_* caps are set (ADR-0029).",
    brands: [], deployments: [], requires: NO_REQUIREMENTS,
    evidence: ["ACC-10", "ACC-25", "ACC-27"], reviewBy: REVIEW_BY,
  },
  "payments.ctokens_purchase": {
    kind: "launch-gate", risk: "financial", owner: "M4",
    description: "Buying ctokens on a storefront through relics' embedded Checkout. Opens only after TCM patch TP-2 is done (ADR-0029 D8).",
    brands: [], deployments: [], requires: NO_REQUIREMENTS,
    evidence: ["ACC-25"], reviewBy: REVIEW_BY,
  },
  // M8a SA10 (founder-delegated Root grant 2026-12-06 20:36Z). ADR-0027 D11 first named an environment gate key (M8A_SUPPORT_ROUTES); ADR-0028 lets
  // environment only close a flag, so the gate is this flag instead. No brand or deployment is approved, so it cannot open anywhere, and the routes
  // additionally need the staging identity canary and every M8A_LIMIT_* value they use.
  "support.routes": {
    kind: "launch-gate", risk: "legal", owner: "M8a",
    description: "Support case routes (customer, later staff) under /api/v1/support. Needs the staging identity canary and the M8A_LIMIT_* values; never open in production.",
    brands: [], deployments: [], requires: { flags: ["identity.central_sso"], config: [] },
    evidence: ["ACC-22"], reviewBy: REVIEW_BY,
  },
  // M5 S8 (Root grant 2026-12-20 11:42Z). The staff QA API under /api/v1/production (queue, review, proof, QA decisions, holds, release command).
  // No brand or deployment is approved, so it cannot open anywhere. The routes also need every M5_QA_* value, the staff assertion keys and the
  // production database; a release still passes every check of production.print_release in the database.
  "production.qa_routes": {
    kind: "launch-gate", risk: "rights", owner: "M5",
    description: "Staff QA API routes (service-to-service from the Medusa Admin extension) under /api/v1/production. Needs the staging identity canary, the M5_QA_* values and the staff assertion keys; never open in production.",
    brands: [], deployments: [], requires: { flags: ["identity.central_sso"], config: [] },
    evidence: ["ACC-17"], reviewBy: REVIEW_BY,
  },
};

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const inner of Object.values(value)) deepFreeze(inner);
  }
  return value;
}

export const flagRegistry: Readonly<Record<FlagKey, RegisteredFlag>> = deepFreeze(definitions);

/** True only for a key that is in the registry. Own properties only, so "constructor" and "__proto__" are unknown. */
export function isFlagKey(key: string): key is FlagKey {
  return Object.hasOwn(flagRegistry, key);
}
