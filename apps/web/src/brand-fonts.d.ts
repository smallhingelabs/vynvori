// "brand-fonts" is not a file. next.config.mjs resolves it to src/brand-fonts/<BRAND>.ts at build time (webpack and
// Turbopack aliases), falling back to the house brand. Types come from the house module; tests/brand-fonts.test.ts
// checks that every brand's module exports the same names.
declare module "brand-fonts" {
  export * from "@/brand-fonts/vynvori";
}
