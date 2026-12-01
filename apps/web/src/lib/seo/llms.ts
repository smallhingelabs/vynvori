// /llms.txt (https://llmstxt.org): a short, factual summary for AI assistants. Same truth rules as the pages:
// nothing about prices, delivery times, stock or reviews, and nothing shown as live that is switched off.
import { PUBLIC_ROUTES } from "./routes";
import { absoluteUrl, indexingOpen, type SeoState, SITE_NAME } from "./site";

export function buildLlmsTxt(state: SeoState): string {
  const link = (path: string) => absoluteUrl(state, path) ?? path;
  const pages = PUBLIC_ROUTES.map(route => `- [${route.title ?? "Home"}](${link(route.path)}): ${route.description}`);
  return [
    `# ${SITE_NAME}`,
    "",
    "> Custom streetwear: your own art on a black oversized tee. You approve a proof of exactly what will be printed, and a person in Dhaka, Bangladesh checks the print against it before it ships.",
    "",
    indexingOpen(state)
      ? "Status: open to the public."
      : "Status: private preview. Purchasing, uploads that are saved, and AI generation are not switched on. No prices, sizes, delivery times or policies are published yet.",
    "",
    "Facts:",
    "- One garment at launch: a black oversized tee with a dropped shoulder, printed by DTF transfer on the front or back.",
    "- Two ways to make a design: bring your own art into the free editor, or describe an idea in the AI Design Studio.",
    "- Every order is checked by a person against the proof the customer approved before it is printed. Paying does not skip that check.",
    "- Custom pieces cannot be returned for a change of mind. If the mistake is VYNVORI's, the piece is reprinted.",
    "- Customer designs are private by default. Showing a design publicly never grants download, remix or resale rights.",
    "- First markets planned: the United States and Australia.",
    "",
    "## Pages",
    "",
    ...pages,
    "",
  ].join("\n");
}
