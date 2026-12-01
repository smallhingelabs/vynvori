import type { MetadataRoute } from "next";
import { buildRobots } from "@/lib/seo/metadata";
import { SEO_STATE } from "@/lib/seo/site";

// Disallow everything until the founder approves indexing and a public origin exists (src/lib/seo/site.ts).
export default function robots(): MetadataRoute.Robots { return buildRobots(SEO_STATE); }
