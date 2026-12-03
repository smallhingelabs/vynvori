import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { activeBrand } from "@/brands";
import { privatePageMetadata } from "@/lib/seo/metadata";
import { GOLDEN_SCREENS, SCREEN_IDS, variantsFor } from "@/studio/fixtures";
import { SimulationFrame } from "@/studio/frame";
import { SCREEN_REGISTRY } from "@/studio/screens/registry";
import { studioMockSettings } from "@/studio/settings";

// M6a mock Studio fixture gallery (SM0). Closed unless M6A_STUDIO_MOCK is exactly "true" on a non-hosted, non-launch-approved deploy: a closed
// deploy answers the same 404 as any unknown page and renders nothing of the mock. Always noindex; /studio/fixtures/ is a private path.
// The switch is read per request, so a build never freezes it open or closed.
export const dynamic = "force-dynamic";
export const metadata: Metadata = privatePageMetadata("Studio fixtures (simulation)");

export default async function StudioFixture({ params }: Readonly<{ params: Promise<{ screenId: string }> }>) {
  if (!studioMockSettings(process.env, activeBrand()).open) notFound();
  const { screenId } = await params;
  const golden = Object.hasOwn(GOLDEN_SCREENS, screenId) ? GOLDEN_SCREENS[screenId] : undefined, entry = Object.hasOwn(SCREEN_REGISTRY, screenId) ? SCREEN_REGISTRY[screenId] : undefined;
  if (!golden || !entry) notFound();
  const { Component } = entry, variants = variantsFor(screenId);
  return <SimulationFrame>
    <section className="studio-surface st-page" aria-labelledby="st-fixture-h">
      <div>
        <p className="meta">Fixture gallery · {activeBrand().name}</p>
        <h1 className="display d3" id="st-fixture-h">{screenId} · {entry.title}</h1>
      </div>
      <nav aria-label="Fixture screens"><ul className="st-dirs">{SCREEN_IDS.map(id => <li key={id}>{id === screenId ? <span aria-current="page">{id}</span> : <Link href={`/studio/fixtures/${id}`}>{id}</Link>}</li>)}</ul></nav>
      <article aria-labelledby="st-fixture-golden">
        <h2 className="meta" id="st-fixture-golden">Golden fixture</h2>
        <Component screen={golden} />
        <details><summary>Fixture data</summary><pre>{JSON.stringify(golden, null, 2)}</pre></details>
      </article>
      {variants.map(variant => <article key={`${variant.scenarioId}:${variant.label}`} aria-labelledby={`st-variant-${variant.scenarioId}`}>
        <h2 className="meta" id={`st-variant-${variant.scenarioId}`}>{variant.scenarioTitle}</h2>
        <p className="meta">{variant.caseIds.join(" · ")} · {variant.label}</p>
        <Component screen={variant.screen} />
        <details><summary>Fixture data</summary><pre>{JSON.stringify(variant.screen, null, 2)}</pre></details>
      </article>)}
    </section>
  </SimulationFrame>;
}
