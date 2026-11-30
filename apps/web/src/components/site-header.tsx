"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { BrandSymbol } from "./home/symbol";
import { Button } from "./ui/button";
const links = [
  ["Shop", "/products/black-oversized-tshirt"], ["AI Design Studio", "/studio"],
  ["Customize", "/customize"], ["Community", "/gallery"], ["Account", "/account"],
] as const;
const tabs = [["Design", "/customize"], ["Studio", "/studio"], ["Shop", "/products/black-oversized-tshirt"], ["Cart", "/cart"]] as const;
export function SiteHeader() {
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    document.documentElement.dataset.theme = pathname.startsWith("/studio") ? "studio" : "storefront";
    return () => { delete document.documentElement.dataset.theme; };
  }, [pathname]);
  return <header className="site-header">
    <div className="preview-strip">PRIVATE PREVIEW <span>Purchasing & creation unavailable</span></div>
    <div className="navigation" onKeyDown={event => {
      if (event.key === "Escape" && open) { setOpen(false); toggle.current?.focus(); }
    }}>
      <Link href="/" className="brand" aria-label="VYNVORI home" onClick={() => setOpen(false)}>
        <BrandSymbol className="brand-symbol" accentDiamond />
        <span>VYNVORI</span>
      </Link>
      <Button variant="outline" className="menu-toggle" ref={toggle} aria-expanded={open} aria-controls="main-navigation" onClick={() => setOpen(!open)}>Menu</Button>
      <nav id="main-navigation" aria-label="Main navigation" className={open ? "main-navigation is-open" : "main-navigation"}>
        {links.map(([label, href]) => <Link key={href} href={href} {...(href === "/account" ? { prefetch: false } : {})} aria-current={pathname === href ? "page" : undefined} onClick={() => setOpen(false)}>{label}</Link>)}
      </nav>
      <Link href="/cart" className="cart-link" aria-current={pathname === "/cart" ? "page" : undefined} onClick={() => setOpen(false)}>Cart<span className="sr-only"> — unavailable</span></Link>
    </div>
    {/* Phone tab bar: the four most-used destinations within thumb reach. The full list stays in Menu. */}
    <nav aria-label="Quick links" className="tabbar">
      {tabs.map(([label, href]) => <Link key={href} href={href} className={href === "/customize" ? "tb-main" : undefined} aria-current={pathname === href ? "page" : undefined} onClick={() => setOpen(false)}>{label}{href === "/cart" ? <span className="sr-only"> (unavailable)</span> : null}</Link>)}
    </nav>
  </header>;
}
