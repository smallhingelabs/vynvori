// S1 probe 3 (seed half): two synthetic sales channels whose products share one collection, category, tag and type,
// so the HTTP half can test publishable-key scoping and upstream issue #18112. Writes ids to M4_PROBE_OUT.
const fs = require("node:fs");
const { seedSyntheticChannel, flows } = require("./fixture.cjs");
exports.default = async function ({ container }) {
  const a = await seedSyntheticChannel(container, "A", "nz");
  const b = await seedSyntheticChannel(container, "B", "gb");
  const { result: [collection] } = await flows.createCollectionsWorkflow(container).run({ input: { collections: [{ title: "SYNTHETIC_SHARED_COLLECTION" }] } });
  const { result: [category] } = await flows.createProductCategoriesWorkflow(container).run({ input: { product_categories: [{ name: "SYNTHETIC_SHARED_CATEGORY", is_active: true, is_internal: false }] } });
  const { result: [tag] } = await flows.createProductTagsWorkflow(container).run({ input: { product_tags: [{ value: "SYNTHETIC_SHARED_TAG" }] } });
  const { result: [type] } = await flows.createProductTypesWorkflow(container).run({ input: { product_types: [{ value: "SYNTHETIC_SHARED_TYPE" }] } });
  for (const s of [a, b]) {
    await flows.updateProductsWorkflow(container).run({ input: { selector: { id: s.product.id }, update: { collection_id: collection.id, category_ids: [category.id], tag_ids: [tag.id], type_id: type.id } } });
  }
  const ids = { a: { product: a.product.id, key: a.key.token, channel: a.channel.id, region: a.region.id, variants: a.variants.map(v => v.id) }, b: { product: b.product.id, key: b.key.token, channel: b.channel.id, region: b.region.id, variants: b.variants.map(v => v.id) },
    collection: collection.id, category: category.id, tag: tag.id, type: type.id };
  fs.writeFileSync(process.env.M4_PROBE_OUT, JSON.stringify(ids));
  console.log("PROBE seeded.two_channels", JSON.stringify({ a: a.channel.id, b: b.channel.id }));
};
