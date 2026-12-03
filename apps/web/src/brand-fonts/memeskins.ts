// Fonts of the memeskins brand ("Password catalogue"). See vynvori.ts for how a build picks its brand's module.
// next/font names each @font-face after its const, so these names are ms-prefixed. The three Sofia Sans and Azeret Mono
// fonts are preloaded because the first screen draws them. Their fallback stacks are the ones the stylesheet used when these
// were plain @font-face rules; adjustFontFallback stays off so the fallbacks are not rescaled.
import localFont from "next/font/local";
const msDisplay = localFont({ src: "../fonts/sofia-sans-extra-condensed-latin.woff2", display: "swap", variable: "--font-ms-display", weight: "1 1000", adjustFontFallback: false, fallback: ["Arial Narrow", "Roboto Condensed", "sans-serif"] });
const msBody = localFont({ src: "../fonts/sofia-sans-latin.woff2", display: "swap", variable: "--font-ms-body", weight: "1 1000", adjustFontFallback: false, fallback: ["Helvetica Neue", "Arial", "sans-serif"] });
const msMono = localFont({ src: "../fonts/azeret-mono-latin.woff2", display: "swap", variable: "--font-ms-mono", weight: "100 900", adjustFontFallback: false, fallback: ["ui-monospace", "SFMono-Regular", "Menlo", "Consolas", "monospace"] });
// The shared editor draws layer text in Archivo (var(--font-archivo)) so the preview matches the print export. It is declared
// but not preloaded: the browser fetches it only on a screen that draws that text, never on first paint.
const archivo = localFont({ src: "../fonts/archivo-latin.woff2", display: "swap", variable: "--font-archivo", weight: "100 900", preload: false, fallback: ["Arial", "Helvetica", "sans-serif"] });
/** Class names for <html> that define this brand's font variables. */
export const fontClassName = `${msDisplay.variable} ${msBody.variable} ${msMono.variable} ${archivo.variable}`;
