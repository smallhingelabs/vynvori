// The ONE module of synthetic whole-unit numbers the mock Studio needs (constraint 5 of M6a-Plan, ADR-0026 D5).
//
// These are not prices, not a rate card, not a hold limit and not a policy. They exist only so the quote screens can show the
// insufficient-funds, top-up and held-versus-settled cases with whole numbers. They have no currency and no exchange rate, are shown
// with the "Sample amount" label (STUDIO_MOCK_FRAME.amount), and are imported only by files in this fixtures folder (a test enforces that).
// Nothing here may be copied into a real quote, a configuration key or any non-mock code.

/** The sample bundle quote, in whole sample units. Divisible by three so each concept slot carries an equal sample hold. */
export const SYNTHETIC_BUNDLE_QUOTED_UNITS = 30;
export const SYNTHETIC_BUNDLE_MAX_HOLD_UNITS = 30;
export const SYNTHETIC_SLOT_HOLD_UNITS = 10;
/** A sample wallet that covers the sample bundle, and one that does not (CF-05). */
export const SYNTHETIC_WALLET_SUFFICIENT_UNITS = 40;
export const SYNTHETIC_WALLET_INSUFFICIENT_UNITS = 10;
/** The sample top-up step shown beside an insufficient wallet (CF-05, CF-06). A top-up in the simulation never authorizes anything. */
export const SYNTHETIC_TOPUP_SAMPLE_UNITS = 20;
/** The sample separate final quote (ST-14). */
export const SYNTHETIC_FINAL_QUOTED_UNITS = 10;
export const SYNTHETIC_FINAL_MAX_HOLD_UNITS = 10;
