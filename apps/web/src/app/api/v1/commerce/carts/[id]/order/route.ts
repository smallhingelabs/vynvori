import { invokeCommerceRoute } from "@/server/commerce-runtime";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
type Context = { params: Promise<{ id: string }> };
/** M4 S11c: the order the caller's own cart became, or `{ order: null }`; another customer's cart is 404. */
export async function GET(request: Request, { params }: Context) { return invokeCommerceRoute("readCartOrder", request, await params); }
