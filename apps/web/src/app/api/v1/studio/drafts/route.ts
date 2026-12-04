import { invokeStudioMockRoute } from "@/server/studio-mock-runtime";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
export async function POST(request: Request) { return invokeStudioMockRoute("createDraft", request); }
