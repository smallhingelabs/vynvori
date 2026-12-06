import { invokeSupportRoute } from "@/server/support-runtime";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
/** M8a SA10c: record that a human must look at the hold. */
export async function POST(request: Request, context: { params: Promise<{ caseId: string }> }) { return invokeSupportRoute("staffEscalateReconciliation", request, await context.params); }
