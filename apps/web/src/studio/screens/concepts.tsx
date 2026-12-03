/** @jsxRuntime automatic */
/** @jsxImportSource react */
// SM6 replaces this file: UI group C, ST-09 to ST-11 (progress, partial, compare and select).
// Contract kept for the registry: export `ConceptsScreen`, taking one parsed public projection. Until then it is a typed stub that renders a visible
// "not built yet" panel, so no screen of this group can be mistaken for a built one.
import type { StudioScreenProps } from "../types";

export function ConceptsScreen({ screen }: StudioScreenProps) {
  return <section className="notice st-stub" data-st-stub="concepts" aria-label={`${screen.screenId} placeholder`}>
    <h2 className="meta">{screen.screenId} · {screen.stage}</h2>
    <p>This screen is not built yet. It arrives in M6a step SM6. The fixture data on this page is the contract it will render.</p>
  </section>;
}
