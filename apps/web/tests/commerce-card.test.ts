import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { cardOutcome, testPublishableKey } from "../src/lib/commerce/card-sdk";
import { afterFirstSend, canPay, cardPhase, startPhase } from "../src/components/commerce/payment-model";

// Payments P5b-2 (ADR-0029 D1, D2). Card payments through Stripe.js, TEST MODE ONLY (omor 2026-12-06 18:38Z, own words: "add the
// @stripe/stripe-js package and open those Stripe domains, test mode only"). A live key never opens the form; once the card is
// charged, a refused checkout is "charged, no order", never "nothing was charged", and never frees a second payment.
const web = path.resolve(__dirname, "..");
const read = (file: string) => readFileSync(path.join(web, file), "utf8");

test("card key: only a test-mode publishable key opens the card form; a live key is refused", () => {
  assert.equal(testPublishableKey("pk_test_51AbCdEfGh0123456789"), "pk_test_51AbCdEfGh0123456789");
  for (const bad of ["pk_live_51AbCdEfGh0123456789", "sk_test_51AbCdEfGh0123456789", "rk_test_51AbCdEfGh0123456789", "sk_live_51AbCdEfGh0123456789",
    "pk_test_", "pk_test_short", " pk_test_51AbCdEfGh0123456789", "pk_test_51AbCdEfGh0123456789\n", "pk_test_51AbCd/../x0123456", "", undefined, null])
    assert.equal(testPublishableKey(bad as string | undefined | null), null, String(bad));
});

test("card key: read from the NEXT_PUBLIC_ name .env.example already lists, through the test-only parser", () => {
  const sdk = read("src/lib/commerce/card-sdk.ts");
  assert.match(sdk, /testPublishableKey\(process\.env\.NEXT_PUBLIC_PAYMENTS_STRIPE_PUBLISHABLE_KEY\)/);
  assert.match(readFileSync(path.join(web, "../../.env.example"), "utf8"), /^# NEXT_PUBLIC_PAYMENTS_STRIPE_PUBLISHABLE_KEY=$/m);
  assert.match(sdk, /from "@stripe\/stripe-js\/pure"/, "the pure entry injects no script on import");
  assert.match(sdk, /redirect: "if_required"/, "3D Secure stays in the provider frame; the page never navigates away");
  assert.match(sdk, /applePay: "never", googlePay: "never", link: "never"/, "card only: no wallet needing another host");
});

test("card sdk: only card-sdk.ts imports Stripe.js, and no source holds a live key", () => {
  const files: string[] = [];
  const walk = (dir: string) => { for (const entry of readdirSync(dir, { withFileTypes: true })) { const full = path.join(dir, entry.name); if (entry.isDirectory()) walk(full); else if (/\.(ts|tsx|mjs)$/.test(entry.name)) files.push(full); } };
  walk(path.join(web, "src"));
  const importers = files.filter(file => /@stripe\/stripe-js/.test(readFileSync(file, "utf8"))).map(file => path.relative(web, file));
  assert.deepEqual(importers, [path.join("src", "lib", "commerce", "card-sdk.ts")]);
  for (const file of files) assert.doesNotMatch(readFileSync(file, "utf8"), /pk_live_[A-Za-z0-9]|sk_(?:live|test)_[A-Za-z0-9]/, path.relative(web, file));
});

test("card outcome: a decline, a bad form or an unfinished intent charged nothing; anything unclear is unknown", () => {
  assert.equal(cardOutcome({ paymentIntent: { status: "succeeded" } }), "succeeded");
  assert.equal(cardOutcome({ error: { type: "card_error" } }), "declined");
  assert.equal(cardOutcome({ error: { type: "validation_error" } }), "invalid");
  assert.equal(cardOutcome({ paymentIntent: { status: "requires_payment_method" } }), "open");
  for (const answer of [null, {}, { error: { type: "api_connection_error" } }, { error: { type: "api_error" } }, { error: { type: "invalid_request_error" } },
    { paymentIntent: { status: "processing" } }, { paymentIntent: { status: "requires_action" } }, { paymentIntent: { status: "requires_capture" } }, { paymentIntent: { status: "canceled" } }])
    assert.equal(cardOutcome(answer as never), "unknown", JSON.stringify(answer));
});

test("card phases: the form opens as card_ready; decline and unfinished keep it open with a retry note; unclear is card_checking", () => {
  assert.deepEqual(startPhase("card"), { kind: "card_form_pending" });
  assert.equal(canPay({ kind: "card_ready", retry: false }), true);
  assert.equal(canPay({ kind: "card_checking" }), false);
  assert.equal(canPay({ kind: "charged_no_order" }), false);
  const ready = { kind: "card_ready", retry: false } as const;
  assert.deepEqual(cardPhase("declined", ready), { kind: "card_ready", retry: true });
  assert.deepEqual(cardPhase("open", ready), { kind: "card_ready", retry: true });
  assert.deepEqual(cardPhase("invalid", ready), { kind: "card_ready", retry: false });
  assert.deepEqual(cardPhase("invalid", { kind: "card_ready", retry: true }), { kind: "card_ready", retry: true });
  assert.deepEqual(cardPhase("unknown", ready), { kind: "card_checking" });
});

test("after the first send: once a card was charged, a refusal is charged_no_order and frees nothing", () => {
  for (const refused of [{ kind: "refused", reason: "quote" }, { kind: "refused", reason: "sign_in" }, { kind: "tender_unavailable" }] as const) {
    assert.deepEqual(afterFirstSend(refused, true), { phase: { kind: "charged_no_order" }, forget: false, release: false });
    assert.deepEqual(afterFirstSend(refused, false), { phase: refused, forget: true, release: true });
  }
  assert.deepEqual(afterFirstSend({ kind: "paid", orderId: "order_01ABC" }, true), { phase: { kind: "paid", orderId: "order_01ABC" }, forget: true, release: false });
  assert.deepEqual(afterFirstSend({ kind: "checking" }, true), { phase: { kind: "checking" }, forget: false, release: false });
  assert.deepEqual(afterFirstSend({ kind: "checking" }, false), { phase: { kind: "checking" }, forget: false, release: false });
});

const RENDER = `
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
const { PaymentPanel } = await import(${JSON.stringify(path.join(web, "src/components/commerce/payment-panel.tsx"))});
const { CartStateView } = await import(${JSON.stringify(path.join(web, "src/components/commerce/cart-view.tsx"))});
const { panels, views } = JSON.parse(process.argv[1]);
const noop = () => {};
process.stdout.write(JSON.stringify({
  panels: panels.map(phase => renderToStaticMarkup(createElement(PaymentPanel, { phase, onCheckAgain: noop }))),
  views: views.map(([state, tender, phase, payable]) => renderToStaticMarkup(createElement(CartStateView, { state, tender, payment: { phase, pay: noop, checkAgain: noop, payable }, card: { clientSecret: null, onHandle: noop } }))),
}));
`;
function render(input: { panels: unknown[]; views: [unknown, string, unknown, boolean][] }, env: Record<string, string> = {}): { panels: string[]; views: string[] } {
  return JSON.parse(execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", RENDER, JSON.stringify(input)], { cwd: web, env: { ...process.env, NODE_OPTIONS: "", ...env }, encoding: "utf8" }));
}
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ");

test("card views: retry, checking and charged-without-order say exactly what happened", () => {
  const { panels } = render({ panels: [{ kind: "card_ready", retry: false }, { kind: "card_ready", retry: true }, { kind: "card_checking" }, { kind: "charged_no_order" }], views: [] });
  const [fresh, retry, checking, charged] = panels;
  assert.equal(fresh, "", "an open form needs no note");
  assert.match(text(retry!), /The card was not charged/);
  assert.match(text(checking!), /checking your card payment/); assert.match(text(checking!), /Check again/); assert.doesNotMatch(text(checking!), /not charged|fail/i);
  assert.match(text(charged!), /went through, but the order was not placed/); assert.match(text(charged!), /Do not pay again/);
  assert.doesNotMatch(text(charged!), /Nothing was charged|try again/i);
});

test("card in the cart: Pay by card only for an open form; no card form without a client secret, even with a test key", () => {
  const line = { quote: { schemaVersion: "commerce-quote-view.v1", quoteId: "0f8e7d6c-5b4a-4321-8fed-cba987654321", storefrontId: "vynvori", compositionVersionId: "0f8e7d6c-5b4a-4321-8fed-cba987654321", medusaVariantId: "variant_test", zones: ["front"], currency: "usd", components: [], unitPriceMinor: 2900, quantity: 1, profileStatus: "sandbox_quote_only", issuedAt: "2026-12-06T11:50:00.000Z", expiresAt: "2026-12-06T12:10:00.000Z" }, compositionId: "1a2b3c4d-5e6f-4a1b-8c2d-3e4f5a6b7c8d", lineId: null, sizeLabel: "L" };
  const ready = { kind: "ready", lines: [line], subtotal: { amountMinor: 2900, currency: "usd" }, sandbox: true, tenders: ["card", "ctokens"], checkout: "allowed" };
  const { views } = render({ panels: [], views: [
    [ready, "card", { kind: "card_ready", retry: false }, true],
    [ready, "card", { kind: "card_checking" }, false],
    [ready, "card", { kind: "charged_no_order" }, false],
  ] }, { NEXT_PUBLIC_PAYMENTS_STRIPE_PUBLISHABLE_KEY: "pk_test_51AbCdEfGh0123456789" });
  const [open, checking, charged] = views;
  assert.match(text(open!), /Pay by card/); assert.doesNotMatch(open!, /aria-disabled/);
  for (const html of [checking, charged]) { assert.doesNotMatch(text(html!), /Pay by card/); assert.match(html!, /aria-disabled="true"[^>]*>Place order/); }
  for (const html of views) assert.doesNotMatch(html, /Card details/, "no client secret: the form never mounts");
});
