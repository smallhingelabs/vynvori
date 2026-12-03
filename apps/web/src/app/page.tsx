import { activeBrand, getContent } from "@/brands";
import { Sections } from "@/components/sections/home";
import { JsonLdScripts, organizationJsonLd, websiteJsonLd } from "@/lib/seo/json-ld";
import { publicPageMetadata } from "@/lib/seo/metadata";

export const metadata = publicPageMetadata("/");

// The home page is the brand's ordered list of designed sections (src/brands/<brand>.ts, rendered by components/sections/home.tsx).
export default function Home() {
  const brand = activeBrand(), { sections } = getContent(brand, "home");
  return <>
    {/* Organization and WebSite data appear only once a public origin is set; until then this renders nothing. */}
    <JsonLdScripts blocks={[organizationJsonLd(), websiteJsonLd()]} />
    <Sections sections={sections} look={brand.look} catalogue={brand.catalogue} />
  </>;
}
