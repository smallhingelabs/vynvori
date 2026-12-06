import { invokeCommerceRoute } from "@/server/commerce-runtime";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
type Context = { params: Promise<{ id: string }> };
/** M4 S11b: the delivery options of the caller's own open cart (amounts from Medusa only); another customer's cart is 404. */
export async function GET(request: Request, { params }: Context) { return invokeCommerceRoute("readShippingOptions", request, await params); }
