// The memeskins brand: game-joke shirts on the same engine as the house brand (design P3, approved at Gate C on 2026-12-03).
// Content only. Promises about proof, the human check, returns and the private-preview state are not here; they live in
// src/lib/spec-copy.ts and in the section renderers. Missing values stay visible as slots (AGENTS.md: no invented prices,
// measurements or policies). The prints named below are original placeholder art, with no game logo, character or title in them.
import { defineBrand } from "./schema";

const PRODUCT = "/products/black-oversized-tshirt";
const art = (id: string, alt: string) => ({ src: `/assets/memeskins-skn-${id}.png`, width: 1200, height: 1200, alt });

export const memeskins = defineBrand({
  id: "memeskins",
  name: "memeskins",
  tagline: "If you get it, you get it",
  look: "password-catalogue",
  icons: "own",
  poweredBy: {
    name: "VYNVORI",
    wordmark: { src: "/assets/vynvori-wordmark-black.svg", width: 2287, height: 320, alt: "VYNVORI" },
  },
  // paper, sheet, carbon, graphite and selection blue (visual direction, Gate B).
  palette: { ink: "#0e0e0e", mineral: "#f2f2ef", paper: "#ffffff", muted: "#5a5a55", accent: "#2440ff" },
  // Every indexing switch ships closed. Only the founder changes these, in their own reviewed PR, together with the
  // X-Robots-Tag header in next.config.mjs (tests/seo.test.ts fails if the two disagree).
  // SLOT: origin. The domain is owned but nothing is deployed, so there are no canonical URLs, sitemap entries or JSON-LD.
  seo: { origin: null, launchApproved: false, verifiedOffer: false, galleryModerationLive: false, cataloguePublic: false, aiTraining: "block" },
  navigation: {
    main: [
      { label: "Catalogue", href: "/catalogue" }, { label: "Drops", href: "/drops" },
      { label: "Make your own", href: "/customize" }, { label: "Studio", href: "/studio" }, { label: "Account", href: "/account" },
    ],
    tabs: [{ label: "Catalogue", href: "/catalogue" }, { label: "Drops", href: "/drops" }, { label: "Make", href: "/customize" }, { label: "Bag", href: "/cart" }],
    footer: [
      { label: "Catalogue", href: "/catalogue" }, { label: "Drops", href: "/drops" }, { label: "Make your own", href: "/customize" },
      { label: "Studio", href: "/studio" }, { label: "The blank shirt", href: PRODUCT }, { label: "Account", href: "/account" },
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
  // The house catalogue: twelve placeholder parts written for the approved prototype. Shelf names are genre stand-ins and
  // the jokes are placeholders, both marked as such on the page. No part has a price, a size set, stock or a release date.
  catalogue: {
    partPrefix: "SKN",
    shelfTag: "stand-in names",
    dropTag: "sample entries",
    shelves: [
      { key: "every", name: "Every game" }, { key: "arpg", name: "Loot ARPG" }, { key: "mmo", name: "Old MMO" }, { key: "lane", name: "Lane Game" },
      { key: "cards", name: "Card Game" }, { key: "heist", name: "Heist Sandbox" }, { key: "critters", name: "Creature Collector" },
    ],
    niche: ["everyone gets it", "most players", "veterans", "only your guild"],
    skins: [
      { id: "001", name: "One more run", shelf: "every", niche: 1, addedIn: "0.1", blurb: "A promise. Not legally binding.",
        art: art("001", "ONE MORE RUN in heavy stacked letters, with the line: said at 23:10. it is now 03:47."),
        explain: { head: "one more run", pos: "n., universal", def: "A unit of time lasting between twenty minutes and sunrise.", say: "one more run, then bed." } },
      { id: "002", name: "Skill issue", shelf: "every", niche: 1, addedIn: "0.1", blurb: "A diagnosis. It applies to the wearer or the reader, depending on who is standing where.",
        art: art("002", "A medical form headed DIAGNOSIS that reads: skill issue. Prognosis: permanent. Refills: 0."),
        explain: { head: "skill issue", pos: "n., diagnosis", def: "The cause of every loss that was not lag.", say: "sounds like a skill issue." } },
      { id: "003", name: "Inventory full", shelf: "arpg", niche: 2, addedIn: "0.1", blurb: "Twenty-three things you can’t drop and one slot you can’t fill.",
        art: art("003", "A grid of full inventory squares with one empty slot, and the words INVENTORY FULL (of things i will never use)."),
        explain: { head: "inventory full", pos: "adj., loot games", def: "The state of carrying sixty things and needing none of them.", say: "can’t pick it up. inventory full." } },
      { id: "004", name: "We wipe at dawn", shelf: "mmo", niche: 3, addedIn: "0.2", blurb: "A schedule. Bring consumables.",
        art: art("004", "WE WIPE AT DAWN in tall serif capitals around a rising sun, with the line: bring flasks."),
        explain: { head: "we wipe at dawn", pos: "phr., raid slang", def: "A wipe is when the whole group dies at once. This is a timetable for it.", say: "pull in five. we wipe at dawn." } },
      { id: "005", name: "Not feeding. Investing.", shelf: "lane", niche: 2, addedIn: "0.2", blurb: "A financial position, explained with a chart.",
        art: art("005", "NOT FEEDING. INVESTING. around a line chart that only goes down, with the score 0 / 10 / 0."),
        explain: { head: "feeding", pos: "v., lane games", def: "Dying to the other team so often that they get rich. “Investing” is what you call it.", say: "i’m not feeding. i’m investing." } },
      { id: "006", name: "Top-decked it", shelf: "cards", niche: 3, addedIn: "0.2", blurb: "A card, a claim and no evidence.",
        art: art("006", "A tilted playing card with hand lettering that reads: top-decked it. Below: exactly as planned."),
        explain: { head: "top-deck", pos: "v., card games", def: "To draw the one card you needed at the last possible moment, then act like you planned it.", say: "top-decked it. exactly as planned." } },
      { id: "007", name: "The driver was AFK", shelf: "heist", niche: 2, addedIn: "0.3", blurb: "An incident report. The incident is ongoing.",
        art: art("007", "A typed incident report that reads: the getaway driver was AFK. Status: still parked."),
        explain: { head: "AFK", pos: "adj., away from keyboard", def: "Physically elsewhere. In a heist, usually the one person with the car.", say: "who’s driving? he’s AFK." } },
      { id: "008", name: "Caught 1. Released 400.", shelf: "critters", niche: 4, addedIn: "0.3", blurb: "A tally. The numbers are accurate.",
        art: art("008", "Rows of tally marks and one green dot, with the words CAUGHT 1. RELEASED 400."),
        explain: { head: "release", pos: "v., collector slang", def: "To let a creature go because it was not the exact one you wanted. Repeated until it is.", say: "caught one. released four hundred." } },
      { id: "009", name: "Fixed: nothing", shelf: "every", niche: 1, addedIn: "0.4", blurb: "The house shirt. Our changelog, worn.",
        art: art("009", "Typed patch notes that read: fixed: nothing. changed: nothing. removed: fun. known issues: me."),
        explain: { head: "patch notes", pos: "n., every game", def: "The list of changes that ships with an update. Players read it the way other people read horoscopes.", say: "did you read the patch notes? fixed: nothing." } },
      { id: "010", name: "Touch grass", shelf: "every", niche: 1, addedIn: "0.4", blurb: "Advice. Wearing it indoors is allowed.",
        art: art("010", "TOUCH GRASS in heavy letters above a row of grass, with the note: (scheduled maintenance)."),
        explain: { head: "touch grass", pos: "v., internet", def: "To go outside. Usually advice, rarely taken.", say: "servers are down. go touch grass." } },
      { id: "011", name: "Build: unviable", shelf: "arpg", niche: 3, addedIn: "0.4", blurb: "A two-line build review. Both lines are true.",
        art: art("011", "A small node diagram above a table that reads: BUILD, UNVIABLE. VIBES, IMMACULATE."),
        explain: { head: "unviable", pos: "adj., build theory", def: "A character setup the numbers say is bad. Played by people who are having fun anyway.", say: "the build is unviable. the vibes are immaculate." } },
      { id: "012", name: "The tank left", shelf: "mmo", niche: 2, addedIn: "0.1", retiredIn: "0.3", blurb: "A system message. You have seen it before.",
        art: art("012", "A system message that reads: the tank has left the group. Handwritten underneath: again."),
        explain: { head: "tank", pos: "n., group roles", def: "The player whose job is to get hit so nobody else does. Also the first to leave.", say: "we need a tank. again." } },
    ],
    drops: [
      { version: "0.4", lines: [{ kind: "added", part: "009" }, { kind: "added", part: "010" }, { kind: "added", part: "011" }, { kind: "note", text: "fixed: nothing." }] },
      { version: "0.3", lines: [{ kind: "added", part: "007" }, { kind: "added", part: "008" }, { kind: "retired", part: "012" }, { kind: "note", text: "the joke died. the shirt went with it." }] },
      { version: "0.2", lines: [{ kind: "added", part: "004" }, { kind: "added", part: "005" }, { kind: "added", part: "006" }] },
      { version: "0.1", lines: [{ kind: "added", part: "001" }, { kind: "added", part: "002" }, { kind: "added", part: "003" }, { kind: "added", part: "012" }, { kind: "note", text: "opened the shop. fixed: nothing." }] },
    ],
    // Search copy of the two list pages. Part pages take theirs from the part. No price, date, stock or delivery claim.
    meta: {
      catalogue: { title: "Catalogue", description: "Every house print on one black oversized tee, numbered like game parts and sorted by shelf and by how niche the joke is. Open any shirt for the one-tap explanation." },
      drops: { title: "Drops", description: "The drops log: each catalogue version as a patch-notes sheet, newest first, with what was added, what was retired and why." },
    },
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
          primary: { label: "Browse the catalogue", href: "/catalogue" },
          secondary: { label: "or make your own", href: "/customize" },
          print: {
            image: art("004", "WE WIPE AT DAWN in tall serif capitals around a rising sun, with the line: bring flasks."),
            href: "/skins/004",
            partNo: "SKN-004",
            name: "We wipe at dawn",
            figure: "Fig. 1 · placeholder art",
            explain: "For the uninitiated: a wipe is when the whole group dies at once. This is a timetable for it.",
          },
          strip: {
            title: "Password required",
            hint: "tap, or drag the tab, to reveal",
            tab: "peel",
            label: "Password required. Tap, or drag the tab, to reveal. Peel the strip to show the whole print.",
            sealedCaption: "half a password. the rest is under the strip.",
          },
        },
        { type: "patch-notes", kicker: "Latest drop", heading: "Patch notes", link: { label: "All drops", href: "/drops" } },
        { type: "shelves", kicker: "Shelves", heading: "Find your game.", link: { label: "Whole catalogue", href: "/catalogue" }, nichePrompt: "Or pick how niche" },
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
