import { invokeSupportRoute } from "@/server/support-runtime";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
/** M8a SA10b: the staff inbox. The database checks the grant on every call. */
export async function GET(request: Request) { return invokeSupportRoute("staffInbox", request); }
