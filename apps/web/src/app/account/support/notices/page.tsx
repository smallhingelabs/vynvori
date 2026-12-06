import { notFound } from "next/navigation";
import { privatePageMetadata } from "@/lib/seo/metadata";
import { supportGateOpen } from "@/server/support-runtime";
import { NoticesApp } from "@/support/ui/support-app";
import "@/support/ui/support.css";
export const metadata = privatePageMetadata("Notices");
export const dynamic = "force-dynamic";
// M8a SA11. `?case=<case id>` narrows the list to one case; any other value of `case` is ignored, never passed on.
export default async function SupportNotices({ searchParams }: Readonly<{ searchParams: Promise<{ case?: string | string[] }> }>) {
  if (!supportGateOpen(process.env)) notFound();
  const { case: scoped } = await searchParams;
  return <NoticesApp caseId={typeof scoped === "string" ? scoped : undefined} />;
}
