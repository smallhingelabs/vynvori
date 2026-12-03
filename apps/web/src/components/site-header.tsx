"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { PREVIEW_STRIP } from "@/lib/spec-copy";
import { BrandSymbol } from "./home/symbol";
import { Button } from "./ui/button";
type NavItem = { readonly label: string; readonly href: string };
// The brand name and the two link lists come from the active brand (src/brands). The server layout passes them in,
// so this client component never imports brand modules or the content schema.
// The look picks the header: the house look keeps the symbol, Menu button and phone tab bar; the "password catalogue"
// look is a single ruled bar with the name set as a label, every link in one scrolling row and the bag on the right.
export function SiteHeader({ brandName, look, links, tabs }: { brandName: string; look: "missing-piece" | "password-catalogue"; links: readonly NavItem[]; tabs: readonly NavItem[] }) {
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    document.documentElement.dataset.theme = pathname.startsWith("/studio") ? "studio" : "storefront";
    return () => { delete document.documentElement.dataset.theme; };
  }, [pathname]);
  if (look === "password-catalogue") {
    const shop = links.filter(link => link.href !== "/account"), account = links.find(link => link.href === "/account");
    return <>
      <div className="preview-strip">{PREVIEW_STRIP.label} <span>{PREVIEW_STRIP.detail}</span></div>
      <header className="site-header ms-hdr"><div className="ms-wrap ms-hdr-in">
        <Link href="/" className="ms-wm" aria-label={`${brandName} home`}>{brandName}</Link>
        <nav aria-label="Main navigation" className="ms-nav">{shop.map(({ label, href }) => <Link key={href} href={href} aria-current={pathname === href ? "page" : undefined}>{label}</Link>)}</nav>
        <div className="ms-hdr-r">
          {account ? <Link href={account.href} prefetch={false} aria-current={pathname === account.href ? "page" : undefined}>{account.label}</Link> : null}
          <Link href="/cart" className="ms-bag" aria-current={pathname === "/cart" ? "page" : undefined}>Bag<span className="sr-only"> — unavailable</span></Link>
        </div>
      </div></header>
    </>;
  }
  return <header className="site-header">
    <div className="preview-strip">{PREVIEW_STRIP.label} <span>{PREVIEW_STRIP.detail}</span></div>
    <div className="navigation" onKeyDown={event => {
      if (event.key === "Escape" && open) { setOpen(false); toggle.current?.focus(); }
    }}>
      <Link href="/" className="brand" aria-label={`${brandName} home`} onClick={() => setOpen(false)}>
        <BrandSymbol className="brand-symbol" accentDiamond />
        <span>{brandName}</span>
      </Link>
      <Button variant="outline" className="menu-toggle" ref={toggle} aria-expanded={open} aria-controls="main-navigation" onClick={() => setOpen(!open)}>Menu</Button>
      <nav id="main-navigation" aria-label="Main navigation" className={open ? "main-navigation is-open" : "main-navigation"}>
        {links.map(({ label, href }) => <Link key={href} href={href} {...(href === "/account" ? { prefetch: false } : {})} aria-current={pathname === href ? "page" : undefined} onClick={() => setOpen(false)}>{label}</Link>)}
      </nav>
      <Link href="/cart" className="cart-link" aria-current={pathname === "/cart" ? "page" : undefined} onClick={() => setOpen(false)}>Cart<span className="sr-only"> — unavailable</span></Link>
    </div>
    {/* Phone tab bar: the four most-used destinations within thumb reach. The full list stays in Menu. */}
    <nav aria-label="Quick links" className="tabbar">
      {tabs.map(({ label, href }) => <Link key={href} href={href} className={href === "/customize" ? "tb-main" : undefined} aria-current={pathname === href ? "page" : undefined} onClick={() => setOpen(false)}>{label}{href === "/cart" ? <span className="sr-only"> (unavailable)</span> : null}</Link>)}
    </nav>
  </header>;
}
