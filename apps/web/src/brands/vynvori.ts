// The VYNVORI brand: identity, search settings and marketing copy. Content only. Promises about proof, the human check,
// returns and private preview state are not here; they live in src/lib/spec-copy.ts and in the section renderers.
// Missing values stay visible as slots (AGENTS.md: no invented prices, measurements, fabric weights or policies).
import { defineBrand } from "./schema";

const PRODUCT = "/products/black-oversized-tshirt";

export const vynvori = defineBrand({
  id: "vynvori",
  name: "VYNVORI",
  tagline: "The piece nobody else has",
  look: "missing-piece",
  poweredBy: null,
  icons: "house",
  catalogue: null,
  palette: { ink: "#11110f", mineral: "#e8e6df", paper: "#f1efe9", muted: "#5c5a52", accent: "#ff4a1c" },
  // Every indexing switch ships closed. Only the founder changes these, in their own reviewed PR, together with the
  // X-Robots-Tag header in next.config.mjs (tests/seo.test.ts fails if the two disagree).
  // SLOT: origin. No public domain has been chosen, so there are no canonical URLs, sitemap entries or JSON-LD.
  seo: { origin: null, launchApproved: false, verifiedOffer: false, galleryModerationLive: false, cataloguePublic: false, aiTraining: "block" },
  navigation: {
    main: [
      { label: "Shop", href: PRODUCT }, { label: "AI Design Studio", href: "/studio" },
      { label: "Customize", href: "/customize" }, { label: "Community", href: "/gallery" }, { label: "Account", href: "/account" },
    ],
    tabs: [{ label: "Design", href: "/customize" }, { label: "Studio", href: "/studio" }, { label: "Shop", href: PRODUCT }, { label: "Cart", href: "/cart" }],
    footer: [
      { label: "Start designing", href: "/customize" }, { label: "AI Design Studio", href: "/studio" }, { label: "The shirt", href: PRODUCT },
      { label: "Community", href: "/gallery" }, { label: "Account", href: "/account" },
    ],
  },
  footer: { place: "Made in Dhaka", descriptor: "Black oversized tee · your art · checked by hand" },
  shareCard: {
    eyebrow: "Black oversized tee · Your art · Made in Dhaka",
    headline: ["The piece", "nobody", "else has."],
    checkedLabel: "Checked by hand",
    slotLabel: "Print zone · your art here",
    alt: "VYNVORI. The piece nobody else has. A dashed print slot on black, with the vermilion diamond from the logo dropping into it.",
  },
  llms: {
    summary: "Custom streetwear: your own art on a black oversized tee. You approve a proof of exactly what will be printed, and a person in Dhaka, Bangladesh checks the print against it before it ships.",
    facts: [
      "One garment at launch: a black oversized tee with a dropped shoulder, printed by DTF transfer on the front or back.",
      "Two ways to make a design: bring your own art into the free editor, or describe an idea in the AI Design Studio.",
      { spec: "qa-check" },
      { spec: "returns" },
      { spec: "design-privacy" },
      "First markets planned: the United States and Australia.",
    ],
  },
  pages: {
    // Copy states only what is true by design today. No prices, dates, stock, ratings or delivery times.
    home: {
      title: null,
      description: "Your own art on a black oversized tee. You approve the proof, and a person in Dhaka checks the print before it ships.",
      sections: [
        {
          type: "hero",
          eyebrow: ["Black oversized tee", "Your art", "Made in Dhaka"],
          headline: ["The piece", "nobody", "else has."],
          lede: "Put your own art on a black oversized tee. You approve the proof, and a person checks the print before it ships.",
          primary: { label: "Start designing", href: "/customize" },
          secondary: { label: "or describe it in the AI Studio", href: "/studio" },
        },
        { type: "how-it-works" },
        {
          type: "house-grid",
          kicker: "House designs",
          sampleTag: "Samples. Final designs to come",
          heading: "A few from us.",
          seeMore: { label: "See the shirt", href: PRODUCT },
          featured: {
            art: "rupture",
            image: { src: "/assets/campaign.png", width: 1536, height: 1024, alt: "Illustrative campaign concept: three people in black oversized tees with an ivory ring-and-arches print" },
            detail: "Back print · one colour",
            note: "Illustrative campaign concept",
          },
          items: [{ art: "orbit", detail: "Front print · one colour" }, { art: "chromatic", detail: "Front print · full colour" }],
        },
        {
          type: "spec-table",
          kicker: "The blank",
          heading: ["One shirt.", "Yours to finish."],
          figureLabel: "The blank black oversized T-shirt, back, with chest and length marked A and B",
          caption: "The blank shirt",
          rows: [
            { label: "Fit", value: { text: "Oversized, dropped shoulder" } },
            { label: "Colour", value: { text: "Black" } },
            { label: "Fabric", value: { slot: "weight, on trial" } },
            { label: "A · chest", value: { slot: "per size" } },
            { label: "B · length", value: { slot: "per size" } },
            { label: "Print", value: { text: "DTF transfer, front or back" } },
            { label: "Made in", value: { text: "Dhaka, Bangladesh" } },
            { label: "Photo", value: { slot: "real close-up to come" } },
          ],
          link: { label: "See it as a product", href: PRODUCT },
        },
        { type: "promise" },
        {
          type: "studio-band",
          kicker: "AI Studio",
          heading: ["No art yet?", "Describe it."],
          lede: "Say what's in your head. You get three directions, pick one, and it goes on the shirt.",
          cta: { label: "Open the Studio", href: "/studio" },
        },
        {
          type: "story",
          kicker: "Brand story",
          heading: "The missing piece.",
          body: "Every wardrobe has a gap: the one piece that would say it properly, and nobody sells it. The diamond in our mark is that piece dropping into place. The figure with its arms up is you, wearing it.",
        },
      ],
    },
    customize: {
      title: "Start designing",
      description: "Bring your own art: drop it into the print zone of a black oversized tee, place it, and check the proof. No account or AI credits needed to start.",
      sections: [],
    },
    studio: {
      title: "AI Design Studio",
      description: "No art yet? Describe it. The VYNVORI AI Design Studio turns a point of view into three directions for a black oversized tee.",
      sections: [],
    },
    product: {
      title: "Black oversized tee",
      description: "The black oversized tee that carries your art: dropped shoulder, DTF print front or back, made in Dhaka and checked by a person before it ships.",
      sections: [],
    },
    gallery: {
      title: "Community",
      description: "Personal first, shared by choice. Projects start private, and showing one publicly never grants download, remix or resale rights.",
      sections: [],
    },
  },
});
