/**
 * Operator command (M4 S5): seed the sandbox catalogue from the founder's file, idempotently.
 *
 *   M4_CATALOG_SEED_FILE=/absolute/path/outside/the/repo.json npx medusa exec ./src/scripts/seed-sandbox-catalog.ts
 *
 * Refuses when the file is unset, invalid, inside the repository (unless a SYNTHETIC fixture on a local Medusa), or when the
 * deployment is not a local or staging sandbox. Prints one report line; the publishable keys in it go into each brand
 * deploy's M4_MEDUSA_PUBLISHABLE_KEY. Changes nothing on a second run with the same file.
 */
import type { ExecArgs } from "@medusajs/framework/types";
import { seedSandboxCatalog } from "../catalog/seed";
import { CatalogSeedRefused, loadSandboxCatalogFile } from "../catalog/sandbox-catalog-file";

export default async function seedSandboxCatalogCommand({ container }: ExecArgs): Promise<void> {
  try {
    const { file, synthetic } = loadSandboxCatalogFile(process.env);
    const report = await seedSandboxCatalog(container, file);
    console.log(`SANDBOX_CATALOG_SEED ${JSON.stringify({ synthetic, ...report })}`);
  } catch (error) {
    if (error instanceof CatalogSeedRefused) {
      console.error(`SANDBOX_CATALOG_SEED_REFUSED ${JSON.stringify({ code: error.code, message: error.message })}`);
      process.exitCode = 2;
      return;
    }
    throw error;
  }
}
