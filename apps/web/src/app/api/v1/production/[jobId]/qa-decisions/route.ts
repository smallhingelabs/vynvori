import { invokeProductionStaffRoute } from "@/server/production-staff-runtime";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
/** M5 S8: the human QA decision, bound to the exact hashes shown. */
export async function POST(request: Request, context: { params: Promise<{ jobId: string }> }) { return invokeProductionStaffRoute("qaDecision", request, await context.params); }
