import { invokeSupportRoute } from "@/server/support-runtime";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
/** M8a SA10d: vendor cost lines of a hold case (finance permission only). */
export async function GET(request: Request, context: { params: Promise<{ caseId: string }> }) { return invokeSupportRoute("staffReadVendorCost", request, await context.params); }
