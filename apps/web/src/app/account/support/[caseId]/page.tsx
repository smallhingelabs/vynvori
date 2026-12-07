import { notFound } from "next/navigation";
import { privatePageMetadata } from "@/lib/seo/metadata";
import { supportGateOpen } from "@/server/support-runtime";
import { CaseDetailApp } from "@/support/ui/support-app";
import { isCaseId } from "@/support/ui/support-model";
import "@/support/ui/support.css";
export const metadata = privatePageMetadata("Your case");
export const dynamic = "force-dynamic";
// M8a SA11. A closed gate or an id that is not a case id is a 404 before anything is read; whether the case is the caller's is the route's uniform 404.
export default async function SupportCase({ params }: Readonly<{ params: Promise<{ caseId: string }> }>) {
  const { caseId } = await params;
  if (!supportGateOpen(process.env) || !isCaseId(caseId)) notFound();
  return <CaseDetailApp key={caseId} caseId={caseId} />;
}
