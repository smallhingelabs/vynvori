import { invokeOrderRoute } from "@/server/production-runtime";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
/** M5 S10: mints a short-lived, single-use, owner-bound grant for the proof this line's customer owes an approval of. Closed until the grant lifetime is configured. */
export async function POST(request: Request, context: { params: Promise<{ id: string; lineId: string }> }) { return invokeOrderRoute("mintProofGrant", request, await context.params); }
