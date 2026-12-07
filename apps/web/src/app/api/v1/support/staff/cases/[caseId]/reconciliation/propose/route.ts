import { invokeSupportRoute } from "@/server/support-runtime";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
/** M8a SA10c: propose a hold resolution (moves nothing). */
export async function POST(request: Request, context: { params: Promise<{ caseId: string }> }) { return invokeSupportRoute("staffProposeReconciliation", request, await context.params); }
