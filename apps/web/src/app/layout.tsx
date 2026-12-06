import type { Metadata } from "next";
import { Analytics } from "@vercel/analytics/next";
import { fontClassName } from "brand-fonts";
import { getServerConfig } from "@vynvori/shared/server";
import { activeBrand } from "@/brands";
import { SiteHeader } from "@/components/site-header";
import { SiteFooter } from "@/components/site-footer";
import { rootMetadata } from "@/lib/seo/metadata";
import "./globals.css";
import "./missing-piece.css";
// The memeskins look. Every rule in it is scoped to html[data-brand="memeskins"] or to its own ms- classes. Its fonts are not
// here: "brand-fonts" resolves to the fonts of the brand being built (src/brand-fonts, chosen in next.config.mjs), so a
// deploy preloads only its own.
import "./memeskins.css";
// Titles, descriptions, robots and share cards come from the route registry (src/lib/seo). Indexing stays closed.
// Icons are the favicon.ico, icon.svg and apple-icon.png files in this folder (scripts/generate-brand-icons.ts).
export const metadata: Metadata = rootMetadata();
// Vercel Web Analytics serves its script from /_vercel/insights/script.js, a path only the Vercel edge answers. On any other host (CI
// static server, local run, a container) it would 404, so the component renders only where Vercel sets VERCEL (build and runtime).
export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  getServerConfig();
  const brand = activeBrand();
  const onVercel = Boolean(process.env.VERCEL);
  return <html lang="en" data-brand={brand.id} className={fontClassName}><body><a className="skip-link" href="#main">Skip to content</a><SiteHeader brandName={brand.name} look={brand.look} links={brand.navigation.main} tabs={brand.navigation.tabs} /><main id="main" tabIndex={-1}>{children}</main><SiteFooter />{onVercel ? <Analytics /> : null}</body></html>;
}
