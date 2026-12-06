"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import type { Tender } from "./cart-model";
import { checkoutAttempt, dropAttempt, keepAttempt, keptAttempt, readCtokensFigures, validTotal, type CheckoutAttempt, type ConfirmedTotal } from "@/lib/commerce/checkout-client";
import { canPay, checkoutPhase, ctokensPhase, startPhase, type PaymentPhase, type RefusalReason } from "./payment-model";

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
 *  - Just before the first send the ctokens figures are read again; if the total changed, the new figures are shown and nothing is
 *    sent, so the customer pays only an amount they saw. (The server still re-checks caps at completion.)
 */
export function usePayment({ cartId, quoteIds, total, tender, fetchImpl }: { cartId: string | null; quoteIds: readonly string[]; total: ConfirmedTotal | null; tender: Tender | null; fetchImpl?: typeof fetch }): PaymentControl | null {
  const [phase, setPhase] = useState<PaymentPhase | null>(null);
  const attempt = useRef<CheckoutAttempt | null>(null);
  const busy = useRef(false);
  // The page passes no fetchImpl and gets the global; tests pass a fake. Resolved per call so the hooks' inputs stay the props.
  const resolveFetch = useCallback((): typeof fetch | null => fetchImpl ?? (typeof fetch === "function" ? fetch.bind(globalThis) : null), [fetchImpl]);

  useEffect(() => {
    const doFetch = resolveFetch();
    if (attempt.current && attempt.current.cartId === cartId) return;
    attempt.current = cartId && doFetch ? keptAttempt(cartId, doFetch) : null;
    if (attempt.current) { setPhase({ kind: "checking" }); return; }
    if (!cartId || !tender || !doFetch) { setPhase(null); return; }
    let live = true;
    setPhase(startPhase(tender));
    if (tender === "ctokens") void readCtokensFigures(cartId, doFetch).then(answer => {
      if (live && !attempt.current) setPhase(answer ? ctokensPhase(answer.status, answer.body) : { kind: "refused", reason: "unavailable" });
    });
    return () => { live = false; };
  }, [cartId, tender, resolveFetch]);

  const pay = useCallback(() => {
    const doFetch = resolveFetch();
    if (!cartId || !doFetch || attempt.current || busy.current || !phase || phase.kind !== "ctokens_ready" || !canPay(phase)) return;
    const shown = phase.figures;
    busy.current = true; setPhase({ kind: "paying" });
    void (async () => {
      try {
        const fresh = await readCtokensFigures(cartId, doFetch);
        const now = fresh ? ctokensPhase(fresh.status, fresh.body) : ({ kind: "refused", reason: "unavailable" } as const);
        if (now.kind !== "ctokens_ready" || now.figures.totalCtokens !== shown.totalCtokens) { setPhase(now); return; }
        if (!validTotal(total)) { setPhase({ kind: "refused", reason: "unavailable" }); return; }
        const current = checkoutAttempt(cartId, quoteIds, total, doFetch);
        attempt.current = current; keepAttempt(current);
        const next = checkoutPhase(await current.send());
        if (next.kind === "paid" || next.kind === "refused" || next.kind === "tender_unavailable") {
          dropAttempt(cartId);
          if (next.kind !== "paid") attempt.current = null;
        }
        setPhase(next);
      } finally { busy.current = false; }
    })();
  }, [cartId, quoteIds, total, resolveFetch, phase]);

  const checkAgain = useCallback(() => {
    const current = attempt.current;
    if (!current || busy.current || phase?.kind !== "checking") return;
    busy.current = true; setPhase({ kind: "paying" });
    void (async () => {
      try {
        const next = checkoutPhase(await current.checkAgain(), { recheck: true });
        if (next.kind === "paid") dropAttempt(current.cartId);
        setPhase(next);
      } finally { busy.current = false; }
    })();
  }, [phase]);

  if (!phase) return null;
  return { phase, pay, checkAgain, payable: canPay(phase) && attempt.current === null && validTotal(total) };
}
