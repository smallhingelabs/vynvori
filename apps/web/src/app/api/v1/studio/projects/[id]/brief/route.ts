import { invokeStudioMockRoute } from "@/server/studio-mock-runtime";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
type Context = { params: Promise<{ id: string }> };
export async function PATCH(request: Request, { params }: Context) { return invokeStudioMockRoute("saveBrief", request, await params); }
