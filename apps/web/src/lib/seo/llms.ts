// /llms.txt (https://llmstxt.org): a short, factual summary for AI assistants. Same truth rules as the pages:
// nothing about prices, delivery times, stock or reviews, and nothing shown as live that is switched off.
import { activeBrand, type Brand } from "../../brands";
import { LLMS_STATUS, specFact } from "../spec-copy";
import { publicRoutes, SKIN_PREFIX } from "./routes";
import { absoluteUrl, indexingOpen, type SeoState } from "./site";

export function buildLlmsTxt(state: SeoState, brand: Brand = activeBrand()): string {
  const link = (path: string) => absoluteUrl(state, path) ?? path;
  // The catalogue pages are listed only once the founder has made them public; the other pages follow the existing rule.
  const routes = publicRoutes(brand).filter(route => route.gate !== "catalogue-public" || state.cataloguePublic), line = (route: (typeof routes)[number]) => `- [${route.title ?? "Home"}](${link(route.path)}): ${route.description}`;
  // Part pages go in the optional section of llms.txt: useful for answering "what does this shirt mean", not needed to understand the site.
  const pages = routes.filter(route => !route.path.startsWith(SKIN_PREFIX)).map(line), parts = routes.filter(route => route.path.startsWith(SKIN_PREFIX)).map(line);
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
    ...(parts.length ? ["## Optional", "", ...parts, ""] : []),
  ].join("\n");
}
