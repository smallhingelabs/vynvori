import { invokeStudioMockRoute } from "@/server/studio-mock-runtime";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
type Context = { params: Promise<{ id: string; opId: string }> };
export async function GET(request: Request, { params }: Context) { return invokeStudioMockRoute("operationView", request, await params); }
