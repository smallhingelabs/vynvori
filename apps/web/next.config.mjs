import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
// A brand with its own icon set (public/icons/<brand>/, written by scripts/generate-brand-icons.ts) is served that set at
// the standard icon URLs. The house brand has no such folder and keeps the icon files in src/app. BRAND is matched
// against a strict pattern before it is used in a path, and src/brands refuses an unknown id at build time anyway.
const brandId = /^[a-z][a-z0-9-]{0,31}$/.test(process.env.BRAND ?? "") ? process.env.BRAND : null;
const ownIcons = brandId && existsSync(path.join(root, "apps/web/public/icons", brandId, "favicon.ico")) ? `/icons/${brandId}` : null;
// Fonts are per brand. next/font preloads every font the root layout can reach, so the layout imports the bare specifier
// "brand-fonts" and this file points it at src/brand-fonts/<BRAND>.ts. A brand with no module of its own gets the house one
// (src/brands refuses an unknown id at runtime anyway). The alias is the build-time switch: the other brand's module is
// never in the module graph, so its fonts are neither bundled nor preloaded.
const brandFontsFile = `src/brand-fonts/${brandId && existsSync(path.join(root, "apps/web/src/brand-fonts", `${brandId}.ts`)) ? brandId : "vynvori"}.ts`;
/** @type {import('next').NextConfig} */
const config = {
  poweredByHeader: false,
  agentRules: false,
  transpilePackages: ["@vynvori/shared", "@vynvori/commerce", "@vynvori/db", "@vynvori/contracts"],
  outputFileTracingRoot: root,
  outputFileTracingExcludes: { "/*": ["../../design/**/*", "../../docs/**/*", "../../logo/**/*", "../../apps/medusa/**/*", "../../services/**/*", "../../packages/*/tests/**/*", "../../packages/db/auth-migrations/**/*", "../../packages/db/migrations/**/*", "../../packages/db/src/migrate*.ts", "../../packages/db/src/identity-migrations.ts", "../../packages/db/composition-migrations/**/*", "../../packages/db/src/composition-migrations.ts"] },
  turbopack: { root, resolveAlias: { "brand-fonts": `./${brandFontsFile}` } },
  webpack(config) {
    config.resolve.alias = { ...config.resolve.alias, "brand-fonts$": path.join(root, "apps/web", brandFontsFile) };
    return config;
  },
  async rewrites() {
    return { beforeFiles: ownIcons ? ["favicon.ico", "icon.svg", "apple-icon.png"].map(file => ({ source: `/${file}`, destination: `${ownIcons}/${file}` })) : [], afterFiles: [], fallback: [] };
  },
  async headers() {
    return [{ source: "/:path*", headers: [
      { key: "X-Content-Type-Options", value: "nosniff" },
      { key: "Referrer-Policy", value: "no-referrer" },
      { key: "X-Frame-Options", value: "DENY" },
      { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
      { key: "X-Robots-Tag", value: "noindex, nofollow" },
      { key: "Content-Security-Policy", value: "default-src 'self'; script-src 'self' 'unsafe-inline' https://js.stripe.com; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self' https://api.stripe.com; frame-src 'self' https://js.stripe.com https://hooks.stripe.com; object-src 'none'; base-uri 'self'; form-action 'none'; frame-ancestors 'none'" },
    ] }];
  },
};
export default config;
