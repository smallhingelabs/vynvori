import { invokeCommerceRoute } from "@/server/commerce-runtime";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
/** M4 S7: a new cart for the signed-in customer, in this deploy's brand and region. */
export async function POST(request: Request) { return invokeCommerceRoute("createCart", request); }
