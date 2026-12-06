import { invokeCommerceRoute } from "@/server/commerce-runtime";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
type Context = { params: Promise<{ id: string }> };
/** M4 S7 + Payments P5a: completes the checkout of the caller's own cart after /payment. */
export async function POST(request: Request, { params }: Context) { return invokeCommerceRoute("checkout", request, await params); }
