import { invokeProductionStaffRoute } from "@/server/production-staff-runtime";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
/** M5 S8: the release command; every D9 check runs in the database inside the job lock. */
export async function POST(request: Request, context: { params: Promise<{ jobId: string }> }) { return invokeProductionStaffRoute("release", request, await context.params); }
