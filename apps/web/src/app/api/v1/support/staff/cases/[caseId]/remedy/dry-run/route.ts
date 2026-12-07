import { invokeSupportRoute } from "@/server/support-runtime";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
/** M8a SA10b: record the effect a live executor would have. */
export async function POST(request: Request, context: { params: Promise<{ caseId: string }> }) { return invokeSupportRoute("staffDryRunRemedy", request, await context.params); }
