import { invokeCommerceRoute } from "@/server/commerce-runtime";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
type Context = { params: Promise<{ id: string }> };
/** Payments P5a: the ctokens confirmation figures for the caller's own cart; another customer's cart is 404. */
export async function GET(request: Request, { params }: Context) { return invokeCommerceRoute("readCtokensBalance", request, await params); }
