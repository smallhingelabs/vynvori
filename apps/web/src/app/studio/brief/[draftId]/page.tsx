import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { activeBrand } from "@/brands";
import { privatePageMetadata } from "@/lib/seo/metadata";
import { IDS } from "@/studio/fixtures";
import { screens } from "@/studio/fixtures/screens";
import { SimulationFrame } from "@/studio/frame";
import { EntryScreen } from "@/studio/screens/entry";
import "@/studio/screens/entry.css";
import { studioMockSettings } from "@/studio/settings";

// M6a mock Studio, ST-03 brief review and sign-in boundary (SM4). Closed unless M6A_STUDIO_MOCK is exactly "true" on a non-hosted, non-launch-approved
// deploy: a closed deploy answers the same 404 as any unknown page. The switch is read per request. Always noindex; /studio/brief/ is a private path.
// Static fixtures only: the one draft id is the fixture's, and `?claim=` picks one of the six claim states from a fixed list. No state is stored or read.
export const dynamic = "force-dynamic";
export const metadata: Metadata = privatePageMetadata("Brief review (simulation)");

const CLAIM_ERRORS = { guest: null, sign_in_required: "AUTH_REQUIRED", claim_pending: null, claimed: null, expired: "DRAFT_EXPIRED", conflict: "CLAIM_CONFLICT" } as const;
type Claim = keyof typeof CLAIM_ERRORS;
const isClaim = (value: unknown): value is Claim => typeof value === "string" && Object.hasOwn(CLAIM_ERRORS, value);

export default async function StudioBrief({ params, searchParams }: Readonly<{ params: Promise<{ draftId: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }>) {
  if (!studioMockSettings(process.env, activeBrand()).open) notFound();
  const { draftId } = await params;
  if (draftId !== IDS.draft) notFound();
  const query = await searchParams, requested = query.claim, claim: Claim = isClaim(requested) ? requested : "guest";
  const allowed = claim === "expired" || claim === "conflict" ? [] : ["resume"];
  return <SimulationFrame>
    <div className="studio-surface st-page"><EntryScreen screen={screens.briefReview(claim, { errorCode: CLAIM_ERRORS[claim], allowed })} /></div>
  </SimulationFrame>;
}
