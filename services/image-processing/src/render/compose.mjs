// M5 S4 (ADR-0031 D6): decode and composition. This module runs ONLY inside the isolated render process (child.mjs) and the container
// self-test (selftest.mjs); the HTTP process never decodes a pixel. It receives verified bytes, never a URL, and sharp is configured
// before first use (configureSharp):
//   - a loader ALLOW-LIST: every VipsForeignLoad operation is blocked, then only the PNG, JPEG and WebP buffer loaders are unblocked,
//     so SVG (and its external references), GIF, TIFF, HEIF, PDF and every file loader cannot run at all;
//   - `limitInputPixels` from the typed caps and `failOn: "error"`, so truncated and CRC-broken data fail instead of decoding partly;
//   - our own byte-level pre-check (precheck.mjs) first, for what sharp does not refuse (JPEG trailing bytes, animation);
//   - no cache, one libvips thread, so a render is a pure function of its inputs.
// Text is rasterised by pango and fontconfig inside sharp from a bundled, hash-checked font file under the repository-pinned
// fontconfig file (fontconfig/fonts.conf, set by the parent as FONTCONFIG_FILE), never the host's configuration.
import { normalizeScene, RenderInputError, quantizeMm } from "./canonical.mjs";
import { precheckSource, SourceRefusal } from "./precheck.mjs";

export const LOADER_ALLOW_LIST = Object.freeze(["VipsForeignLoadPngBuffer", "VipsForeignLoadJpegBuffer", "VipsForeignLoadWebpBuffer"]);
const MM_PER_INCH = 25.4;
const TRANSPARENT = Object.freeze({ r: 0, g: 0, b: 0, alpha: 0 });

export function configureSharp(sharp) {
  sharp.cache(false);
  sharp.concurrency(1);
  sharp.block({ operation: ["VipsForeignLoad"] });
  sharp.unblock({ operation: [...LOADER_ALLOW_LIST] });
  return sharp;
}

/**
 * Detects a transparency ILLUSION: a light two-tone checkerboard painted into opaque pixels (doc 08 "alpha checkerboard versus real
 * alpha"). Heuristic and conservative: it looks only at the outer row and column, which is where a fake background shows, and needs
 * exactly two neutral tones alternating in equal square cells. A miss is not a hazard: the preflight treats `none` and
 * `checkerboard_baked` alike when the profile requires transparency; this only names the cause for the reviewer.
 */
export function detectCheckerboard(raw, width, height) {
  const at = (x, y) => { const i = (y * width + x) * 4; return [raw[i], raw[i + 1], raw[i + 2]]; };
  const same = (a, b) => a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
  const neutral = c => c[0] === c[1] && c[1] === c[2];
  const runs = (length, pick) => {
    const out = [];
    for (let i = 0; i < length; i += 1) {
      const colour = pick(i);
      if (out.length && same(out[out.length - 1].colour, colour)) out[out.length - 1].length += 1; else out.push({ colour, length: 1 });
    }
    return out;
  };
  const regular = list => {
    if (list.length < 4) return 0;
    const [a, b] = [list[0].colour, list[1].colour];
    if (!neutral(a) || !neutral(b) || same(a, b)) return 0;
    const cell = list[1].length;
    if (cell < 2) return 0;
    for (let i = 0; i < list.length; i += 1) {
      if (!same(list[i].colour, i % 2 === 0 ? a : b)) return 0;
      const inner = i > 0 && i < list.length - 1;
      if (inner ? list[i].length !== cell : list[i].length > cell) return 0;
    }
    return cell;
  };
  const row = runs(width, x => at(x, 0)), column = runs(height, y => at(0, y));
  const cell = regular(row);
  if (cell === 0 || regular(column) !== cell || !same(row[0].colour, column[0].colour) || !same(row[1].colour, column[1].colour)) return false;
  // The phase must flip on the next band of rows: a real checkerboard, not stripes.
  const nextBand = column[0].length;
  return nextBand < height && same(at(0, nextBand), row[1].colour) && same(at(row[0].length, nextBand), row[0].colour);
}

/**
 * Decodes one verified source under the caps. Returns normalised RGBA (orientation applied, sRGB) plus the facts S3's preflight reads
 * (`PreflightAssetFacts`). Any decoder complaint is a refusal, never a partial image.
 */
export async function decodeSource(sharp, bytes, caps) {
  const header = precheckSource(bytes, caps);
  const options = { limitInputPixels: caps.maxInputPixels, failOn: "error", pages: 1 };
  let meta, decoded;
  try {
    meta = await sharp(bytes, options).metadata();
    if (meta.format !== header.format) throw new SourceRefusal("FORMAT_UNSUPPORTED", "container");
    if ((meta.pages ?? 1) !== 1) throw new SourceRefusal("FORMAT_UNSUPPORTED", "animated");
    decoded = await sharp(bytes, options).autoOrient().toColourspace("srgb").ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  } catch (error) {
    if (error instanceof SourceRefusal) throw error;
    const text = String(error?.message ?? "");
    if (/pixel limit/i.test(text)) throw new SourceRefusal("INPUT_LIMIT_EXCEEDED", "pixels");
    if (/blocked|unsupported image format/i.test(text)) throw new SourceRefusal("FORMAT_UNSUPPORTED", "loader");
    throw new SourceRefusal("MISSING_PIXELS", "decode");
  }
  const { data, info } = decoded;
  if (info.channels !== 4 || data.length !== info.width * info.height * 4) throw new SourceRefusal("MISSING_PIXELS", "decode");
  let translucent = false;
  if (meta.hasAlpha) for (let i = 3; i < data.length; i += 4) if (data[i] !== 255) { translucent = true; break; }
  const alpha = translucent ? "present" : detectCheckerboard(data, info.width, info.height) ? "checkerboard_baked" : "none";
  return {
    raw: data, width: info.width, height: info.height,
    // `analysis` stays null: gradient risk and thinnest stroke are not measured in v1, so S3 fails those checks closed (`not_measured`).
    facts: { format: header.format, widthPx: info.width, heightPx: info.height, pixelsComplete: true, animated: false, alpha, analysis: null },
  };
}

const escapeMarkup = text => text.replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
const hexColour = value => ({ r: Number.parseInt(value.slice(1, 3), 16), g: Number.parseInt(value.slice(3, 5), 16), b: Number.parseInt(value.slice(5, 7), 16) });

/** Sizes `raw` (RGBA) to exactly boxW x boxH: crop from the top-left and pad right and bottom with transparency. */
async function fitBox(sharp, raw, width, height, boxW, boxH) {
  let image = sharp(raw, { raw: { width, height, channels: 4 }, limitInputPixels: false });
  const w = Math.min(width, boxW), h = Math.min(height, boxH);
  if (w !== width || h !== height) image = image.extract({ left: 0, top: 0, width: w, height: h });
  if (w !== boxW || h !== boxH) image = image.extend({ right: boxW - w, bottom: boxH - h, background: TRANSPARENT });
  return image.raw().toBuffer();
}

/**
 * Text is bounded BEFORE pango allocates anything. sharp's text input takes a width but no height, so a short box with many lines or a huge
 * size could rasterise far beyond the box (the review's 90 GB probe). Refused unless: one line fits the box height, and the worst-case mask
 * (every character on its own line, at a generous two-em line height) fits the typed output-pixel cap. Conservative by design: it may
 * refuse a long text in a small box; it never allocates past the cap.
 */
export function textBudget(layer, ppi, boxW, boxH, maxOutputPixels) {
  const fontPx = (layer.fontSizePt * ppi) / 72;
  if (!(fontPx >= 1) || fontPx > boxH) return false;
  const worstLines = layer.text.length + 1;
  return worstLines * Math.ceil(2 * fontPx) * boxW <= maxOutputPixels;
}

async function textLayer(sharp, layer, font, caps, boxW, boxH) {
  if (layer.text.length === 0) return null;
  const ppi = caps.outputPpi;
  if (!textBudget(layer, ppi, boxW, boxH, caps.maxOutputPixels)) throw new RenderInputError("TEXT_LIMIT_EXCEEDED", 422);
  // The text is escaped, so customer text can never become pango markup (no font, size or colour injection).
  const mask = await sharp({ text: { text: escapeMarkup(layer.text), font: `${font.family} ${Number(layer.fontSizePt.toFixed(3))}`, fontfile: font.path, dpi: ppi, width: boxW, wrap: "word-char" } })
    .extractChannel(0).raw().toBuffer({ resolveWithObject: true });
  const { width, height } = mask.info;
  const rgba = await sharp({ create: { width, height, channels: 3, background: hexColour(layer.color) }, limitInputPixels: false })
    .joinChannel(mask.data, { raw: { width, height, channels: 1 } }).raw().toBuffer();
  return fitBox(sharp, rgba, width, height, boxW, boxH);
}

const issueKey = issue => [issue.code, issue.zoneId ?? "", issue.layerId ?? ""].join("\u0000");

/**
 * Renders one zone. `job.sources` maps a source sha256 to its decoded source; `job.fonts` maps a fontAssetId to { family, path } of a
 * font whose bytes the caller already hash-checked. Output: a transparent PNG print master, or the master with the SEPARATE proof
 * overlay drawn on top (trim line, safe-margin line, bleed band tint) for `qa_proof`. The master never contains the overlay.
 */
export async function composeZone(sharp, job) {
  const { zone, profile, caps, outputVariant } = job;
  // Render exactly what the scene hash covers: geometry quantised to 1 micrometre (contracts normalizeScene), never the raw floats.
  const page = normalizeScene({ pages: [job.page] }).pages[0];
  const pxPerMm = caps.outputPpi / MM_PER_INCH, bleed = zone.bleedMm;
  const canvasW = Math.round((zone.widthMm + 2 * bleed) * pxPerMm), canvasH = Math.round((zone.heightMm + 2 * bleed) * pxPerMm);
  if (canvasW < 1 || canvasH < 1) throw new RenderInputError("OUTPUT_EMPTY", 422);
  if (canvasW * canvasH > caps.maxOutputPixels) throw new RenderInputError("OUTPUT_LIMIT_EXCEEDED", 422);

  const operations = [], rasterLayers = [], issues = [];
  const issue = (code, layerId, detail) => issues.push({ code, severity: profile.checks[code], zoneId: zone.zoneId, layerId, detail });
  const layers = page.layers.filter(layer => layer.visible).sort((a, b) => a.zIndex - b.zIndex || (a.layerId < b.layerId ? -1 : a.layerId > b.layerId ? 1 : 0));
  for (const layer of layers) {
    const boxW = Math.max(1, Math.round(layer.widthMm * pxPerMm)), boxH = Math.max(1, Math.round(layer.heightMm * pxPerMm));
    if (boxW * boxH > caps.maxOutputPixels) throw new RenderInputError("OUTPUT_LIMIT_EXCEEDED", 422);
    let overlay;
    if (layer.kind === "image") {
      const source = job.sources.get(layer.sourceAssetSha256);
      if (!source) throw new RenderInputError("SOURCE_NOT_RESOLVED", 422);
      overlay = await sharp(source.raw, { raw: { width: source.width, height: source.height, channels: 4 }, limitInputPixels: false })
        .resize(boxW, boxH, { fit: "fill", kernel: "lanczos3" }).raw().toBuffer();
      // Effective PPI is source pixels over printed inches (contracts `effectivePpi`); DPI metadata is never consulted.
      const effectivePpi = quantizeMm(Math.min(source.width / (layer.widthMm / MM_PER_INCH), source.height / (layer.heightMm / MM_PER_INCH)));
      rasterLayers.push({ layerId: layer.layerId, sourceAssetSha256: layer.sourceAssetSha256, printedWidthMm: layer.widthMm, printedHeightMm: layer.heightMm, effectivePpi });
      if (effectivePpi < profile.minEffectivePpi) issue("LOW_EFFECTIVE_PPI", layer.layerId, null);
      if (profile.transparentBackground === "required" && source.facts.alpha !== "present") issue("ALPHA_MISSING", layer.layerId, source.facts.alpha);
    } else {
      const font = job.fonts.get(layer.fontAssetId);
      if (!font) throw new RenderInputError("FONT_NOT_BUNDLED", 422);
      overlay = await textLayer(sharp, layer, font, caps, boxW, boxH);
      if (overlay === null) continue;
    }
    let width = boxW, height = boxH;
    if (layer.rotationDeg % 360 !== 0) {
      const rotated = await sharp(overlay, { raw: { width, height, channels: 4 }, limitInputPixels: false }).rotate(layer.rotationDeg, { background: TRANSPARENT }).raw().toBuffer({ resolveWithObject: true });
      overlay = rotated.data; width = rotated.info.width; height = rotated.info.height;
    }
    // Rotation is about the box centre, in zone mm offset by the bleed band (contracts coordinate convention: origin at the zone's top-left).
    const left = Math.round((bleed + layer.xMm + layer.widthMm / 2) * pxPerMm - width / 2);
    const top = Math.round((bleed + layer.yMm + layer.heightMm / 2) * pxPerMm - height / 2);
    // Deterministic clipping to the canvas: keep only the intersecting rectangle.
    const x0 = Math.max(0, left), y0 = Math.max(0, top), x1 = Math.min(canvasW, left + width), y1 = Math.min(canvasH, top + height);
    if (x1 <= x0 || y1 <= y0) continue;
    const clipped = x0 === left && y0 === top && x1 - x0 === width && y1 - y0 === height ? overlay
      : await sharp(overlay, { raw: { width, height, channels: 4 }, limitInputPixels: false }).extract({ left: x0 - left, top: y0 - top, width: x1 - x0, height: y1 - y0 }).raw().toBuffer();
    operations.push({ input: clipped, raw: { width: x1 - x0, height: y1 - y0, channels: 4 }, left: x0, top: y0 });
  }

  const master = await sharp({ create: { width: canvasW, height: canvasH, channels: 4, background: TRANSPARENT }, limitInputPixels: false }).composite(operations).raw().toBuffer();
  const output = outputVariant === "qa_proof" ? drawProofOverlay(Buffer.from(master), canvasW, canvasH, zone, pxPerMm) : master;
  let covered = 0;
  for (let i = 3; i < output.length; i += 4) if (output[i] !== 0) covered += 1;
  const png = await sharp(output, { raw: { width: canvasW, height: canvasH, channels: 4 }, limitInputPixels: false })
    .png({ compressionLevel: 9, adaptiveFiltering: false, palette: false }).toBuffer();
  issues.sort((a, b) => (issueKey(a) < issueKey(b) ? -1 : issueKey(a) > issueKey(b) ? 1 : 0));
  return {
    png, pxWidth: canvasW, pxHeight: canvasH, widthMm: quantizeMm(zone.widthMm + 2 * bleed), heightMm: quantizeMm(zone.heightMm + 2 * bleed),
    hasAlpha: true, colourProfile: "srgb", coveragePpm: Math.floor((covered * 1_000_000) / (canvasW * canvasH)), rasterLayers, issues,
  };
}

/** Proof overlay colours. Visual only: they never reach a print master. */
const PROOF = Object.freeze({ bleedTint: [255, 0, 255, 64], trimLine: [255, 0, 0, 255], safeLine: [0, 160, 255, 255] });
function drawProofOverlay(rgba, width, height, zone, pxPerMm) {
  const blend = (x, y, colour) => {
    const i = (y * width + x) * 4, alpha = colour[3] / 255, base = rgba[i + 3] / 255, out = alpha + base * (1 - alpha);
    rgba[i] = Math.round((colour[0] * alpha + rgba[i] * base * (1 - alpha)) / out);
    rgba[i + 1] = Math.round((colour[1] * alpha + rgba[i + 1] * base * (1 - alpha)) / out);
    rgba[i + 2] = Math.round((colour[2] * alpha + rgba[i + 2] * base * (1 - alpha)) / out);
    rgba[i + 3] = Math.round(out * 255);
  };
  const line = Math.max(1, Math.round(pxPerMm / 2)); // half a millimetre
  const rect = (mm, colour) => {
    const x0 = Math.round(mm.left * pxPerMm), y0 = Math.round(mm.top * pxPerMm), x1 = Math.round(mm.right * pxPerMm) - 1, y1 = Math.round(mm.bottom * pxPerMm) - 1;
    for (let y = Math.max(0, y0); y <= Math.min(height - 1, y1); y += 1) {
      const band = y - y0 < line || y1 - y < line;
      for (let x = Math.max(0, x0); x <= Math.min(width - 1, x1); x += 1) if (band || x - x0 < line || x1 - x < line) blend(x, y, colour);
    }
  };
  const bleed = zone.bleedMm;
  const trim = { left: bleed, top: bleed, right: bleed + zone.widthMm, bottom: bleed + zone.heightMm };
  const tx0 = Math.round(trim.left * pxPerMm), ty0 = Math.round(trim.top * pxPerMm), tx1 = Math.round(trim.right * pxPerMm), ty1 = Math.round(trim.bottom * pxPerMm);
  for (let y = 0; y < height; y += 1) {
    const outside = y < ty0 || y >= ty1;
    for (let x = 0; x < width; x += 1) if (outside || x < tx0 || x >= tx1) blend(x, y, PROOF.bleedTint);
  }
  rect(trim, PROOF.trimLine);
  const m = zone.safeMarginMm;
  if (m > 0 && 2 * m < Math.min(zone.widthMm, zone.heightMm)) rect({ left: trim.left + m, top: trim.top + m, right: trim.right - m, bottom: trim.bottom - m }, PROOF.safeLine);
  return rgba;
}
