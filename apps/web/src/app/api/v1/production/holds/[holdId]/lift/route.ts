import { invokeProductionStaffRoute } from "@/server/production-staff-runtime";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
/** M5 S8: lift one production hold. */
export async function POST(request: Request, context: { params: Promise<{ holdId: string }> }) { return invokeProductionStaffRoute("liftHold", request, await context.params); }
