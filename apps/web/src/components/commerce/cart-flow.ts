/**
 * M4 S11b-2 (ADR-0030 D15): turning the bag into the owner's server cart and setting its delivery. Pure: every figure shown is read
 * from a server answer (the cart summary, the delivery options), never computed here. Strict readers: an answer that does not have
 * exactly the expected shape is unavailable, never repaired. The total the customer confirms at checkout is the summary's own
 * `totalMinor` after delivery is set (S11c), so nothing on the page can confirm a total Medusa did not give.
 */
import type { Bag, Tender } from "./cart-model";

export type CartSummary = Readonly<{
  currencyCode: string; itemTotalMinor: number; shippingTotalMinor: number; taxTotalMinor: number; totalMinor: number;
  lines: readonly Readonly<{ lineId: string; quoteId: string | null }>[];
}>;
export type DeliveryOption = Readonly<{ id: string; name: string; amountMinor: number; insufficientInventory: boolean }>;

const whole = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const record = (value: unknown) => (value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null);
const keys = (value: Record<string, unknown>) => Object.keys(value).sort().join(",");
const CURRENCY = /^[a-z]{3}$/;
const LINE_ID = /^cali_[A-Za-z0-9]{1,64}$/;
const CART_ID = /^cart_[A-Za-z0-9]{1,64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const OPTION_ID = /^so_[A-Za-z0-9]{1,64}$/;
/** C0, DEL and C1 controls, zero-width and bidi-override characters, and the BOM (the server refuses them too). */
const UNSAFE_TEXT = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/;

/** `{ cart: { cartId } }` from creating a cart. */
export function createdCartId(answer: Readonly<{ status: number; body: unknown }> | null): string | null {
  const cart = answer?.status === 201 ? record(record(answer.body)?.cart) : null;
  return cart && typeof cart.cartId === "string" && CART_ID.test(cart.cartId) ? cart.cartId : null;
}
/** `{ cart, line: { lineId, quoteId } }` from adding a line; the line must be the one asked for. */
export function addedLineId(answer: Readonly<{ status: number; body: unknown }> | null, cartId: string, quoteId: string): string | null {
  const body = answer?.status === 201 ? record(answer.body) : null, line = record(body?.line);
  return line && record(body?.cart)?.cartId === cartId && line.quoteId === quoteId && typeof line.lineId === "string" && LINE_ID.test(line.lineId) ? line.lineId : null;
}

/** The cart read (`{ cart: { cartId, summary } }`). `undefined` = unreadable; `null` = the cart has no open totals (completed). */
export function summaryFrom(answer: Readonly<{ status: number; body: unknown }> | null, cartId: string): CartSummary | null | undefined {
  const cart = answer?.status === 200 ? record(record(answer.body)?.cart) : null;
  if (!cart || cart.cartId !== cartId || keys(cart) !== "cartId,summary") return undefined;
  if (cart.summary === null) return null;
  const s = record(cart.summary);
  if (!s || keys(s) !== "currencyCode,itemTotalMinor,lines,shippingTotalMinor,taxTotalMinor,totalMinor" || typeof s.currencyCode !== "string" || !CURRENCY.test(s.currencyCode)
    || !whole(s.itemTotalMinor) || !whole(s.shippingTotalMinor) || !whole(s.taxTotalMinor) || !whole(s.totalMinor) || !Array.isArray(s.lines) || s.lines.length > 50) return undefined;
  const seen = new Set<string>(), lines: { lineId: string; quoteId: string | null }[] = [];
  for (const item of s.lines) {
    const line = record(item);
    if (!line || keys(line) !== "lineId,quoteId" || typeof line.lineId !== "string" || !LINE_ID.test(line.lineId) || seen.has(line.lineId)
      || !(line.quoteId === null || (typeof line.quoteId === "string" && UUID.test(line.quoteId)))) return undefined;
    seen.add(line.lineId); lines.push({ lineId: line.lineId, quoteId: line.quoteId as string | null });
  }
  return { currencyCode: s.currencyCode, itemTotalMinor: s.itemTotalMinor, shippingTotalMinor: s.shippingTotalMinor, taxTotalMinor: s.taxTotalMinor, totalMinor: s.totalMinor, lines };
}

/** The delivery options read (`{ shipping: { currencyCode, options } }`). Null when unreadable. */
export function deliveryOptionsFrom(answer: Readonly<{ status: number; body: unknown }> | null): Readonly<{ currencyCode: string; options: readonly DeliveryOption[] }> | null {
  const shipping = answer?.status === 200 ? record(record(answer.body)?.shipping) : null;
  if (!shipping || keys(shipping) !== "currencyCode,options" || typeof shipping.currencyCode !== "string" || !CURRENCY.test(shipping.currencyCode)
    || !Array.isArray(shipping.options) || shipping.options.length > 20) return null;
  const seen = new Set<string>(), options: DeliveryOption[] = [];
  for (const item of shipping.options) {
    const o = record(item);
    if (!o || keys(o) !== "amountMinor,id,insufficientInventory,name" || typeof o.id !== "string" || !OPTION_ID.test(o.id) || seen.has(o.id)
      || typeof o.name !== "string" || o.name.length < 1 || o.name.length > 200 || UNSAFE_TEXT.test(o.name) || !whole(o.amountMinor) || typeof o.insufficientInventory !== "boolean") return null;
    seen.add(o.id); options.push({ id: o.id, name: o.name, amountMinor: o.amountMinor, insufficientInventory: o.insufficientInventory });
  }
  return { currencyCode: shipping.currencyCode, options };
}

/**
 * How the server cart stands against the bag. `add` lists the bag's quotes the cart does not hold yet. `foreign` is true when the
 * cart holds a line the bag does not (a stale or edited cart): no step removes a line, so the page starts a new cart instead.
 */
export function cartAgainstBag(bag: Bag, summary: CartSummary): Readonly<{ add: readonly string[]; foreign: boolean }> {
  const inCart = new Set<string | null>(summary.lines.map(line => line.quoteId));
  const inBag = new Set<string>(bag.lines.map(line => line.quote.quoteId));
  return { add: bag.lines.map(line => line.quote.quoteId).filter(id => !inCart.has(id)), foreign: summary.lines.some(line => line.quoteId === null || !inBag.has(line.quoteId)) };
}

/** True when the summary is the bag exactly: every bag quote has a line and no other line exists. Only then may a total be confirmed. */
export const summaryMatchesBag = (bag: Bag, summary: CartSummary) => { const { add, foreign } = cartAgainstBag(bag, summary); return add.length === 0 && !foreign && summary.lines.length === bag.lines.length; };

/** The delivery address the customer types. Field rules mirror the BFF's (commerce-http), so the server's 400 is never the first check. */
export type DeliveryForm = Readonly<{ firstName: string; lastName: string; address1: string; address2: string; city: string; province: string; postalCode: string; countryCode: string; phone: string }>;
export const EMPTY_FORM: DeliveryForm = Object.freeze({ firstName: "", lastName: "", address1: "", address2: "", city: "", province: "", postalCode: "", countryCode: "", phone: "" });
export type FormField = keyof DeliveryForm;
const LIMITS: Readonly<Record<FormField, number>> = { firstName: 200, lastName: 200, address1: 200, address2: 200, city: 200, province: 200, postalCode: 32, countryCode: 2, phone: 40 };
const OPTIONAL: ReadonlySet<FormField> = new Set(["address2", "province", "phone"]);
const CONTROL = /[\u0000-\u001f\u007f]/;

/** Each field's problem, if any. Values are trimmed first; the country is two letters, sent lower-case. */
export function formProblems(form: DeliveryForm): Partial<Record<FormField, "required" | "too_long" | "invalid">> {
  const problems: Partial<Record<FormField, "required" | "too_long" | "invalid">> = {};
  for (const field of Object.keys(LIMITS) as FormField[]) {
    const value = form[field].trim();
    if (value.length === 0) { if (!OPTIONAL.has(field)) problems[field] = "required"; continue; }
    if (value.length > LIMITS[field]) problems[field] = "too_long";
    else if (CONTROL.test(value) || (field === "countryCode" && !/^[A-Za-z]{2}$/.test(value))) problems[field] = "invalid";
  }
  return problems;
}

/** The /payment body: the chosen option and tender, and the trimmed form. Null while any field has a problem. */
export function paymentBody(form: DeliveryForm, shippingOptionId: string, tender: string): Readonly<Record<string, string>> | null {
  if (!OPTION_ID.test(shippingOptionId) || Object.keys(formProblems(form)).length > 0) return null;
  const body: Record<string, string> = { tender, shippingOptionId };
  for (const field of Object.keys(LIMITS) as FormField[]) {
    const value = form[field].trim();
    if (value.length > 0) body[field] = field === "countryCode" ? value.toLowerCase() : value;
  }
  return body;
}

/** Where the checkout stands. Each phase comes from a server answer; `failure` carries the BFF code to show. */
export type FlowPhase =
  | Readonly<{ kind: "idle" }>
  | Readonly<{ kind: "syncing" }>
  | Readonly<{ kind: "delivery"; signature: string; options: readonly DeliveryOption[]; currencyCode: string; summary: CartSummary }>
  | Readonly<{ kind: "saving_delivery"; signature: string; options: readonly DeliveryOption[]; currencyCode: string; summary: CartSummary }>
  /** `tender` is the one the payment session was opened for; payment uses it, and a different choice goes back to delivery. */
  | Readonly<{ kind: "confirm"; signature: string; options: readonly DeliveryOption[]; currencyCode: string; summary: CartSummary; optionId: string; tender: string; cardClientSecret: string | null }>
  | Readonly<{ kind: "failed"; code: string }>;

/**
 * What a server phase was made for: the cart and exactly these quotes. A phase whose signature no longer matches the bag (another
 * tab changed it, a line was added) is stale and is never shown or paid from (react review HIGH-1).
 */
export const bagSignature = (bag: Bag) => `${bag.cartId ?? ""}|${bag.lines.map(line => line.quote.quoteId).sort().join(",")}`;

/** `COMMERCE_X` from an error body, else UNAVAILABLE. No answer at all is UNAVAILABLE too (nothing is assumed to have happened). */
/**
 * The card client secret from the payment step's answer, for the card form only: kept in page state, never stored (payments P5b-2).
 * Null for any tender but card, or when the answer does not carry exactly one non-empty string.
 */
export function cardSecretFrom(answer: Readonly<{ status: number; body: unknown }> | null, tender: string): string | null {
  if (tender !== "card" || answer?.status !== 200) return null;
  const secret = record(record(answer.body)?.payment)?.cardClientSecret;
  return typeof secret === "string" && secret.length > 0 && secret.length <= 512 ? secret : null;
}

export function failureCode(answer: Readonly<{ status: number; body: unknown }> | null): string {
  const code = record(record(answer?.body)?.error)?.code;
  return typeof code === "string" && /^COMMERCE_[A-Z_]{1,64}$/.test(code) ? code.slice("COMMERCE_".length) : "UNAVAILABLE";
}

/** The phase as it may be used now: stale server phases fall back (bag changed -> idle; tender changed after confirm -> delivery). */
export function effectivePhase(phase: FlowPhase, bag: Bag, tender: Tender | null): FlowPhase {
  if (phase.kind !== "delivery" && phase.kind !== "saving_delivery" && phase.kind !== "confirm") return phase;
  if (phase.signature !== bagSignature(bag)) return { kind: "idle" };
  if (phase.kind === "confirm" && phase.tender !== tender)
    return { kind: "delivery", signature: phase.signature, options: phase.options, currencyCode: phase.currencyCode, summary: phase.summary };
  return phase;
}
