import { invokeCommerceRoute } from "@/server/commerce-runtime";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
type Context = { params: Promise<{ id: string }> };
/** M4 S7: a signed quote for one frozen version of the caller's own composition. Closed unless `commerce.sandbox` is open. */
export async function POST(request: Request, { params }: Context) { return invokeCommerceRoute("quote", request, await params); }
