import { notFound } from "next/navigation";
import { privatePageMetadata } from "@/lib/seo/metadata";
import { supportGateOpen } from "@/server/support-runtime";
import { StaffInboxApp } from "@/support/ui/staff-app";
import "@/support/ui/support.css";
export const metadata = privatePageMetadata("Support inbox");
export const dynamic = "force-dynamic";
// M8a SA11 (staff). Closed (the default): the page does not exist (404). Open (flag support.routes, never production): the screens read the staff routes, and the database
// decides who may see anything; a caller without the grant sees the closed state of the screen, not a case.
export default function StaffSupportInbox() {
  if (!supportGateOpen(process.env)) notFound();
  return <StaffInboxApp />;
}
