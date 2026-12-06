import { invokeSupportRoute } from "@/server/support-runtime";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
/** M8a SA10a: the signed-in customer's in-app notices. */
export async function GET(request: Request) { return invokeSupportRoute("listNotices", request); }
