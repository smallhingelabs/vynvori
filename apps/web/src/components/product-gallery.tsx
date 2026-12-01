"use client";
import Image from "next/image";
import { useState } from "react";
import { Tee } from "@/components/home/tee";

// Product gallery: front, back, the illustrative campaign photo, and an honest slot for the real close-up.
const VIEWS = [
  { id: "front", label: "Front" }, { id: "back", label: "Back" },
  { id: "worn", label: "Worn, illustrative" }, { id: "close", label: "Close-up, to come" },
] as const;
type View = (typeof VIEWS)[number]["id"];

function Main({ view }: { view: View }) {
  if (view === "front" || view === "back") return <Tee side={view} zone="line" preload={view === "front"} label={`The blank black oversized T-shirt, ${view}, with the print zone marked`} />;
  if (view === "worn") return <Image src="/assets/campaign.png" width={1536} height={1024} sizes="(max-width: 1020px) 100vw, 55vw" className="pdp-photo" alt="Illustrative campaign concept: three people in black oversized tees with an ivory ring-and-arches print" />;
  return <p className="pdp-pending"><span className="slot">[ real close-up photo ]<span className="sr-only"> not set yet</span></span><span className="meta muted">A photo of the real fabric and print goes here once the supplier is confirmed.</span></p>;
}

export function ProductGallery() {
  const [view, setView] = useState<View>("front");
  return <div className="pdp-gallery">
    <div className="pdp-main"><Main view={view} /></div>
    <div className="pdp-thumbs" role="group" aria-label="Product views">
      {VIEWS.map(v => <button key={v.id} type="button" className="pdp-thumb" aria-pressed={view === v.id} onClick={() => setView(v.id)}>
        <span className="pdp-thumb-fig" aria-hidden="true">{v.id === "front" || v.id === "back" ? <Tee side={v.id} zone="none" label="" /> : v.id === "worn" ? <Image src="/assets/campaign.png" width={1536} height={1024} sizes="160px" alt="" /> : <span className="pdp-thumb-empty">?</span>}</span>
        <span className="meta">{v.label}</span>
      </button>)}
    </div>
  </div>;
}
