import Link from "next/link";
import { Tee } from "@/components/home/tee";
import { LinkButton } from "@/components/link-button";
import { Button } from "@/components/ui/button";
import { privatePageMetadata } from "@/lib/seo/metadata";
export const metadata = privatePageMetadata("Cart");

function Slot({ children }: { children: string }) {
  return <span className="slot">[ {children} ]<span className="sr-only"> not set yet</span></span>;
}

// Bag preview. Nothing here holds a selection, a price or a payment; every money and delivery figure is a visible slot.
export default function Cart() {
  return <section className="bag-page">
    <div className="bag-head">
      <p className="meta">Bag · preview</p>
      <h1 className="display d2">THE CART,<br />{" "}COMING LATER.</h1>
      <p className="lede">Cart and checkout are unavailable. No selections, prices, payments or orders are connected.</p>
    </div>
    <div className="bag-grid">
      <div className="bag-lines">
        <h2 className="meta">In your bag</h2>
        <div className="bag-empty">
          <div className="bag-empty-fig"><Tee zone="line" label="Black oversized T-shirt, front, with an empty print zone" /></div>
          <div className="bag-empty-copy">
            <p className="display d3">Nothing here yet.</p>
            <p>A bag will hold shirts whose proof you approved. Each line keeps its size, its print side and the exact version you signed off.</p>
            <div className="bag-ctas"><LinkButton href="/customize">Start designing</LinkButton><Link className="button button-outline" href="/products/black-oversized-tshirt">See the shirt</Link></div>
          </div>
        </div>
      </div>
      <aside className="bag-sum" aria-labelledby="bag-sum">
        <h2 className="meta" id="bag-sum">Summary</h2>
        <dl className="bag-rows">
          <div><dt>Subtotal</dt><dd><Slot>price</Slot></dd></div>
          <div><dt>Delivery</dt><dd><Slot>rate and estimate</Slot></dd></div>
          <div><dt>Duties and taxes</dt><dd><Slot>wording to come</Slot></dd></div>
          <div className="bag-total"><dt>Total</dt><dd><Slot>total</Slot></dd></div>
        </dl>
        <Button disabled aria-describedby="bag-off">Checkout unavailable</Button>
        <p className="meta bag-note" id="bag-off">Payments are not switched on. Nothing is charged, ordered or printed from this screen.</p>
        <p className="meta bag-note">Every order is checked by a person against your approved proof before it is printed.</p>
      </aside>
    </div>
  </section>;
}
