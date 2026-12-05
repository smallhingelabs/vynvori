// SYNTHETIC fixture for the M4 S1 Medusa 2.23.1 surface probes. Every name, price and country below is a
// disposable test value that exists only under tests/ (M4 plan section 2, rule 3). Nothing here is exported
// from src/, and no value here is a product default.
const { ContainerRegistrationKeys, Modules } = require("@medusajs/framework/utils");
const flows = require("@medusajs/medusa/core-flows");

async function seedSyntheticChannel(container, label, country) {
  // `country` must be unique per call on one database (a country belongs to one region); the SKU token makes reruns safe.
  const token = Math.random().toString(36).slice(2, 8).toUpperCase();
  const link = container.resolve(ContainerRegistrationKeys.LINK);
  const fulfillment = container.resolve(Modules.FULFILLMENT);
  const query = container.resolve(ContainerRegistrationKeys.QUERY);
  const salesChannelModule = container.resolve(Modules.SALES_CHANNEL);

  const [channel] = await salesChannelModule.createSalesChannels([{ name: `SYNTHETIC_CHANNEL_${label}` }]);
  const { result: [region] } = await flows.createRegionsWorkflow(container).run({
    input: { regions: [{ name: `SYNTHETIC_REGION_${label}`, currency_code: "usd", countries: [country], payment_providers: ["pp_system_default"] }] },
  });
  const { result: [location] } = await flows.createStockLocationsWorkflow(container).run({
    input: { locations: [{ name: `SYNTHETIC_LOCATION_${label}`, address: { address_1: "1 Synthetic Way", city: "Synthetic", country_code: country } }] },
  });
  await link.create({
    [Modules.STOCK_LOCATION]: { stock_location_id: location.id },
    [Modules.FULFILLMENT]: { fulfillment_provider_id: "manual_manual" },
  });
  await flows.linkSalesChannelsToStockLocationWorkflow(container).run({ input: { id: location.id, add: [channel.id] } });
  const [profile] = await fulfillment.createShippingProfiles([{ name: `SYNTHETIC_PROFILE_${label}`, type: "default" }]);
  const set = await fulfillment.createFulfillmentSets({
    name: `SYNTHETIC_SET_${label}`, type: "shipping",
    service_zones: [{ name: `SYNTHETIC_ZONE_${label}`, geo_zones: [{ type: "country", country_code: country }] }],
  });
  await link.create({
    [Modules.STOCK_LOCATION]: { stock_location_id: location.id },
    [Modules.FULFILLMENT]: { fulfillment_set_id: set.id },
  });
  const { result: [option] } = await flows.createShippingOptionsWorkflow(container).run({
    input: [{
      name: `SYNTHETIC_SHIPPING_${label}`, price_type: "flat", provider_id: "manual_manual",
      service_zone_id: set.service_zones[0].id, shipping_profile_id: profile.id,
      type: { label: "synthetic", description: "synthetic", code: `synthetic-${label}` },
      prices: [{ currency_code: "usd", amount: 7 }], rules: [],
    }],
  });
  const { result: [product] } = await flows.createProductsWorkflow(container).run({
    input: { products: [{
      title: `SYNTHETIC_TEE_${label}`, status: "published", shipping_profile_id: profile.id,
      options: [{ title: "Size", values: ["S1", "S2"] }],
      variants: ["S1", "S2"].map(size => ({ title: size, sku: `SYNTHETIC-${label}-${token}-${size}`, options: { Size: size }, prices: [{ currency_code: "usd", amount: 11 }] })),
      sales_channels: [{ id: channel.id }],
    }] },
  });
  const { data: items } = await query.graph({ entity: "inventory_item", fields: ["id", "sku"] });
  await flows.createInventoryLevelsWorkflow(container).run({
    input: { inventory_levels: items.filter(i => i.sku?.startsWith(`SYNTHETIC-${label}-${token}-`)).map(i => ({ location_id: location.id, stocked_quantity: 100, inventory_item_id: i.id })) },
  });
  const { result: [key] } = await flows.createApiKeysWorkflow(container).run({
    input: { api_keys: [{ title: `SYNTHETIC_KEY_${label}`, type: "publishable", created_by: "synthetic" }] },
  });
  await flows.linkSalesChannelsToApiKeyWorkflow(container).run({ input: { id: key.id, add: [channel.id] } });
  return { channel, region, location, option, product, variants: product.variants, key, profile, country };
}

module.exports = { seedSyntheticChannel, flows };
