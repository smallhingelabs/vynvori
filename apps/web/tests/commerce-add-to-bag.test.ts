import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { BAG_LINE_CEILING, addFailure, bagWithQuote, quoteFor, sizesFrom } from "../src/components/editor/add-to-bag-model";
import { parseBag } from "../src/components/commerce/cart-model";

// M4 S11d (ADR-0030; Root grants 2026-12-06 19:20Z and 19:40Z): "Add to bag" on the proof review page. With the commerce gate
// closed the review renders exactly the M3 page (goldens below were taken from main ebff0cb's review.tsx); open, sizes come only
// from the catalogue projection, the price only from the signed quote for this exact version, and the bag stays the S11 shape.
const web = path.resolve(__dirname, "..");
const read = (file: string) => readFileSync(path.join(web, file), "utf8");
const COMPOSITION = "1a2b3c4d-5e6f-4a1b-8c2d-3e4f5a6b7c8d", VERSION = "0f8e7d6c-5b4a-4321-8fed-cba987654321";
const SYNTHETIC_QUOTE_ID = "5d1c3a2b-7e6f-4a1b-9c2d-3e4f5a6b7c8d";

function quote(over: Partial<Record<string, unknown>> = {}) {
  return {
    schemaVersion: "commerce-quote-view.v1", quoteId: SYNTHETIC_QUOTE_ID, storefrontId: "vynvori", compositionVersionId: VERSION,
    medusaVariantId: "variant_SYNM", zones: ["front"], currency: "usd",
    components: [{ kind: "garment_unit", policyLineId: "synthetic.unit", zoneId: null, amountMinor: 2900 }],
    unitPriceMinor: 2900, quantity: 1, profileStatus: "sandbox_quote_only",
    issuedAt: "2026-12-06T11:50:00.000Z", expiresAt: "2026-12-06T12:10:00.000Z", ...over,
  };
}
const PROJECTION = {
  schemaVersion: "catalog-product.v1", storefrontId: "vynvori", handle: "black-oversized-tee", title: "SYNTHETIC tee", currency: "usd",
  sizes: [{ medusaVariantId: "variant_SYNM", sizeLabel: "SYNM", available: true }, { medusaVariantId: "variant_SYNL", sizeLabel: "SYNL", available: false }],
  printOptions: [{ printOptionId: "synthetic.front", zones: ["front"], priceMinor: 2900 }], pricePolicyVersion: "synthetic.v1",
};

// ---- closed gate: the M3 page exactly -------------------------------------------------------------------------------------------

/** sha256 of renderToStaticMarkup for each state of main ebff0cb's review.tsx (before S11d). */
const GOLDEN = {
  invalid: "c6e3831ba6dce74e9dd008fa692214f4a2f8e44f1e6e8dfab3bdf6bb0c187162",
  loading: "b3096a7c35a4e130a270dab68b09d1d80db59b73c1056f198858f0fbdba26731",
  error: "551971b5ff9ca48d7097c866a3d8a56d4c212703733a2c4f2182b0fb8e9f6476",
  readyIssues: "b89a0dbf254fd11c81d6aa72de08f9486728cdfc5e35afa32b50437bc7047721",
  readyClean: "51760b29ce44ffe382005fd9091955d5c71628c52ae7e169d4abc053f8a2d2e5",
};
const RENDER = `
import { createHash } from "node:crypto";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
const { Review, ReviewView } = await import(${JSON.stringify(path.join(web, "src/components/editor/review.tsx"))});
const { C, V, projection } = JSON.parse(process.argv[1]);
const identity = { compositionVersionId: V, sceneHashSha256: "a".repeat(64), printProfileVersion: "synthetic-preview.v1" };
const readyIssues = { status: "ready", value: { review: { identity, validation: { state: "blocked" }, newUnfrozenEditsExist: true }, issues: [{ code: "LOW_DPI", severity: "warning", layerId: "l1" }, { code: "OUT_OF_ZONE", severity: "hard_error" }] } };
const readyClean = { status: "ready", value: { review: { identity, validation: null, newUnfrozenEditsExist: false }, issues: [] } };
const error = { status: "error", text: "This version could not be opened. It may have expired or belong to another account." };
const digest = html => createHash("sha256").update(html).digest("hex");
const view = (state, commerce, versionId = V) => renderToStaticMarkup(createElement(ReviewView, { compositionId: C, versionId, invalid: false, state, commerce }));
const onAdd = async () => ({ kind: "added" });
const ready = { status: "ready", sizes: projection.sizes };
process.stdout.write(JSON.stringify({
  closed: {
    invalid: digest(renderToStaticMarkup(createElement(Review, { compositionId: "", versionId: "", commerce: false }))),
    loading: digest(renderToStaticMarkup(createElement(Review, { compositionId: C, versionId: V }))),
    loadingFalse: digest(renderToStaticMarkup(createElement(Review, { compositionId: C, versionId: V, commerce: false }))),
    error: digest(view(error, null)), readyIssues: digest(view(readyIssues, null)), readyClean: digest(view(readyClean, null)),
  },
  open: {
    clean: view(readyClean, { sizes: ready, onAdd }), blocked: view(readyIssues, { sizes: ready, onAdd }),
    mismatch: view(readyClean, { sizes: ready, onAdd }, "9f8e7d6c-5b4a-4321-8fed-cba987654321"),
    loading: view(readyClean, { sizes: { status: "loading" }, onAdd }), unavailable: view(readyClean, { sizes: { status: "unavailable" }, onAdd }),
  },
}));
`;
const rendered = () => JSON.parse(execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", RENDER, JSON.stringify({ C: COMPOSITION, V: VERSION, projection: PROJECTION })],
  { cwd: web, env: { ...process.env, NODE_OPTIONS: "" }, encoding: "utf8" })) as { closed: Record<keyof typeof GOLDEN | "loadingFalse", string>; open: Record<"clean" | "blocked" | "mismatch" | "loading" | "unavailable", string> };
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ");

test("review closed: every state renders main's M3 review byte-for-byte (no prop, or commerce false)", () => {
  const { closed } = rendered();
  assert.equal(closed.invalid, GOLDEN.invalid);
  assert.equal(closed.loading, GOLDEN.loading);
  assert.equal(closed.loadingFalse, GOLDEN.loading);
  assert.equal(closed.error, GOLDEN.error);
  assert.equal(closed.readyIssues, GOLDEN.readyIssues);
  assert.equal(closed.readyClean, GOLDEN.readyClean);
});

test("review page: the gate is read per request on the server and is the only way the bag appears", () => {
  const page = read("src/app/customize/[compositionId]/review/page.tsx");
  assert.match(page, /export const dynamic = "force-dynamic";/);
  assert.match(page, /commerce=\{commerceGateOpen\(process\.env\)\}/);
  const review = read("src/components/editor/review.tsx");
  assert.match(review, /commerce = false/, "the prop defaults closed");
  assert.match(review, /if \(!commerce \|\| invalid\) return;/, "no catalogue request while closed");
});

// ---- open gate -------------------------------------------------------------------------------------------------------------------

test("review open: sizes from the projection, sandbox disclosed, add disabled on a blocked version or a version mismatch (ED-03)", () => {
  const { open } = rendered();
  const clean = text(open.clean);
  assert.match(open.clean, /<legend class="ed-h">Size<\/legend>/);
  assert.match(open.clean, /<fieldset role="radiogroup" aria-required="true">/);
  assert.match(open.clean, /<label><input type="radio" name="proof-size" value="variant_SYNM"[^>]*\/> SYNM<\/label>/, "the whole row is the radio's label");
  assert.match(open.clean, /<input type="radio" disabled="" name="proof-size" value="variant_SYNL"\/>/, "an unavailable size cannot be chosen");
  assert.match(clean, /SYNL \(not available\)/);
  assert.match(clean, /Add to bag/);
  assert.doesNotMatch(clean, /Order — not available yet/);
  assert.match(clean, /Sandbox: no real payment is taken, and a person checks every print/);
  assert.doesNotMatch(clean, /\$\d/, "no price is shown before a quote exists");
  assert.match(text(open.blocked), /This version has blocking issues/);
  assert.match(open.blocked, /aria-disabled="true" aria-describedby="proof-bag-blocked"/, "the blocked button names its reason");
  assert.match(text(open.mismatch), /does not match the version you opened/);
  assert.match(open.loading, /<p class="sr-only" role="status"><\/p>/, "one status region, present before anything is said");
  assert.match(text(open.loading), /Loading sizes…/);
  assert.match(text(open.unavailable), /Adding to the bag is not available right now\./);
  assert.doesNotMatch(open.unavailable, /Add to bag/);
  assert.match(open.unavailable, /role="status"/, "the status region is the same element in every state");
});

test("sizes: only an exact catalogue projection; closed, unconfigured or malformed answers are unavailable", () => {
  assert.deepEqual(sizesFrom({ status: 200, body: PROJECTION }), { status: "ready", sizes: PROJECTION.sizes });
  assert.deepEqual(sizesFrom({ status: 503, body: { error: { code: "CATALOG_DISABLED" } } }), { status: "unavailable" });
  assert.deepEqual(sizesFrom({ status: 200, body: { ...PROJECTION, sizes: [] } }), { status: "unavailable" });
  assert.deepEqual(sizesFrom({ status: 200, body: { ...PROJECTION, extra: 1 } }), { status: "unavailable" });
  assert.deepEqual(sizesFrom(null), { status: "unavailable" });
});

test("quote: used only when bound to exactly this version and the chosen variant", () => {
  assert.equal(quoteFor({ status: 201, body: { quote: quote() } }, VERSION, "variant_SYNM")?.quoteId, SYNTHETIC_QUOTE_ID);
  assert.equal(quoteFor({ status: 200, body: { quote: quote() } }, VERSION, "variant_SYNM")?.quoteId, SYNTHETIC_QUOTE_ID, "a replay is the same quote");
  assert.equal(quoteFor({ status: 201, body: { quote: quote() } }, "9f8e7d6c-5b4a-4321-8fed-cba987654321", "variant_SYNM"), null);
  assert.equal(quoteFor({ status: 201, body: { quote: quote() } }, VERSION, "variant_SYNL"), null);
  assert.equal(quoteFor({ status: 201, body: { quote: quote({ unitPriceMinor: 1 }) } }, VERSION, "variant_SYNM"), null, "components must sum");
  assert.equal(quoteFor({ status: 409, body: { quote: quote() } }, VERSION, "variant_SYNM"), null);
  assert.equal(addFailure({ status: 422, body: { error: { code: "COMMERCE_PRINT_PROFILE_UNAPPROVED" } } }), "PRINT_PROFILE_UNAPPROVED");
  assert.equal(addFailure({ status: 500, body: "<html>" }), "UNAVAILABLE");
  assert.equal(addFailure(null), "UNAVAILABLE");
});

test("bag: the quote becomes a new S11 line the cart reads back; same quote once; foreign or broken lines dropped; full bag refused", () => {
  const q = quoteFor({ status: 201, body: { quote: quote() } }, VERSION, "variant_SYNM")!;
  const first = bagWithQuote(null, q, COMPOSITION, "SYNM")!;
  const bag = parseBag(first, "vynvori");
  assert.equal(bag.lines.length, 1);
  assert.deepEqual({ ...bag.lines[0], quote: bag.lines[0]!.quote.quoteId }, { quote: SYNTHETIC_QUOTE_ID, compositionId: COMPOSITION, lineId: null, sizeLabel: "SYNM" });
  assert.equal(bagWithQuote(first, q, COMPOSITION, "SYNM"), first, "the same quote twice is one line");
  const withCart = JSON.stringify({ cartId: "cart_SYN1", lines: [{ quote: quote({ quoteId: "6d1c3a2b-7e6f-4a1b-9c2d-3e4f5a6b7c8d" }), compositionId: COMPOSITION, lineId: "cali_SYN1", sizeLabel: "SYNM" },
    { quote: quote({ quoteId: "7d1c3a2b-7e6f-4a1b-9c2d-3e4f5a6b7c8d", storefrontId: "memeskins" }), compositionId: COMPOSITION, lineId: null, sizeLabel: "SYNM" }, { junk: true }] });
  const next = parseBag(bagWithQuote(withCart, q, COMPOSITION, "SYNM"), "vynvori");
  assert.equal(next.cartId, "cart_SYN1", "the server cart is kept");
  assert.deepEqual(next.lines.map(line => [line.quote.quoteId.slice(0, 1), line.lineId]), [["6", "cali_SYN1"], ["5", null]], "existing line kept, other brand and junk dropped");
  assert.notEqual(bagWithQuote("{not json", q, COMPOSITION, "SYNM"), null, "an unreadable bag starts empty");
  const full = JSON.stringify({ cartId: null, lines: Array.from({ length: BAG_LINE_CEILING }, (_, i) => ({ quote: quote({ quoteId: `${String(i).padStart(8, "0")}-7e6f-4a1b-9c2d-3e4f5a6b7c8d` }), compositionId: COMPOSITION, lineId: null, sizeLabel: "SYNM" })) });
  assert.equal(parseBag(full, "vynvori").lines.length, BAG_LINE_CEILING);
  assert.equal(bagWithQuote(full, q, COMPOSITION, "SYNM"), null);
});

test("add to bag files: no fetch outside review.tsx, no literal price or size, no storage but the session bag", () => {
  for (const file of ["src/components/editor/add-to-bag.tsx", "src/components/editor/add-to-bag-model.ts"]) {
    const source = read(file);
    assert.doesNotMatch(source, /fetch\s*\(/, `${file}: fetch only in review.tsx`);
    assert.doesNotMatch(source, /\$\s?\d|amountMinor:\s*\d|priceMinor:\s*\d/, `${file}: no literal price`);
    assert.doesNotMatch(source, /["'](?:XS|S|M|L|XL|XXL|Small|Medium|Large)["']/, `${file}: no literal size`);
    assert.doesNotMatch(source, /localStorage/);
  }
  const review = read("src/components/editor/review.tsx");
  assert.deepEqual([...new Set([...review.matchAll(/["'`](\/api\/[^"'`$]*)/g)].map(m => m[1]))].sort(),
    ["/api/auth/csrf", "/api/v1/catalog/black-oversized-tee", "/api/v1/compositions/"], "the review calls only these routes");
  assert.match(review, /redirect: "error"/);
});
