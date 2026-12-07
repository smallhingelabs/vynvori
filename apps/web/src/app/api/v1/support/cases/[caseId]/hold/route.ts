import { invokeSupportRoute } from "@/server/support-runtime";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
/** M8a SA10d: the signed-in customer's own hold picture (status and their own credit amounts). A foreign, staff-only or non-hold case is the same 404. */
export async function GET(request: Request, context: { params: Promise<{ caseId: string }> }) { return invokeSupportRoute("readHold", request, await context.params); }
