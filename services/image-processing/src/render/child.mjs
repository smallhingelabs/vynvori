// M5 S4 (ADR-0031 D6): the isolated render process. service.mjs forks one of these per render with a scrubbed environment (only
// FONTCONFIG_FILE pointing at the repository-pinned file, a private cache directory and LANG=C), a JavaScript heap cap and a wall-clock
// kill. It receives verified bytes over IPC, decodes and composes, sends exactly one reply and exits. A decoder crash, a hang or a memory
// blow-up ends this process, not the HTTP server. It opens no socket and reads no file except the bundled font files it hash-checks.
import { readFileSync } from "node:fs";
import sharp from "sharp";
import { RenderInputError, sha256Hex } from "./canonical.mjs";
import { composeZone, configureSharp, decodeSource } from "./compose.mjs";
import { SourceRefusal } from "./precheck.mjs";

const refusal = (code, zoneId, layerId, detail) => ({ code, severity: "hard", zoneId, layerId, detail });

export async function renderJob(message) {
  configureSharp(sharp);
  const { page, zone, profile, caps, outputVariant } = message;
  const issues = [];
  const fonts = new Map();
  for (const font of message.fonts) {
    let bytes;
    try { bytes = readFileSync(font.path); } catch { bytes = null; }
    // The font file is the bundled one only if its bytes still hash to the value the scene pinned and the registry lists.
    if (bytes === null || sha256Hex(bytes) !== font.sha256) {
      for (const layer of page.layers) if (layer.kind === "text" && layer.fontAssetId === font.fontAssetId) issues.push(refusal("FONT_UNLICENSED", zone.zoneId, layer.layerId, "font_hash_mismatch"));
      continue;
    }
    fonts.set(font.fontAssetId, { family: font.family, path: font.path });
  }
  const sources = new Map();
  for (const source of message.sources) {
    const bytes = Buffer.from(source.bytes);
    try {
      if (sha256Hex(bytes) !== source.sha256) throw new SourceRefusal("ASSET_HASH_MISSING", "hash_mismatch");
      sources.set(source.sha256, await decodeSource(sharp, bytes, caps));
    } catch (error) {
      if (!(error instanceof SourceRefusal)) throw error;
      for (const layer of page.layers) if (layer.kind === "image" && layer.sourceAssetSha256 === source.sha256) issues.push(refusal(error.code, zone.zoneId, layer.layerId, error.detail));
    }
  }
  if (issues.length) return { kind: "refused", issues };
  const rendered = await composeZone(sharp, { page, zone, profile, caps, outputVariant, sources, fonts });
  const assetFacts = [...sources.entries()].map(([sha256, source]) => ({ sha256, ...source.facts }));
  return { kind: "rendered", ...rendered, assetFacts };
}

if (process.send) {
  // If the parent dies, the IPC channel closes: stop at once rather than finish an orphaned render.
  process.once("disconnect", () => process.exit(1));
  process.once("message", async message => {
    // Own deadline, independent of the parent's kill timer, so an orphan never outlives the cap.
    if (Number.isSafeInteger(message?.caps?.timeoutMs)) setTimeout(() => process.exit(1), message.caps.timeoutMs).unref();
    let reply;
    try { reply = await renderJob(message); } catch (error) {
      reply = { kind: "error", code: error instanceof RenderInputError ? error.code : "RENDER_FAILED" };
    }
    process.send(reply, () => process.exit(0));
  });
}
