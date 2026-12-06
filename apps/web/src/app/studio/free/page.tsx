import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { activeBrand } from "@/brands";
import { privatePageMetadata } from "@/lib/seo/metadata";
import { GOLDEN_SCREENS } from "@/studio/fixtures";
import { SimulationFrame } from "@/studio/frame";
import { EntryScreen } from "@/studio/screens/entry";
import { SimControls } from "@/studio/screens/sim-controls";
import "@/studio/screens/entry.css";
import "@/studio/screens/sim-controls.css";
import { studioMockSettings } from "@/studio/settings";

// M6a mock Studio, ST-02 Create Freely (SM4). Closed unless M6A_STUDIO_MOCK is exactly "true" on a non-hosted, non-launch-approved deploy: a closed
// deploy answers the same 404 as any unknown page. The switch is read per request. Always noindex; /studio/free is a private path.
export const dynamic = "force-dynamic";
export const metadata: Metadata = privatePageMetadata("Create Freely (simulation)");

export default async function StudioFree({ params }: Readonly<{ params: Promise<Record<string, never>> }>) {
  if (!studioMockSettings(process.env, activeBrand()).open) notFound();
  await params; // no segments; read only after the gate, like every mock page
  return <SimulationFrame controls={<SimControls mode="entry" />}>
    <div className="studio-surface st-page"><EntryScreen screen={GOLDEN_SCREENS["ST-02"]!} /></div>
  </SimulationFrame>;
}
