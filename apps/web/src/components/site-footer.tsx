import Image from "next/image";
import Link from "next/link";
import { activeBrand } from "@/brands";
import { FOOTER_NOTES } from "@/lib/spec-copy";
import { BrandSymbol } from "./home/symbol";
import { Slot } from "./sections/shared";
export function SiteFooter() {
  const brand = activeBrand();
  if (brand.look === "password-catalogue") return <footer className="site-footer ms-ftr">
    <div className="ms-wrap ms-ftr-in">
      <div><p className="display ms-ftr-tag">{brand.tagline}.</p></div>
      {/* Every value here is unset. The slots stay visible until the real wording exists. */}
      <div><h2 className="meta muted">Boring stuff</h2><ul><li>Shipping <Slot>where and how long</Slot></li><li>Returns <Slot>policy</Slot></li><li>Contact <Slot>address</Slot></li><li>Legal <Slot>company and not-affiliated wording</Slot></li></ul></div>
      <nav aria-label="Footer navigation"><h2 className="meta muted">The shop</h2><ul>{brand.navigation.footer.map(({ label, href }) => <li key={href}><Link className="ms-link" href={href} {...(href === "/account" ? { prefetch: false } : {})}>{label}</Link></li>)}</ul></nav>
    </div>
    <div className="ms-ftr-base"><div className="ms-wrap">
      <span className="ms-mono">{brand.footer.place}. {brand.footer.descriptor}.</span>
      <span className="ms-mono muted">{FOOTER_NOTES[0]}</span>
      {brand.poweredBy ? <span className="ms-pwr ms-mono">powered by <Image src={brand.poweredBy.wordmark.src} width={brand.poweredBy.wordmark.width} height={brand.poweredBy.wordmark.height} alt={brand.poweredBy.wordmark.alt} unoptimized /></span> : null}
    </div></div>
  </footer>;
  return <footer className="site-footer"><div className="ftr-label"><BrandSymbol className="ftr-symbol" accentDiamond /><p className="ftr-word">{brand.name}</p><p className="meta">{brand.footer.place}</p><p className="meta muted">{brand.footer.descriptor}</p></div>
    <nav aria-label="Footer navigation">{brand.navigation.footer.map(({ label, href }) => <Link key={href} href={href} {...(href === "/account" ? { prefetch: false } : {})}>{label}</Link>)}</nav>
    <div className="footer-note">{FOOTER_NOTES.map(note => <p key={note}>{note}</p>)}</div>
  </footer>;
}
