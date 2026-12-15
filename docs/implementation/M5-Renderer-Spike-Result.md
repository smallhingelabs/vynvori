# M5 renderer determinism spike: result

**Status:** spike only. This branch (`claude/m5-renderer-spike`) is never merged. The only file meant to be kept is this one; the founder or Root may copy it to `main` as a docs-only change. The `services/image-processing/package.json` and `package-lock.json` edits on this branch exist only to run check 5 and must not be merged.

**Decision under test:** sharp is the provisional renderer (founder, 2026-12-15, "going with your recommendations"). Fallback is `@napi-rs/canvas`. Spec: section 7 of `M5-Renderer-Options-Paper.md`. Everything below uses synthetic art, one test font (DejaVu Sans, copied from the host) and spike-only constants; none of them are production values.

**Environment:** Node 22.23.5, sharp 0.35.6 (libvips 8.18.8, pango 1.58.2, fontconfig 2.18.4 inside the sharp binary), one Intel Xeon @ 2.10 GHz, 4 cores, Linux. One CPU family, no Docker daemon.

## Verdict

| # | Check | Result |
|---|---|---|
| 1 | Same scene, same SHA-256, repeated | **PASS** across fresh processes on one host. Repeat inside one process and in a built container image: **NOT_RUN**. |
| 2 | Identical across two CPU families | **NOT_RUN** (one CPU family). Proxy run: SIMD off, concurrency 1 and 4 all identical. |
| 3 | Text uses only the bundled font, not host state | **PASS with one finding**: the output depends on the fontconfig render properties, so the service must pin its own fontconfig file. |
| 4 | Hostile input rejected by caps and loader allow-list | **PASS only with our own policy**; sharp defaults accept several of them. |
| 5 | `npm audit --omit=dev` clean and `npm run security:audit` passes | **PASS** (spike branch, exit 0, findings 0). One licence question stays open. |
| 6 | Time, memory, cold start recorded | **Recorded**, host-specific, informational only. |

No check that could run on this host failed, so the recommendation is to keep sharp and move to the dependency PR once the NOT_RUN items are covered by CI (see "What CI must prove").

## 1. Repeatability

Scene: a 300x200 RGBA raster from a seeded LCG, rotated 17 degrees, resized with lanczos3, plus text, composited on a transparent 600x800 canvas, encoded as PNG (level 6). Eleven fresh child processes, each reporting four hashes: encoded PNG, decoded raw pixels, raw pixels taken before PNG encoding, and the text layer alone.

* Repeated runs of the same environment gave identical hashes (host fonts, runs 1 and 2; and every variant of the pinned configuration below).
* The raw-pixel hash taken before encoding equals the raw hash decoded from the encoded PNG in every run, so the PNG encoder is lossless and deterministic.
* Repeat inside one process and the built-image run were not done: **NOT_RUN**.

## 2. CPU variation

Proxy only, not a substitute for a second CPU family: `sharp.simd(false)` versus on, and `sharp.concurrency` 0, 1 and 4. All combinations returned the same PNG, raw and text hashes under the pinned configuration. A real second family (for example arm64 against x86-64) is **NOT_RUN** and is the main reason for CI item 2 below.

## 3. Text and fonts

The text layer is rendered by pango and fontconfig inside the sharp binary, from a `fontfile` we supply.

* With the font supplied by path and a fontconfig file that lists only a directory containing that one font, the output was identical for `LANG` unset, `C`, `de_DE.UTF-8` and `tr_TR.UTF-8`, with SIMD on or off, with concurrency 0, 1 and 4, and with different fontconfig cache directories.
* **Finding.** The same font file produced different bytes (text PNG hash prefix `ba3f...` versus `f28c...`) depending on which fontconfig configuration was active. The cause is the rendering properties, not the font choice. A minimal config with no render properties matched a config that sets `hinting=true, hintstyle=hintfull`; the host's default configuration matched a config that sets `hinting=false, hintstyle=hintnone, autohint=false, antialias=true, rgba=none, lcdfilter=lcdnone`. Hash comparison therefore only means something under a configuration we pin.
* **Requirement for S4.** The service sets `FONTCONFIG_FILE` itself to a repository-pinned file that lists only the bundled font directory and sets those render properties explicitly, and the golden fixture hashes are computed under that file. The font file's SHA-256 is checked before use (already in the M5 plan). Never rely on the host or container default fontconfig.

## 4. Hostile input

Thirteen generated inputs, run under three policies: sharp defaults; "capped" (`limitInputPixels` 25,000,000 as a spike constant, `failOn: "error"`, `pages: 1`); and "allow-list" (capped plus `sharp.block` on every `VipsForeignLoad*` operation, then `unblock` of the PNG, JPEG and WebP buffer loaders only).

| Input | Defaults | Capped | Allow-list |
|---|---|---|---|
| Valid PNG | accepted | accepted | accepted |
| PNG declaring 60000x60000, tiny data | rejected (pixel limit) | rejected | rejected |
| PNG decompression bomb, 20000x20000 zeros (about 400 KB deflated) | rejected | rejected | rejected |
| PNG exactly at the cap (5000x5000) | accepted | accepted | accepted |
| PNG one pixel over the cap (5001x5001) | not run | rejected | rejected |
| Truncated PNG | **accepted** | rejected | rejected |
| PNG with a corrupt CRC | **accepted** | rejected | rejected |
| JPEG followed by 1,200 trailing bytes | **accepted** | **accepted** | **accepted** |
| Truncated JPEG | rejected | rejected | rejected |
| Animated WebP (3 frames) | **accepted, pages 3** | accepted, first frame only | accepted, first frame only |
| GIF | **accepted** | accepted | rejected |
| SVG, including one that references `file:///etc/hostname` | **accepted** | accepted | rejected (loader blocked) |
| Random bytes | rejected | rejected | rejected |

What this means for S3 and S4:

* The decode path must set `limitInputPixels`, `failOn: "error"` and the loader allow-list from typed config. Defaults are not safe: they accept truncated and CRC-broken PNG, SVG, GIF and animated input.
* Two things sharp does not reject even then, so our own pre-check (extending the header parsing in `image-inspect.ts`) must: **JPEG trailing bytes after the last EOI marker**, and **animated input** (read `metadata().pages`, reject above 1, because `pages: 1` silently takes the first frame).
* The allow-list rejected SVG before any rendering, so no `file:` reference was ever opened. Keep the allow-list as the primary control and the magic-byte check as the second.
* A cap-sized image (25 MP) read fully into 100,000,000 RGBA bytes peaked at 161 MiB RSS; resized down on load it peaked at 85 MiB. The real cap is a typed config value that stays unset until the founder sets it (the plan forbids inventing it).

## 5. Dependency and audit

Declared `sharp@0.35.6` in `services/image-processing/package.json` on this branch and ran `npm install` for that workspace.

* `npm audit --omit=dev`: found 0 vulnerabilities.
* `npm run security:audit`: exit 0, findings 0, `ACCEPTED_WITH_DATED_WAIVER` (only the existing esbuild waiver).
* `node scripts/security-smoke.mjs`: PASS, 312 files.
* `security-policy.test.mjs` is NOT_RUN locally (known shallow-clone failure); CI decides it.

Things the dependency PR must handle:

* **Lockfile churn.** The install also re-hoisted `semver` (two nested copies removed) and added a nested sharp 0.35.6 beside the existing hoisted sharp 0.35.5, which another workspace already pulls in. The dependency PR should declare the version that dedupes with the hoisted one (0.35.5) or accept two copies on purpose, and check that the lockfile diff holds no unrelated moves.
* **Dockerfile.** The image copies only `package.json` and `src`, and says no npm or package-manager dependencies enter the worker runtime. Sharp needs its native packages in the image, so the Dockerfile and that claim change in the same PR. Whether sharp runs on the distroless `cc-debian13` base is **NOT_RUN** (no Docker here).
* **Licence.** The bundled libvips packages (`@img/sharp-libvips-*`) are **LGPL-3.0-or-later**; sharp itself is Apache-2.0. This is the P1-Q3 question to the founder and is still unanswered. It needs a decision before the dependency PR merges; it is a legal call, not an engineering one.

## 6. Measurements (informational)

One scene on this host: wall time of a fresh `node` process about 110 to 145 ms including startup, render about 56 to 81 ms, peak RSS 73 to 80 MiB. The cap-sized figures are in section 4. These say nothing about Cloud Run and set no budget.

## What CI must prove before S4 relies on this

1. **Container:** the same scene hash inside the built image (the `container` job), on the distroless base, plus a repeat inside one process.
2. **Second CPU family:** run the scene on arm64 or a different x86 microarchitecture and compare hashes. If it differs, characterise it before choosing between per-platform goldens and the fallback renderer.
3. **Pinned fontconfig:** a test that renders the text layer under the pinned config and under a deliberately different host config, and asserts the service ignores the host.
4. The hostile-input table above as fixtures with `SYNTHETIC_*` constants.

## Recommendation

Keep sharp as the renderer. Do not open the dependency PR until the founder answers P1-Q3 (LGPL) and the Dockerfile change is designed. If the second-CPU-family run differs, spike the fallback `@napi-rs/canvas` the same way before S4 starts.
