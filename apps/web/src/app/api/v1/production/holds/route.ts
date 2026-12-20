import { invokeProductionStaffRoute } from "@/server/production-staff-runtime";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
/** M5 S8: place a production hold on a job, an order line or a storefront. */
export async function POST(request: Request) { return invokeProductionStaffRoute("placeHold", request); }
