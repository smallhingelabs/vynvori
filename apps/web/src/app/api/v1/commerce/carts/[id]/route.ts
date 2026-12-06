import { invokeCommerceRoute } from "@/server/commerce-runtime";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
type Context = { params: Promise<{ id: string }> };
/** M4 S7: confirms the cart is the caller's own; another customer's cart is 404. */
export async function GET(request: Request, { params }: Context) { return invokeCommerceRoute("readCart", request, await params); }
