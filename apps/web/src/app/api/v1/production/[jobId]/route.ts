import { invokeProductionStaffRoute } from "@/server/production-staff-runtime";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
/** M5 S8: one job as a reviewer sees it (hashes, profile, decisions, holds). */
export async function GET(request: Request, context: { params: Promise<{ jobId: string }> }) { return invokeProductionStaffRoute("job", request, await context.params); }
