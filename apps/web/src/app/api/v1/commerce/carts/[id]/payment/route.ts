import { invokeCommerceRoute } from "@/server/commerce-runtime";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
type Context = { params: Promise<{ id: string }> };
/** Payments P5a: sets shipping and opens the payment session for the tender the caller picked, on the caller's own cart. */
export async function POST(request: Request, { params }: Context) { return invokeCommerceRoute("preparePayment", request, await params); }
