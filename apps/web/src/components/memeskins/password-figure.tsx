"use client";
import Image from "next/image";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { dragProgress, PEEL_COMMIT, stripFold } from "@/lib/strip-peel";

type Print = { image: { src: string; width: number; height: number; alt: string }; partNo: string; name: string; figure: string; explain: string; href?: string | undefined };
type Strip = { title: string; hint: string; tab: string; label: string; sealedCaption: string };

const STORE_KEY = "ms-peeled";
const reducedMotion = () => typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
const easeInOut = (k: number) => (k < 0.5 ? 2 * k * k : 1 - (-2 * k + 2) ** 2 / 2);

// The home opener: one house print with a "password required" strip across its lower half.
// The strip comes off by tap, by keyboard (it is a button) or by dragging it to the left. With reduced motion it fades.
// The whole print is always described to assistive technology; the strip only hides it visually.
// Once peeled it stays off for the browser session. Nothing here saves, prices or orders anything.
export function PasswordFigure({ print, strip }: { print: Print; strip: Strip }) {
  const [peeled, setPeeled] = useState(false);
  const button = useRef<HTMLButtonElement>(null), front = useRef<HTMLSpanElement>(null), flap = useRef<HTMLSpanElement>(null), caption = useRef<HTMLParagraphElement>(null);
  const state = useRef({ p: 0, busy: false, raf: 0, releasedAt: 0, hadFocus: false, drag: null as null | { id: number; x: number; width: number; moved: boolean } });

  useEffect(() => {
    try { if (window.sessionStorage.getItem(STORE_KEY) === "1") setPeeled(true); } catch { /* storage may be unavailable */ }
    const st = state.current;
    return () => cancelAnimationFrame(st.raf);
  }, []);

  const draw = useCallback((p: number) => {
    const el = button.current, f = front.current, fl = flap.current; if (!el || !f || !fl) return;
    state.current.p = p;
    const fold = stripFold(el.offsetWidth, el.offsetHeight, p);
    if (!fold) { f.style.clipPath = ""; fl.style.visibility = "hidden"; return; }
    f.style.clipPath = fold.front;
    fl.style.visibility = "visible"; fl.style.clipPath = fold.flap; fl.style.transformOrigin = fold.origin; fl.style.transform = fold.matrix;
  }, []);

  const finish = useCallback(() => {
    state.current.hadFocus = document.activeElement === button.current;
    try { window.sessionStorage.setItem(STORE_KEY, "1"); } catch { /* fine */ }
    setPeeled(true);
  }, []);
  // Keyboard users who peeled the strip land on the caption that replaced it, not at the top of the page.
  useEffect(() => { if (peeled && state.current.hadFocus) { state.current.hadFocus = false; caption.current?.focus(); } }, [peeled]);

  const run = useCallback((to: number) => {
    const st = state.current, el = button.current; if (!el) return;
    const done = () => { st.busy = false; if (to >= 1) finish(); };
    st.busy = true;
    if (reducedMotion()) {
      if (to < 1) { draw(0); done(); return; }
      const fade = el.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 150, fill: "forwards" });
      fade.onfinish = done; fade.oncancel = done; return;
    }
    const from = st.p, start = performance.now(), duration = to >= 1 ? 380 * Math.max(0.45, 1 - from) : 200;
    const step = (now: number) => {
      const k = Math.min(Math.max((now - start) / duration, 0), 1);
      draw(from + (to - from) * easeInOut(k));
      if (k < 1) st.raf = requestAnimationFrame(step); else done();
    };
    st.raf = requestAnimationFrame(step);
  }, [draw, finish]);

  const onDown = (e: React.PointerEvent<HTMLButtonElement>) => {
    const st = state.current; if (st.busy || e.button > 0) return;
    st.drag = { id: e.pointerId, x: e.clientX, width: e.currentTarget.offsetWidth, moved: false };
  };
  const onMove = (e: React.PointerEvent<HTMLButtonElement>) => {
    const d = state.current.drag; if (!d || e.pointerId !== d.id || reducedMotion()) return;
    const pulled = d.x - e.clientX;
    if (!d.moved && Math.abs(pulled) < 8) return;
    if (!d.moved) { d.moved = true; try { e.currentTarget.setPointerCapture(d.id); } catch { /* fine */ } e.currentTarget.classList.add("is-drag"); }
    draw(dragProgress(pulled, d.width));
  };
  const onUp = (e: React.PointerEvent<HTMLButtonElement>) => {
    const st = state.current, d = st.drag; if (!d) return;
    st.drag = null; e.currentTarget.classList.remove("is-drag");
    if (!d.moved) return;
    st.releasedAt = Date.now();
    run(st.p >= PEEL_COMMIT ? 1.04 : 0);
  };
  // A click is a tap, Enter or Space. The click a browser sends right after a drag is ignored.
  const onClick = () => { const st = state.current; if (st.busy || Date.now() - st.releasedAt < 400) return; run(1.04); };

  return <div className={`ms-hero-art${peeled ? " is-peeled" : ""}`}>
    <div className="ms-hero-fig">
      <div className="ms-chest" id="ms-hero-print">
        <span className="ms-chest-l ms-mono">{print.figure}</span><span className="ms-chest-r ms-mono">{print.partNo}</span>
        <Image className="ms-print" src={print.image.src} width={print.image.width} height={print.image.height} alt={`Print: ${print.image.alt}`} sizes="(max-width: 820px) 80vw, 480px" preload />
      </div>
      {peeled ? null : <button type="button" className="ms-strip" ref={button} aria-expanded={false} aria-controls="ms-hero-print" aria-label={strip.label} onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={onUp} onClick={onClick}>
        <span className="ms-strip-front" ref={front}><span className="ms-strip-txt"><span className="ms-strip-t">{strip.title}</span>{" "}<span className="ms-strip-s">{strip.hint}</span></span><span className="ms-strip-tab" aria-hidden="true">← {strip.tab}</span></span>
        <span className="ms-strip-flap" aria-hidden="true"><span className="ms-strip-flap-in" ref={flap} /></span>
      </button>}
    </div>
    {peeled
      ? <p className="ms-hero-cap ms-mono" ref={caption} tabIndex={-1}>{print.href
        ? <><Link className="ms-link" href={print.href}>{print.partNo} · {print.name}</Link><Link className="ms-link" href={`${print.href}#why`}>for the uninitiated <span aria-hidden="true">→</span></Link></>
        : <span>{print.partNo} · {print.name}</span>}<span className="ms-hero-explain">{print.explain}</span></p>
      : <p className="ms-hero-cap ms-mono"><span className="muted">{strip.sealedCaption}</span></p>}
    <p className="sr-only" aria-live="polite">{peeled ? `Revealed. ${print.image.alt}` : ""}</p>
  </div>;
}
