/** @jsxRuntime automatic */
/** @jsxImportSource react */
// SM4 replaces this file: UI group A, ST-00 to ST-03 (entry, Guide Me, Create Freely, brief review and sign-in boundary).
// Contract kept for the registry: export `EntryScreen`, taking one parsed public projection. Until then it is a typed stub that renders a visible
// "not built yet" panel, so no screen of this group can be mistaken for a built one.
import type { StudioScreenProps } from "../types";

export function EntryScreen({ screen }: StudioScreenProps) {
  return <section className="notice st-stub" data-st-stub="entry" aria-label={`${screen.screenId} placeholder`}>
    <h2 className="meta">{screen.screenId} · {screen.stage}</h2>
    <p>This screen is not built yet. It arrives in M6a step SM4. The fixture data on this page is the contract it will render.</p>
  </section>;
}
