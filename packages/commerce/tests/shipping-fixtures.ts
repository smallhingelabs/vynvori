// Synthetic shipping tables for the M5 S13 tests. EVERY figure is test data (round, obviously not a carrier or supplier value); nothing is exported from src/.
import type { RateTableView } from "../src/shipping-rates";

export const T0 = "2026-03-01T00:00:00.000Z";
export const usTable = (over: Record<string, unknown> = {}) => ({
  schemaVersion: "shipping-rate-table.v1", region: "US", currency: "USD", carrierRef: "synthetic-carrier", dutiesResponsibility: "delivered_duties_paid", returnsSenderRef: "synthetic-returns",
  customsDocumentTypes: ["synthetic-invoice"],
  bands: [
    { bandId: "us-large", maxWeightGrams: 2000, maxLengthMm: 400, maxWidthMm: 300, maxHeightMm: 200, maxDeclaredValueMinor: 90000, costMinor: 3000, transitDaysMin: 4, transitDaysMax: 8 },
    { bandId: "us-small", maxWeightGrams: 500, maxLengthMm: 300, maxWidthMm: 200, maxHeightMm: 100, maxDeclaredValueMinor: 20000, costMinor: 1500, transitDaysMin: 5, transitDaysMax: 9 },
  ],
  ...over,
});
export const auTable = (over: Record<string, unknown> = {}) => ({
  schemaVersion: "shipping-rate-table.v1", region: "AU", currency: "AUD", consolidatorRef: "synthetic-consolidator", carrierRef: "synthetic-carrier", minimumBatchLines: 3,
  bundleBands: [
    { bandId: "bundle-a", maxTotalWeightGrams: 5000, costMinor: 3000, transitDaysMin: 10, transitDaysMax: 14 },
    { bandId: "bundle-b", maxTotalWeightGrams: 20000, costMinor: 9000, transitDaysMin: 12, transitDaysMax: 16 },
  ],
  importFees: { gstBasisPoints: 1000, gstBase: "declared_value", fixedFeeMinor: 600, perLineFeeMinor: 100 },
  handling: { fixedMinor: 300, perLineMinor: 50 },
  localPostBands: [{ bandId: "local-a", maxWeightGrams: 1000, maxLengthMm: 300, maxWidthMm: 200, maxHeightMm: 100, costMinor: 800, transitDaysMin: 2, transitDaysMax: 4 }],
  delayRiskPerLinePerDayMinor: 20,
  direct: [{ bandId: "direct-a", maxWeightGrams: 1000, maxLengthMm: 300, maxWidthMm: 200, maxHeightMm: 100, maxDeclaredValueMinor: 50000, costMinor: 4500, transitDaysMin: 6, transitDaysMax: 10 }],
  ...over,
});
export const view = (payload: unknown, over: Partial<RateTableView> = {}): RateTableView => ({
  tableId: "11111111-1111-4111-8111-111111111111", tableVersion: 1, region: (payload as { region: "US" | "AU" }).region, approvalStatus: "approved",
  effectiveFrom: "2026-01-01T00:00:00.000Z", expiresAt: "2026-12-31T00:00:00.000Z", verifiedBy: "22222222-2222-4222-8222-222222222222", verifiedAt: "2026-01-02T00:00:00.000Z",
  payloadSha256: "a".repeat(64), payload, ...over,
});
