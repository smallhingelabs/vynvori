import { invokeCommerceEventsRoute } from "@/server/commerce-events-runtime";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
/** M4 S9: the signed Medusa hint receiver (server-to-server). Closed answers 404; see commerce-events-runtime.ts. */
export async function POST(request: Request) { return invokeCommerceEventsRoute(request); }
