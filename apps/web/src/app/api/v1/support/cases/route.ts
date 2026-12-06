import { invokeSupportRoute } from "@/server/support-runtime";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
/** M8a SA10a: POST opens a case for the signed-in customer (idempotent on the Idempotency-Key); GET lists their own cases. Closed unless the support.routes flag is open. */
export async function POST(request: Request) { return invokeSupportRoute("openCase", request); }
export async function GET(request: Request) { return invokeSupportRoute("listCases", request); }
