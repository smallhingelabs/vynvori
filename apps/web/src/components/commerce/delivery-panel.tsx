"use client";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { PAGE_CALLS, saveDelivery, syncCart, type CartCalls, type Keys } from "./cart-sync";
import { EMPTY_FORM, effectivePhase, formProblems, paymentBody, type CartSummary, type DeliveryForm, type FlowPhase, type FormField } from "./cart-flow";
import { BAG_STORAGE_KEY, formatMoney, type Bag, type Tender } from "./cart-model";

/**
 * M4 S11b-2 (ADR-0030 D15): the step between a ready bag and payment. On the customer's press (never on page load) it makes the
 * owner's server cart from the bag, adds each approved line, lists the delivery options Medusa offers, and, once the customer gives
 * an address, a delivery option and a payment method, sets them in one server step and reads the cart's totals back. The total the
 * customer then confirms is that summary's own figure (S11c). Every figure shown comes from a server answer.
 * A cart that holds a line the bag does not (stale or edited elsewhere) is left alone and a new cart is made: no step removes a line.
 * A server phase is only ever used for the bag (cart and quotes) and the tender it was made for: if either changes, the phase is stale
 * and the step starts over (react review HIGH-1). Delivery cannot be changed while a payment is in progress (HIGH-2).
 */
export type CheckoutFlow = Readonly<{
  phase: FlowPhase; form: DeliveryForm; optionId: string | null; showProblems: boolean; tenderMissing: boolean;
  start: () => void; setField: (field: FormField, value: string) => void; setOption: (id: string) => void; saveDelivery: () => void; changeDelivery: () => void;
}>;

function keepBag(bag: Bag) {
  try { window.sessionStorage.setItem(BAG_STORAGE_KEY, JSON.stringify({ cartId: bag.cartId, lines: bag.lines })); } catch { /* storage blocked: the cart id stays in this page's state */ }
}

/**
 * Drives the flow for one ready bag. `onBag` receives the bag with the server cart and line ids; `onPlaced` an order id the server
 * named. `locked()` is true while a payment is in progress; nothing restarts the step then.
 */
export function useCheckoutFlow({ bag, tender, onBag, onPlaced, locked = () => false, calls = PAGE_CALLS }: {
  bag: Bag; tender: Tender | null; onBag: (bag: Bag) => void; onPlaced: (orderId: string) => void; locked?: () => boolean; calls?: CartCalls;
}): CheckoutFlow {
  const [raw, setPhase] = useState<FlowPhase>({ kind: "idle" });
  const [form, setForm] = useState<DeliveryForm>(EMPTY_FORM);
  const [optionId, setOptionId] = useState<string | null>(null);
  const [showProblems, setShowProblems] = useState(false);
  const busy = useRef(false);
  const keys = useRef<Keys>(new Map());
  // The latest bag and tender, read when a press happens and when an answer arrives (no stale closure; stable callbacks).
  const current = useRef({ bag, tender });
  current.current = { bag, tender };
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const phase = effectivePhase(raw, bag, tender);

  const start = useCallback(() => {
    if (busy.current || locked()) return;
    busy.current = true; setPhase({ kind: "syncing" }); setShowProblems(false);
    void syncCart(current.current.bag, calls, keys.current, next => { if (!mounted.current) return; keepBag(next); onBag(next); })
      .then(result => { if (!mounted.current) return; if (result.placed) onPlaced(result.placed); setPhase(result.phase); },
        () => { if (mounted.current) setPhase({ kind: "failed", code: "UNAVAILABLE" }); })
      .finally(() => { busy.current = false; });
  }, [calls, onBag, onPlaced, locked]);

  const save = useCallback(() => {
    const live = effectivePhase(raw, current.current.bag, current.current.tender);
    if (busy.current || live.kind !== "delivery") return;
    const chosen = live.options.find(option => option.id === optionId);
    const body = chosen && current.current.tender ? paymentBody(form, chosen.id, current.current.tender) : null;
    if (!body) { setShowProblems(true); return; }
    const bagAtPress = current.current.bag;
    busy.current = true; setPhase({ ...live, kind: "saving_delivery" });
    void saveDelivery(bagAtPress, body, calls, keys.current, live)
      .then(next => { if (mounted.current) setPhase(next); }, () => { if (mounted.current) setPhase({ kind: "failed", code: "UNAVAILABLE" }); })
      .finally(() => { busy.current = false; });
  }, [raw, optionId, form, calls]);

  const setField = useCallback((field: FormField, value: string) => setForm(previous => ({ ...previous, [field]: value })), []);
  return { phase, form, optionId, showProblems, tenderMissing: tender === null, start, setField, setOption: setOptionId, saveDelivery: save, changeDelivery: start };
}

const FIELDS: readonly Readonly<{ field: FormField; label: string; noun: string; autoComplete: string; optional?: true; type?: "tel"; max: number }>[] = [
  { field: "firstName", label: "First name", noun: "your first name", autoComplete: "shipping given-name", max: 200 },
  { field: "lastName", label: "Last name", noun: "your last name", autoComplete: "shipping family-name", max: 200 },
  { field: "address1", label: "Address", noun: "your street address", autoComplete: "shipping address-line1", max: 200 },
  { field: "address2", label: "Address line 2", noun: "address line 2", autoComplete: "shipping address-line2", optional: true, max: 200 },
  { field: "city", label: "City", noun: "your city", autoComplete: "shipping address-level2", max: 200 },
  { field: "province", label: "State or province", noun: "the state or province", autoComplete: "shipping address-level1", optional: true, max: 200 },
  { field: "postalCode", label: "Postal code", noun: "your postal code", autoComplete: "shipping postal-code", max: 32 },
  { field: "countryCode", label: "Country code", noun: "your two-letter country code", autoComplete: "shipping country", max: 2 },
  { field: "phone", label: "Phone", noun: "the phone number", autoComplete: "shipping tel", optional: true, type: "tel", max: 40 },
];
const problemText = (problem: "required" | "too_long" | "invalid", noun: string, label: string, max: number) =>
  problem === "required" ? `Enter ${noun}.` : problem === "too_long" ? `${label} is too long (at most ${max} characters).` : `Check ${noun}. It cannot contain control characters${max === 2 ? " and must be two letters, like AU" : ""}.`;
/** What a failure means for the customer. Codes not listed read as "unavailable, try again". */
const FAILURE: Readonly<Record<string, string>> = {
  AUTH_REQUIRED: "Sign in to continue to delivery.", REAUTH_REQUIRED: "Your sign-in needs to be confirmed again.", COMMERCE_SETUP_REQUIRED: "Finish setting up your account first.",
  QUOTE_EXPIRED: "A price in your bag has expired. Open your proof again to get a new one.", QUOTE_REJECTED: "A price in your bag is no longer valid. Open your proof again.",
  QUOTE_STALE: "Your design changed since it was priced. Open your proof again.", RATE_LIMITED: "Too many tries. Wait a moment, then try again.",
  STEP_REFUSED: "That address or delivery option was not accepted. Check it and try again.", TENDER_UNAVAILABLE: "That payment method is not available for this order.",
  INVALID_REQUEST: "Check your address details and try again.",
  PAYMENT_IN_PROGRESS: "A payment for this cart is already being checked. Reload the page to see where it stands.",
};
const SIGN_IN = new Set(["AUTH_REQUIRED", "REAUTH_REQUIRED", "COMMERCE_SETUP_REQUIRED"]);
const STATUS: Partial<Record<FlowPhase["kind"], string>> = { syncing: "Preparing your order.", saving_delivery: "Saving delivery.", confirm: "Delivery is set." };

/**
 * Presentational: one phase. Exported for the component-state tests. `locked` hides "Change delivery" while a payment is in progress.
 * Focus follows the step (accessibility review HIGH-1): after a phase change it moves to the new phase's heading or message, never to
 * the page body. A blocked submit says why and moves focus to the first problem (HIGH-2). One always-present status region announces
 * progress (MEDIUM-3).
 */
export function DeliveryPanel({ flow, locked = false }: { flow: CheckoutFlow; locked?: boolean }) {
  const { phase } = flow;
  const target = useRef<HTMLElement | null>(null);
  const form = useRef<HTMLFormElement | null>(null);
  const first = useRef(true);
  useEffect(() => {
    if (first.current) { first.current = false; return; }
    if (phase.kind !== "syncing" && phase.kind !== "saving_delivery") target.current?.focus();
  }, [phase.kind]);
  const problems = flow.showProblems && (phase.kind === "delivery" || phase.kind === "saving_delivery") ? formProblems(flow.form) : {};
  const optionMissing = flow.showProblems && !flow.optionId && (phase.kind === "delivery" || phase.kind === "saving_delivery") && phase.options.length > 0;
  const tenderMissing = flow.showProblems && flow.tenderMissing;
  const blocked = Object.keys(problems).length > 0 || optionMissing || tenderMissing;
  // After a blocked submit, focus the first field with a problem, else the option group, else the tender note.
  useEffect(() => {
    if (!flow.showProblems || !form.current) return;
    form.current.querySelector<HTMLElement>('[aria-invalid="true"], #delivery-option-problem, #delivery-tender-problem')?.focus();
  }, [flow.showProblems, blocked]);
  const status = <p className="sr-only" role="status">{STATUS[phase.kind] ?? ""}</p>;
  const heading = (text: string) => <h3 className="meta" tabIndex={-1} ref={node => { target.current = node; }}>{text}</h3>;

  // While a payment is in progress (or a sent checkout is being resumed) the delivery step does not start: no button to offer.
  if (phase.kind === "idle") return <div className="bag-delivery">{status}{!locked && <Button onClick={flow.start}>Continue to delivery</Button>}</div>;
  if (phase.kind === "syncing") return <div className="bag-delivery">{status}<p className="meta" aria-hidden="true">Preparing your order.</p></div>;
  if (phase.kind === "failed") return <div className="bag-delivery">{status}
    <p className="meta" role="alert" tabIndex={-1} ref={node => { target.current = node; }}>{FAILURE[phase.code] ?? "Delivery is unavailable right now."}</p>
    {SIGN_IN.has(phase.code) ? <Link className="button button-primary" href="/account">Go to your account</Link> : <Button variant="outline" onClick={flow.start}>Try again</Button>}
  </div>;
  if (phase.kind === "confirm") return <div className="bag-delivery">{status}
    <p className="meta" tabIndex={-1} ref={node => { target.current = node; }}>
      Delivery is set. Total {formatMoney({ amountMinor: phase.summary.totalMinor, currency: phase.summary.currencyCode })}. Check it, then pay.
    </p>
    {!locked && <Button variant="outline" onClick={flow.changeDelivery}>Change delivery</Button>}
  </div>;
  const saving = phase.kind === "saving_delivery";
  const unavailable = phase.options.length === 0;
  const reasons = [unavailable ? "delivery-none" : null, flow.tenderMissing ? "delivery-tender-note" : null].filter(Boolean).join(" ") || undefined;
  return <form className="bag-delivery" ref={form} onSubmit={event => { event.preventDefault(); flow.saveDelivery(); }} noValidate>
    {status}
    {heading("Delivery")}
    <fieldset>
      <legend className="meta">Delivery address</legend>
      {FIELDS.map(({ field, label, noun, autoComplete, optional, type, max }) => {
        const problem = problems[field], id = `delivery-${field}`;
        const described = [problem ? `${id}-problem` : null, field === "countryCode" ? "delivery-country-hint" : null].filter(Boolean).join(" ") || undefined;
        return <div className="bag-field" key={field}>
          <label htmlFor={id}>{label}{optional ? " (optional)" : ""}</label>
          {field === "countryCode" && <p className="meta" id="delivery-country-hint">Two letters, like AU or US.</p>}
          <input id={id} name={field} type={type ?? "text"} autoComplete={autoComplete} value={flow.form[field]} required={!optional} readOnly={saving}
            aria-invalid={problem ? true : undefined} aria-describedby={described} onChange={event => flow.setField(field, event.target.value)}
            {...(field === "countryCode" ? { maxLength: 2, autoCapitalize: "characters", spellCheck: false } : {})} />
          {problem && <p className="meta" id={`${id}-problem`}>{problemText(problem, noun, label, max)}</p>}
        </div>;
      })}
    </fieldset>
    <fieldset>
      <legend className="meta">Delivery option</legend>
      {optionMissing && <p className="meta" id="delivery-option-problem" tabIndex={-1}>Choose a delivery option.</p>}
      {unavailable
        ? <p className="meta" id="delivery-none">No delivery option is available for this order yet.</p>
        : phase.options.map(option => <div key={option.id} className="bag-option">
          <input type="radio" id={`delivery-option-${option.id}`} name="delivery-option" value={option.id} checked={flow.optionId === option.id} disabled={saving}
            aria-describedby={option.insufficientInventory ? `delivery-option-${option.id}-note` : undefined} onChange={() => flow.setOption(option.id)} />
          <label htmlFor={`delivery-option-${option.id}`}>{option.name}, {formatMoney({ amountMinor: option.amountMinor, currency: phase.currencyCode })}</label>
          {option.insufficientInventory && <span className="meta" id={`delivery-option-${option.id}-note`}>Your sizes may not ship from this location.</span>}
        </div>)}
    </fieldset>
    {flow.tenderMissing && <p className="meta" id="delivery-tender-note">Choose how to pay above, then save delivery.</p>}
    {tenderMissing && <p className="meta" id="delivery-tender-problem" tabIndex={-1}>A payment method is needed before delivery can be saved.</p>}
    <Button type="submit" aria-disabled={saving || unavailable ? "true" : undefined} aria-describedby={reasons}>{saving ? "Saving delivery" : "Save delivery"}</Button>
  </form>;
}

/** The summary rows from the server's totals. */
export const summaryMoney = (summary: CartSummary) => ({
  items: { amountMinor: summary.itemTotalMinor, currency: summary.currencyCode },
  delivery: { amountMinor: summary.shippingTotalMinor, currency: summary.currencyCode },
  taxes: { amountMinor: summary.taxTotalMinor, currency: summary.currencyCode },
  total: { amountMinor: summary.totalMinor, currency: summary.currencyCode },
});
