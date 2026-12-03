import type { Metadata } from "next";
import localFont from "next/font/local";
import { getServerConfig } from "@vynvori/shared/server";
import { activeBrand } from "@/brands";
import { SiteHeader } from "@/components/site-header";
import { SiteFooter } from "@/components/site-footer";
import { rootMetadata } from "@/lib/seo/metadata";
import "./globals.css";
import "./missing-piece.css";
// The memeskins look. Every rule in it is scoped to html[data-brand="memeskins"] or to its own ms- classes, and its fonts
// are plain @font-face rules, so a deploy of another brand downloads none of them.
import "./memeskins.css";
// Latin subset of the variable Archivo (both axes kept): 95 KB instead of the 658 KB full font. See ASSET-PROVENANCE.md.
const archivo = localFont({ src: "../fonts/archivo-latin.woff2", display: "swap", variable: "--font-archivo", weight: "100 900", fallback: ["Arial", "Helvetica", "sans-serif"] });
// Labels and metadata. Self-hosted Latin subset of the variable font; see ASSET-PROVENANCE.md.
const martianMono = localFont({ src: "../fonts/martian-mono-latin.woff2", display: "swap", variable: "--font-martian-mono", weight: "100 800", fallback: ["ui-monospace", "Menlo", "Consolas", "monospace"] });
// Titles, descriptions, robots and share cards come from the route registry (src/lib/seo). Indexing stays closed.
// Icons are the favicon.ico, icon.svg and apple-icon.png files in this folder (scripts/generate-brand-icons.ts).
export const metadata: Metadata = rootMetadata();
export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  getServerConfig();
  const brand = activeBrand();
  return <html lang="en" data-brand={brand.id} className={`${archivo.variable} ${martianMono.variable}`}><body><a className="skip-link" href="#main">Skip to content</a><SiteHeader brandName={brand.name} look={brand.look} links={brand.navigation.main} tabs={brand.navigation.tabs} /><main id="main" tabIndex={-1}>{children}</main><SiteFooter /></body></html>;
}
