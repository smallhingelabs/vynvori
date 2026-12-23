import { invokeProductionStaffRoute } from "@/server/production-staff-runtime";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
/** M5 S8: the QA queue of one storefront (staff service call only). */
export async function GET(request: Request) { return invokeProductionStaffRoute("queue", request); }
