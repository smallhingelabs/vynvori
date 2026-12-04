// Copy that is bound to the specification and the product rules, not to a brand's voice: the proof and human-check
// promise, returns, private-preview state and rights wording. It stays in code and goes through review. Brand content
// (src/brands) can pick where these appear but can never reword them, and the section schemas have no field for it.
// Each brand name is interpolated, nothing else varies.

export const PREVIEW_STRIP = { label: "PRIVATE PREVIEW", detail: "Purchasing & creation unavailable" } as const;
export const HERO_PREVIEW_NOTE = "Private preview. Designing and ordering open in a later release.";
export const STUDIO_BAND_STATE = "Paid. Not switched on yet.";
export const FOOTER_NOTES = [
  "Private preview. Illustrative reference art; commercial rights and product details await verification. No purchases, uploads or generation.",
  "Later, not yet: a loyalty programme and a marketplace for artists.",
] as const;
export const LLMS_STATUS = {
  open: "Status: open to the public.",
  preview: "Status: private preview. Purchasing, saved uploads and AI generation are switched off. No prices, sizes, delivery times or policies are published yet.",
} as const;

/** Facts for llms.txt that a brand may include by key but not reword. */
export function specFact(key: "qa-check" | "returns" | "design-privacy", brandName: string): string {
  switch (key) {
    case "qa-check": return "Every order is checked by a person against the proof the customer approved before it is printed. Paying does not skip that check.";
    case "returns": return `Custom pieces cannot be returned for a change of mind. If the mistake is ${brandName}'s, the piece is reprinted.`;
    case "design-privacy": return "Customer designs are private by default. Showing a design publicly never grants download, remix or resale rights.";
  }
}

// The M6a mock Studio frame (ADR-0026 D7). Every mock page shows this, before its first heading, for every brand. A brand cannot reword it
// and no content key reaches it. It says what the simulation is not: generation, a charge, an account save, a provider call.
export const STUDIO_MOCK_FRAME = {
  label: "SIMULATION",
  statement: "This Studio is a simulation. Nothing is generated, charged, saved to an account or sent to a provider.",
  art: "Artwork on these screens is house art, shown as a sample and never as generated output.",
  amount: "Sample amount, simulation only. It is not a price and not a rate.",
  terms: "Simulation, terms not approved.",
} as const;
