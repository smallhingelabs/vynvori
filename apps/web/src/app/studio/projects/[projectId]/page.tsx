import { StudioScreenV1Schema } from "@vynvori/contracts";
import type { Metadata } from "next";
import { cookies } from "next/headers";
import { notFound } from "next/navigation";
import { activeBrand } from "@/brands";
import { privatePageMetadata } from "@/lib/seo/metadata";
import { studioMockRuntime } from "@/server/studio-mock-runtime";
import { SimulationFrame } from "@/studio/frame";
import { actionContextFor, isProjectView, screenEntryFor } from "@/studio/screens/registry";
import { SimControls } from "@/studio/screens/sim-controls";
import { studioMockSettings } from "@/studio/settings";
import "@/studio/screens/entry.css";
import "@/studio/screens/planning.css";
import "@/studio/screens/concepts.css";
import "@/studio/screens/finish.css";
import "@/studio/screens/sim-controls.css";

// M6a mock Studio, one project at its current stage (SM8). Closed unless M6A_STUDIO_MOCK is exactly "true" on a non-hosted, non-launch-approved deploy:
// a closed deploy answers the same 404 as any unknown page, and so does a project that is absent, foreign (another owner or another brand) or has no
// session. The switch is read per request. Always noindex; /studio/projects/ is a private path.
//
// The screen comes from the runtime's own `status` route (the same door as the API: session, scope, scenario and the strict public schema), so this page
// reads and never writes. `?view=` picks one of the read-only earlier views of the same project; any other query is ignored. A reload is only a read, so it
// shows the same operation ids and starts nothing.
export const dynamic = "force-dynamic";
export const metadata: Metadata = privatePageMetadata("Studio project (simulation)");

export default async function StudioProject({ params, searchParams }: Readonly<{ params: Promise<{ projectId: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }>) {
  if (!studioMockSettings(process.env, activeBrand()).open) notFound();
  const { projectId } = await params;
  const requested = (await searchParams).view, view = isProjectView(requested) ? requested : undefined;
  // Only the mock's own two cookies go to the in-process read.
  const cookie = (await cookies()).getAll().filter(item => item.name.startsWith("__Host-vynvori_studio_mock")).map(item => `${item.name}=${item.value}`).join("; ");
  const url = new URL(`http://studio.local/api/v1/studio/projects/${encodeURIComponent(projectId)}/status`);
  if (view) url.searchParams.set("view", view);
  const response = await studioMockRuntime().handle("status", new Request(url, { headers: { cookie } }), { id: projectId });
  if (response.status !== 200) notFound();
  const body = (await response.json()) as { revision?: unknown; screen?: unknown };
  const parsed = StudioScreenV1Schema.safeParse(body.screen);
  if (!parsed.success) notFound();
  const screen = parsed.data, entry = screenEntryFor(screen.screenId), context = actionContextFor(screen, Number(body.revision));
  if (!entry || context === null) notFound();
  const { Component } = entry;
  return <SimulationFrame controls={<SimControls mode="project" context={context} />}>
    <div className="studio-surface st-page"><Component screen={screen} /></div>
  </SimulationFrame>;
}
