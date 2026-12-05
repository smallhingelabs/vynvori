import { invokeCatalogRoute } from "@/server/catalog-runtime";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
/** M4 S5: the sandbox catalogue for the one product family (ADR-0030 D1). Closed unless `commerce.sandbox` is open. */
export async function GET(request: Request) { return invokeCatalogRoute(request, "black-oversized-tee"); }
