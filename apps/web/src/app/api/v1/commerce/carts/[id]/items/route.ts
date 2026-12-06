import { invokeCommerceRoute } from "@/server/commerce-runtime";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
type Context = { params: Promise<{ id: string }> };
/** M4 S7: one personalized line from the caller's own signed quote. */
export async function POST(request: Request, { params }: Context) { return invokeCommerceRoute("addItem", request, await params); }
