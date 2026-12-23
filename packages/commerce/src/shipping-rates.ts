/**
 * M5 S13 (ADR-0031 D16): versioned, manual shipping rate tables and the pure functions that read them. NO I/O, no clock, no randomness.
 *
 * Mechanics, not numbers. This file contains no rate, fee, rate of GST, threshold, ceiling or delay price. Every figure is a field of a
 * rate table that a human verified (the database stores it immutable, `shipping_rate_tables`, production 0006), and a region with no
 * active table is CLOSED: no quote, no ETA, no batch. Money is an integer in minor units of the table's own currency and every sum is
 * checked (an unsafe integer throws, it never wraps into a wrong price). Times are ISO-8601 UTC strings; a day is one fixed length of the DAY_MS constant (no business
 * calendar is invented). Rounding that has to happen (GST) rounds UP, so an estimate is never below the cost.
 *
 * The database checks only that a payload is an object of the right schema and region; this file is where a payload is validated in full
 * (`parseShippingRateTable`, strict: an unknown key is an error). A caller must parse before it stores and again after it loads.
 */

export const SHIPPING_RATE_TABLE_SCHEMA = "shipping-rate-table.v1" as const;
export const DAY_MS = 86_400_000;

export type ShippingErrorCode = "TABLE_INVALID" | "INPUT_INVALID" | "OVERFLOW";
export class ShippingError extends Error {
  constructor(readonly code: ShippingErrorCode, detail?: string) { super(detail ? `${code}: ${detail}` : code); this.name = "ShippingError"; }
}

export type ShippingParcel = Readonly<{ weightGrams: number; lengthMm: number; widthMm: number; heightMm: number; declaredValueMinor: number }>;

/** One price point for sending ONE parcel direct. A parcel fits when every limit holds (dimensions compared longest to shortest). */
export type DirectBandV1 = Readonly<{
  bandId: string;
  maxWeightGrams: number; maxLengthMm: number; maxWidthMm: number; maxHeightMm: number; maxDeclaredValueMinor: number;
  costMinor: number; transitDaysMin: number; transitDaysMax: number;
}>;

export type UsRateTableV1 = Readonly<{
  schemaVersion: typeof SHIPPING_RATE_TABLE_SCHEMA; region: "US"; currency: string; carrierRef: string;
  /** Who pays duties and taxes at the door (doc 11). */
  dutiesResponsibility: "delivered_duties_paid" | "delivered_duties_unpaid";
  returnsSenderRef: string;
  customsDocumentTypes: readonly string[];
  bands: readonly DirectBandV1[];
}>;

export type BundleBandV1 = Readonly<{ bandId: string; maxTotalWeightGrams: number; costMinor: number; transitDaysMin: number; transitDaysMax: number }>;
export type LocalPostBandV1 = Readonly<{
  bandId: string; maxWeightGrams: number; maxLengthMm: number; maxWidthMm: number; maxHeightMm: number; costMinor: number; transitDaysMin: number; transitDaysMax: number;
}>;

/** `international_bundle_cost + import/GST/fees + Marcus_handling + local_post + delay_risk` (doc 11), every term a typed field. */
export type AuRateTableV1 = Readonly<{
  schemaVersion: typeof SHIPPING_RATE_TABLE_SCHEMA; region: "AU"; currency: string; consolidatorRef: string; carrierRef: string;
  /** Lines needed before the batch counts as reached. */
  minimumBatchLines: number;
  bundleBands: readonly BundleBandV1[];
  importFees: Readonly<{ gstBasisPoints: number; gstBase: "declared_value" | "declared_value_plus_bundle_share"; fixedFeeMinor: number; perLineFeeMinor: number }>;
  handling: Readonly<{ fixedMinor: number; perLineMinor: number }>;
  localPostBands: readonly LocalPostBandV1[];
  /** Price of one waited day per line, the "delay risk" term. */
  delayRiskPerLinePerDayMinor: number;
  /** Feasible direct shipment from the origin to the recipient (may be empty: then direct is never feasible). */
  direct: readonly DirectBandV1[];
}>;
export type ShippingRateTableV1 = UsRateTableV1 | AuRateTableV1;

// ---- strict parsing ------------------------------------------------------------------------------------------------------------------

const REF = /^[A-Za-z0-9._:-]{1,160}$/;
const CURRENCY = /^[A-Z]{3}$/;
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const invalid = (detail: string): never => { throw new ShippingError("TABLE_INVALID", detail); };
function exact(value: unknown, keys: readonly string[], where: string): Record<string, unknown> {
  if (!isRecord(value)) return invalid(`${where} is not an object`);
  const extra = Object.keys(value).filter(key => !keys.includes(key)), missing = keys.filter(key => !(key in value));
  if (extra.length || missing.length) return invalid(`${where} keys (extra ${extra.join(",") || "none"}, missing ${missing.join(",") || "none"})`);
  return value;
}
const uint = (value: unknown, where: string, min = 0): number => { if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) return invalid(`${where} must be an integer >= ${min}`); return value; };
const ref = (value: unknown, where: string): string => { if (typeof value !== "string" || !REF.test(value)) return invalid(`${where} must be a reference`); return value; };
const list = (value: unknown, where: string, min: number): unknown[] => { if (!Array.isArray(value) || value.length < min) return invalid(`${where} must be a list of at least ${min}`); return value; };
const unique = (ids: readonly string[], where: string) => { if (new Set(ids).size !== ids.length) invalid(`${where} ids repeat`); };
const days = (min: unknown, max: unknown, where: string) => {
  const low = uint(min, `${where}.transitDaysMin`), high = uint(max, `${where}.transitDaysMax`);
  if (low > high) invalid(`${where} transit days are reversed`);
  return [low, high] as const;
};

function parseDirectBand(raw: unknown, where: string): DirectBandV1 {
  const b = exact(raw, ["bandId", "maxWeightGrams", "maxLengthMm", "maxWidthMm", "maxHeightMm", "maxDeclaredValueMinor", "costMinor", "transitDaysMin", "transitDaysMax"], where);
  const [transitDaysMin, transitDaysMax] = days(b.transitDaysMin, b.transitDaysMax, where);
  return {
    bandId: ref(b.bandId, `${where}.bandId`), maxWeightGrams: uint(b.maxWeightGrams, `${where}.maxWeightGrams`, 1), maxLengthMm: uint(b.maxLengthMm, `${where}.maxLengthMm`, 1),
    maxWidthMm: uint(b.maxWidthMm, `${where}.maxWidthMm`, 1), maxHeightMm: uint(b.maxHeightMm, `${where}.maxHeightMm`, 1),
    maxDeclaredValueMinor: uint(b.maxDeclaredValueMinor, `${where}.maxDeclaredValueMinor`, 1), costMinor: uint(b.costMinor, `${where}.costMinor`), transitDaysMin, transitDaysMax,
  };
}
const parseDirectBands = (raw: unknown, where: string, min: number) => {
  const bands = list(raw, where, min).map((band, index) => parseDirectBand(band, `${where}[${index}]`));
  unique(bands.map(band => band.bandId), where);
  return bands;
};

/** Strict and total: returns a typed table or throws `ShippingError("TABLE_INVALID")`. Never partially accepts a payload. */
export function parseShippingRateTable(input: unknown): ShippingRateTableV1 {
  if (!isRecord(input)) return invalid("payload is not an object");
  if (input.schemaVersion !== SHIPPING_RATE_TABLE_SCHEMA) return invalid("unknown schema version");
  if (input.region === "US") {
    const t = exact(input, ["schemaVersion", "region", "currency", "carrierRef", "dutiesResponsibility", "returnsSenderRef", "customsDocumentTypes", "bands"], "US table");
    if (typeof t.currency !== "string" || !CURRENCY.test(t.currency)) return invalid("currency");
    if (t.dutiesResponsibility !== "delivered_duties_paid" && t.dutiesResponsibility !== "delivered_duties_unpaid") return invalid("dutiesResponsibility");
    const customsDocumentTypes = list(t.customsDocumentTypes, "customsDocumentTypes", 0).map((type, index) => ref(type, `customsDocumentTypes[${index}]`));
    unique(customsDocumentTypes, "customsDocumentTypes");
    return {
      schemaVersion: SHIPPING_RATE_TABLE_SCHEMA, region: "US", currency: t.currency, carrierRef: ref(t.carrierRef, "carrierRef"), dutiesResponsibility: t.dutiesResponsibility,
      returnsSenderRef: ref(t.returnsSenderRef, "returnsSenderRef"), customsDocumentTypes, bands: parseDirectBands(t.bands, "bands", 1),
    };
  }
  if (input.region === "AU") {
    const t = exact(input, ["schemaVersion", "region", "currency", "consolidatorRef", "carrierRef", "minimumBatchLines", "bundleBands", "importFees", "handling", "localPostBands", "delayRiskPerLinePerDayMinor", "direct"], "AU table");
    if (typeof t.currency !== "string" || !CURRENCY.test(t.currency)) return invalid("currency");
    const fees = exact(t.importFees, ["gstBasisPoints", "gstBase", "fixedFeeMinor", "perLineFeeMinor"], "importFees");
    if (fees.gstBase !== "declared_value" && fees.gstBase !== "declared_value_plus_bundle_share") return invalid("importFees.gstBase");
    const gstBasisPoints = uint(fees.gstBasisPoints, "importFees.gstBasisPoints");
    if (gstBasisPoints > 10_000) return invalid("importFees.gstBasisPoints is a share of one whole");
    const handling = exact(t.handling, ["fixedMinor", "perLineMinor"], "handling");
    const bundleBands = list(t.bundleBands, "bundleBands", 1).map((raw, index): BundleBandV1 => {
      const b = exact(raw, ["bandId", "maxTotalWeightGrams", "costMinor", "transitDaysMin", "transitDaysMax"], `bundleBands[${index}]`);
      const [transitDaysMin, transitDaysMax] = days(b.transitDaysMin, b.transitDaysMax, `bundleBands[${index}]`);
      return { bandId: ref(b.bandId, `bundleBands[${index}].bandId`), maxTotalWeightGrams: uint(b.maxTotalWeightGrams, `bundleBands[${index}].maxTotalWeightGrams`, 1), costMinor: uint(b.costMinor, `bundleBands[${index}].costMinor`), transitDaysMin, transitDaysMax };
    });
    unique(bundleBands.map(band => band.bandId), "bundleBands");
    const localPostBands = list(t.localPostBands, "localPostBands", 1).map((raw, index): LocalPostBandV1 => {
      const b = exact(raw, ["bandId", "maxWeightGrams", "maxLengthMm", "maxWidthMm", "maxHeightMm", "costMinor", "transitDaysMin", "transitDaysMax"], `localPostBands[${index}]`);
      const [transitDaysMin, transitDaysMax] = days(b.transitDaysMin, b.transitDaysMax, `localPostBands[${index}]`);
      return {
        bandId: ref(b.bandId, `localPostBands[${index}].bandId`), maxWeightGrams: uint(b.maxWeightGrams, "localPost.maxWeightGrams", 1), maxLengthMm: uint(b.maxLengthMm, "localPost.maxLengthMm", 1),
        maxWidthMm: uint(b.maxWidthMm, "localPost.maxWidthMm", 1), maxHeightMm: uint(b.maxHeightMm, "localPost.maxHeightMm", 1), costMinor: uint(b.costMinor, "localPost.costMinor"), transitDaysMin, transitDaysMax,
      };
    });
    unique(localPostBands.map(band => band.bandId), "localPostBands");
    return {
      schemaVersion: SHIPPING_RATE_TABLE_SCHEMA, region: "AU", currency: t.currency, consolidatorRef: ref(t.consolidatorRef, "consolidatorRef"), carrierRef: ref(t.carrierRef, "carrierRef"),
      minimumBatchLines: uint(t.minimumBatchLines, "minimumBatchLines", 1), bundleBands,
      importFees: { gstBasisPoints, gstBase: fees.gstBase, fixedFeeMinor: uint(fees.fixedFeeMinor, "importFees.fixedFeeMinor"), perLineFeeMinor: uint(fees.perLineFeeMinor, "importFees.perLineFeeMinor") },
      handling: { fixedMinor: uint(handling.fixedMinor, "handling.fixedMinor"), perLineMinor: uint(handling.perLineMinor, "handling.perLineMinor") },
      localPostBands, delayRiskPerLinePerDayMinor: uint(t.delayRiskPerLinePerDayMinor, "delayRiskPerLinePerDayMinor"), direct: parseDirectBands(t.direct, "direct", 0),
    };
  }
  return invalid("region must be US or AU");
}

// ---- checked arithmetic and time -----------------------------------------------------------------------------------------------------

export const checkedAdd = (...terms: number[]): number => {
  let sum = 0;
  for (const term of terms) { sum += term; if (!Number.isSafeInteger(sum) || sum < 0) throw new ShippingError("OVERFLOW"); }
  return sum;
};
export const checkedMul = (a: number, b: number): number => { const product = a * b; if (!Number.isSafeInteger(product) || product < 0) throw new ShippingError("OVERFLOW"); return product; };
/** Division rounding UP (never under-estimates a cost). */
export const ceilDiv = (numerator: number, denominator: number): number => { const q = Math.floor(numerator / denominator); return numerator % denominator === 0 ? q : q + 1; };
/** Splits a whole amount over `parts` slots exactly: the first `total % parts` slots get one extra. Slot order is the caller's (sorted by line id). */
export const splitEvenly = (total: number, parts: number): number[] => {
  if (!Number.isSafeInteger(parts) || parts < 1) throw new ShippingError("INPUT_INVALID", "parts");
  const base = Math.floor(total / parts), extra = total % parts;
  return Array.from({ length: parts }, (_, index) => base + (index < extra ? 1 : 0));
};

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
export function parseInstant(value: string, where = "time"): number {
  if (typeof value !== "string" || !ISO.test(value)) throw new ShippingError("INPUT_INVALID", `${where} must be an ISO-8601 UTC time`);
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw new ShippingError("INPUT_INVALID", `${where} is not a time`);
  return ms;
}
export const instant = (ms: number): string => new Date(ms).toISOString();
export const addDays = (ms: number, count: number): number => ms + checkedMul(count, DAY_MS);

// ---- parcels and bands ---------------------------------------------------------------------------------------------------------------

export function assertParcel(parcel: ShippingParcel): void {
  for (const [key, value] of Object.entries(parcel)) if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) throw new ShippingError("INPUT_INVALID", `parcel.${key}`);
}
const sortedDims = (a: number, b: number, c: number) => [a, b, c].sort((x, y) => y - x) as [number, number, number];
export function fitsDimensions(parcel: Pick<ShippingParcel, "lengthMm" | "widthMm" | "heightMm">, band: Readonly<{ maxLengthMm: number; maxWidthMm: number; maxHeightMm: number }>): boolean {
  const p = sortedDims(parcel.lengthMm, parcel.widthMm, parcel.heightMm), q = sortedDims(band.maxLengthMm, band.maxWidthMm, band.maxHeightMm);
  return p[0] <= q[0] && p[1] <= q[1] && p[2] <= q[2];
}
export const fitsDirectBand = (parcel: ShippingParcel, band: DirectBandV1) =>
  parcel.weightGrams <= band.maxWeightGrams && parcel.declaredValueMinor <= band.maxDeclaredValueMinor && fitsDimensions(parcel, band);

type Priced = Readonly<{ bandId: string; costMinor: number; transitDaysMax: number }>;
/** Cheapest first; ties go to the shorter worst-case transit, then the lower band id. A pure total order, so the choice is reproducible. */
export const cheapest = <T extends Priced>(bands: readonly T[]): T | null =>
  [...bands].sort((a, b) => a.costMinor - b.costMinor || a.transitDaysMax - b.transitDaysMax || (a.bandId < b.bandId ? -1 : a.bandId > b.bandId ? 1 : 0))[0] ?? null;

// ---- region readiness and customer ETA -------------------------------------------------------------------------------------------------

/** What the database returned for the region's table (any row, even a draft or revoked one), re-checked here and never trusted. */
export type RateTableView = Readonly<{
  tableId: string; tableVersion: number; region: "US" | "AU"; approvalStatus: "draft" | "approved" | "revoked";
  effectiveFrom: string; expiresAt: string; verifiedBy: string | null; verifiedAt: string | null; payloadSha256: string; payload: unknown;
}>;
export type ReadinessReason = "FLAG_CLOSED" | "NO_TABLE" | "TABLE_NOT_APPROVED" | "TABLE_NOT_EFFECTIVE" | "TABLE_EXPIRED" | "TABLE_INVALID";
export type RegionReadiness =
  | Readonly<{ open: true; region: "US" | "AU"; tableId: string; tableVersion: number; tableSha256: string; table: ShippingRateTableV1 }>
  | Readonly<{ open: false; region: "US" | "AU"; reason: ReadinessReason }>;

/**
 * The query M4's gate calls. A region is open only for an APPROVED, verified table that is inside its window whose payload parses and
 * whose region matches. Australia is also closed unless `australiaBatchFlagOpen` is exactly `true` (`shipping.australia_batch`, closed by
 * default; the caller evaluates the typed flag registry). Anything unclear is closed.
 */
export function shippingRegionReadiness(input: Readonly<{ region: "US" | "AU"; now: string; australiaBatchFlagOpen?: boolean | undefined; table: RateTableView | null }>): RegionReadiness {
  const closed = (reason: ReadinessReason): RegionReadiness => ({ open: false, region: input.region, reason });
  if (input.region === "AU" && input.australiaBatchFlagOpen !== true) return closed("FLAG_CLOSED");
  const view = input.table;
  if (!view) return closed("NO_TABLE");
  let nowMs: number, from: number, until: number;
  try { nowMs = parseInstant(input.now); from = parseInstant(view.effectiveFrom); until = parseInstant(view.expiresAt); } catch { return closed("TABLE_INVALID"); }
  if (view.region !== input.region) return closed("TABLE_INVALID");
  if (view.approvalStatus !== "approved" || !view.verifiedBy || !view.verifiedAt) return closed("TABLE_NOT_APPROVED");
  if (nowMs < from) return closed("TABLE_NOT_EFFECTIVE");
  if (nowMs >= until) return closed("TABLE_EXPIRED");
  let table: ShippingRateTableV1;
  try { table = parseShippingRateTable(view.payload); } catch { return closed("TABLE_INVALID"); }
  if (table.region !== input.region) return closed("TABLE_INVALID");
  return { open: true, region: input.region, tableId: view.tableId, tableVersion: view.tableVersion, tableSha256: view.payloadSha256, table };
}

export type UsDirectQuote =
  | Readonly<{ kind: "quoted"; tableId: string; tableVersion: number; tableSha256: string; bandId: string; currency: string; costMinor: number; transitDaysMin: number; transitDaysMax: number;
      dutiesResponsibility: UsRateTableV1["dutiesResponsibility"]; customsDocumentTypes: readonly string[]; returnsSenderRef: string }>
  | Readonly<{ kind: "not_available"; reason: ReadinessReason | "NO_BAND" }>;

/** The US direct quote for one parcel. No approved, effective table means no quote: there is never a price or an ETA without one. */
export function quoteUsDirect(readiness: RegionReadiness, parcel: ShippingParcel): UsDirectQuote {
  if (!readiness.open) return { kind: "not_available", reason: readiness.reason };
  if (readiness.table.region !== "US") return { kind: "not_available", reason: "TABLE_INVALID" };
  assertParcel(parcel);
  const band = cheapest(readiness.table.bands.filter(candidate => fitsDirectBand(parcel, candidate)));
  if (!band) return { kind: "not_available", reason: "NO_BAND" };
  const t = readiness.table;
  return {
    kind: "quoted", tableId: readiness.tableId, tableVersion: readiness.tableVersion, tableSha256: readiness.tableSha256, bandId: band.bandId, currency: t.currency,
    costMinor: band.costMinor, transitDaysMin: band.transitDaysMin, transitDaysMax: band.transitDaysMax, dutiesResponsibility: t.dutiesResponsibility,
    customsDocumentTypes: t.customsDocumentTypes, returnsSenderRef: t.returnsSenderRef,
  };
}

export type CustomerEta = Readonly<{ earliest: string; latest: string; tableId: string; tableVersion: number; tableSha256: string }>;
/** A customer-facing ETA window grounded in an approved table version, counted from `from` (the dispatch time). Closed region: null. */
export function etaFromQuote(quote: UsDirectQuote, from: string): CustomerEta | null {
  if (quote.kind !== "quoted") return null;
  const start = parseInstant(from, "from");
  return { earliest: instant(addDays(start, quote.transitDaysMin)), latest: instant(addDays(start, quote.transitDaysMax)), tableId: quote.tableId, tableVersion: quote.tableVersion, tableSha256: quote.tableSha256 };
}

/**
 * The worst-case ETA a customer can be shown for the Australian consolidated route: the contractual wait ceiling plus the slowest
 * international band plus the parcel's local post transit. Nothing is promised without an open region.
 */
export function etaConsolidatedWorstCase(readiness: RegionReadiness, parcel: ShippingParcel, waitCeilingAt: string): CustomerEta | null {
  if (!readiness.open || readiness.table.region !== "AU") return null;
  assertParcel(parcel);
  const table = readiness.table, local = cheapest(table.localPostBands.filter(band => parcel.weightGrams <= band.maxWeightGrams && fitsDimensions(parcel, band)));
  if (!local) return null;
  const slowestBundle = Math.max(...table.bundleBands.map(band => band.transitDaysMax)), start = parseInstant(waitCeilingAt, "waitCeilingAt");
  const fastestBundle = Math.min(...table.bundleBands.map(band => band.transitDaysMin));
  return {
    earliest: instant(addDays(start, checkedAdd(fastestBundle, local.transitDaysMin))), latest: instant(addDays(start, checkedAdd(slowestBundle, local.transitDaysMax))),
    tableId: readiness.tableId, tableVersion: readiness.tableVersion, tableSha256: readiness.tableSha256,
  };
}
