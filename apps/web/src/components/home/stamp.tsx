"use client";
import { useEffect, useId, useRef, useState } from "react";
import { SYMBOL_DIAMOND, SYMBOL_V, SYMBOL_Y } from "./symbol";

// The human-check stamp. It presses once when it scrolls into view; with reduced motion it is simply shown.
// "Checked by hand" is the order's human pre-print check (AGENTS.md rule 8), never a claim about a specific order.
export function CheckedStamp({ className = "" }: { className?: string }) {
  const id = useId().replaceAll(":", ""), ref = useRef<HTMLDivElement>(null);
  // Visible by default (no script, reduced motion, already on screen). Only an off-screen stamp is armed to press on arrival.
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    const el = ref.current; if (!el || !("IntersectionObserver" in window)) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches || el.getBoundingClientRect().top < window.innerHeight) return;
    setArmed(true);
    const io = new IntersectionObserver(entries => { if (entries.some(e => e.isIntersecting)) { setArmed(false); io.disconnect(); } }, { threshold: 0.6 });
    io.observe(el); return () => io.disconnect();
  }, []);
  return <div ref={ref} className={`stamp${armed ? " is-armed" : ""} ${className}`}>
    <svg viewBox="0 0 220 220" role="img" aria-label="Stamp: Checked by hand, made in Dhaka">
      <defs>
        <path id={`${id}t`} d="M 28 110 A 82 82 0 0 1 192 110" /><path id={`${id}b`} d="M 22 110 A 88 88 0 0 0 198 110" />
        <filter id={`${id}r`} x="-5%" y="-5%" width="110%" height="110%"><feTurbulence type="fractalNoise" baseFrequency=".9" numOctaves="2" seed="7" result="n" /><feColorMatrix in="n" type="matrix" values="0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 -2.1 1.95" result="m" /><feComposite in="SourceGraphic" in2="m" operator="in" /></filter>
      </defs>
      <g filter={`url(#${id}r)`}>
        <circle cx="110" cy="110" r="104" fill="none" stroke="currentColor" strokeWidth="5" /><circle cx="110" cy="110" r="62" fill="none" stroke="currentColor" strokeWidth="2" />
        <text className="stamp-text"><textPath href={`#${id}t`} startOffset="50%" textAnchor="middle">CHECKED BY HAND</textPath></text>
        <text className="stamp-text"><textPath href={`#${id}b`} startOffset="50%" textAnchor="middle">MADE IN DHAKA</textPath></text>
        <g transform="translate(77 86) scale(0.05)" fill="currentColor"><path d={SYMBOL_DIAMOND} /><path d={SYMBOL_V} /><path d={SYMBOL_Y} /></g>
        <circle cx="19" cy="110" r="3" fill="currentColor" /><circle cx="201" cy="110" r="3" fill="currentColor" />
      </g>
    </svg>
  </div>;
}

// The customer's proof stamp. `approved` must come from a recorded approval of this exact frozen version (ED-03); until
// one exists the space shows an un-inked outline and says so. When it turns approved on screen, it presses once.
export function ApprovalStamp({ approved, className = "" }: { approved: boolean; className?: string }) {
  const id = useId().replaceAll(":", ""), was = useRef(approved);
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (approved && !was.current && !window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      setArmed(true); const frame = requestAnimationFrame(() => requestAnimationFrame(() => setArmed(false)));
      was.current = approved; return () => cancelAnimationFrame(frame);
    }
    was.current = approved;
  }, [approved]);
  if (!approved) return <div className={`stamp stamp-approval is-waiting ${className}`}>
    <svg viewBox="0 0 260 104" role="img" aria-label="Stamp space: not approved yet">
      <rect x="4" y="4" width="252" height="96" fill="none" stroke="currentColor" strokeWidth="2" strokeDasharray="7 6" />
      <text className="stamp-text" x="130" y="48" textAnchor="middle">NOT APPROVED YET</text>
      <text className="stamp-text stamp-small" x="130" y="72" textAnchor="middle">YOUR STAMP GOES HERE</text>
    </svg>
  </div>;
  return <div className={`stamp stamp-approval${armed ? " is-armed" : ""} ${className}`}>
    <svg viewBox="0 0 260 104" role="img" aria-label="Stamp: Approved by you">
      <defs><filter id={`${id}r`} x="-5%" y="-5%" width="110%" height="110%"><feTurbulence type="fractalNoise" baseFrequency=".9" numOctaves="2" seed="11" result="n" /><feColorMatrix in="n" type="matrix" values="0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 -2.1 1.95" result="m" /><feComposite in="SourceGraphic" in2="m" operator="in" /></filter></defs>
      <g filter={`url(#${id}r)`}>
        <rect x="4" y="4" width="252" height="96" fill="none" stroke="currentColor" strokeWidth="5" /><rect x="12" y="12" width="236" height="80" fill="none" stroke="currentColor" strokeWidth="1.5" />
        <text className="stamp-big" x="130" y="55" textAnchor="middle" textLength="214" lengthAdjust="spacingAndGlyphs">APPROVED</text>
        <text className="stamp-text" x="130" y="80" textAnchor="middle">BY YOU · PROOF OK</text>
      </g>
    </svg>
  </div>;
}
