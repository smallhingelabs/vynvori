// The offer choice (ST-06): what the customer is told about the optional free preview and the paid package, and the promo eligibility view
// (ADR-0026 D5 item 5). The wording below is fixed by code for every brand ("unskinnable", D7); a brand never rewords a disclosure.
import type { PromoEligibilityViewV1 } from "@vynvori/contracts";
import { environmentFor } from "./quote";
import type { EngineContext, ProjectRecord, PromoClaimRecord } from "./store";

export const OFFER_DISCLOSURES: readonly string[] = Object.freeze([
  "One optional preview is separate from the paid package.",
  "A preview is not a final print file.",
  "Simulation, terms not approved.",
]);

export const isLiveClaim = (claim: PromoClaimRecord): boolean => claim.state !== "verified_uncharged_failure";

/** This project's own live claim, if the customer has one here. */
export const claimOf = (ctx: EngineContext, record: ProjectRecord): PromoClaimRecord | null =>
  ctx.claims.find(claim => claim.claimId === record.promo.claimId) ?? null;

/**
 * The promo state the customer sees. One identity-bound claim (Plane C promo machine): a live claim anywhere for this owner makes the
 * preview used; an unknown claim is under review and is not offered again; a verified-uncharged claim is dead and does not count.
 */
export function promoView(ctx: EngineContext, record: ProjectRecord): PromoEligibilityViewV1 {
  const live = ctx.claims.filter(isLiveClaim), chosen = record.promo.chosenDirectionId;
  const state = (value: PromoEligibilityViewV1["state"], explanatoryText: string): PromoEligibilityViewV1 =>
    ({ state: value, explanatoryText, chosenDirectionId: chosen as PromoEligibilityViewV1["chosenDirectionId"] });
  if (live.some(claim => claim.state === "claim_unknown")) return state("under_review", "Sample: your free preview outcome is being checked, so it is not offered again.");
  if (live.length > 0) return state("already_used", "Sample: this is the one free preview for this identity. It is a preview, not a final print file.");
  const promo = environmentFor(record, ctx.scenario).capabilities.promo;
  if (promo === "under_review") return state("under_review", "Sample: the free preview is under review in this simulation.");
  if (promo !== "available") return state("unavailable", "Sample: the free preview is not available in this state.");
  return state("eligible", "Sample: a free preview may be available when you sign in. This is not a promise.");
}

export const promoStatusOf = (view: PromoEligibilityViewV1): "eligible" | "unavailable" | "claimed" | "under_review" =>
  view.state === "eligible" ? "eligible" : view.state === "under_review" ? "under_review" : view.state === "already_used" ? "claimed" : "unavailable";
