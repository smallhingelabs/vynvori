import Link from "next/link";
import { Fragment } from "react";
import type { MakeBandSection, PasswordHeroSection } from "@/brands";
import { PasswordFigure } from "@/components/memeskins/password-figure";
import { HERO_PREVIEW_NOTE, STUDIO_BAND_STATE } from "@/lib/spec-copy";
import { Slot } from "./shared";

// Section renderers for the "password catalogue" look (memeskins): a ruled parts catalogue on cool paper.
// Content supplies only the words and links named in its schema (src/brands/schema.ts). The procedure and the promise
// carry the human-check, proof and returns promises: they take no content, and their wording is code, as in home.tsx.

export function PasswordHero({ section }: { section: PasswordHeroSection }) {
  return <section className="ms-hero" aria-labelledby="ms-hero-h"><div className="ms-wrap">
    <p className="ms-hero-meta meta">{section.eyebrow.map((item, index) => <span key={item} className={index === section.eyebrow.length - 1 ? "muted" : undefined}>{item}</span>)}</p>
    <div className="ms-hero-in">
      <h1 className="display d1" id="ms-hero-h">{section.headline}</h1>
      <div className="ms-hero-copy">
        <p className="lede">{section.lede}</p>
        <p className="ms-hero-cta"><Link className="button button-primary" href={section.primary.href}>{section.primary.label} <span className="ms-arr" aria-hidden="true">→</span></Link><Link className="ms-link" href={section.secondary.href}>{section.secondary.label}</Link></p>
        <p className="ms-mono muted ms-hero-note">{HERO_PREVIEW_NOTE}</p>
      </div>
      <PasswordFigure print={section.print} strip={section.strip} />
    </div>
  </div></section>;
}

// The three steps. Step 03 is the mandatory human pre-print check (AGENTS.md rule 8): paying never starts printing.
const STEPS = [
  { title: "Pick the password", body: "Choose a joke your people will recognise. Each one comes with a short explanation for everyone else.", slot: null },
  { title: "It goes on the shirt", body: "We print it on a black oversized tee by DTF transfer.", slot: "print zone" },
  { title: "A person checks the print", body: "Someone in Dhaka looks at every shirt before it ships. Paying does not start printing.", slot: null },
] as const;

export function PartsProcedure() {
  return <section className="ms-sec" aria-labelledby="ms-how-h"><div className="ms-wrap ms-sec-in">
    <header className="ms-sec-head"><div><p className="meta muted">Procedure</p><h2 className="display d2" id="ms-how-h">How it works.</h2></div></header>
    <ol className="ms-how">{STEPS.map((step, index) => <li key={step.title}>
      <span className="ms-mono muted">{String(index + 1).padStart(2, "0")}</span><h3 className="display d3">{step.title}</h3>
      <p>{step.body}{step.slot ? <Fragment>{" "}<Slot>{step.slot}</Slot></Fragment> : null}</p>
    </li>)}</ol>
  </div></section>;
}

export function PartsPromise() {
  return <section className="ms-sec" aria-labelledby="ms-pr-h"><div className="ms-wrap ms-sec-in ms-promise">
    <div><p className="meta muted">The promise</p><h2 className="display d2" id="ms-pr-h">You approve it.<br />{" "}A person checks it.<br />{" "}Wrong? We reprint it.</h2></div>
    <div className="ms-promise-side">
      <span className="ms-stk ms-stk-txt" aria-hidden="true"><b>Checked by a person</b><span>before it ships</span></span>
      <p>Custom pieces can&apos;t come back for a change of mind. If the mistake is ours, the reprint is too.</p>
      <p><Slot>policy text</Slot></p>
    </div>
  </div></section>;
}

export function MakeBand({ section }: { section: MakeBandSection }) {
  return <section className="ms-sec" aria-labelledby="ms-mk-h"><div className="ms-wrap ms-sec-in ms-band">
    <h2 className="display d2" id="ms-mk-h">{section.heading}</h2>
    <div className="ms-band-b">
      <p>{section.lede}</p>
      <Link className="button button-outline" href={section.cta.href}>{section.cta.label} <span className="ms-arr" aria-hidden="true">→</span></Link>
      <p className="ms-mono muted">{STUDIO_BAND_STATE} <Slot>package price</Slot></p>
    </div>
    <span className="ms-stk ms-stk-blank ms-mono" aria-hidden="true">{section.blankLabel}</span>
  </div></section>;
}
