import Link from "next/link";
import { BrandSymbol } from "./home/symbol";
export function SiteFooter() {
  return <footer className="site-footer"><div className="ftr-label"><BrandSymbol className="ftr-symbol" accentDiamond /><p className="ftr-word">VYNVORI</p><p className="meta">Made in Dhaka</p><p className="meta muted">Black oversized tee · your art · checked by hand</p></div>
    <nav aria-label="Footer navigation"><Link href="/customize">Start designing</Link><Link href="/studio">AI Design Studio</Link><Link href="/products/black-oversized-tshirt">The shirt</Link><Link href="/gallery">Community</Link><Link href="/account" prefetch={false}>Account</Link></nav>
    <div className="footer-note"><p>Private preview. Illustrative reference art; commercial rights and product details await verification. No purchases, uploads or generation.</p><p>Later, not yet: a loyalty programme and a marketplace for artists.</p></div>
  </footer>;
}
