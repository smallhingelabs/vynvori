import { notFound } from "next/navigation";
import { activeBrand } from "@/brands";
import { NotesSheet, PageHead, Tag } from "@/components/memeskins/parts";
import { privatePageMetadata } from "@/lib/seo/metadata";

// The drops log: every catalogue version as a patch-notes sheet, newest first. No dates, countdowns or stock claims.
export const metadata = privatePageMetadata("Drops");

export default function DropsPage() {
  const catalogue = activeBrand().catalogue;
  if (!catalogue) notFound();
  return <div className="ms-wrap">
    <PageHead kicker="Drops · patch notes" title="Every drop is a version." aside={<p className="ms-mono muted"><Tag>{catalogue.dropTag}</Tag></p>} />
    <p className="lede ms-log-lede">New shirts land when a patch, a league or a launch gives us a joke. No countdowns and no limited runs. A shirt leaves when its joke dies, and the log says so.</p>
    <div className="ms-log">{catalogue.drops.map((drop, index) => <NotesSheet key={drop.version} catalogue={catalogue} drop={drop} current={index === 0} />)}</div>
  </div>;
}
