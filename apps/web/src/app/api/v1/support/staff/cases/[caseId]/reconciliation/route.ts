import { invokeSupportRoute } from "@/server/support-runtime";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
/** M8a SA10c: the reconciliation record of a hold case. */
export async function GET(request: Request, context: { params: Promise<{ caseId: string }> }) { return invokeSupportRoute("staffReadReconciliation", request, await context.params); }
