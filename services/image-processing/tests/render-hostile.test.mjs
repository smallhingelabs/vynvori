// M5 S4: hostile and malformed sources (doc 08; renderer spike section 4) against the byte pre-check, the sharp loader allow-list and the
// pixel cap. Every input is generated synthetically here. This file calls configureSharp, which is process-wide, so it runs in its own
// node:test process.
import assert from "node:assert/strict";
import test from "node:test";
import sharp from "sharp";
import { configureSharp, decodeSource, detectCheckerboard } from "../src/render/compose.mjs";
import { precheckSource, SourceRefusal } from "../src/render/precheck.mjs";
import { checkerboardPng, pngChunk, rawPng, SYNTHETIC_CAPS, syntheticPng } from "./render-fixtures.mjs";

const refusal = (code, detail) => error => error instanceof SourceRefusal && error.code === code && (detail === undefined || error.detail === detail);
const decode = bytes => decodeSource(sharp, bytes, SYNTHETIC_CAPS);

test("generated hostile inputs are built BEFORE the allow-list is configured", async t => {
  // Encoders are not loaders, but build every fixture first anyway so no test depends on a blocked operation.
  const good = await syntheticPng(64, 48);
  const jpeg = await sharp({ create: { width: 64, height: 48, channels: 3, background: "#996633" } }).jpeg().toBuffer();
  const webp = await sharp({ create: { width: 64, height: 48, channels: 3, background: "#336699" } }).webp({ lossless: true }).toBuffer();
  const frames = Buffer.concat([0, 1, 2].map(index => Buffer.alloc(32 * 32 * 3, index * 80)));
  const animatedWebp = await sharp(frames, { raw: { width: 32, height: 96, channels: 3, pageHeight: 32 } }).webp({ loop: 0, delay: [100, 100, 100] }).toBuffer();
  const gif = await sharp({ create: { width: 8, height: 8, channels: 3, background: "#000000" } }).gif().toBuffer();
  const checker = await checkerboardPng();
  configureSharp(sharp);

  await t.test("valid PNG, JPEG and lossless WebP decode under the caps", async () => {
    for (const [bytes, format] of [[good, "png"], [jpeg, "jpeg"], [webp, "webp"]]) {
      const decoded = await decode(bytes);
      assert.equal(decoded.facts.format, format);
      assert.equal(decoded.facts.pixelsComplete, true);
      assert.equal(decoded.facts.animated, false);
      assert.equal(decoded.facts.analysis, null, "not measured in v1: S3 fails GRADIENT_RISK and SMALL_STROKE closed");
      assert.equal(decoded.raw.length, decoded.width * decoded.height * 4);
    }
  });

  await t.test("decompression bomb and huge declared size are refused from the header, before any pixel is allocated", async () => {
    const declared = rawPng(60000, 60000, Buffer.alloc(10));
    assert.throws(() => precheckSource(declared, SYNTHETIC_CAPS), refusal("INPUT_LIMIT_EXCEEDED", "dimension"));
    const bomb = rawPng(1500, 1500, Buffer.alloc(1500 * (1500 * 3 + 1))); // 2.25 MP of zeros in a few kB; over the synthetic pixel cap
    assert.ok(bomb.length < 20_000);
    assert.throws(() => precheckSource(bomb, SYNTHETIC_CAPS), refusal("INPUT_LIMIT_EXCEEDED", "pixels"));
    await assert.rejects(decode(bomb), refusal("INPUT_LIMIT_EXCEEDED"));
    // sharp's own cap is the second control, independent of the pre-check.
    await assert.rejects(sharp(bomb, { limitInputPixels: SYNTHETIC_CAPS.maxInputPixels, failOn: "error" }).raw().toBuffer(), /pixel limit/i);
    assert.throws(() => precheckSource(Buffer.alloc(SYNTHETIC_CAPS.maxInputBytes + 1, 1), SYNTHETIC_CAPS), refusal("INPUT_LIMIT_EXCEEDED", "bytes"));
  });

  await t.test("truncated and CRC-broken PNG are refused (sharp defaults would accept both)", async () => {
    await assert.rejects(decode(good.subarray(0, good.length - 20)), refusal("MISSING_PIXELS", "truncated"));
    const corrupt = Buffer.from(good); corrupt[corrupt.length - 20] ^= 0xff;
    await assert.rejects(decode(corrupt), refusal("MISSING_PIXELS", "crc"));
    await assert.rejects(decode(Buffer.concat([good, Buffer.from("trailing")])), refusal("FORMAT_UNSUPPORTED", "trailing_bytes"));
  });

  await t.test("JPEG with bytes after the last EOI is refused (sharp accepts it even with failOn error)", async () => {
    const trailing = Buffer.concat([jpeg, Buffer.from("TRAILING-BYTES-SYNTHETIC".repeat(50))]);
    assert.ok(await sharp(trailing, { failOn: "error" }).metadata(), "precondition: sharp alone does not refuse it");
    await assert.rejects(decode(trailing), refusal("FORMAT_UNSUPPORTED", "trailing_bytes"));
    await assert.rejects(decode(jpeg.subarray(0, jpeg.length - 40)), refusal("MISSING_PIXELS"));
    await assert.rejects(decode(Buffer.concat([jpeg, jpeg])), refusal("FORMAT_UNSUPPORTED", "trailing_bytes"), "a second image appended after EOI");
  });

  await t.test("WebP: truncated, trailing bytes and animation are refused", async () => {
    await assert.rejects(decode(webp.subarray(0, webp.length - 10)), refusal("MISSING_PIXELS", "truncated"));
    await assert.rejects(decode(Buffer.concat([webp, Buffer.from("XX")])), refusal("FORMAT_UNSUPPORTED", "trailing_bytes"));
    assert.equal((await sharp(animatedWebp, { pages: 1 }).metadata()).pages, 3, "precondition: pages:1 alone would silently take frame one");
    await assert.rejects(decode(animatedWebp), refusal("FORMAT_UNSUPPORTED", "animated"));
  });

  await t.test("animated PNG (acTL) is refused", async () => {
    const actl = Buffer.alloc(8); actl.writeUInt32BE(2, 0);
    const apng = rawPng(16, 16, Buffer.alloc(16 * (16 * 3 + 1), 9), [pngChunk("acTL", actl)]);
    await assert.rejects(decode(apng), refusal("FORMAT_UNSUPPORTED", "animated"));
  });

  await t.test("SVG (also with a file: reference), GIF and random bytes are refused; the SVG and GIF loaders are blocked outright", async () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="10" height="10"><image xlink:href="file:///etc/hostname" width="10" height="10"/></svg>');
    for (const bytes of [svg, gif, Buffer.from(Array.from({ length: 2048 }, (_, i) => (i * 131 + 7) & 255))]) await assert.rejects(decode(bytes), refusal("FORMAT_UNSUPPORTED", "container"));
    // Even if the pre-check were bypassed, the allow-list stops the loaders before any parsing or reference is followed.
    await assert.rejects(sharp(svg).raw().toBuffer());
    await assert.rejects(sharp(gif).raw().toBuffer());
    assert.ok(await sharp(good).metadata(), "the PNG buffer loader stays allowed");
  });

  await t.test("real alpha versus a baked checkerboard illusion", async () => {
    assert.equal((await decode(good)).facts.alpha, "present", "transparent border is real alpha");
    const fake = await decode(checker);
    assert.equal(fake.facts.alpha, "checkerboard_baked");
    const opaque = await decode(jpeg);
    assert.equal(opaque.facts.alpha, "none");
    // Stripes are not a checkerboard.
    const stripes = Buffer.alloc(32 * 32 * 4, 255);
    for (let y = 0; y < 32; y += 1) for (let x = 0; x < 32; x += 1) if (Math.floor(x / 4) % 2) stripes.fill(204, (y * 32 + x) * 4, (y * 32 + x) * 4 + 3);
    assert.equal(detectCheckerboard(stripes, 32, 32), false);
  });
});
