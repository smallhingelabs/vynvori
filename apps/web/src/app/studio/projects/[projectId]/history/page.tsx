import { StudioScreenV1Schema } from "@vynvori/contracts";
import type { Metadata } from "next";
import { cookies } from "next/headers";
import { notFound } from "next/navigation";
import { activeBrand } from "@/brands";
import { privatePageMetadata } from "@/lib/seo/metadata";
import { studioMockRuntime } from "@/server/studio-mock-runtime";
import { SimulationFrame } from "@/studio/frame";
import { actionContextFor, screenEntryFor } from "@/studio/screens/registry";
import { SimControls } from "@/studio/screens/sim-controls";
import { studioMockSettings } from "@/studio/settings";
import "@/studio/screens/finish.css";
import "@/studio/screens/sim-controls.css";

// M6a mock Studio, ST-17 history and next action (SM8). Closed unless M6A_STUDIO_MOCK is exactly "true" on a non-hosted, non-launch-approved deploy:
// a closed deploy, an absent or foreign project, a project with no saved version yet and a request with no session all answer the same 404. The switch is
// read per request. Always noindex; /studio/projects/ is a private path. Read only: looking at the history changes nothing, and only an explicit Use does.
export const dynamic = "force-dynamic";
export const metadata: Metadata = privatePageMetadata("Studio history (simulation)");

export default async function StudioProjectHistory({ params }: Readonly<{ params: Promise<{ projectId: string }> }>) {
  if (!studioMockSettings(process.env, activeBrand()).open) notFound();
  const { projectId } = await params;
  // Only the mock's own two cookies go to the in-process read.
  const cookie = (await cookies()).getAll().filter(item => item.name.startsWith("__Host-vynvori_studio_mock")).map(item => `${item.name}=${item.value}`).join("; ");
  const response = await studioMockRuntime().handle("status", new Request(`http://studio.local/api/v1/studio/projects/${encodeURIComponent(projectId)}/status?view=history`, { headers: { cookie } }), { id: projectId });
  if (response.status !== 200) notFound();
  const body = (await response.json()) as { revision?: unknown; screen?: unknown };
  const parsed = StudioScreenV1Schema.safeParse(body.screen);
  if (!parsed.success) notFound();
  const screen = parsed.data, entry = screenEntryFor(screen.screenId), context = actionContextFor(screen, Number(body.revision));
  // With no saved version the engine answers the project's current screen instead of the history; that is not this page.
  if (screen.screenId !== "ST-17" || !entry || context === null) notFound();
  const { Component } = entry;
  return <SimulationFrame controls={<SimControls mode="project" context={context} />}>
    <div className="studio-surface st-page"><Component screen={screen} /></div>
  </SimulationFrame>;
}
