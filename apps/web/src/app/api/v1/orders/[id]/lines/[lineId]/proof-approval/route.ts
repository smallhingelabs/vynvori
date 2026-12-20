import { invokeOrderRoute } from "@/server/production-runtime";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
/** M5 S10: the customer's explicit approval of the exact proof they were shown (not a QA decision). */
export async function POST(request: Request, context: { params: Promise<{ id: string; lineId: string }> }) { return invokeOrderRoute("approveProof", request, await context.params); }
