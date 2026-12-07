"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import type { Tender } from "./cart-model";
import { checkoutAttempt, dropAttempt, keepAttempt, keptAttempt, readCartOrder, readCtokensFigures, validTotal, type CheckoutAttempt, type ConfirmedTotal } from "@/lib/commerce/checkout-client";
import type { CardHandle } from "@/lib/commerce/card-sdk";
import { afterFirstSend, canPay, cardPhase, checkoutPhase, ctokensPhase, orderReadPhase, startPhase, type PaymentPhase, type RefusalReason } from "./payment-model";

/**
 * Payments P5b-1 (ADR-0029 D1, D4, D5): the payment step of the open cart. Presentational `PaymentPanel` plus the `usePayment` hook
 * that drives it. Every figure shown is the server's (the ctokens total and the balance before and after); no limit, rate or price is
 * defined or shown here. Once a checkout was sent, an unclear answer is "we are checking your payment", never "failed": checking
 * again re-sends the same request with the same idempotency key, so it cannot pay twice.
 * Not here: the card form (P5b-2), the delivery step and the bag-to-cart wiring
 * (M4). The hook needs a server cart whose payment session the delivery step already opened; without a cart id it stays idle.
 */
const fmt = (value: number) => new Intl.NumberFormat("en").format(value);

const REFUSED: Record<RefusalReason, string> = {
  quote: "A price in your bag changed or expired. Nothing was charged. Open your proof again to get a new price.",
  total: "The total changed since you confirmed it. Nothing was charged. Review your bag and confirm again.",
  sign_in: "Sign in again to pay. Nothing was charged.",
  unavailable: "Payment is not available right now. Nothing was charged.",
};

export function PaymentPanel({ phase, onCheckAgain }: { phase: PaymentPhase; onCheckAgain?: () => void }) {
  switch (phase.kind) {
    case "card_form_pending":
      return <div className="bag-pay" role="status"><p className="meta bag-note">Card payment is not connected yet.</p></div>;
    case "card_ready":
      return phase.retry ? <div className="bag-pay" role="status"><p className="meta bag-note">The card was not charged. Check the details or use another card.</p></div> : null;
    case "card_checking":
      return <div className="bag-pay" role="status">
        <p className="meta bag-note">We are checking your card payment. Do not pay again.</p>
        {onCheckAgain && <Button variant="outline" onClick={onCheckAgain}>Check again</Button>}
      </div>;
    case "charged_no_order":
      return <div className="bag-pay" role="status">
        <p className="meta bag-note">Your card payment went through, but the order was not placed. Do not pay again: a person reviews every payment like this one.</p>
      </div>;
    case "ctokens_loading":
      return <div className="bag-pay" role="status" aria-busy="true"><p className="meta bag-note">Reading your ctokens balance.</p></div>;
    case "ctokens_ready":
    case "ctokens_insufficient": {
      const { totalCtokens, balanceCtokens, afterCtokens } = phase.figures;
      return <div className="bag-pay" role="status">
        <dl className="bag-rows">
          <div><dt>This order</dt><dd>{fmt(totalCtokens)} ctokens</dd></div>
          <div><dt>Your balance</dt><dd>{fmt(balanceCtokens)} ctokens</dd></div>
          {phase.kind === "ctokens_ready" && <div><dt>After paying</dt><dd>{fmt(afterCtokens)} ctokens</dd></div>}
        </dl>
        {phase.kind === "ctokens_insufficient" && <p className="meta bag-note">Your balance is not enough for this order. Choose another way to pay.</p>}
      </div>;
    }
    case "ctokens_over_limit":
      return <div className="bag-pay" role="status"><p className="meta bag-note">This order is over the ctokens spending limit. Choose another way to pay.</p></div>;
    case "tender_unavailable":
      return <div className="bag-pay" role="status"><p className="meta bag-note">This way to pay is not available for this bag. Nothing was charged.</p></div>;
    case "paying":
      return <div className="bag-pay" role="status" aria-busy="true"><p className="meta bag-note">Placing your order. Keep this page open.</p></div>;
    case "checking":
      return <div className="bag-pay" role="status">
        <p className="meta bag-note">We are checking your payment. Do not pay again: checking again can never charge you twice.</p>
        {onCheckAgain && <Button variant="outline" onClick={onCheckAgain}>Check again</Button>}
        <p className="meta bag-note">If it stays unclear, your order shows in your account once we have confirmed it.</p>
      </div>;
    case "paid":
      return <div className="bag-pay" role="status"><p className="meta bag-note">Paid. Your order reference is <code>{phase.orderId}</code>.</p></div>;
    case "refused":
      return <div className="bag-pay" role="status"><p className="meta bag-note">{REFUSED[phase.reason]}</p></div>;
  }
}

export type PaymentControl = Readonly<{ phase: PaymentPhase; pay: () => void; checkAgain: () => void; payable: boolean }>;

/**
 * Drives one cart's payment. `cartId` null (no server cart yet) or `tender` null keeps it idle.
 *  - One attempt (one Idempotency-Key) per pay press. It is kept in a ref and in this tab's session storage (checkout-client) before the first send, so a
 *    reload or remount while unclear comes back to "checking" with the same key, and a tender change cannot hide it.
 *  - Only the FIRST send's definite before-payment refusal releases the attempt. A re-check is read strictly (paid or checking).
 *  - While unclear, the order the cart became is read first (a GET that cannot pay): on a reload with a kept attempt, and before every
 *    "check again". A found order is paid; anything else leaves the page on checking and "check again" goes on to re-send the attempt.
 *  - Just before the first send the ctokens figures are read again; if the total changed, the new figures are shown and nothing is
 *    sent, so the customer pays only an amount they saw. (The server still re-checks caps at completion.)
 */
export function usePayment({ cartId, quoteIds, total, tender, card = null, fetchImpl }: { cartId: string | null; quoteIds: readonly string[]; total: ConfirmedTotal | null; tender: Tender | null; card?: CardHandle | null; fetchImpl?: typeof fetch }): PaymentControl | null {
  const [phase, setPhase] = useState<PaymentPhase | null>(null);
  const attempt = useRef<CheckoutAttempt | null>(null);
  const busy = useRef(false);
  /** Set from the moment a card confirmation starts until it is known to have charged nothing: pins the page like an attempt. */
  const cardStarted = useRef(false);
  // The page passes no fetchImpl and gets the global; tests pass a fake. Resolved per call so the hooks' inputs stay the props.
  const resolveFetch = useCallback((): typeof fetch | null => fetchImpl ?? (typeof fetch === "function" ? fetch.bind(globalThis) : null), [fetchImpl]);

  useEffect(() => {
    const doFetch = resolveFetch();
    if (cardStarted.current || (attempt.current && attempt.current.cartId === cartId)) return;
    attempt.current = cartId && doFetch ? keptAttempt(cartId, doFetch) : null;
    if (attempt.current && doFetch) {
      const kept = attempt.current;
      setPhase({ kind: "checking" });
      // A read only: if this cart already became an order, the kept attempt paid. Otherwise the customer checks again. Not tied to
      // this effect run (a tender change re-runs it while the attempt pins the page); it applies only while the same attempt is kept.
      void readCartOrder(kept.cartId, doFetch).then(answer => {
        const paid = orderReadPhase(answer);
        if (paid && attempt.current === kept && !busy.current) { dropAttempt(kept.cartId); setPhase(paid); }
      });
      return;
    }
    if (!cartId || !tender || !doFetch) { setPhase(null); return; }
    if (tender === "card") { setPhase(card ? { kind: "card_ready", retry: false } : startPhase(tender)); return; }
    let live = true;
    setPhase(startPhase(tender));
    if (tender === "ctokens") void readCtokensFigures(cartId, doFetch).then(answer => {
      if (live && !attempt.current) setPhase(answer ? ctokensPhase(answer.status, answer.body) : { kind: "refused", reason: "unavailable" });
    });
    return () => { live = false; };
  }, [cartId, tender, card, resolveFetch]);

  /**
   * Sends the checkout's FIRST send for an attempt already kept (one key), and applies the after-send rule. `charged`: the money
   * already moved (a card intent succeeded), so a refusal frees nothing.
   */
  const firstSend = useCallback(async (current: CheckoutAttempt, charged: boolean) => {
    const { phase: next, forget, release } = afterFirstSend(checkoutPhase(await current.send()), charged);
    if (forget) dropAttempt(current.cartId);
    if (release) { attempt.current = null; cardStarted.current = false; }
    setPhase(next);
  }, []);
  /** A new attempt, kept (ref and session storage) BEFORE any money can move, so a reload comes back to "checking". */
  const begin = useCallback((forCart: string, confirmed: ConfirmedTotal, doFetch: typeof fetch) => {
    const current = checkoutAttempt(forCart, quoteIds, confirmed, doFetch);
    attempt.current = current; keepAttempt(current);
    return current;
  }, [quoteIds]);
  /** Reads the order this attempt's cart became; true (and paid) when there is one. Never releases the attempt. */
  const foundOrder = useCallback(async (current: CheckoutAttempt) => {
    const doFetch = resolveFetch();
    const paid = doFetch ? orderReadPhase(await readCartOrder(current.cartId, doFetch)) : null;
    if (!paid) return false;
    dropAttempt(current.cartId); setPhase(paid);
    return true;
  }, [resolveFetch]);
  /** Runs one step; a step that throws leaves the page on "checking" (never stuck on "paying", never "failed"). */
  const step = useCallback((work: () => Promise<void>) => {
    busy.current = true; setPhase({ kind: "paying" });
    void (async () => {
      try { await work(); }
      catch { setPhase(attempt.current ? { kind: cardStarted.current ? "card_checking" : "checking" } : { kind: "refused", reason: "unavailable" }); }
      finally { busy.current = false; }
    })();
  }, []);

  const pay = useCallback(() => {
    const doFetch = resolveFetch();
    if (!cartId || !doFetch || attempt.current || busy.current || !phase || !canPay(phase) || !validTotal(total)) return;
    const confirmed = total;
    if (phase.kind === "card_ready") {
      if (!card) return;
      step(async () => {
        // The attempt is kept before the card is confirmed: if the page reloads after the charge, it comes back to "checking" and
        // re-sends this same checkout instead of offering the card form again. The provider's confirmation charges the card; the
        // checkout then completes the order from that paid intent.
        const current = begin(cartId, confirmed, doFetch);
        cardStarted.current = true;
        const outcome = await card.confirm();
        if (outcome === "succeeded") return firstSend(current, true);
        const next = cardPhase(outcome, phase);
        if (next.kind === "card_ready") { dropAttempt(cartId); attempt.current = null; cardStarted.current = false; }
        setPhase(next);
      });
      return;
    }
    if (phase.kind !== "ctokens_ready") return;
    const shown = phase.figures;
    step(async () => {
      const fresh = await readCtokensFigures(cartId, doFetch);
      const now = fresh ? ctokensPhase(fresh.status, fresh.body) : ({ kind: "refused", reason: "unavailable" } as const);
      if (now.kind !== "ctokens_ready" || now.figures.totalCtokens !== shown.totalCtokens) { setPhase(now); return; }
      await firstSend(begin(cartId, confirmed, doFetch), false);
    });
  }, [cartId, card, total, resolveFetch, phase, step, begin, firstSend]);

  const checkAgain = useCallback(() => {
    const current = attempt.current;
    if (!current || busy.current) return;
    if (phase?.kind === "card_checking" && card) {
      step(async () => {
        // No order read here: with the card form still open, the intent decides. If this tab's card was charged but the cart became an
        // order through another tab's attempt, the order read would say paid and hide this charge; the checkout replay answers
        // charged_no_order instead, which a person reviews. Reads the intent; it never confirms again. Only "succeeded" moves on, and only to this attempt's checkout.
        const outcome = await card.check();
        if (outcome === "succeeded") return firstSend(current, true);
        if (outcome === "open") { dropAttempt(current.cartId); attempt.current = null; cardStarted.current = false; setPhase({ kind: "card_ready", retry: true }); return; }
        setPhase({ kind: "card_checking" });
      });
      return;
    }
    // "checking", or a card check with the form gone (tender switched, reload): re-send this attempt's checkout, read strictly.
    if (phase?.kind !== "checking" && phase?.kind !== "card_checking") return;
    step(async () => {
      if (await foundOrder(current)) return;
      const next = checkoutPhase(await current.checkAgain(), { recheck: true });
      if (next.kind === "paid") dropAttempt(current.cartId);
      setPhase(next);
    });
  }, [phase, card, step, firstSend, foundOrder]);

  if (!phase) return null;
  return { phase, pay, checkAgain, payable: canPay(phase) && attempt.current === null && validTotal(total) };
}
