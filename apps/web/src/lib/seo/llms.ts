// /llms.txt (https://llmstxt.org): a short, factual summary for AI assistants. Same truth rules as the pages:
// nothing about prices, delivery times, stock or reviews, and nothing shown as live that is switched off.
import { activeBrand, type Brand } from "../../brands";
import { LLMS_STATUS, specFact } from "../spec-copy";
import { publicRoutes } from "./routes";
import { absoluteUrl, indexingOpen, type SeoState } from "./site";

export function buildLlmsTxt(state: SeoState, brand: Brand = activeBrand()): string {
  const link = (path: string) => absoluteUrl(state, path) ?? path;
  const pages = publicRoutes(brand).map(route => `- [${route.title ?? "Home"}](${link(route.path)}): ${route.description}`);
  return [
    `# ${brand.name}`,
    "",
    `> ${brand.llms.summary}`,
    "",
    indexingOpen(state) ? LLMS_STATUS.open : LLMS_STATUS.preview,
    "",
    "Facts:",
    ...brand.llms.facts.map(fact => `- ${typeof fact === "string" ? fact : specFact(fact.spec, brand.name)}`),
    "",
    "## Pages",
    "",
    ...pages,
    "",
  ].join("\n");
}
