import { invokeSupportRoute } from "@/server/support-runtime";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
/** M8a SA10b: notice delivery metadata of a case. */
export async function GET(request: Request, context: { params: Promise<{ caseId: string }> }) { return invokeSupportRoute("staffNotices", request, await context.params); }
