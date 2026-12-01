import Image from "next/image";
import type { ReactNode } from "react";

// The black oversized tee, cropped from the retained illustrative garment image (front on the left, back on the right).
// The crop box (754 x 810 px from x=7 / x=777, y=97) and the print zone are prototype measurements, not supplier geometry.
export type Art = { src: string; name: string; ratio: string };
export const HOUSE_ART: readonly [Art, Art, Art] = [
  { src: "/assets/arch-study.svg", name: "Rupture 01", ratio: "3 / 4" },
  { src: "/assets/orbit-study.svg", name: "Orbit study", ratio: "3 / 4" },
  { src: "/assets/chromatic-study.svg", name: "Chromatic study", ratio: "3 / 4" },
];

// preload: set only on the one tee that is the page's largest above-the-fold image (Largest Contentful Paint).
export function Tee({ side = "front", art, className = "", zone = "line", overlay, label, artKey, preload = false }: {
  side?: "front" | "back"; art?: Art | null; className?: string; zone?: "line" | "none"; overlay?: ReactNode; label?: string; artKey?: string | number; preload?: boolean;
}) {
  return <div className={`tee tee-${side} ${className}`}>
    <span className="tee-pic" role="img" aria-label={label ?? `Black oversized T-shirt, ${side}${art ? `, with ${art.name} printed on it` : ""}`}>
      <span className="tee-crop"><Image src="/assets/blank-garment.png" alt="" width={1536} height={1024} sizes="(max-width: 720px) 190vw, 90vw" className="tee-img" preload={preload} /></span>
      <span className={`zone${art ? "" : " is-empty"}${zone === "none" ? " no-line" : ""}`}>
        <svg className="zone-line" aria-hidden="true"><rect x="0.5" y="0.5" width="100%" height="100%" /></svg>
        <i className="crop c1" /><i className="crop c2" /><i className="crop c3" /><i className="crop c4" />
        {art ? <span key={artKey} className="art-wrap" style={{ aspectRatio: art.ratio }}><Image src={art.src} alt="" width={600} height={800} className="art" /></span> : null}
      </span>
    </span>
    {overlay ? <span className="zone zone-over">{overlay}</span> : null}
  </div>;
}
