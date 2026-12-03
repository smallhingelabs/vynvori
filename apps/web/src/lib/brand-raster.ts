// Draws the VYNVORI symbol as square app icons with no dependency: the symbol is three straight-edged polygons,
// so a supersampled scanline fill, a PNG encoder and a PNG-in-ICO wrapper are all it needs.
// Used by scripts/generate-brand-icons.ts; the geometry is the original logo path from components/home/symbol.tsx.
import { deflateSync } from "node:zlib";
import { SYMBOL_DIAMOND, SYMBOL_V, SYMBOL_VIEWBOX, SYMBOL_Y } from "../components/home/symbol";

export type Rgb = readonly [number, number, number];
type Point = readonly [number, number];

export const ICON_COLOURS = { tile: [0x11, 0x11, 0x0f], mark: [0xf1, 0xef, 0xe9], accent: [0xff, 0x4a, 0x1c] } as const satisfies Record<string, Rgb>;
const hex = (c: Rgb) => `#${c.map(v => v.toString(16).padStart(2, "0")).join("")}`;

/** Parses the symbol's "M x,y L x,y ... Z" paths into polygons. Only M, L and Z occur in the logo. */
export function parsePolygons(d: string): Point[][] {
  const polygons: Point[][] = [];
  for (const part of d.split("Z").map(s => s.trim()).filter(Boolean)) {
    const points = [...part.matchAll(/[ML]\s*(-?[\d.]+),(-?[\d.]+)/g)].map((m): Point => [Number(m[1]), Number(m[2])]);
    if (points.length < 3) throw new Error(`Unexpected path segment: ${part}`);
    polygons.push(points);
  }
  return polygons;
}

/** A mark the icon generator can draw: a view box, three colours and layers of straight-edged polygons. */
export type Mark = { readonly view: readonly [number, number]; readonly colours: Readonly<Record<"tile" | "mark" | "accent", Rgb>>; readonly layers: readonly { readonly polygons: readonly (readonly Point[])[]; readonly colour: "mark" | "accent" }[] };

const [, , VIEW_W, VIEW_H] = SYMBOL_VIEWBOX.split(" ").map(Number) as [number, number, number, number];
/** The house symbol. Every function below draws it unless it is handed another mark. */
export const HOUSE_MARK: Mark = { view: [VIEW_W, VIEW_H], colours: ICON_COLOURS, layers: [
  { polygons: [...parsePolygons(SYMBOL_V), ...parsePolygons(SYMBOL_Y)], colour: "mark" },
  { polygons: parsePolygons(SYMBOL_DIAMOND), colour: "accent" },
] };

/** Where the mark sits in a square tile: its width is `scale` of the tile, centred. */
function placement(size: number, scale: number, mark: Mark) {
  const w = size * scale, h = (w * mark.view[1]) / mark.view[0], k = w / mark.view[0];
  return { k, dx: (size - w) / 2, dy: (size - h) / 2 };
}

/** Even-odd coverage (0..1) of each pixel for a set of polygons, sampled on an n x n grid per pixel. */
function coverage(size: number, polygons: readonly (readonly Point[])[], n: number): Float32Array {
  const out = new Float32Array(size * size), step = 1 / n;
  for (let sy = 0; sy < size * n; sy++) {
    const y = (sy + 0.5) * step, xs: number[] = [];
    for (const poly of polygons) for (let i = 0; i < poly.length; i++) {
      const a = poly[i] as Point, b = poly[(i + 1) % poly.length] as Point;
      if ((a[1] <= y && b[1] > y) || (b[1] <= y && a[1] > y)) xs.push(a[0] + ((y - a[1]) / (b[1] - a[1])) * (b[0] - a[0]));
    }
    xs.sort((p, q) => p - q);
    const row = Math.floor(sy / n) * size;
    for (let i = 0; i + 1 < xs.length; i += 2) {
      const from = Math.max(0, Math.ceil((xs[i] as number) / step - 0.5)), to = Math.min(size * n - 1, Math.floor((xs[i + 1] as number) / step - 0.5));
      for (let sx = from; sx <= to; sx++) out[row + Math.floor(sx / n)] = (out[row + Math.floor(sx / n)] as number) + 1 / (n * n);
    }
  }
  return out;
}

/** RGBA pixels of the icon: ink tile, off-white V and Y, vermilion diamond. */
export function renderIcon(size: number, scale: number, mark: Mark = HOUSE_MARK): Uint8Array {
  const { k, dx, dy } = placement(size, scale, mark), n = size <= 64 ? 16 : 6, ICON_COLOURS = mark.colours, LAYERS = mark.layers;
  const px = new Uint8Array(size * size * 4);
  for (let i = 0; i < size * size; i++) px.set([...ICON_COLOURS.tile, 255], i * 4);
  for (const layer of LAYERS) {
    const colour = ICON_COLOURS[layer.colour];
    const cov = coverage(size, layer.polygons.map(poly => poly.map(([x, y]): Point => [x * k + dx, y * k + dy])), n);
    for (let i = 0; i < cov.length; i++) {
      const a = Math.min(1, cov[i] as number);
      if (a > 0) for (let c = 0; c < 3; c++) px[i * 4 + c] = Math.round((px[i * 4 + c] as number) * (1 - a) + (colour[c] as number) * a);
    }
  }
  return px;
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
function crc32(bytes: Uint8Array): number { let c = 0xffffffff; for (const b of bytes) c = (CRC_TABLE[(c ^ b) & 0xff] as number) ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
function chunk(type: string, data: Uint8Array): Buffer {
  const body = Buffer.concat([Buffer.from(type, "latin1"), Buffer.from(data)]), out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0); body.copy(out, 4); out.writeUInt32BE(crc32(body), body.length + 4);
  return out;
}

/** Minimal RGBA PNG (colour type 6, no interlace, filter 0 on every row). */
export function encodePng(size: number, rgba: Uint8Array): Buffer {
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr.set([8, 6, 0, 0, 0], 8);
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) raw.set(rgba.subarray(y * size * 4, (y + 1) * size * 4), y * (size * 4 + 1) + 1);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw, { level: 9 })), chunk("IEND", new Uint8Array())]);
}

/** ICO holding PNG images (supported by every current browser). */
export function encodeIco(images: readonly { size: number; png: Buffer }[]): Buffer {
  const head = Buffer.alloc(6 + images.length * 16); head.writeUInt16LE(0, 0); head.writeUInt16LE(1, 2); head.writeUInt16LE(images.length, 4);
  let offset = head.length;
  images.forEach(({ size, png }, i) => {
    const at = 6 + i * 16; head.writeUInt8(size >= 256 ? 0 : size, at); head.writeUInt8(size >= 256 ? 0 : size, at + 1);
    head.writeUInt16LE(1, at + 4); head.writeUInt16LE(32, at + 6); head.writeUInt32LE(png.length, at + 8); head.writeUInt32LE(offset, at + 12);
    offset += png.length;
  });
  return Buffer.concat([head, ...images.map(image => image.png)]);
}

/** The same icon as SVG, for browsers that take an SVG favicon. */
export function iconSvg(scale: number, mark: Mark = HOUSE_MARK): string {
  const size = 64, { k, dx, dy } = placement(size, scale, mark), ICON_COLOURS = mark.colours, LAYERS = mark.layers, f = (v: number) => Number(v.toFixed(4));
  const paths = LAYERS.map(layer => `<path fill="${hex(ICON_COLOURS[layer.colour])}" d="${layer.polygons.map(poly => `M${poly.map(([x, y]) => `${f(x * k + dx)},${f(y * k + dy)}`).join("L")}Z`).join("")}"/>`).join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}"><rect width="${size}" height="${size}" fill="${hex(ICON_COLOURS.tile)}"/>${paths}</svg>\n`;
}

/** Symbol width as a share of the tile: larger at favicon sizes, inside the 80% safe circle for maskable. */
export const ICON_SCALE = { favicon: 0.8, touch: 0.64, maskable: 0.56 } as const;
