import { invokeOrderRoute } from "@/server/production-runtime";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
/** M5 S10: the signed-in customer's own order status (doc 11 labels). A foreign, other-brand or job-less order is the same 404. */
export async function GET(request: Request, context: { params: Promise<{ id: string }> }) { return invokeOrderRoute("status", request, await context.params); }
