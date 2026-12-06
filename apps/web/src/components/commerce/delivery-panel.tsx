"use client";
import { useCallback, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { PAGE_CALLS, saveDelivery, syncCart, type CartCalls, type Keys } from "./cart-sync";
import { EMPTY_FORM, formProblems, paymentBody, type CartSummary, type DeliveryForm, type FlowPhase, type FormField } from "./cart-flow";
import { BAG_STORAGE_KEY, formatMoney, type Bag, type Tender } from "./cart-model";

/**
 * M4 S11b-2 (ADR-0030 D15): the step between a ready bag and payment. On the customer's press (never on page load) it makes the
 * owner's server cart from the bag, adds each approved line, lists the delivery options Medusa offers, and, once the customer gives
 * an address, a delivery option and a payment method, sets them in one server step and reads the cart's totals back. The total the
 * customer then confirms is that summary's own figure (S11c). Every figure shown comes from a server answer.
 * A cart that holds a line the bag does not (stale or edited elsewhere) is left alone and a new cart is made: no step removes a line.
 */
export type CheckoutFlow = Readonly<{
  phase: FlowPhase; form: DeliveryForm; optionId: string | null; showProblems: boolean;
  start: () => void; setField: (field: FormField, value: string) => void; setOption: (id: string) => void; saveDelivery: () => void; changeDelivery: () => void;
}>;

function keepBag(bag: Bag) {
  try { window.sessionStorage.setItem(BAG_STORAGE_KEY, JSON.stringify({ cartId: bag.cartId, lines: bag.lines })); } catch { /* storage blocked: the cart id lives for this page only */ }
}

/** Drives the flow for one ready bag. `onBag` receives the bag with the server cart and line ids; `onPlaced` an order id the server named. */
export function useCheckoutFlow({ bag, tender, onBag, onPlaced, calls = PAGE_CALLS }: { bag: Bag; tender: Tender | null; onBag: (bag: Bag) => void; onPlaced: (orderId: string) => void; calls?: CartCalls }): CheckoutFlow {
  const [phase, setPhase] = useState<FlowPhase>({ kind: "idle" });
  const [form, setForm] = useState<DeliveryForm>(EMPTY_FORM);
  const [optionId, setOptionId] = useState<string | null>(null);
  const [showProblems, setShowProblems] = useState(false);
  const busy = useRef(false);
  const keys = useRef<Keys>(new Map());

  const start = useCallback(() => {
    if (busy.current) return;
    busy.current = true; setPhase({ kind: "syncing" });
    void syncCart(bag, calls, keys.current, next => { keepBag(next); onBag(next); })
      .then(result => { if (result.placed) onPlaced(result.placed); setPhase(result.phase); }, () => setPhase({ kind: "failed", code: "UNAVAILABLE" }))
      .finally(() => { busy.current = false; });
  }, [bag, calls, onBag, onPlaced]);

  const save = useCallback(() => {
    if (busy.current || phase.kind !== "delivery") return;
    const chosen = phase.options.find(option => option.id === optionId);
    const body = chosen && tender ? paymentBody(form, chosen.id, tender) : null;
    if (!body) { setShowProblems(true); return; }
    busy.current = true; setPhase({ ...phase, kind: "saving_delivery" });
    void saveDelivery(bag, body, calls).then(setPhase, () => setPhase({ kind: "failed", code: "UNAVAILABLE" })).finally(() => { busy.current = false; });
  }, [phase, bag, optionId, tender, form, calls]);

  const setField = useCallback((field: FormField, value: string) => setForm(previous => ({ ...previous, [field]: value })), []);
  return { phase, form, optionId, showProblems, start, setField, setOption: setOptionId, saveDelivery: save, changeDelivery: start };
}

const FIELDS: readonly Readonly<{ field: FormField; label: string; autoComplete: string; optional?: true }>[] = [
  { field: "firstName", label: "First name", autoComplete: "shipping given-name" },
  { field: "lastName", label: "Last name", autoComplete: "shipping family-name" },
  { field: "address1", label: "Address", autoComplete: "shipping address-line1" },
  { field: "address2", label: "Address line 2", autoComplete: "shipping address-line2", optional: true },
  { field: "city", label: "City", autoComplete: "shipping address-level2" },
  { field: "province", label: "State or province", autoComplete: "shipping address-level1", optional: true },
  { field: "postalCode", label: "Postal code", autoComplete: "shipping postal-code" },
  { field: "countryCode", label: "Country code (two letters)", autoComplete: "shipping country" },
  { field: "phone", label: "Phone", autoComplete: "shipping tel", optional: true },
];
const PROBLEM: Record<"required" | "too_long" | "invalid", string> = { required: "Enter this.", too_long: "This is too long.", invalid: "Check this. A country code is two letters, like AU." };
/** What a failure means for the customer. Codes not listed read as "unavailable, try again". */
const FAILURE: Readonly<Record<string, string>> = {
  AUTH_REQUIRED: "Sign in to continue to delivery.", REAUTH_REQUIRED: "Your sign-in needs to be confirmed again.", COMMERCE_SETUP_REQUIRED: "Finish setting up your account first.",
  QUOTE_EXPIRED: "A price in your bag has expired. Open your proof again to get a new one.", QUOTE_REJECTED: "A price in your bag is no longer valid. Open your proof again.",
  QUOTE_STALE: "Your design changed since it was priced. Open your proof again.", RATE_LIMITED: "Too many tries. Wait a moment, then try again.",
  STEP_REFUSED: "That address or delivery option was not accepted. Check it and try again.", TENDER_UNAVAILABLE: "That payment method is not available for this order.",
  INVALID_REQUEST: "Check your address details and try again.",
};

/** Presentational: one phase. Exported for the component-state tests. */
export function DeliveryPanel({ flow, tenderChosen }: { flow: CheckoutFlow; tenderChosen: boolean }) {
  const { phase } = flow;
  if (phase.kind === "idle") return <div className="bag-delivery"><Button onClick={flow.start}>Continue to delivery</Button></div>;
  if (phase.kind === "syncing") return <div className="bag-delivery" aria-busy="true"><p className="meta" role="status">Preparing your order.</p></div>;
  if (phase.kind === "failed") return <div className="bag-delivery">
    <p className="meta" role="alert">{FAILURE[phase.code] ?? "Delivery is unavailable right now."}</p>
    <Button variant="outline" onClick={flow.start}>Try again</Button>
  </div>;
  if (phase.kind === "confirm") return <div className="bag-delivery">
    <p className="meta">Delivery is set. Check the total, then pay.</p>
    <Button variant="outline" onClick={flow.changeDelivery}>Change delivery</Button>
  </div>;
  const saving = phase.kind === "saving_delivery";
  const problems = flow.showProblems ? formProblems(flow.form) : {};
  return <form className="bag-delivery" aria-busy={saving} onSubmit={event => { event.preventDefault(); flow.saveDelivery(); }} noValidate>
    <fieldset>
      <legend className="meta">Delivery address</legend>
      {FIELDS.map(({ field, label, autoComplete, optional }) => {
        const problem = problems[field], id = `delivery-${field}`;
        return <div className="bag-field" key={field}>
          <label htmlFor={id}>{label}{optional ? " (optional)" : ""}</label>
          <input id={id} name={field} autoComplete={autoComplete} value={flow.form[field]} required={!optional} aria-invalid={problem ? true : undefined}
            aria-describedby={problem ? `${id}-problem` : undefined} onChange={event => flow.setField(field, event.target.value)} />
          {problem && <p className="meta" id={`${id}-problem`}>{PROBLEM[problem]}</p>}
        </div>;
      })}
    </fieldset>
    <fieldset aria-describedby={flow.showProblems && !flow.optionId ? "delivery-option-problem" : undefined}>
      <legend className="meta">Delivery option</legend>
      {phase.options.length === 0
        ? <p className="meta">No delivery option is available for this order yet.</p>
        : phase.options.map(option => <label key={option.id} className="bag-option">
          <input type="radio" name="delivery-option" value={option.id} checked={flow.optionId === option.id} onChange={() => flow.setOption(option.id)} />
          {" "}{option.name}, {formatMoney({ amountMinor: option.amountMinor, currency: phase.currencyCode })}
          {option.insufficientInventory && <span className="meta"> (cannot ship your sizes from this location)</span>}
        </label>)}
      {flow.showProblems && !flow.optionId && <p className="meta" id="delivery-option-problem">Choose a delivery option.</p>}
    </fieldset>
    {!tenderChosen && <p className="meta">Choose how to pay above, then continue.</p>}
    <Button type="submit" aria-disabled={saving || phase.options.length === 0 || !tenderChosen ? "true" : undefined}>{saving ? "Saving delivery" : "Continue to payment"}</Button>
  </form>;
}

/** The summary rows from the server's totals; before delivery is set the delivery and total rows stay slots (the caller decides). */
export const summaryMoney = (summary: CartSummary) => ({
  items: { amountMinor: summary.itemTotalMinor, currency: summary.currencyCode },
  delivery: { amountMinor: summary.shippingTotalMinor, currency: summary.currencyCode },
  taxes: { amountMinor: summary.taxTotalMinor, currency: summary.currencyCode },
  total: { amountMinor: summary.totalMinor, currency: summary.currencyCode },
});
