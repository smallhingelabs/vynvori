"use client";
import Image from "next/image";
import { useEffect, useRef, useState } from "react";
import { Slot } from "@/components/sections/shared";
import { PartsTee } from "./parts";

type Art = { src: string; width: number; height: number; alt: string };
const LABELS = ["Front", "Print, close", "Back", "Real print photo", "On a person"] as const;

// Pictures of one part: the drawn tee front, the print close up, the blank back, and two honest slots for photos that do
// not exist yet. A swipeable row on touch; thumbnails and the left and right arrow keys move it everywhere.
export function SkinGallery({ art, partNo, label }: { art: Art; partNo: string; label: string }) {
  const track = useRef<HTMLDivElement>(null), [current, setCurrent] = useState(0);
  useEffect(() => {
    const el = track.current; if (!el) return;
    let frame = 0;
    const mark = () => { cancelAnimationFrame(frame); frame = requestAnimationFrame(() => setCurrent(Math.round(el.scrollLeft / Math.max(el.clientWidth, 1)))); };
    el.addEventListener("scroll", mark, { passive: true });
    return () => { cancelAnimationFrame(frame); el.removeEventListener("scroll", mark); };
  }, []);
  const go = (index: number) => {
    const el = track.current; if (!el) return;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    // scrollTo, never scrollIntoView: it must not move the page.
    el.scrollTo({ left: Math.min(Math.max(index, 0), LABELS.length - 1) * el.clientWidth, behavior: reduced ? "auto" : "smooth" });
  };
  return <div className="ms-gal">
    {/* The scrollable row takes focus so the arrow keys can move it. */}
    <div className="ms-gal-track" ref={track} tabIndex={0} role="group" aria-roledescription="carousel" aria-label={`Pictures of ${partNo}. Left and right arrow keys move between them.`}
      onKeyDown={event => { if (event.key === "ArrowRight" || event.key === "ArrowLeft") { event.preventDefault(); go(current + (event.key === "ArrowRight" ? 1 : -1)); } }}>
      <figure className="ms-gal-slide"><PartsTee art={art} label={label} sizes="(max-width: 820px) 80vw, 40vw" preload /><figcaption className="ms-gal-cap ms-mono muted">front · placeholder art</figcaption></figure>
      <figure className="ms-gal-slide is-detail"><Image className="ms-print" src={art.src} width={art.width} height={art.height} alt={`Print: ${art.alt}`} sizes="(max-width: 820px) 80vw, 40vw" /><figcaption className="ms-gal-cap ms-mono">print, close · placeholder art</figcaption></figure>
      <figure className="ms-gal-slide"><PartsTee back label="Black tee, back. Blank." /><figcaption className="ms-gal-cap ms-mono muted">back · blank</figcaption></figure>
      <figure className="ms-gal-slide is-ph"><div className="ms-ph"><span className="meta">Real print photo</span><Slot>phone, direct flash, close enough to see the ink</Slot></div></figure>
      <figure className="ms-gal-slide is-ph"><div className="ms-ph"><span className="meta">On a person</span><Slot>somewhere ordinary: a desk, a LAN table</Slot></div></figure>
    </div>
    <div className="ms-gal-thumbs">{LABELS.map((name, index) => <button key={name} type="button" className={index === 1 ? "t-detail" : index > 2 ? "t-ph" : undefined} aria-label={`Show picture ${index + 1} of ${LABELS.length}: ${name}`} aria-current={current === index} onClick={() => go(index)}>
      {index === 0 ? <PartsTee art={art} sizes="80px" /> : index === 1 ? <Image src={art.src} width={art.width} height={art.height} alt="" sizes="80px" /> : index === 2 ? <PartsTee back /> : <span aria-hidden="true">{index === 3 ? "real print" : "on a person"}</span>}
    </button>)}</div>
  </div>;
}
