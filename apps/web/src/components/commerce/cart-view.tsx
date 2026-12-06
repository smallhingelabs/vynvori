"use client";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { Tee } from "@/components/home/tee";
import { Button } from "@/components/ui/button";
import {
  BAG_STORAGE_KEY, EMPTY_BAG, deriveCartState, formatMoney, parseBag, shortVersion,
  type Bag, type BagLine, type CartCapabilities, type CartState, type Tender,
} from "./cart-model";
import type { CardHandle } from "@/lib/commerce/card-sdk";
import { CardForm } from "./card-form";
import { PaymentPanel, usePayment, type PaymentControl } from "./payment-panel";
import type { CartSummary } from "./cart-flow";
import { DeliveryPanel, summaryMoney, useCheckoutFlow, type CheckoutFlow } from "./delivery-panel";
import { PAGE_CALLS } from "./cart-sync";

/**
 * M4 S11 open-gate cart (plan S11). Rendered only when the D14 gate is open (the page decides on the server); with the gate closed
 * the page is the preview, byte for byte. Every state comes from `deriveCartState`. Money the server has not supplied (delivery,
 * duties and taxes) is always a visible slot. A placed order discloses the QA hold: paid is not approved to print.
 */
function Slot({ children }: { children: string }) {
  return <span className="slot"><span aria-hidden="true">[ {children} ]</span><span className="sr-only">{children}: not set yet</span></span>;
}

const TENDER_LABEL: Record<Tender, string> = { card: "Card", ctokens: "ctokens" };
const SIGN_IN: Record<"AUTH_REQUIRED" | "REAUTH_REQUIRED" | "COMMERCE_SETUP_REQUIRED", string> = {
  AUTH_REQUIRED: "Sign in to see your bag.",
  REAUTH_REQUIRED: "Your sign-in needs to be confirmed again before checkout.",
  COMMERCE_SETUP_REQUIRED: "Finish setting up your account before checkout.",
};

/** The line price shows only in a ready bag and only for a quote that has not expired; otherwise it is a slot. */
function Line({ line, expired, priced }: { line: BagLine; expired: boolean; priced: boolean }) {
  const { quote } = line;
  return <li className="bag-line">
    <div className="bag-line-fig"><Tee zone="line" label={`Proof preview of your shirt, version ${shortVersion(quote.compositionVersionId)}`} /></div>
    <div className="bag-line-copy">
      <p className="display d3">Your design</p>
      <dl className="bag-rows">
        <div><dt>Size</dt><dd>{line.sizeLabel ?? <Slot>size</Slot>}</dd></div>
        <div><dt>Print zones</dt><dd>{quote.zones.join(", ")}</dd></div>
        <div><dt>Version</dt><dd><code>{shortVersion(quote.compositionVersionId)}</code></dd></div>
        <div><dt>Price</dt><dd>{priced && !expired ? formatMoney({ amountMinor: quote.unitPriceMinor, currency: quote.currency }) : <Slot>price</Slot>}</dd></div>
      </dl>
      {expired && <p className="meta">This price has expired. Open your proof again to get a new one.</p>}
      <Link className="button button-outline" href={`/customize/${line.compositionId}/review?versionId=${quote.compositionVersionId}`} aria-label={`View the approved proof, version ${shortVersion(quote.compositionVersionId)}`}>View the approved proof</Link>
    </div>
  </li>;
}

type CardSlot = Readonly<{ clientSecret: string | null; onHandle: (handle: CardHandle | null) => void }>;
function Summary({ state, onTender, tender, payment, flow = null, card = null }: { state: CartState; tender: Tender | null; onTender: (tender: Tender) => void; payment: PaymentControl | null; flow?: CheckoutFlow | null; card?: CardSlot | null }) {
  const ready = state.kind === "ready" ? state : null;
  // A choice counts only while the server still offers it.
  const chosen = ready && tender !== null && ready.tenders.includes(tender) ? tender : null;
  const reason = !ready ? "Checkout is not available for this bag yet."
    : ready.checkout === "no_delivery" ? "Delivery options for your region are not set up yet."
    : ready.checkout === "no_tender" ? "Payment methods are not set up yet."
    : chosen === null ? "Choose how to pay."
    : flow && flow.phase.kind !== "confirm" ? "Set your delivery to see the total." : null;
  // Payments P5b-1: the button acts only on a confirmed ctokens figure set the server gave, and only once per attempt.
  const live = reason === null && payment !== null && payment.payable;
  const pending = payment?.phase.kind === "paying" || payment?.phase.kind === "checking";
  // M4 S11b-2: figures shown here come only from the server's cart summary. Delivery, taxes and the total show once delivery is set.
  const summary: CartSummary | null = ready && flow && (flow.phase.kind === "delivery" || flow.phase.kind === "saving_delivery" || flow.phase.kind === "confirm") ? flow.phase.summary : null;
  const money = summary ? summaryMoney(summary) : null;
  const confirmed = ready !== null && flow?.phase.kind === "confirm";
  return <aside className="bag-sum" aria-labelledby="bag-sum">
    <h2 className="meta" id="bag-sum">Summary</h2>
    <dl className="bag-rows">
      <div><dt>Subtotal</dt><dd>{money ? formatMoney(money.items) : ready?.subtotal ? formatMoney(ready.subtotal) : <Slot>price</Slot>}</dd></div>
      <div><dt>Delivery</dt><dd>{confirmed ? formatMoney(money!.delivery) : <Slot>rate and estimate</Slot>}</dd></div>
      <div><dt>Duties and taxes</dt><dd>{confirmed ? formatMoney(money!.taxes) : <Slot>wording to come</Slot>}</dd></div>
      <div className="bag-total"><dt>Total</dt><dd>{confirmed ? formatMoney(money!.total) : <Slot>total</Slot>}</dd></div>
    </dl>
    {ready && ready.sandbox && <p className="meta bag-note">Sandbox checkout: a test payment only. No real money moves.</p>}
    {ready && ready.tenders.length > 0
      ? <fieldset className="bag-tenders">
        <legend className="meta">Pay with</legend>
        {ready.tenders.map(option => <label key={option}><input type="radio" name="tender" value={option} checked={chosen === option} onChange={() => onTender(option)} /> {TENDER_LABEL[option]}</label>)}
      </fieldset>
      : <p className="meta bag-note">Pay with: <Slot>payment methods</Slot></p>}
    {ready && ready.checkout === "allowed" && flow && <DeliveryPanel flow={flow} locked={pending} />}
    {chosen === "card" && card && <CardForm clientSecret={card.clientSecret} onHandle={card.onHandle} />}
    {payment && <PaymentPanel phase={payment.phase} onCheckAgain={payment.checkAgain} />}
    {/* aria-disabled, not disabled: the button stays in the tab order and announces why it does nothing. */}
    {live && payment.phase.kind === "ctokens_ready"
      ? <Button onClick={payment.pay}>Pay {new Intl.NumberFormat("en").format(payment.phase.figures.totalCtokens)} ctokens</Button>
      : live && payment.phase.kind === "card_ready"
      ? <Button onClick={payment.pay}>Pay by card</Button>
      : <><Button aria-disabled="true" aria-describedby="bag-off" onClick={event => event.preventDefault()}>Place order</Button>
        <p className="meta bag-note" id="bag-off">{pending ? "Your payment is in progress." : reason ?? "Placing an order is not connected yet."}</p></>}
    <p className="meta bag-note">Every order is checked by a person against your approved proof before it is printed.</p>
  </aside>;
}

/** Presentational: one derived state, no network. Exported for the component-state tests. */
export function CartStateView({ state, tender = null, onTender = () => {}, onRetry, payment = null, flow = null, card = null }: { state: CartState; tender?: Tender | null; onTender?: (tender: Tender) => void; flow?: CheckoutFlow | null; onRetry?: () => void; payment?: PaymentControl | null; card?: CardSlot | null }) {
  if (state.kind === "order_placed") return <section className="bag-page" aria-labelledby="bag-h">
    <div className="bag-head">
      <p className="meta">Bag · order placed</p>
      <h1 className="display d2" id="bag-h">ORDER PLACED.</h1>
      <p className="lede">Your order reference is <code>{state.orderId}</code>.</p>
      <p>Paid is not approved to print. A person checks your order against the proof you approved before anything is printed, and you hear from us if something needs your answer.</p>
      <Link className="button button-outline" href="/account">Go to your account</Link>
    </div>
  </section>;
  const lines = "lines" in state ? state.lines : [];
  const expired = state.kind === "quote_expired" ? new Set(state.expired) : new Set<string>();
  const notice = state.kind === "region_unavailable" ? "Checkout is not available in your region yet."
    : state.kind === "price_unavailable" ? "Prices are unavailable right now, so this bag cannot check out."
    : state.kind === "quote_expired" ? "A price in your bag has expired."
    : state.kind === "sign_in" ? SIGN_IN[state.reason]
    : state.kind === "unavailable" ? "The bag is unavailable right now." : null;
  return <section className="bag-page" aria-labelledby="bag-h">
    <div className="bag-head">
      <p className="meta">Bag</p>
      <h1 className="display d2" id="bag-h">YOUR BAG.</h1>
      {notice && <p className="lede">{notice}</p>}
      {state.kind === "sign_in" && <Link className="button button-primary" href="/account">Sign in</Link>}
      {state.kind === "unavailable" && state.retryable && onRetry && <Button variant="outline" onClick={onRetry}>Try again</Button>}
    </div>
    <div className="bag-grid">
      <div className="bag-lines">
        <h2 className="meta">In your bag</h2>
        {state.kind === "sign_in" || state.kind === "unavailable"
          ? <p className="meta">Your bag shows here once it can be read.</p>
          : lines.length === 0
          ? <div className="bag-empty"><div className="bag-empty-copy">
            <p className="display d3">Nothing here yet.</p>
            <p>A bag holds shirts whose proof you approved. Each line keeps its size, its print zones and the exact version you signed off.</p>
            <Link className="button button-primary" href="/customize">Start designing</Link>
          </div></div>
          : <ul className="bag-line-list">{lines.map(line => <Line key={line.quote.quoteId} line={line} expired={expired.has(line.quote.quoteId)} priced={state.kind === "ready"} />)}</ul>}
      </div>
      <Summary state={state} tender={tender} onTender={onTender} payment={payment} flow={flow} card={card} />
    </div>
  </section>;
}

/**
 * The container: reads the bag the browser kept and derives the state. It makes no network call in S11: the cart contents, delivery
 * options and tenders have no server source yet, and a placed order is shown only from the server's own answer to placing it, which a
 * later step wires (never from what the browser stored). Until the bag is read it shows a busy page, never the empty bag. The clock is
 * re-read when the tab returns and when the earliest quote expires, so an expired price never stays ready.
 */
export function CartView({ capabilities, storefrontId }: { capabilities: CartCapabilities; storefrontId: string }) {
  const [bag, setBag] = useState<Bag | null>(null);
  const [tender, setTender] = useState<Tender | null>(null);
  const [now, setNow] = useState(0);
  const [cardHandle, setCardHandle] = useState<CardHandle | null>(null);
  useEffect(() => {
    const load = (again: boolean) => {
      let stored: string | null = null;
      try { stored = window.sessionStorage.getItem(BAG_STORAGE_KEY); }
      catch { if (again) { setNow(Date.now()); return; } /* storage blocked: an empty bag, and a later re-read keeps the bag in hand (react review M4) */ }
      setBag(parseBag(stored, storefrontId)); setNow(Date.now());
    };
    const onVisible = () => { if (document.visibilityState === "visible") load(true); };
    load(false);
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [storefrontId]);
  useEffect(() => {
    if (!bag || bag.lines.length === 0) return;
    let timer = 0;
    // Wakes at each quote's expiry in turn, so the next expired line is never left showing as ready.
    const arm = () => {
      const current = Date.now(), upcoming = bag.lines.map(line => Date.parse(line.quote.expiresAt)).filter(at => at > current);
      if (upcoming.length === 0) return;
      timer = window.setTimeout(() => { setNow(Date.now()); arm(); }, Math.min(Math.min(...upcoming) - current + 50, 2 ** 31 - 1));
    };
    arm();
    return () => window.clearTimeout(timer);
  }, [bag]);
  const state = bag ? deriveCartState({ bag, capabilities, failure: null, now }) : null;
  const ready = state?.kind === "ready" && state.checkout === "allowed" ? state : null;
  const chosenTender = ready && tender !== null && ready.tenders.includes(tender) ? tender : null;
  // M4 S11b-2: the server cart, its lines and its delivery come from the flow; a placed order only from the server's own answer.
  const [placed, setPlaced] = useState<string | null>(null);
  const onBag = useCallback((next: Bag) => setBag(next), []);
  // While a payment is in progress the delivery step cannot restart (react review HIGH-2); read through a ref, set after usePayment.
  const paying = useRef(false);
  const locked = useCallback(() => paying.current, []);
  const flow = useCheckoutFlow({ bag: bag ?? EMPTY_BAG, tender: chosenTender, onBag, onPlaced: setPlaced, locked });
  // A sent checkout kept for this bag's cart (after a reload) resumes as "checking" with its own key and total; the delivery step must
  // not open a new payment session first, which would replace the one that may already be authorized (payments thread, 2026-12-06).
  const resumable = ready !== null && !!bag?.cartId && PAGE_CALLS.attemptKept(bag.cartId);
  // Payments P5b-1: payment starts only once delivery is set and the server's totals are read back (flow phase "confirm").
  const payment = usePayment({
    cartId: ready && (flow.phase.kind === "confirm" || resumable) ? bag!.cartId : null,
    quoteIds: ready ? ready.lines.map(line => line.quote.quoteId) : [],
    // M4 S11c: the confirmed total is the server cart summary's own total, read after delivery was set (S11b-2).
    total: ready && flow.phase.kind === "confirm" ? { amountMinor: flow.phase.summary.totalMinor, currency: flow.phase.summary.currencyCode } : null,
    // The tender the payment session was opened for (the flow falls back to delivery if the choice changes).
    tender: ready && flow.phase.kind === "confirm" && ready.tenders.includes(flow.phase.tender as Tender) ? flow.phase.tender as Tender : null,
    card: cardHandle,
  });
  paying.current = payment?.phase.kind === "paying" || payment?.phase.kind === "checking";
  if (!bag) return <section className="bag-page" aria-labelledby="bag-h" aria-busy="true">
    <div className="bag-head"><p className="meta">Bag</p><h1 className="display d2" id="bag-h">YOUR BAG.</h1><p className="lede">Reading your bag.</p></div>
  </section>;
  // A placed order shows only from the server's own answer to placing it.
  if (payment?.phase.kind === "paid") return <CartStateView state={{ kind: "order_placed", orderId: payment.phase.orderId }} />;
  if (placed) return <CartStateView state={{ kind: "order_placed", orderId: placed }} />;
  // P5b-2: the card form opens only with the client secret the payment step answered for this cart (page state only, never stored).
  const clientSecret = flow.phase.kind === "confirm" ? flow.phase.cardClientSecret : null;
  return <CartStateView state={state!} tender={tender} onTender={setTender} payment={payment} flow={ready ? flow : null} card={{ clientSecret, onHandle: setCardHandle }} />;
}
