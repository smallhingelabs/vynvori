import { notFound } from "next/navigation";
import { privatePageMetadata } from "@/lib/seo/metadata";
import { supportGateOpen } from "@/server/support-runtime";
import { CaseListApp } from "@/support/ui/support-app";
import "@/support/ui/support.css";
export const metadata = privatePageMetadata("Your cases");
export const dynamic = "force-dynamic";
// M8a SA11. Closed (the default): the page does not exist (404), the same answer as any other unknown path. Open (flag support.routes, never production):
// the customer's own cases, read through the SA10a routes.
export default function SupportCases() {
  if (!supportGateOpen(process.env)) notFound();
  return <CaseListApp />;
}
