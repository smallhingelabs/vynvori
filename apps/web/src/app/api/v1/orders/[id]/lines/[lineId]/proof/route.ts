import { invokeOrderRoute } from "@/server/production-runtime";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
/** M5 S10: redeems a proof grant (header only, never a URL) and returns the QA proof PNG. Never a print master. */
export async function GET(request: Request, context: { params: Promise<{ id: string; lineId: string }> }) { return invokeOrderRoute("readProof", request, await context.params); }
