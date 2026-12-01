import { buildLlmsTxt } from "@/lib/seo/llms";
import { SEO_STATE } from "@/lib/seo/site";

export const dynamic = "force-static";

// A plain-language summary for AI assistants (llmstxt.org). States only what is true today.
export function GET() {
  return new Response(buildLlmsTxt(SEO_STATE), { headers: { "Content-Type": "text/plain; charset=utf-8" } });
}
