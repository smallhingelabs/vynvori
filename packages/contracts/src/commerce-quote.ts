/**
 * M4 personalization quote: price components, the public quote view and the personalized line metadata (ADR-0030 D2 to D4).
 * The signed quote record itself (owner, signature, key id, content hash, idempotency) is INTERNAL and lives in
 * `./commerce-internal`. Every amount here is an integer in the currency's MINOR unit; Medusa stores decimals in the MAJOR
 * unit (ADR-0030 fact 1), and the one conversion lives in the quote core module (S4), never here and never in the browser.
 * No price, size, zone, region or currency value is defined here: they come from founder-supplied deployment configuration.
 */
import { z } from "zod";
import { HashSha256Schema, IsoDateSchema, QuoteIdSchema, VersionIdSchema } from "./ids";
import { StorefrontIdSchema } from "./storefront";

/** Lower-case ISO 4217 code, as Medusa stores `currency_code`. Which codes are allowed is deployment configuration. */
export const CommerceCurrencyCodeSchema = z.string().regex(/^[a-z]{3}$/);
export type CommerceCurrencyCode = z.infer<typeof CommerceCurrencyCodeSchema>;

/** Integer amount in the currency's minor unit (cents for USD). Never a float, never negative. */
export const MinorAmountSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

/** A print-zone id from the print profile (`CompositionPrintProfileV1.zones[].zoneId`); the zone list is the profile's. */
export const CommerceZoneIdSchema = z.string().regex(/^[A-Za-z0-9._-]{1,64}$/);

/** A price-policy component. The policy decides which kinds it uses; the components always sum to the unit price. */
export const CommercePriceComponentV1Schema = z.object({
  kind: z.enum(["garment_unit", "print_option", "included_placement", "extra_zone"]),
  /** Policy line id the component came from (for example a print option id); never a free-text label. */
  policyLineId: z.string().regex(/^[A-Za-z0-9._:-]{1,64}$/),
  /** The zone this component prices, for `extra_zone` and `included_placement`; otherwise `null`. */
  zoneId: CommerceZoneIdSchema.nullable(),
  amountMinor: MinorAmountSchema,
}).strict().refine(component => (component.kind === "extra_zone" || component.kind === "included_placement") === (component.zoneId !== null), "zoneId is required exactly for zone components");
export type CommercePriceComponentV1 = z.infer<typeof CommercePriceComponentV1Schema>;

/**
 * Print-profile approval stamped into a quote (D3). `sandbox_quote_only` is the founder-approved sandbox status (M4 Q1,
 * 2026-12-04): refused at cart completion and at intake outside a sandbox deployment, and never print-eligible.
 * `preview_only` never appears here because a preview-only profile cannot be quoted.
 */
export const QuoteProfileStatusV1Schema = z.enum(["approved", "sandbox_quote_only"]);
export type QuoteProfileStatusV1 = z.infer<typeof QuoteProfileStatusV1Schema>;

const zonesUniqueSorted = (zones: readonly string[]) => zones.every((zone, index) => index === 0 || (zones[index - 1] as string) < zone);

/** What the customer's browser may see about a quote. No owner, signature, key id, hash input or idempotency data. */
export const CommerceQuoteViewV1Schema = z.object({
  schemaVersion: z.literal("commerce-quote-view.v1"),
  quoteId: QuoteIdSchema,
  storefrontId: StorefrontIdSchema,
  compositionVersionId: VersionIdSchema,
  medusaVariantId: z.string().min(1),
  zones: z.array(CommerceZoneIdSchema).min(1),
  currency: CommerceCurrencyCodeSchema,
  components: z.array(CommercePriceComponentV1Schema).min(1),
  unitPriceMinor: MinorAmountSchema,
  /** M4 allows one per personalized line (Q6); a second identical shirt is a second quote-bound line. */
  quantity: z.literal(1),
  profileStatus: QuoteProfileStatusV1Schema,
  issuedAt: IsoDateSchema,
  expiresAt: IsoDateSchema,
}).strict()
  .refine(view => zonesUniqueSorted(view.zones), "zones must be unique and sorted")
  .refine(view => view.components.reduce((sum, component) => sum + component.amountMinor, 0) === view.unitPriceMinor, "components must sum to unitPriceMinor")
  .refine(view => Date.parse(view.expiresAt) > Date.parse(view.issuedAt), "expiresAt must be after issuedAt");
export type CommerceQuoteViewV1 = z.infer<typeof CommerceQuoteViewV1Schema>;

/**
 * Metadata the S6 workflow writes on a personalized Medusa line (D4). Medusa's stock line-item route lets a client write
 * arbitrary metadata (ADR-0030 fact 5), so this shape is a pointer, never proof: every reader re-verifies the quote it
 * names. `personalizationKey` is derived from the quote id (S4), which keeps two compositions on one variant on two lines.
 */
export const PersonalizedLineMetadataV1Schema = z.object({
  vynvori: z.literal("personalized-line.v1"),
  quoteId: QuoteIdSchema,
  personalizationKey: HashSha256Schema,
  compositionVersionId: VersionIdSchema,
  sceneSha256: HashSha256Schema,
  storefrontId: StorefrontIdSchema,
}).strict();
export type PersonalizedLineMetadataV1 = z.infer<typeof PersonalizedLineMetadataV1Schema>;
