import { invokeProductionStaffRoute } from "@/server/production-staff-runtime";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
/** M5 S8: the current QA proof image, streamed through the server after its hash is checked. */
export async function GET(request: Request, context: { params: Promise<{ jobId: string }> }) { return invokeProductionStaffRoute("proof", request, await context.params); }
