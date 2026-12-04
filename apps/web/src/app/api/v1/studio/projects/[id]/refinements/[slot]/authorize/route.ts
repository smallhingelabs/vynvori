import { invokeStudioMockRoute } from "@/server/studio-mock-runtime";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
type Context = { params: Promise<{ id: string; slot: string }> };
export async function POST(request: Request, { params }: Context) { return invokeStudioMockRoute("refinementAuthorize", request, await params); }
