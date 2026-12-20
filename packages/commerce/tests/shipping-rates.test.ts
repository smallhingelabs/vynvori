import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  ShippingError, ceilDiv, checkedAdd, checkedMul, etaConsolidatedWorstCase, etaFromQuote, parseShippingRateTable, quoteUsDirect, shippingRegionReadiness, splitEvenly,
  type RateTableView, type ShippingParcel,
} from "../src/shipping-rates";
import { T0, auTable, usTable, view } from "./shipping-fixtures";

// M5 S13 (ADR-0031 D16). Every figure below is SYNTHETIC test data (obviously round numbers). None is a carrier, supplier or founder value and
// none is exported from src/. The module has no number of its own; these tests prove it reads every figure from a verified table.
const parcel = (over: Partial<ShippingParcel> = {}): ShippingParcel => ({ weightGrams: 400, lengthMm: 250, widthMm: 150, heightMm: 50, declaredValueMinor: 5000, ...over });
const throwsCode = (run: () => unknown, code: string) => assert.throws(run, (error: unknown) => error instanceof ShippingError && error.code === code);

test("parse: a complete synthetic US and AU table parse; the strict parser is total", () => {
  assert.equal(parseShippingRateTable(usTable()).region, "US");
  const au = parseShippingRateTable(auTable());
  assert.equal(au.region === "AU" && au.minimumBatchLines, 3);
  assert.equal(au.region === "AU" && au.direct.length, 1);
  // an AU table with no direct option is legal (direct is then never feasible)
  assert.equal(parseShippingRateTable(auTable({ direct: [] })).region, "AU");
});

test("parse: unknown keys, missing keys, wrong types, repeated ids, reversed transit and out-of-range shares are all refused", () => {
  const bad = (payload: unknown) => throwsCode(() => parseShippingRateTable(payload), "TABLE_INVALID");
  bad(null); bad([]); bad("x"); bad({});
  bad({ ...usTable(), schemaVersion: "shipping-rate-table.v2" });
  bad({ ...usTable(), region: "GB" });
  bad({ ...usTable(), extra: 1 });
  const { carrierRef: _drop, ...missing } = usTable() as Record<string, unknown>; bad(missing);
  bad(usTable({ currency: "usd" })); bad(usTable({ currency: "US" }));
  bad(usTable({ dutiesResponsibility: "unknown" }));
  bad(usTable({ bands: [] }));
  const band = (usTable().bands as Record<string, unknown>[])[0] as Record<string, unknown>;
  bad(usTable({ bands: [{ ...band, costMinor: -1 }] }));
  bad(usTable({ bands: [{ ...band, costMinor: 1.5 }] }));
  bad(usTable({ bands: [{ ...band, costMinor: "1500" }] }));
  bad(usTable({ bands: [{ ...band, costMinor: Number.MAX_SAFE_INTEGER + 1 }] }));
  bad(usTable({ bands: [{ ...band, maxWeightGrams: 0 }] }));
  bad(usTable({ bands: [{ ...band, transitDaysMin: 9, transitDaysMax: 3 }] }));
  bad(usTable({ bands: [band, band] }));
  bad(usTable({ bands: [{ ...band, bandId: "has space" }] }));
  bad(auTable({ minimumBatchLines: 0 }));
  bad(auTable({ bundleBands: [] })); bad(auTable({ localPostBands: [] }));
  bad(auTable({ delayRiskPerLinePerDayMinor: -1 }));
  bad(auTable({ importFees: { gstBasisPoints: 10001, gstBase: "declared_value", fixedFeeMinor: 0, perLineFeeMinor: 0 } }));
  bad(auTable({ importFees: { gstBasisPoints: 100, gstBase: "something", fixedFeeMinor: 0, perLineFeeMinor: 0 } }));
  bad(auTable({ importFees: { gstBasisPoints: 100, gstBase: "declared_value", fixedFeeMinor: 0 } }));
  bad(auTable({ handling: { fixedMinor: 0, perLineMinor: 0, extra: 1 } }));
});

test("readiness: a region is open only for an approved, verified, effective, unexpired, valid table of its own region", () => {
  const open = shippingRegionReadiness({ region: "US", now: T0, table: view(usTable()) });
  assert.equal(open.open, true);
  assert.equal(open.open && open.tableSha256, "a".repeat(64));
  const closed = (table: RateTableView | null, reason: string, region: "US" | "AU" = "US", flag?: boolean) => {
    const result = shippingRegionReadiness({ region, now: T0, australiaBatchFlagOpen: flag, table });
    assert.deepEqual([result.open, result.open ? null : result.reason], [false, reason]);
  };
  closed(null, "NO_TABLE");
  closed(view(usTable(), { approvalStatus: "draft", verifiedBy: null, verifiedAt: null }), "TABLE_NOT_APPROVED");
  closed(view(usTable(), { approvalStatus: "revoked" }), "TABLE_NOT_APPROVED");
  closed(view(usTable(), { verifiedBy: null }), "TABLE_NOT_APPROVED"); // approved with no verifier is never trusted
  closed(view(usTable(), { effectiveFrom: "2026-03-01T00:00:00.001Z" }), "TABLE_NOT_EFFECTIVE");
  closed(view(usTable(), { expiresAt: T0 }), "TABLE_EXPIRED"); // the expiry instant itself is already closed
  closed(view(usTable(), { expiresAt: "2026-02-28T23:59:59.999Z" }), "TABLE_EXPIRED");
  closed(view(auTable(), { region: "AU" }), "TABLE_INVALID", "US"); // an AU table never opens the US
  closed(view(usTable(), { region: "AU" }), "TABLE_INVALID", "AU", true); // the row says AU but the payload says US
  closed(view({ ...usTable(), junk: true }), "TABLE_INVALID");
  closed(view(usTable(), { effectiveFrom: "yesterday" }), "TABLE_INVALID");
});

test("readiness: Australia is closed unless the feature flag is exactly true, whatever the table says", () => {
  const table = view(auTable());
  for (const flag of [undefined, false, 0 as unknown as boolean, "true" as unknown as boolean, 1 as unknown as boolean]) {
    const result = shippingRegionReadiness({ region: "AU", now: T0, australiaBatchFlagOpen: flag, table });
    assert.deepEqual([result.open, result.open ? null : result.reason], [false, "FLAG_CLOSED"]);
  }
  assert.equal(shippingRegionReadiness({ region: "AU", now: T0, australiaBatchFlagOpen: true, table }).open, true);
  // the US has no flag of its own: it is open on a verified table alone
  assert.equal(shippingRegionReadiness({ region: "US", now: T0, table: view(usTable()) }).open, true);
});

test("US quote: cheapest band that fits every limit, dimensions compared longest to shortest; none fits means no quote", () => {
  const ready = shippingRegionReadiness({ region: "US", now: T0, table: view(usTable()) });
  const quote = quoteUsDirect(ready, parcel());
  assert.equal(quote.kind === "quoted" && quote.bandId, "us-small");
  assert.equal(quote.kind === "quoted" && quote.costMinor, 1500);
  assert.equal(quote.kind === "quoted" && quote.dutiesResponsibility, "delivered_duties_paid");
  // rotated: 50 x 250 x 150 is the same box
  assert.equal(quoteUsDirect(ready, parcel({ lengthMm: 50, widthMm: 250, heightMm: 150 })).kind, "quoted");
  // too heavy for small, fits large
  const heavy = quoteUsDirect(ready, parcel({ weightGrams: 501 }));
  assert.equal(heavy.kind === "quoted" && heavy.bandId, "us-large");
  // declared value above small's cap
  assert.equal((quoteUsDirect(ready, parcel({ declaredValueMinor: 20001 })) as { bandId: string }).bandId, "us-large");
  const none = quoteUsDirect(ready, parcel({ weightGrams: 2001 }));
  assert.deepEqual(none, { kind: "not_available", reason: "NO_BAND" });
  throwsCode(() => quoteUsDirect(ready, parcel({ weightGrams: 0 })), "INPUT_INVALID");
  throwsCode(() => quoteUsDirect(ready, parcel({ declaredValueMinor: 1.5 })), "INPUT_INVALID");
});

test("US quote ties are broken by shorter worst-case transit then band id, so the choice is reproducible", () => {
  const same = { maxWeightGrams: 500, maxLengthMm: 300, maxWidthMm: 200, maxHeightMm: 100, maxDeclaredValueMinor: 20000, costMinor: 1000 };
  const table = usTable({ bands: [
    { bandId: "b-slow", ...same, transitDaysMin: 5, transitDaysMax: 9 }, { bandId: "b-fast-z", ...same, transitDaysMin: 3, transitDaysMax: 6 }, { bandId: "b-fast-a", ...same, transitDaysMin: 3, transitDaysMax: 6 },
  ] });
  const quote = quoteUsDirect(shippingRegionReadiness({ region: "US", now: T0, table: view(table) }), parcel());
  assert.equal(quote.kind === "quoted" && quote.bandId, "b-fast-a");
});

test("no price and no ETA without an approved table: every closed reason yields no quote and no ETA", () => {
  for (const table of [null, view(usTable(), { approvalStatus: "draft", verifiedBy: null, verifiedAt: null }), view(usTable(), { expiresAt: T0 }), view(usTable(), { approvalStatus: "revoked" })]) {
    const quote = quoteUsDirect(shippingRegionReadiness({ region: "US", now: T0, table }), parcel());
    assert.equal(quote.kind, "not_available");
    assert.equal(etaFromQuote(quote, T0), null);
  }
  const eta = etaFromQuote(quoteUsDirect(shippingRegionReadiness({ region: "US", now: T0, table: view(usTable()) }), parcel()), T0);
  assert.deepEqual(eta && [eta.earliest, eta.latest, eta.tableVersion], ["2026-03-06T00:00:00.000Z", "2026-03-10T00:00:00.000Z", 1], "the window is the quoted band's transit days from dispatch");
  assert.equal(eta?.tableSha256, "a".repeat(64), "the ETA names the table version it is grounded in");
});

test("AU worst-case ETA: wait ceiling plus the slowest bundle plus the parcel's local transit; closed means none", () => {
  const ready = shippingRegionReadiness({ region: "AU", now: T0, australiaBatchFlagOpen: true, table: view(auTable()) });
  const eta = etaConsolidatedWorstCase(ready, parcel(), "2026-03-11T00:00:00.000Z");
  assert.deepEqual(eta && [eta.earliest, eta.latest], ["2026-03-23T00:00:00.000Z", "2026-03-31T00:00:00.000Z"]); // +10+2 and +16+4 days
  assert.equal(etaConsolidatedWorstCase(ready, parcel({ weightGrams: 5000 }), T0), null, "no local post band fits");
  assert.equal(etaConsolidatedWorstCase(shippingRegionReadiness({ region: "AU", now: T0, australiaBatchFlagOpen: false, table: view(auTable()) }), parcel(), T0), null);
  assert.equal(etaConsolidatedWorstCase(shippingRegionReadiness({ region: "US", now: T0, table: view(usTable()) }), parcel(), T0), null);
});

test("arithmetic is checked and exact: overflow throws, GST rounds up, splits keep every minor unit", () => {
  throwsCode(() => checkedAdd(Number.MAX_SAFE_INTEGER, 1), "OVERFLOW");
  throwsCode(() => checkedMul(Number.MAX_SAFE_INTEGER, 2), "OVERFLOW");
  assert.equal(ceilDiv(10001, 10000), 2); assert.equal(ceilDiv(10000, 10000), 1); assert.equal(ceilDiv(0, 10000), 0);
  assert.deepEqual(splitEvenly(10, 3), [4, 3, 3]);
  assert.equal(splitEvenly(1_000_003, 7).reduce((a, b) => a + b, 0), 1_000_003);
  throwsCode(() => splitEvenly(10, 0), "INPUT_INVALID");
});

test("static: the shipping sources have no number of their own, no I/O, no clock and no randomness", () => {
  for (const file of ["shipping-rates.ts", "shipping-consolidation.ts"]) {
    const source = readFileSync(join(import.meta.dirname, "../src", file), "utf8");
    const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1").replace(/^const (REF|CURRENCY|ISO) = .*$/gm, "").replace(/`(?:\\.|[^`\\])*`/g, "``").replace(/"(?:\\.|[^"\\])*"/g, '""');
    const numbers = [...code.matchAll(/(?<![\w.$])\d+(?:\.\d+)?(?![\w.])/g)].map(match => match[0]);
    assert.deepEqual([...new Set(numbers)].filter(n => !["0", "1", "2"].includes(n)), [], `${file}: only identity constants (array indexes, a minimum of one) may appear; 10_000 and 86_400_000 are named unit constants`);
    assert.doesNotMatch(code, /\b(Date\.now|new Date\(\)|Math\.random|setTimeout|fetch|process\.|require\(|readFile|writeFile|crypto\.random)/);
    assert.doesNotMatch(source, /from\s+"(node:fs|node:net|node:http|node:https|node:child_process|node:dns)"/);
  }
  const rates = readFileSync(join(import.meta.dirname, "../src/shipping-rates.ts"), "utf8");
  assert.match(rates, /DAY_MS = 86_400_000/); assert.match(rates, /> 10_000/);
});
