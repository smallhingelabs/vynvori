// Fonts of the house brand. next/font preloads every font a build's root layout can reach, so each brand's fonts live in
// their own module and `next.config.mjs` aliases the bare specifier "brand-fonts" to the module of the BRAND being built
// (default vynvori). A deploy of another brand never reaches this file, so it never preloads these fonts.
// Every module in this folder exports the same names; tests/brand-fonts.test.ts holds them to that.
import localFont from "next/font/local";
// Latin subset of the variable Archivo (both axes kept): 95 KB instead of the 658 KB full font. See ASSET-PROVENANCE.md.
const archivo = localFont({ src: "../fonts/archivo-latin.woff2", display: "swap", variable: "--font-archivo", weight: "100 900", fallback: ["Arial", "Helvetica", "sans-serif"] });
// Labels and metadata. Self-hosted Latin subset of the variable font; see ASSET-PROVENANCE.md.
const martianMono = localFont({ src: "../fonts/martian-mono-latin.woff2", display: "swap", variable: "--font-martian-mono", weight: "100 800", fallback: ["ui-monospace", "Menlo", "Consolas", "monospace"] });
/** Class names for <html> that define this brand's font variables. */
export const fontClassName = `${archivo.variable} ${martianMono.variable}`;
