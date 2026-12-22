import { invokeFulfilmentUpdateRoute } from "@/server/fulfilment-runtime";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
/** M5 S12: the signed fulfilment update receiver (server-to-server). Closed answers 404; see fulfilment-runtime.ts. */
export async function POST(request: Request) { return invokeFulfilmentUpdateRoute(request); }
