import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { activeBrand } from "@/brands";
import { NotesSheet, PageHead, Tag } from "@/components/memeskins/parts";
import { privatePageMetadata, publicPageMetadata } from "@/lib/seo/metadata";
import { DROPS_PATH } from "@/lib/seo/routes";

// The drops log: every catalogue version as a patch-notes sheet, newest first. No dates, countdowns or stock claims.
// Search: registered behind the catalogue-public gate (closed), so noindex until the founder decides otherwise.
// A brand without a catalogue has no such route (the page is a 404 there), so it gets plain noindex metadata.
export function generateMetadata(): Metadata { return activeBrand().catalogue ? publicPageMetadata(DROPS_PATH) : privatePageMetadata("Drops"); }

export default function DropsPage() {
  const catalogue = activeBrand().catalogue;
  if (!catalogue) notFound();
  return <div className="ms-wrap">
    <PageHead kicker="Drops · patch notes" title="Every drop is a version." aside={<p className="ms-mono muted"><Tag>{catalogue.dropTag}</Tag></p>} />
    <p className="lede ms-log-lede">New shirts land when a patch, a league or a launch gives us a joke. No countdowns and no limited runs. A shirt leaves when its joke dies, and the log says so.</p>
    <div className="ms-log">{catalogue.drops.map((drop, index) => <NotesSheet key={drop.version} catalogue={catalogue} drop={drop} current={index === 0} />)}</div>
  </div>;
}
