import Link from "next/link";
import { activeBrand } from "@/brands";
import { FOOTER_NOTES } from "@/lib/spec-copy";
import { BrandSymbol } from "./home/symbol";
export function SiteFooter() {
  const brand = activeBrand();
  return <footer className="site-footer"><div className="ftr-label"><BrandSymbol className="ftr-symbol" accentDiamond /><p className="ftr-word">{brand.name}</p><p className="meta">{brand.footer.place}</p><p className="meta muted">{brand.footer.descriptor}</p></div>
    <nav aria-label="Footer navigation">{brand.navigation.footer.map(({ label, href }) => <Link key={href} href={href} {...(href === "/account" ? { prefetch: false } : {})}>{label}</Link>)}</nav>
    <div className="footer-note">{FOOTER_NOTES.map(note => <p key={note}>{note}</p>)}</div>
  </footer>;
}
