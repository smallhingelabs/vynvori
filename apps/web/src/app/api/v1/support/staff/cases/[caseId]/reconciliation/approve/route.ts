import { invokeSupportRoute } from "@/server/support-runtime";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
/** M8a SA10c: a second staff member approves a proposal. */
export async function POST(request: Request, context: { params: Promise<{ caseId: string }> }) { return invokeSupportRoute("staffApproveReconciliation", request, await context.params); }
