import { notFound } from "next/navigation";
import { privatePageMetadata } from "@/lib/seo/metadata";
import { supportGateOpen } from "@/server/support-runtime";
import { StaffCaseApp } from "@/support/ui/staff-app";
import { isCaseId } from "@/support/ui/support-model";
import "@/support/ui/support.css";
export const metadata = privatePageMetadata("Support case");
export const dynamic = "force-dynamic";
// M8a SA11 (staff). A closed gate or an id that is not a case id is a 404 before anything is read.
export default async function StaffSupportCase({ params }: Readonly<{ params: Promise<{ caseId: string }> }>) {
  const { caseId } = await params;
  if (!supportGateOpen(process.env) || !isCaseId(caseId)) notFound();
  return <StaffCaseApp key={caseId} caseId={caseId} />;
}
