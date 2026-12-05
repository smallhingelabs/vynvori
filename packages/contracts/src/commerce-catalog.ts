/**
 * Public catalogue projection for the sandbox product family (M4 S5; ADR-0030 D1 and D6). It is built from the
 * channel-scoped `/store/products` route and the price policy, never from the collection, category, tag or type routes,
 * which leak other channels' products on Medusa 2.23.1 (ADR-0030 fact 15). It carries no inventory count: availability is
 * a yes or no. Sizes, print options and prices are deployment configuration; none is defined here.
 */
import { z } from "zod";
import { CommerceCurrencyCodeSchema, CommerceZoneIdSchema, MinorAmountSchema } from "./commerce-quote";
import { StorefrontIdSchema } from "./storefront";

export const CatalogSizeV1Schema = z.object({
  medusaVariantId: z.string().min(1),
  /** Display label from the founder's size chart (for example a US size); not parsed. */
  sizeLabel: z.string().min(1).max(16),
  available: z.boolean(),
}).strict();
export type CatalogSizeV1 = z.infer<typeof CatalogSizeV1Schema>;

/** A priced print option (a set of zones) from the price policy, for display. The quote, not this, is what a cart charges. */
export const CatalogPrintOptionV1Schema = z.object({
  printOptionId: z.string().regex(/^[A-Za-z0-9._:-]{1,64}$/),
  zones: z.array(CommerceZoneIdSchema).min(1),
  priceMinor: MinorAmountSchema,
}).strict();
export type CatalogPrintOptionV1 = z.infer<typeof CatalogPrintOptionV1Schema>;

export const CatalogProductV1Schema = z.object({
  schemaVersion: z.literal("catalog-product.v1"),
  storefrontId: StorefrontIdSchema,
  handle: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
  title: z.string().min(1).max(120),
  currency: CommerceCurrencyCodeSchema,
  sizes: z.array(CatalogSizeV1Schema).min(1),
  printOptions: z.array(CatalogPrintOptionV1Schema).min(1),
  /** Version of the price policy the options were read from; a quote stamps the same version. */
  pricePolicyVersion: z.string().regex(/^[A-Za-z0-9._:-]{1,64}$/),
}).strict()
  .refine(product => new Set(product.sizes.map(size => size.medusaVariantId)).size === product.sizes.length, "duplicate variant")
  .refine(product => new Set(product.printOptions.map(option => option.printOptionId)).size === product.printOptions.length, "duplicate print option");
export type CatalogProductV1 = z.infer<typeof CatalogProductV1Schema>;
