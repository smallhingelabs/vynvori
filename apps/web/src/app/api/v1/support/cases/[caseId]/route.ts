import { invokeSupportRoute } from "@/server/support-runtime";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
/** M8a SA10a: the signed-in customer's own case. A foreign, staff-only or absent case is the same 404. */
export async function GET(request: Request, context: { params: Promise<{ caseId: string }> }) { return invokeSupportRoute("readCase", request, await context.params); }
