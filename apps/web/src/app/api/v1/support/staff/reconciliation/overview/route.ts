import { invokeSupportRoute } from "@/server/support-runtime";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
/** M8a SA10d: held reservations of this storefront's open hold cases (needs the cut-off in the query). */
export async function GET(request: Request) { return invokeSupportRoute("staffReconciliationOverview", request); }
