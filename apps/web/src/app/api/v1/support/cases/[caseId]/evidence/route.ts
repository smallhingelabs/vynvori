import { invokeSupportRoute } from "@/server/support-runtime";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
/** M8a SA10a: a customer message on their own case (idempotent on the Idempotency-Key). */
export async function POST(request: Request, context: { params: Promise<{ caseId: string }> }) { return invokeSupportRoute("addEvidence", request, await context.params); }
