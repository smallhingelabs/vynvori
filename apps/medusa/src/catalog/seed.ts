/**
 * M4 S5: the idempotent sandbox catalogue seed (ADR-0030 D1, D6, D14, D15).
 *
 * Every entity is found by its natural key (name, title, handle or SKU) and created only when missing, so a second run with
 * the same file creates nothing. An existing entity that disagrees with the file (other countries or currency for a region,
 * other SKUs or channels for a product, other zones for the fulfilment set) stops the seed with CATALOG_DRIFT instead of
 * being changed: the seed never edits or deletes, and never resets a stock level that orders may already have moved.
 *
 * Variants are created with NO price (fact 5, founder decision 2026-12-05). The store is marked sandbox
 * (`metadata.vynvori_sandbox = true`), which D14 requires before any M4 route opens. Run one seed at a time.
 */
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils";
import type { MedusaContainer } from "@medusajs/framework/types";
import {
  createApiKeysWorkflow, createProductsWorkflow, createRegionsWorkflow, createShippingOptionsWorkflow, createStockLocationsWorkflow,
  createInventoryLevelsWorkflow, linkSalesChannelsToApiKeyWorkflow, linkSalesChannelsToStockLocationWorkflow, updateRegionsWorkflow,
} from "@medusajs/medusa/core-flows";
import { regionPaymentProviderIds } from "../payments/providers";
import { CatalogSeedRefused, minorToMajor, type SandboxCatalogFile } from "./sandbox-catalog-file";

export const SANDBOX_STORE_MARKER = "vynvori_sandbox";
/**
 * The built-in system payment provider, which every sandbox region gets (ADR-0030 D7). Payments (ADR-0029) add the card
 * and ctokens providers that this Medusa has registered (see regionPaymentProviderIds); nothing else.
 */
const SANDBOX_PAYMENT_PROVIDER = "pp_system_default";
/** Medusa's built-in manual fulfilment provider: mock shipping only, no carrier (D15). */
const MOCK_FULFILLMENT_PROVIDER = "manual_manual";

export type SeedStorefront = Readonly<{ storefrontId: string; salesChannelId: string; publishableKeyId: string; publishableKey: string }>;
export type SeedReport = { created: string[]; existing: string[]; storefronts: SeedStorefront[] };

const sameSet = (a: readonly string[], b: readonly string[]) => a.length === b.length && new Set(a).size === new Set([...a, ...b]).size;
const drift = (what: string) => new CatalogSeedRefused("CATALOG_DRIFT", `${what} already exists and differs from the file; the seed changes nothing`);

// biome-ignore lint: Medusa's query graph returns loosely typed rows
type Row = Record<string, any>;

export async function seedSandboxCatalog(container: MedusaContainer, file: SandboxCatalogFile): Promise<SeedReport> {
  const report: SeedReport = { created: [], existing: [], storefronts: [] };
  const note = (kind: string, label: string, created: boolean) => (created ? report.created : report.existing).push(`${kind}:${label}`);
  const query = container.resolve(ContainerRegistrationKeys.QUERY);
  const link = container.resolve(ContainerRegistrationKeys.LINK);
  const storeModule = container.resolve(Modules.STORE);
  const channels = container.resolve(Modules.SALES_CHANNEL);
  const apiKeys = container.resolve(Modules.API_KEY);
  const regions = container.resolve(Modules.REGION);
  const locations = container.resolve(Modules.STOCK_LOCATION);
  const fulfillment = container.resolve(Modules.FULFILLMENT);
  const products = container.resolve(Modules.PRODUCT);
  const inventory = container.resolve(Modules.INVENTORY);

  // 1. The store is marked sandbox before anything else exists.
  const [store] = await storeModule.listStores({}, { take: 1 });
  if (!store) throw new CatalogSeedRefused("CATALOG_ENVIRONMENT_REFUSED", "Medusa has no store; run the migrations first");
  if (store.metadata?.[SANDBOX_STORE_MARKER] === true) note("store", "sandbox-marker", false);
  else {
    await storeModule.updateStores(store.id, { metadata: { ...(store.metadata ?? {}), [SANDBOX_STORE_MARKER]: true } });
    note("store", "sandbox-marker", true);
  }

  // 2. One sales channel and one publishable key per storefront (D6).
  const channelIdByStorefront = new Map<string, string>();
  for (const storefront of file.storefronts) {
    let [channel] = await channels.listSalesChannels({ name: storefront.salesChannelName });
    if (channel) note("sales_channel", storefront.salesChannelName, false);
    else {
      [channel] = await channels.createSalesChannels([{ name: storefront.salesChannelName }]);
      note("sales_channel", storefront.salesChannelName, true);
    }
    if (!channel) throw new Error("sales channel not created");
    channelIdByStorefront.set(storefront.storefrontId, channel.id);

    const keys = (await apiKeys.listApiKeys({ title: storefront.publishableKeyTitle, type: "publishable" })).filter(key => !key.revoked_at);
    if (keys.length > 1) throw drift(`publishable key ${storefront.publishableKeyTitle} (more than one)`);
    let key = keys[0];
    if (key) note("publishable_key", storefront.publishableKeyTitle, false);
    else {
      const { result } = await createApiKeysWorkflow(container).run({ input: { api_keys: [{ title: storefront.publishableKeyTitle, type: "publishable", created_by: "vynvori-sandbox-seed" }] } });
      key = result[0];
      note("publishable_key", storefront.publishableKeyTitle, true);
    }
    if (!key) throw new Error("publishable key not created");
    const { data: [keyRow] } = await query.graph({ entity: "api_key", fields: ["id", "token", "sales_channels.id"], filters: { id: key.id } }) as { data: Row[] };
    const linked: string[] = (keyRow?.sales_channels ?? []).map((c: Row) => c.id);
    if (linked.some(id => id !== channel.id)) throw drift(`publishable key ${storefront.publishableKeyTitle} (linked to another channel)`);
    if (!linked.includes(channel.id)) {
      await linkSalesChannelsToApiKeyWorkflow(container).run({ input: { id: key.id, add: [channel.id] } });
      note("key_channel_link", storefront.storefrontId, true);
    }
    report.storefronts.push({ storefrontId: storefront.storefrontId, salesChannelId: channel.id, publishableKeyId: key.id, publishableKey: keyRow?.token ?? key.token });
  }

  // 3. Regions: currency and countries exactly as the file says.
  //    Payment providers are the one additive change the seed makes to an existing region: a registered provider that the
  //    region lacks is linked, never removed (ADR-0029 P2/P4).
  const registeredProviders = (await container.resolve(Modules.PAYMENT).listPaymentProviders({ is_enabled: true })).map(provider => provider.id);
  const regionIdByName = new Map<string, string>();
  for (const wanted of file.regions) {
    const providers = [SANDBOX_PAYMENT_PROVIDER, ...regionPaymentProviderIds(wanted.currency, registeredProviders)];
    const [existing] = await regions.listRegions({ name: wanted.name }, { relations: ["countries"] });
    if (existing) {
      const countries = (existing.countries ?? []).map(c => c.iso_2);
      if (existing.currency_code !== wanted.currency || !sameSet(countries, wanted.countries)) throw drift(`region ${wanted.name}`);
      regionIdByName.set(wanted.name, existing.id);
      note("region", wanted.name, false);
      // Region to payment provider is a module link, so the Region module's own relation is empty: read it through Query.
      const { data: [regionRow] } = await query.graph({ entity: "region", fields: ["id", "payment_providers.id"], filters: { id: existing.id } }) as { data: Row[] };
      const linked = ((regionRow?.payment_providers ?? []) as Row[]).map(provider => String(provider.id));
      const missing = providers.filter(id => !linked.includes(id));
      if (missing.length > 0) {
        await updateRegionsWorkflow(container).run({ input: { selector: { id: existing.id }, update: { payment_providers: [...linked, ...missing] } } });
        for (const id of missing) note("region_payment_provider", `${wanted.name}:${id}`, true);
      }
      continue;
    }
    const { result: [region] } = await createRegionsWorkflow(container).run({
      input: { regions: [{ name: wanted.name, currency_code: wanted.currency, countries: wanted.countries, payment_providers: providers }] },
    });
    if (!region) throw new Error("region not created");
    regionIdByName.set(wanted.name, region.id);
    note("region", wanted.name, true);
  }

  // 4. One stock location, served by the manual (mock) fulfilment provider, linked to every storefront channel.
  let [location] = await locations.listStockLocations({ name: file.stockLocation.name });
  if (location) note("stock_location", file.stockLocation.name, false);
  else {
    const address = file.stockLocation.address;
    const { result } = await createStockLocationsWorkflow(container).run({
      input: { locations: [{ name: file.stockLocation.name, address: { address_1: address.address1, city: address.city, country_code: address.countryCode } }] },
    });
    location = result[0];
    if (!location) throw new Error("stock location not created");
    await link.create({ [Modules.STOCK_LOCATION]: { stock_location_id: location.id }, [Modules.FULFILLMENT]: { fulfillment_provider_id: MOCK_FULFILLMENT_PROVIDER } });
    note("stock_location", file.stockLocation.name, true);
  }
  const { data: [locationRow] } = await query.graph({ entity: "stock_location", fields: ["id", "sales_channels.id", "fulfillment_sets.id"], filters: { id: location.id } }) as { data: Row[] };
  const locationChannels = new Set<string>((locationRow?.sales_channels ?? []).map((c: Row) => c.id));
  const missingChannels = [...channelIdByStorefront.values()].filter(id => !locationChannels.has(id));
  if (missingChannels.length) {
    await linkSalesChannelsToStockLocationWorkflow(container).run({ input: { id: location.id, add: missingChannels } });
    note("location_channel_link", String(missingChannels.length), true);
  }

  // 5. Shipping profile and one fulfilment set with a service zone per region (the zone is named after the region).
  let [profile] = await fulfillment.listShippingProfiles({ name: file.shipping.profileName });
  if (profile) note("shipping_profile", file.shipping.profileName, false);
  else {
    [profile] = await fulfillment.createShippingProfiles([{ name: file.shipping.profileName, type: "default" }]);
    note("shipping_profile", file.shipping.profileName, true);
  }
  if (!profile) throw new Error("shipping profile not created");
  let [set] = await fulfillment.listFulfillmentSets({ name: file.shipping.fulfillmentSetName }, { relations: ["service_zones", "service_zones.geo_zones"] });
  if (set) {
    for (const region of file.regions) {
      const zone = set.service_zones.find(z => z.name === region.name);
      if (!zone || !sameSet(zone.geo_zones.map(g => g.country_code), region.countries)) throw drift(`fulfillment set ${file.shipping.fulfillmentSetName}`);
    }
    note("fulfillment_set", file.shipping.fulfillmentSetName, false);
  } else {
    set = await fulfillment.createFulfillmentSets({
      name: file.shipping.fulfillmentSetName, type: "shipping",
      service_zones: file.regions.map(region => ({ name: region.name, geo_zones: region.countries.map(code => ({ type: "country" as const, country_code: code })) })),
    });
    note("fulfillment_set", file.shipping.fulfillmentSetName, true);
  }
  const setLinked = (locationRow?.fulfillment_sets ?? []).some((s: Row) => s.id === set.id);
  if (!setLinked) {
    await link.create({ [Modules.STOCK_LOCATION]: { stock_location_id: location.id }, [Modules.FULFILLMENT]: { fulfillment_set_id: set.id } });
    note("location_fulfillment_set_link", file.shipping.fulfillmentSetName, true);
  }

  // 6. Flat mock shipping options, one or more per region, priced in the region's currency (D15).
  for (const option of file.shipping.options) {
    const [existing] = await fulfillment.listShippingOptions({ name: option.name });
    if (existing) { note("shipping_option", option.name, false); continue; }
    const region = file.regions.find(r => r.name === option.regionName);
    const zone = set.service_zones.find(z => z.name === option.regionName);
    if (!region || !zone) throw drift(`service zone for ${option.regionName}`);
    await createShippingOptionsWorkflow(container).run({
      input: [{
        name: option.name, price_type: "flat", provider_id: MOCK_FULFILLMENT_PROVIDER, service_zone_id: zone.id, shipping_profile_id: profile.id,
        type: { label: "Sandbox mock shipping", description: "Sandbox only: no carrier, rate or delivery time.", code: "vynvori-sandbox-mock" },
        prices: [{ currency_code: region.currency, amount: minorToMajor(option.amountMinor, region.currency) }], rules: [],
      }],
    });
    note("shipping_option", option.name, true);
  }

  // 7. Products: size variants with NO price, sold only in the channels the file names, with stock at the one location.
  for (const wanted of file.products) {
    const channelIds = wanted.storefronts.map(id => channelIdByStorefront.get(id)).filter((id): id is string => Boolean(id));
    const [existing] = await products.listProducts({ handle: wanted.handle }, { relations: ["variants"] });
    if (existing) {
      const { data: [productRow] } = await query.graph({ entity: "product", fields: ["id", "sales_channels.id"], filters: { id: existing.id } }) as { data: Row[] };
      const skus = (existing.variants ?? []).map(v => v.sku ?? "");
      const sold: string[] = (productRow?.sales_channels ?? []).map((c: Row) => c.id);
      if (!sameSet(skus, wanted.sizes.map(s => s.sku)) || !sameSet(sold, channelIds)) throw drift(`product ${wanted.handle}`);
      note("product", wanted.handle, false);
    } else {
      await createProductsWorkflow(container).run({
        input: { products: [{
          title: wanted.title, handle: wanted.handle, status: "published", shipping_profile_id: profile.id,
          options: [{ title: wanted.sizeOptionTitle, values: wanted.sizes.map(s => s.label) }],
          variants: wanted.sizes.map((size, rank) => ({ title: size.label, sku: size.sku, manage_inventory: true, variant_rank: rank, options: { [wanted.sizeOptionTitle]: size.label }, prices: [] })),
          sales_channels: channelIds.map(id => ({ id })),
        }] },
      });
      note("product", wanted.handle, true);
    }
    for (const size of wanted.sizes) {
      const [item] = await inventory.listInventoryItems({ sku: size.sku });
      if (!item) throw drift(`inventory item for ${size.sku} (missing)`);
      const [level] = await inventory.listInventoryLevels({ inventory_item_id: item.id, location_id: location.id });
      if (level) { note("inventory_level", size.sku, false); continue; }
      await createInventoryLevelsWorkflow(container).run({ input: { inventory_levels: [{ inventory_item_id: item.id, location_id: location.id, stocked_quantity: size.stockedQuantity }] } });
      note("inventory_level", size.sku, true);
    }
  }
  return report;
}
