// The memeskins brand: game-joke shirts on the same engine as the house brand (design P3, approved at Gate C on 2026-12-03).
// Content only. Promises about proof, the human check, returns and the private-preview state are not here; they live in
// src/lib/spec-copy.ts and in the section renderers. Missing values stay visible as slots (AGENTS.md: no invented prices,
// measurements or policies). The print named below is original placeholder art, with no game logo, character or title in it.
import { defineBrand } from "./schema";

const PRODUCT = "/products/black-oversized-tshirt";

export const memeskins = defineBrand({
  id: "memeskins",
  name: "memeskins",
  tagline: "If you get it, you get it",
  look: "password-catalogue",
  poweredBy: {
    name: "VYNVORI",
    wordmark: { src: "/assets/vynvori-wordmark-black.svg", width: 2287, height: 320, alt: "VYNVORI" },
  },
  // paper, sheet, carbon, graphite and selection blue (visual direction, Gate B).
  palette: { ink: "#0e0e0e", mineral: "#f2f2ef", paper: "#ffffff", muted: "#5a5a55", accent: "#2440ff" },
  // Every indexing switch ships closed. Only the founder changes these, in their own reviewed PR, together with the
  // X-Robots-Tag header in next.config.mjs (tests/seo.test.ts fails if the two disagree).
  // SLOT: origin. The domain is owned but nothing is deployed, so there are no canonical URLs, sitemap entries or JSON-LD.
  seo: { origin: null, launchApproved: false, verifiedOffer: false, galleryModerationLive: false, aiTraining: "block" },
  navigation: {
    main: [
      { label: "Make your own", href: "/customize" }, { label: "Studio", href: "/studio" },
      { label: "The shirt", href: PRODUCT }, { label: "Account", href: "/account" },
    ],
    tabs: [{ label: "Make", href: "/customize" }, { label: "Studio", href: "/studio" }, { label: "Shirt", href: PRODUCT }, { label: "Bag", href: "/cart" }],
    footer: [
      { label: "Make your own", href: "/customize" }, { label: "Studio", href: "/studio" },
      { label: "The shirt", href: PRODUCT }, { label: "Account", href: "/account" },
    ],
  },
  footer: { place: "Printed in Dhaka", descriptor: "Checked by a person" },
  shareCard: {
    eyebrow: "Black oversized tee · Game jokes · Printed in Dhaka",
    headline: ["If you", "get it,", "you get it."],
    checkedLabel: "Checked by a person",
    slotLabel: "Print zone · your joke here",
    alt: "memeskins. If you get it, you get it. A dashed print slot on black.",
  },
  llms: {
    summary: "Game-joke shirts for people who were there: a black oversized tee with a print that fans recognise on sight, and a one-tap explanation for everyone else.",
    facts: [
      "One garment at launch: a black oversized tee with a dropped shoulder, printed by DTF transfer.",
      "House prints are original art. They use no game logos, characters or screenshots.",
      "You can also make your own: bring your art into the editor, or describe an idea in the studio.",
      { spec: "qa-check" },
      { spec: "returns" },
      { spec: "design-privacy" },
    ],
  },
  pages: {
    // Copy states only what is true by design today. No prices, dates, stock, ratings or delivery times.
    home: {
      title: null,
      description: "Game-joke shirts for people who were there. Fans get it on sight, and everyone else is one tap from the explanation.",
      sections: [
        {
          type: "password-hero",
          eyebrow: ["One blank: black oversized tee", "Printed in Dhaka", "Checked by a person"],
          headline: "Game merch for people who were there.",
          lede: "Every shirt here is a password. Fans get the joke on sight. Everyone else is one tap from the explanation.",
          primary: { label: "Make your own", href: "/customize" },
          secondary: { label: "or describe it in the studio", href: "/studio" },
          print: {
            image: { src: "/assets/memeskins-skn-004.png", width: 1200, height: 1200, alt: "WE WIPE AT DAWN in tall serif capitals around a rising sun, with the line: bring flasks." },
            partNo: "SKN-004",
            name: "We wipe at dawn",
            figure: "Fig. 1 · placeholder art",
            explain: "For the uninitiated: a wipe is when the whole group dies at once. This is a timetable for it.",
          },
          strip: {
            title: "Password required",
            hint: "tap, or drag the tab, to reveal",
            tab: "peel",
            label: "Password required. Peel the strip to show the whole print.",
            sealedCaption: "half a password. the rest is under the strip.",
          },
        },
        { type: "how-it-works" },
        { type: "promise" },
        {
          type: "make-band",
          heading: "No shirt for your joke? Make it.",
          lede: "Describe the joke or upload it. You approve a proof, and a person checks the print before it ships.",
          cta: { label: "Make your own", href: "/customize" },
          blankLabel: "your joke here",
        },
      ],
    },
    customize: {
      title: "Make your own",
      description: "Bring your own joke: drop the art into the print zone of a black oversized tee, place it, and check the proof.",
      sections: [],
    },
    studio: {
      title: "Studio",
      description: "No picture for the joke yet? Describe it. The studio turns it into three directions for a black oversized tee.",
      sections: [],
    },
    product: {
      title: "Black oversized tee",
      description: "The black oversized tee every memeskins print goes on: dropped shoulder, DTF print, printed in Dhaka and checked by a person before it ships.",
      sections: [],
    },
    gallery: {
      title: "Community",
      description: "Personal first, shared by choice. Projects start private, and showing one publicly never grants download, remix or resale rights.",
      sections: [],
    },
  },
});
