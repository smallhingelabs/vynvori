/** @jsxRuntime automatic */
/** @jsxImportSource react */
// SM5 replaces this file: UI group B, ST-04 to ST-08 (Director, plan approval, offers, promo, quote and consent).
// Contract kept for the registry: export `PlanningScreen`, taking one parsed public projection. Until then it is a typed stub that renders a visible
// "not built yet" panel, so no screen of this group can be mistaken for a built one.
import type { StudioScreenProps } from "../types";

export function PlanningScreen({ screen }: StudioScreenProps) {
  return <section className="notice st-stub" data-st-stub="planning" aria-label={`${screen.screenId} placeholder`}>
    <h2 className="meta">{screen.screenId} · {screen.stage}</h2>
    <p>This screen is not built yet. It arrives in M6a step SM5. The fixture data on this page is the contract it will render.</p>
  </section>;
}
