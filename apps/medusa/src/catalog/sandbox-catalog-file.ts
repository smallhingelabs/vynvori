/**
 * M4 S5 (ADR-0030 D1, D6, D14, D15): the strict schema of the founder's sandbox catalogue file and the checks that decide
 * whether a file may be seeded at all.
 *
 * The file lives OUTSIDE the repository; its path comes from `M4_CATALOG_SEED_FILE`. The repository holds no size, price,
 * region, country, stock count or shipping amount: every one of them is read from the file, and a missing or invalid file
 * makes the seed refuse. The only in-repository files of this shape are `SYNTHETIC_*` test fixtures, which the seed accepts
 * only on a local Medusa (`M2_ENV=local`), so no repository value can reach a deployed sandbox.
 *
 * Prices are part of the file (`pricePolicy`) because they are the quote price policy's source (S4 reads them through its
 * port). The seed validates them but never writes a price into Medusa: variants carry no catalogue price (ADR-0030 fact 5,
 * founder decision 2026-12-05).
 */
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { z } from "@medusajs/framework/zod";

export const SANDBOX_CATALOG_SCHEMA_VERSION = "sandbox-catalog.v1";
export const CATALOG_FILE_ENV = "M4_CATALOG_SEED_FILE";
/** Synthetic fixtures mark their names with this prefix. */
export const SYNTHETIC_PREFIX = "SYNTHETIC";
/** A file above this size is not a catalogue file. A structural bound, not a business value. */
export const CATALOG_FILE_MAX_BYTES = 1024 * 1024;

const name = z.string().min(1).max(120).refine(value => value.trim() === value && !/[\r\n\t]/.test(value), "untrimmed or multi-line name");
const country = z.string().regex(/^[a-z]{2}$/, "ISO 3166-1 alpha-2, lower case");
const currency = z.string().regex(/^[a-z]{3}$/, "ISO 4217, lower case");
const minor = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const storefrontId = z.string().regex(/^[a-z][a-z0-9-]{1,30}$/);
const token = z.string().regex(/^[A-Za-z0-9._:-]{1,64}$/);
const unique = <T>(values: readonly T[]) => new Set(values).size === values.length;

const StorefrontSchema = z.object({
  storefrontId,
  salesChannelName: name,
  publishableKeyTitle: name,
}).strict();

const RegionSchema = z.object({
  name,
  currency,
  countries: z.array(country).min(1).refine(unique, "duplicate country"),
}).strict();

const SizeSchema = z.object({
  /** Display label from the founder's size chart. */
  label: z.string().min(1).max(16),
  sku: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/),
  stockedQuantity: z.number().int().nonnegative().max(2_147_483_647),
}).strict();

const ProductSchema = z.object({
  handle: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
  title: name,
  sizeOptionTitle: name,
  /** storefrontIds whose sales channel sells this product. */
  storefronts: z.array(storefrontId).min(1).refine(unique, "duplicate storefront"),
  sizes: z.array(SizeSchema).min(1)
    .refine(sizes => unique(sizes.map(size => size.label)), "duplicate size label")
    .refine(sizes => unique(sizes.map(size => size.sku)), "duplicate sku"),
}).strict();

const ShippingOptionSchema = z.object({
  regionName: name,
  name,
  /** Flat mock amount in the region currency's minor unit (D15). No carrier, rate or ETA. */
  amountMinor: minor,
}).strict();

const PrintOptionSchema = z.object({
  printOptionId: token,
  zones: z.array(z.string().regex(/^[a-z][a-z0-9_]{0,31}$/)).min(1).refine(unique, "duplicate zone"),
  priceMinor: minor,
}).strict();

export const SandboxCatalogFileSchema = z.object({
  schemaVersion: z.literal(SANDBOX_CATALOG_SCHEMA_VERSION),
  /** Must be literally true: the file is sandbox configuration and nothing else. */
  sandbox: z.literal(true),
  storefronts: z.array(StorefrontSchema).min(1),
  regions: z.array(RegionSchema).min(1),
  stockLocation: z.object({
    name,
    address: z.object({ address1: name, city: name, countryCode: country }).strict(),
  }).strict(),
  shipping: z.object({
    profileName: name,
    fulfillmentSetName: name,
    options: z.array(ShippingOptionSchema).min(1),
  }).strict(),
  products: z.array(ProductSchema).min(1),
  pricePolicy: z.object({
    version: token,
    currency,
    printOptions: z.array(PrintOptionSchema).min(1).refine(options => unique(options.map(option => option.printOptionId)), "duplicate print option"),
  }).strict(),
}).strict().superRefine((file, ctx) => {
  const issue = (message: string) => ctx.addIssue({ code: "custom", message });
  if (!unique(file.storefronts.map(s => s.storefrontId))) issue("duplicate storefrontId");
  if (!unique(file.storefronts.map(s => s.salesChannelName))) issue("duplicate salesChannelName");
  if (!unique(file.storefronts.map(s => s.publishableKeyTitle))) issue("duplicate publishableKeyTitle");
  if (!unique(file.regions.map(r => r.name))) issue("duplicate region name");
  if (!unique(file.regions.flatMap(r => r.countries))) issue("a country belongs to at most one region");
  const regionNames = new Set(file.regions.map(r => r.name));
  for (const option of file.shipping.options) if (!regionNames.has(option.regionName)) issue("shipping option names an unknown region");
  if (!unique(file.shipping.options.map(o => o.name))) issue("duplicate shipping option name");
  for (const region of file.regions) if (!file.shipping.options.some(o => o.regionName === region.name)) issue("a region has no shipping option");
  if (!unique(file.products.map(p => p.handle))) issue("duplicate product handle");
  if (!unique(file.products.flatMap(p => p.sizes.map(s => s.sku)))) issue("duplicate sku across products");
  const ids = new Set(file.storefronts.map(s => s.storefrontId));
  for (const product of file.products) for (const id of product.storefronts) if (!ids.has(id)) issue("a product names an unknown storefront");
  if (!file.regions.some(r => r.currency === file.pricePolicy.currency)) issue("pricePolicy currency is not a region currency");
});
export type SandboxCatalogFile = z.infer<typeof SandboxCatalogFileSchema>;

export type CatalogRefusalCode = "CATALOG_FILE_NOT_CONFIGURED" | "CATALOG_FILE_INVALID" | "CATALOG_ENVIRONMENT_REFUSED" | "CATALOG_DRIFT";
export class CatalogSeedRefused extends Error {
  readonly code: CatalogRefusalCode;
  constructor(code: CatalogRefusalCode, message: string) {
    super(`${code}: ${message}`);
    this.name = "CatalogSeedRefused";
    this.code = code;
  }
}

type Env = Readonly<Record<string, string | undefined>>;

/** True when any name in the file carries the synthetic fixture marker. */
export function isSyntheticFile(file: SandboxCatalogFile): boolean {
  const names = [
    ...file.storefronts.flatMap(s => [s.salesChannelName, s.publishableKeyTitle]),
    ...file.regions.map(r => r.name), file.stockLocation.name, file.shipping.profileName, file.shipping.fulfillmentSetName,
    ...file.shipping.options.map(o => o.name), ...file.products.map(p => p.title),
  ];
  return names.some(value => value.startsWith(SYNTHETIC_PREFIX));
}

/** The nearest VYNVORI checkout root (a folder holding AGENTS.md and apps/medusa) at or above `start`, if any. */
export function checkoutRoot(start: string): string | null {
  let dir = start;
  for (;;) {
    if (existsSync(path.join(dir, "AGENTS.md")) && existsSync(path.join(dir, "apps", "medusa"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * Reads, validates and screens the catalogue file. Refuses when the path is unset, the deployment is not a local or staging
 * sandbox, the file is invalid, or a file that sits inside a checkout or is marked synthetic is used anywhere but a local
 * Medusa. Refusal messages name paths in the file, never a value from it.
 */
export function loadSandboxCatalogFile(env: Env): { file: SandboxCatalogFile; source: string; synthetic: boolean } {
  const configured = env[CATALOG_FILE_ENV];
  if (!configured) throw new CatalogSeedRefused("CATALOG_FILE_NOT_CONFIGURED", `${CATALOG_FILE_ENV} is not set`);
  if (env.M2_ENV !== "local" && env.M2_ENV !== "staging") throw new CatalogSeedRefused("CATALOG_ENVIRONMENT_REFUSED", "M2_ENV must be local or staging");
  if (env.VERCEL_ENV === "production") throw new CatalogSeedRefused("CATALOG_ENVIRONMENT_REFUSED", "production deployment");
  for (const key of Object.keys(env)) {
    if (key.startsWith("VYNVORI_") && env[key] !== undefined && env[key] !== "false") throw new CatalogSeedRefused("CATALOG_ENVIRONMENT_REFUSED", "operational VYNVORI_* switches must stay off");
  }
  if (!path.isAbsolute(configured)) throw new CatalogSeedRefused("CATALOG_FILE_INVALID", `${CATALOG_FILE_ENV} must be an absolute path`);
  let source: string;
  try { source = realpathSync(configured); } catch { throw new CatalogSeedRefused("CATALOG_FILE_INVALID", "file not readable"); }
  const stat = statSync(source);
  if (!stat.isFile() || stat.size > CATALOG_FILE_MAX_BYTES) throw new CatalogSeedRefused("CATALOG_FILE_INVALID", "not a regular file of catalogue size");
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(source, "utf8")); } catch { throw new CatalogSeedRefused("CATALOG_FILE_INVALID", "not JSON"); }
  const parsed = SandboxCatalogFileSchema.safeParse(raw);
  if (!parsed.success) {
    const detail = parsed.error.issues.map(i => `${i.path.join(".") || "(root)"}: ${i.message}`).slice(0, 20).join("; ");
    throw new CatalogSeedRefused("CATALOG_FILE_INVALID", detail);
  }
  const synthetic = isSyntheticFile(parsed.data);
  const inCheckout = checkoutRoot(path.dirname(source)) !== null;
  if (inCheckout && !synthetic) throw new CatalogSeedRefused("CATALOG_FILE_INVALID", "a catalogue file inside the repository must be a SYNTHETIC fixture; keep the real file outside it");
  if ((inCheckout || synthetic) && env.M2_ENV !== "local") throw new CatalogSeedRefused("CATALOG_ENVIRONMENT_REFUSED", "synthetic or in-repository catalogue files seed only a local Medusa");
  return { file: parsed.data, source, synthetic };
}

/** Minor-unit integer to Medusa's major-unit decimal (ADR-0030 fact 1), built from integer parts with no float arithmetic. */
export function minorToMajor(amountMinor: number, currencyCode: string): number {
  if (!Number.isSafeInteger(amountMinor) || amountMinor < 0) throw new RangeError("amountMinor must be a non-negative safe integer");
  const exponent = new Intl.NumberFormat("en", { style: "currency", currency: currencyCode.toUpperCase() }).resolvedOptions().maximumFractionDigits ?? 2;
  if (exponent === 0) return amountMinor;
  const digits = String(amountMinor).padStart(exponent + 1, "0");
  return Number(`${digits.slice(0, -exponent)}.${digits.slice(-exponent)}`);
}
