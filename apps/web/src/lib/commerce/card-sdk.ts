/**
 * Payments P5b-2 (ADR-0029 D1, D2): the only file that touches Stripe.js. TEST MODE ONLY (omor 2026-12-06 18:38Z): a publishable key
 * that is not `pk_test_...` (a live `pk_live_...` key above all) is refused and the card form stays closed. The script is loaded from
 * js.stripe.com only when a card form mounts (the `pure` entry injects nothing on import), and only the Payment Element is used, card
 * only (the server's intent is `payment_method_types: ["card"]`, automatic capture), so `succeeded` is the one paid state.
 * The outcome of a confirm is reduced to five words; nothing here decides what the customer sees.
 */
import type { PaymentIntentResult, Stripe, StripeElements, StripePaymentElement } from "@stripe/stripe-js";
import { loadStripe } from "@stripe/stripe-js/pure";

const TEST_KEY = /^pk_test_[A-Za-z0-9]{8,247}$/;
/** The test-mode publishable key, or null. A live key, a secret key or anything else is refused. */
export function testPublishableKey(raw: string | undefined | null): string | null {
  return typeof raw === "string" && TEST_KEY.test(raw) ? raw : null;
}
/** Read at build time (NEXT_PUBLIC_ is inlined). Null keeps the card form closed. */
export const cardTestKey = (): string | null => testPublishableKey(process.env.NEXT_PUBLIC_PAYMENTS_STRIPE_PUBLISHABLE_KEY);

const CLIENT_SECRET = /^pi_[A-Za-z0-9]{1,64}_secret_[A-Za-z0-9]{1,128}$/;

/**
 * - succeeded: the intent is paid; send the checkout.
 * - declined: the card was refused; nothing was charged; the same form may try again.
 * - invalid: the form's own details are incomplete; nothing was sent.
 * - open: the intent still needs a payment method (a 3DS was cancelled, for example); nothing was charged.
 * - unknown: no clear answer; check the intent again before anything else.
 */
export type CardOutcome = "succeeded" | "declined" | "invalid" | "open" | "unknown";

type IntentAnswer = { paymentIntent?: { status?: unknown } | null; error?: { type?: unknown } | null } | null;
export function cardOutcome(answer: IntentAnswer): CardOutcome {
  if (!answer) return "unknown";
  const status = answer.paymentIntent?.status, type = answer.error?.type;
  if (answer.error) return type === "card_error" ? "declined" : type === "validation_error" ? "invalid" : "unknown";
  if (status === "succeeded") return "succeeded";
  if (status === "requires_payment_method") return "open";
  return "unknown";
}

export type CardHandle = Readonly<{ confirm: () => Promise<CardOutcome>; check: () => Promise<CardOutcome>; destroy: () => void }>;

/** Mounts the Payment Element for one intent. Resolves null when the key or client secret is not usable or Stripe.js fails to load. */
export async function mountCardForm(publishableKey: string, clientSecret: string, container: HTMLElement): Promise<CardHandle | null> {
  if (!testPublishableKey(publishableKey) || !CLIENT_SECRET.test(clientSecret)) return null;
  let stripe: Stripe | null = null;
  try { stripe = await loadStripe(publishableKey); } catch { return null; }
  if (!stripe) return null;
  const elements: StripeElements = stripe.elements({ clientSecret });
  const element: StripePaymentElement = elements.create("payment", { wallets: { applePay: "never", googlePay: "never", link: "never" } });
  element.mount(container);
  const ready = stripe;
  const settle = async (run: () => Promise<PaymentIntentResult>): Promise<CardOutcome> => { try { return cardOutcome((await run()) as unknown as IntentAnswer); } catch { return "unknown"; } };
  return Object.freeze({
    // `if_required`: a card with 3D Secure is handled in Stripe's own frame (hooks.stripe.com), never by leaving the page.
    confirm: () => settle(() => ready.confirmPayment({ elements, redirect: "if_required" })),
    check: () => settle(() => ready.retrievePaymentIntent(clientSecret)),
    destroy: () => { try { element.destroy(); } catch { /* already gone */ } },
  });
}
