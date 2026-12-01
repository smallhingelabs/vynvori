import Image from "next/image";
import Link from "next/link";
import { HeroSlot } from "@/components/home/hero-slot";
import { CheckedStamp } from "@/components/home/stamp";
import { BrandSymbol } from "@/components/home/symbol";
import { HOUSE_ART, Tee } from "@/components/home/tee";
import { JsonLdScripts, organizationJsonLd, websiteJsonLd } from "@/lib/seo/json-ld";
import { publicPageMetadata } from "@/lib/seo/metadata";

export const metadata = publicPageMetadata("/");

// Missing values stay visible as slots (AGENTS.md: no invented prices, measurements, fabric weights or policies).
function Slot({ children }: { children: string }) {
  return <span className="slot">[ {children} ]<span className="sr-only"> not set yet</span></span>;
}
const Crops = () => <><i className="crop c1" aria-hidden="true" /><i className="crop c2" aria-hidden="true" /><i className="crop c3" aria-hidden="true" /><i className="crop c4" aria-hidden="true" /></>;

export default function Home() {
  const [rupture, orbit, chromatic] = HOUSE_ART;
  return <>
    {/* Organization and WebSite data appear only once a public origin is set; until then this renders nothing. */}
    <JsonLdScripts blocks={[organizationJsonLd(), websiteJsonLd()]} />
    <section className="hs" aria-labelledby="hs-h">
      <div className="hs-copy">
        <p className="meta hs-eyebrow">Black oversized tee<i aria-hidden="true" />Your art<i aria-hidden="true" />Made in Dhaka</p>
        <h1 className="display d1" id="hs-h">The piece<br />{" "}nobody<br />{" "}else has.</h1>
        <p className="lede">Put your own art on a black oversized tee. You approve the proof, and a person checks the print before it ships.</p>
        <div className="cta-row hs-ctas"><Link className="button button-primary btn-lg" href="/customize">Start designing</Link><Link className="text-link" href="/studio">or describe it in the AI Studio</Link></div>
        <p className="meta muted">Private preview. Designing and ordering open in a later release.</p>
      </div>
      <HeroSlot />
    </section>

    <section className="sec how" aria-labelledby="how-h">
      <header className="sec-h"><p className="meta">How it works</p><h2 className="display d2" id="how-h">Three steps. One of them is ours.</h2></header>
      <ol className="strip"><Crops />
        <li><span className="meta step-n">01</span><div className="strip-fig"><div className="mini-zone"><svg className="zone-line" aria-hidden="true"><rect x="0.5" y="0.5" width="100%" height="100%" /></svg><Image src={rupture.src} alt="" width={600} height={800} /></div></div><h3>Drop your art</h3><p>A PNG, JPEG or WebP. It snaps into the print zone and you move it until it sits right.</p></li>
        <li><span className="meta step-n">02</span><div className="strip-fig"><div className="mini-proof"><Image src={orbit.src} alt="" width={600} height={800} /><span className="proof-bar" aria-hidden="true"><i /><i /><i /><i /><i /><i /></span></div></div><h3>Approve the proof</h3><p>You see exactly what we print. Nothing is made until you say so.</p></li>
        <li><span className="meta step-n">03</span><div className="strip-fig"><CheckedStamp /></div><h3>A person checks it</h3><p>Someone in Dhaka compares the print with your proof before your shirt ships.</p></li>
      </ol>
    </section>

    <section className="sec house" aria-labelledby="house-h">
      <header className="sec-h sec-h-row"><div><p className="meta">House designs <span className="slot-tag">Samples. Final designs to come</span></p><h2 className="display d2" id="house-h">A few from us.</h2></div><Link className="text-link" href="/products/black-oversized-tshirt">See the shirt</Link></header>
      <div className="house-grid">
        <figure className="house-lg"><Image src="/assets/campaign.png" width={1536} height={1024} sizes="(max-width: 1020px) 100vw, 58vw" alt="Illustrative campaign concept: three people in black oversized tees with an ivory ring-and-arches print" /><figcaption className="cap"><b>{rupture.name}</b><span className="meta">Back print · one colour</span><span className="meta">Illustrative campaign concept</span></figcaption></figure>
        {[orbit, chromatic].map(art => <figure key={art.name} className="house-sm"><div className="house-fig"><Tee art={art} zone="none" /></div><figcaption className="cap"><b>{art.name}</b><span className="meta">Front print · {art === chromatic ? "full colour" : "one colour"}</span><Slot>price</Slot></figcaption></figure>)}
      </div>
    </section>

    <section className="sec blank" aria-labelledby="blank-h">
      <div className="blank-fig"><Tee side="back" zone="none" label="The blank black oversized T-shirt, back, with chest and length marked A and B" /><i className="dim dim-a" aria-hidden="true"><b>A</b></i><i className="dim dim-b" aria-hidden="true"><b>B</b></i></div>
      <div className="blank-copy"><p className="meta">The blank</p><h2 className="display d2" id="blank-h">One shirt.<br />{" "}Yours to finish.</h2>
        <table className="spec"><caption className="sr-only">The blank shirt</caption><tbody>
          <tr><th scope="row">Fit</th><td>Oversized, dropped shoulder</td></tr><tr><th scope="row">Colour</th><td>Black</td></tr>
          <tr><th scope="row">Fabric</th><td><Slot>weight, on trial</Slot></td></tr><tr><th scope="row">A · chest</th><td><Slot>per size</Slot></td></tr>
          <tr><th scope="row">B · length</th><td><Slot>per size</Slot></td></tr><tr><th scope="row">Print</th><td>DTF transfer, front or back</td></tr>
          <tr><th scope="row">Made in</th><td>Dhaka, Bangladesh</td></tr><tr><th scope="row">Photo</th><td><Slot>real close-up to come</Slot></td></tr>
        </tbody></table>
        <Link className="text-link" href="/products/black-oversized-tshirt">See it as a product</Link></div>
    </section>

    <section className="sec promise" aria-labelledby="pr-h">
      <div><p className="meta">The promise</p><h2 className="display d2" id="pr-h">You approve it.<br />{" "}A person checks it.<br />{" "}Wrong? We reprint it.</h2></div>
      <div className="promise-side"><CheckedStamp className="promise-stamp" /><p>Custom pieces can&apos;t come back for a change of mind. If the mistake is ours, the reprint is too.</p><p><Slot>policy text</Slot></p></div>
    </section>

    <section className="sec band studio-band" aria-labelledby="band-h">
      <div className="band-copy"><p className="meta">AI Studio</p><h2 className="display d2" id="band-h">No art yet?<br />{" "}Describe it.</h2><p className="lede">Say what&apos;s in your head. You get three directions, pick one, and it goes on the shirt.</p>
        <div className="cta-row"><Link className="button button-outline btn-lg" href="/studio">Open the Studio</Link><span className="meta muted">Paid. Not switched on yet. <Slot>package price</Slot></span></div></div>
      <div className="band-dirs" aria-hidden="true">{HOUSE_ART.map((art, i) => <div className="dir-sheet" key={art.name}><Crops /><Image src={art.src} alt="" width={600} height={800} /><p className="meta">Direction {i + 1}</p></div>)}</div>
    </section>

    <section className="sec story" aria-labelledby="story-h">
      <div className="story-mark"><BrandSymbol accentDiamond /></div>
      <div><p className="meta">Brand story</p><h2 className="display d3" id="story-h">The missing piece.</h2><p className="lede">Every wardrobe has a gap: the one piece that would say it properly, and nobody sells it. The diamond in our mark is that piece dropping into place. The figure with its arms up is you, wearing it.</p></div>
    </section>
  </>;
}
