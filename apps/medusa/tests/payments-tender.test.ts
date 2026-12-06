// Payments P5a (ADR-0029 D1, D4, D5): tender mapping and the server-built provider input. SYNTHETIC values only.
import assert from "node:assert/strict";
import test from "node:test";
import { parseCtokensSessionInput } from "../src/modules/ctokens/service";
import { parseCardSessionInput } from "../src/modules/vynvori-stripe/service";
import { CARD_PROVIDER_ID, CTOKENS_PROVIDER_ID } from "../src/payments/providers";
import { brandForChannel, PROVIDER_FOR_TENDER, sessionData, spentTodayCtokens, TENDERS, TenderRefused } from "../src/payments/tender";

const refused = (code: string) => (error: unknown) => error instanceof TenderRefused && error.code === code;
const channels = new Map([["vynvori", "sc_SYNTHETICV"], ["memeskins", "sc_SYNTHETICM"], ["other-shop", "sc_SYNTHETICO"]]);

test("the tender set is closed and maps to exactly the two registered providers", () => {
  assert.deepEqual([...TENDERS], ["card", "ctokens"]);
  assert.deepEqual({ ...PROVIDER_FOR_TENDER }, { card: CARD_PROVIDER_ID, ctokens: CTOKENS_PROVIDER_ID });
  assert.ok(Object.isFrozen(PROVIDER_FOR_TENDER));
});

test("the brand comes from the cart's sales channel; an unknown or foreign channel refuses", () => {
  assert.equal(brandForChannel(channels, "sc_SYNTHETICV"), "vynvori");
  assert.equal(brandForChannel(channels, "sc_SYNTHETICM"), "memeskins");
  assert.throws(() => brandForChannel(channels, "sc_SYNTHETICO"), refused("TENDER_UNAVAILABLE"), "a storefront that is not a payment brand");
  assert.throws(() => brandForChannel(channels, "sc_NOPE"), refused("TENDER_UNAVAILABLE"));
  assert.throws(() => brandForChannel(channels, null), refused("TENDER_UNAVAILABLE"));
});

test("spent today counts only captured ctokens payments inside the UTC day, and an unreadable row refuses", () => {
  const start = new Date("2026-12-06T00:00:00.000Z");
  const order = (payments: object[]) => ({ payment_collections: [{ payments }] });
  const orders = [
    order([{ provider_id: CTOKENS_PROVIDER_ID, amount: 12.34, captured_at: "2026-12-06T01:00:00.000Z" }]),
    order([{ provider_id: CTOKENS_PROVIDER_ID, amount: "5", captured_at: "2026-12-06T23:59:59.000Z" }]),
    order([{ provider_id: CTOKENS_PROVIDER_ID, amount: 99, captured_at: "2026-12-05T23:59:59.000Z" }]),
    order([{ provider_id: CTOKENS_PROVIDER_ID, amount: 7, captured_at: null }]),
    order([{ provider_id: CARD_PROVIDER_ID, amount: 50, captured_at: "2026-12-06T02:00:00.000Z" }]),
  ];
  assert.equal(spentTodayCtokens(orders, start), 1734);
  assert.equal(spentTodayCtokens([], start), 0);
  assert.throws(() => spentTodayCtokens([order([{ provider_id: CTOKENS_PROVIDER_ID, amount: "x", captured_at: "2026-12-06T01:00:00.000Z" }])], start), refused("COMMERCE_UNAVAILABLE"));
  assert.throws(() => spentTodayCtokens([order([{ provider_id: CTOKENS_PROVIDER_ID, amount: 1, captured_at: "not a date" }])], start), refused("COMMERCE_UNAVAILABLE"));
});

test("session data is exactly what each provider's strict parser accepts, with Medusa's session id beside it", () => {
  const identity = { issuer: "https://issuer.example.invalid", subject: "0123456789abcdef01234567" };
  const base = { brand: "memeskins" as const, cartId: "cart_SYNTHETIC1", paymentCollectionId: "pay_col_SYNTHETIC1", identity, spentTodayCtokens: 250 };
  const card = sessionData({ ...base, tender: "card" });
  assert.deepEqual(parseCardSessionInput({ ...card, session_id: "payses_SYNTHETIC1" }).input,
    { schemaVersion: "payments-card-input.v1", brand: "memeskins", cartId: "cart_SYNTHETIC1", paymentCollectionId: "pay_col_SYNTHETIC1" });
  assert.ok(!JSON.stringify(card).includes(identity.subject), "card input carries no Portal identity");
  const ctokens = sessionData({ ...base, tender: "ctokens" });
  assert.deepEqual(parseCtokensSessionInput({ ...ctokens, session_id: "payses_SYNTHETIC1" }).input,
    { schemaVersion: "payments-ctokens-input.v1", brand: "memeskins", issuer: identity.issuer, subject: identity.subject, spentTodayCtokens: 250 });
});
