/** @jsxRuntime automatic */
/** @jsxImportSource react */
// SM7 replaces this file: UI group D, ST-12 to ST-17 (refinements, final quote, unavailable, final review, history).
// Contract kept for the registry: export `FinishScreen`, taking one parsed public projection. Until then it is a typed stub that renders a visible
// "not built yet" panel, so no screen of this group can be mistaken for a built one.
import type { StudioScreenProps } from "../types";

export function FinishScreen({ screen }: StudioScreenProps) {
  return <section className="notice st-stub" data-st-stub="finish" aria-label={`${screen.screenId} placeholder`}>
    <h2 className="meta">{screen.screenId} · {screen.stage}</h2>
    <p>This screen is not built yet. It arrives in M6a step SM7. The fixture data on this page is the contract it will render.</p>
  </section>;
}
