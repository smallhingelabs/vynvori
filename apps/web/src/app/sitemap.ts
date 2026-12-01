import type { MetadataRoute } from "next";
import { buildSitemap } from "@/lib/seo/metadata";
import { SEO_STATE } from "@/lib/seo/site";

// Public routes whose gates are open. Empty while indexing is closed; never lists drafts, account, bag or checkout.
export default function sitemap(): MetadataRoute.Sitemap { return buildSitemap(SEO_STATE); }
