// Generates the favicon, touch icon, SVG icon and web-app icons from the original symbol geometry, and the same set for
// each brand with its own mark (public/icons/<brand>/, served at the standard icon URLs by the rewrites in next.config.mjs).
// Run from the repository root:  node --import tsx apps/web/scripts/generate-brand-icons.ts
// Output is committed; tests/seo.test.ts checks that src/app/icon.svg still matches what this script writes.
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { MS_MARK } from "../src/components/memeskins/mark";
import { encodeIco, encodePng, HOUSE_MARK, ICON_SCALE, iconSvg, type Mark, renderIcon } from "../src/lib/brand-raster";

const web = path.resolve(__dirname, "..");
const png = (size: number, scale: number, mark: Mark) => encodePng(size, renderIcon(size, scale, mark));
/** One icon set. The house set keeps its original paths; another brand's set sits whole in public/icons/<brand>/. */
const set = (mark: Mark, app: string, icons: string): [string, Buffer | string][] => [
  [`${app}/favicon.ico`, encodeIco([16, 32, 48].map(size => ({ size, png: png(size, ICON_SCALE.favicon, mark) })))],
  [`${app}/icon.svg`, iconSvg(ICON_SCALE.favicon, mark)],
  [`${app}/apple-icon.png`, png(180, ICON_SCALE.touch, mark)],
  [`${icons}/icon-192.png`, png(192, ICON_SCALE.touch, mark)],
  [`${icons}/icon-512.png`, png(512, ICON_SCALE.touch, mark)],
  [`${icons}/icon-maskable-512.png`, png(512, ICON_SCALE.maskable, mark)],
];
const outputs = [...set(HOUSE_MARK, "src/app", "public/icons"), ...set(MS_MARK, "public/icons/memeskins", "public/icons/memeskins")];
async function main() { for (const [file, data] of outputs) { await writeFile(path.join(web, file), data); console.log(`wrote ${file}`); } }
void main();
