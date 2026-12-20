// M5 S4 (ADR-0031 D6; renderer spike, section 4): our own byte-level check of a source file BEFORE any decoder sees it. It exists
// because sharp's defaults accept truncated and CRC-broken PNG, SVG, GIF and animated input, and even with `failOn: "error"` and a
// loader allow-list sharp still accepts JPEG trailing bytes after the last EOI and silently takes the first frame of an animation.
// This function walks the container structure itself and refuses:
//   - any container other than PNG, JPEG and WebP, by magic bytes (the loader allow-list is the second, independent control);
//   - truncation, a broken PNG chunk CRC, a structure that runs past the end of the file;
//   - bytes after the end of the image (PNG after IEND, JPEG after the final EOI, WebP after the RIFF size);
//   - animation (APNG acTL, WebP ANIM/ANMF or the VP8X animation flag);
//   - declared dimensions above the typed caps, from the header, before a single pixel is allocated.
// It allocates nothing proportional to the declared size and never follows a reference: the formats it accepts have none.
import { crc32 } from "node:zlib";

/** A refusal for one source. `code` is a preflight check class (contracts PREFLIGHT_CHECK_CODES) or INPUT_LIMIT_EXCEEDED. */
export class SourceRefusal extends Error {
  constructor(code, detail) { super(`${code}:${detail}`); this.name = "SourceRefusal"; this.code = code; this.detail = detail; }
}
const unsupported = detail => new SourceRefusal("FORMAT_UNSUPPORTED", detail);
const broken = detail => new SourceRefusal("MISSING_PIXELS", detail);

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function checkPng(bytes) {
  let offset = 8, width = 0, height = 0, sawIhdr = false, animated = false;
  for (;;) {
    if (offset + 12 > bytes.length) throw broken("truncated");
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString("latin1", offset + 4, offset + 8);
    const end = offset + 12 + length;
    if (length > 0x7fffffff || end > bytes.length) throw broken("truncated");
    if (crc32(bytes.subarray(offset + 4, offset + 8 + length)) !== bytes.readUInt32BE(offset + 8 + length)) throw broken("crc");
    if (!sawIhdr) {
      if (type !== "IHDR" || length !== 13) throw broken("no_ihdr");
      width = bytes.readUInt32BE(offset + 8); height = bytes.readUInt32BE(offset + 12); sawIhdr = true;
    }
    if (type === "acTL" || type === "fcTL" || type === "fdAT") animated = true;
    offset = end;
    if (type === "IEND") break;
  }
  if (offset !== bytes.length) throw unsupported("trailing_bytes");
  return { format: "png", widthPx: width, heightPx: height, animated };
}

const isSof = marker => marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
function checkJpeg(bytes) {
  let offset = 2, width = 0, height = 0, frames = 0;
  for (;;) {
    if (offset >= bytes.length) throw broken("truncated");
    if (bytes[offset] !== 0xff) throw broken("marker");
    while (offset < bytes.length && bytes[offset] === 0xff) offset += 1; // fill bytes
    if (offset >= bytes.length) throw broken("truncated");
    const marker = bytes[offset];
    offset += 1;
    if (marker === 0xd9) break; // EOI
    if (marker === 0xd8 || marker === 0x00) throw broken("marker");
    if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) continue; // no length
    if (offset + 2 > bytes.length) throw broken("truncated");
    const length = bytes.readUInt16BE(offset);
    if (length < 2 || offset + length > bytes.length) throw broken("truncated");
    if (isSof(marker)) {
      if (length < 8) throw broken("sof");
      height = bytes.readUInt16BE(offset + 3); width = bytes.readUInt16BE(offset + 5); frames += 1;
    }
    offset += length;
    if (marker === 0xda) { // SOS: skip entropy-coded data up to the next real marker (0xFF followed by neither 0x00 nor a restart marker)
      for (;;) {
        if (offset + 1 >= bytes.length) throw broken("truncated");
        if (bytes[offset] === 0xff && bytes[offset + 1] !== 0x00 && !(bytes[offset + 1] >= 0xd0 && bytes[offset + 1] <= 0xd7) && bytes[offset + 1] !== 0xff) break;
        offset += 1;
      }
    }
  }
  if (frames !== 1 || width === 0 || height === 0) throw broken("sof");
  if (offset !== bytes.length) throw unsupported("trailing_bytes");
  return { format: "jpeg", widthPx: width, heightPx: height, animated: false };
}

function checkWebp(bytes) {
  if (bytes.length < 20) throw broken("truncated");
  const riffEnd = 8 + bytes.readUInt32LE(4);
  if (riffEnd > bytes.length) throw broken("truncated");
  if (riffEnd !== bytes.length) throw unsupported("trailing_bytes");
  let offset = 12, width = 0, height = 0, animated = false, sawImage = false;
  while (offset < riffEnd) {
    if (offset + 8 > riffEnd) throw broken("truncated");
    const type = bytes.toString("latin1", offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    const data = offset + 8;
    if (data + size > riffEnd) throw broken("truncated");
    if (type === "VP8X") {
      if (size < 10) throw broken("vp8x");
      if (bytes[data] & 0x02) animated = true;
      width = 1 + bytes.readUIntLE(data + 4, 3); height = 1 + bytes.readUIntLE(data + 7, 3);
    } else if (type === "ANIM" || type === "ANMF") animated = true;
    else if (type === "VP8 " && !sawImage) {
      if (size < 10 || bytes[data + 3] !== 0x9d || bytes[data + 4] !== 0x01 || bytes[data + 5] !== 0x2a) throw broken("vp8");
      if (!width) { width = bytes.readUInt16LE(data + 6) & 0x3fff; height = bytes.readUInt16LE(data + 8) & 0x3fff; }
      sawImage = true;
    } else if (type === "VP8L" && !sawImage) {
      if (size < 5 || bytes[data] !== 0x2f) throw broken("vp8l");
      const bits = bytes.readUInt32LE(data + 1);
      if (!width) { width = 1 + (bits & 0x3fff); height = 1 + ((bits >>> 14) & 0x3fff); }
      sawImage = true;
    }
    offset = data + size + (size & 1); // chunks are padded to an even size
  }
  if (offset !== riffEnd) throw broken("truncated");
  if (!animated && !sawImage) throw broken("no_image");
  return { format: "webp", widthPx: width, heightPx: height, animated };
}

/**
 * @param {Buffer} bytes the source file exactly as stored
 * @param {{ maxInputBytes: number, maxInputPixels: number, maxInputDimensionPx: number }} caps typed caps (config.mjs)
 * @returns {{ format: "png"|"jpeg"|"webp", widthPx: number, heightPx: number, animated: false }}
 */
export function precheckSource(bytes, caps) {
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) throw broken("empty");
  if (bytes.length > caps.maxInputBytes) throw new SourceRefusal("INPUT_LIMIT_EXCEEDED", "bytes");
  let facts;
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(PNG_SIGNATURE)) facts = checkPng(bytes);
  else if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) facts = checkJpeg(bytes);
  else if (bytes.length >= 12 && bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP") facts = checkWebp(bytes);
  else throw unsupported("container");
  if (facts.animated) throw unsupported("animated");
  if (facts.widthPx < 1 || facts.heightPx < 1) throw broken("dimensions");
  if (facts.widthPx > caps.maxInputDimensionPx || facts.heightPx > caps.maxInputDimensionPx) throw new SourceRefusal("INPUT_LIMIT_EXCEEDED", "dimension");
  if (facts.widthPx * facts.heightPx > caps.maxInputPixels) throw new SourceRefusal("INPUT_LIMIT_EXCEEDED", "pixels");
  return facts;
}
