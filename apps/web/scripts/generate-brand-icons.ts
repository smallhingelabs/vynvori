// Generates the favicon, touch icon, SVG icon and web-app icons from the original symbol geometry.
// Run from the repository root:  node --import tsx apps/web/scripts/generate-brand-icons.ts
// Output is committed; tests/seo.test.ts checks that src/app/icon.svg still matches what this script writes.
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { encodeIco, encodePng, ICON_SCALE, iconSvg, renderIcon } from "../src/lib/brand-raster";

const web = path.resolve(__dirname, "..");
const png = (size: number, scale: number) => encodePng(size, renderIcon(size, scale));
const outputs: [string, Buffer | string][] = [
  ["src/app/favicon.ico", encodeIco([16, 32, 48].map(size => ({ size, png: png(size, ICON_SCALE.favicon) })))],
  ["src/app/icon.svg", iconSvg(ICON_SCALE.favicon)],
  ["src/app/apple-icon.png", png(180, ICON_SCALE.touch)],
  ["public/icons/icon-192.png", png(192, ICON_SCALE.touch)],
  ["public/icons/icon-512.png", png(512, ICON_SCALE.touch)],
  ["public/icons/icon-maskable-512.png", png(512, ICON_SCALE.maskable)],
];
async function main() { for (const [file, data] of outputs) { await writeFile(path.join(web, file), data); console.log(`wrote ${file}`); } }
void main();
