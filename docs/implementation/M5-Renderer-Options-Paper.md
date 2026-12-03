# M5 renderer options paper (P1)

Status: **INPUT FOR A FOUNDER DECISION. This paper decides nothing.** It does not choose a library, adds no dependency, edits no `package.json`, lockfile, workflow, `.env.example`, contract or registry row, and supplies no print dimension, PPI floor, size cap or other supplier or operational value. Every number below is either a sourced fact about a library or my own arithmetic (marked *(arithmetic)*); none is a proposed limit.
Plan reference: `M5-Plan.md` (PR #83, proposed, not merged) step P1 and decision D6 / question Q4. Base: `main` @ `b3239f8`. Written 2026-12-03. Web sources were read on 2026-12-03. "Not found" or **unknown** means I looked and could not establish it; nothing is taken from memory.

**Evidence rules used.** Every external fact carries a source in section 10. Package versions, licences, sizes and install scripts come from the npm registry (section 10.1). Advisory facts come from advisory pages that were read by a summarising fetch tool, so they are marked *(summarised read, verify)* where the exact wording matters. Snyk's pages lag the registry (its `@napi-rs/canvas` page showed 1.0.8 when the registry shows 1.2.1), so "Snyk lists nothing" means only that Snyk lists nothing, not that the library is clean. Nothing here was run: this sandbox has no Docker, and I installed no candidate, so **no determinism, speed, memory or image-quality claim in this paper is measured**. Where a candidate's own documentation makes such a claim, I say so and mark it as the vendor's claim.

## 1. The decision and what depends on it

| Decision owed | Gates |
|---|---|
| (1) Which library composes and rasterises the print master and proof in `services/image-processing` (M5 plan D6, Q4) | M5 step S4; root dependency PR "D1" |
| (2) Whether the founder wants a short, throwaway determinism spike before the dependency PR (section 7) | D1 |

Nothing in M5 can start before the W2 gates in `M5-Plan.md` section 0 (M1b PASSED, M3 PASSED, M4 merged, an explicit founder go). This paper is docs-only and can be read any time. The renderer stays a synthetic stub until then, with no image library.

## 2. Summary for the founder

| | A. `sharp` (libvips, native) | B. `@resvg/resvg-js` (Rust, SVG-based) | C. `@napi-rs/canvas` (Skia, native) | D. `wasm-vips` (libvips in WebAssembly) | E. Pure JavaScript compositor + WASM codecs |
|---|---|---|---|---|---|
| Latest version (registry) | 0.35.6, 2026-11-28 | 2.6.2, **2024-03-26** | 1.2.1, 2026-11-25 | 0.0.20, 2026-12-03 | n/a (several packages) |
| Memory-safe decoding | No (C codecs) | Yes (Rust), but the bundled Rust is old | No (C++ codecs inside Skia) | Contained: codec bugs stay inside WASM memory (my reasoning, not a sourced claim) | Yes (JS) plus WASM codecs |
| Documented determinism claim | none found | **upstream resvg claims identical pixels across platforms**; applies to resvg, not proven for the 2024 fork | text identical across OSes under five conditions; x64 vs arm64 can differ by 1 colour level on edge pixels | none found | by construction if all maths is ours |
| Exact bundled fonts, no system fonts | via Pango and `fontfile`; needs a controlled fontconfig; **unverified** | yes (`fontFiles`, `loadSystemFonts: false`) | yes (`GlobalFonts.registerFromPath`, `DISABLE_SYSTEM_FONTS_LOAD=1`) | not established | glyph outlines from a font parser, **own rasteriser** |
| ICC and EXIF-orientation handling | libvips/sharp API; recent bug fixed in 0.35.6 | **resvg lists `color-profile` as unsupported** | none documented | libvips (not tested) | would be our code |
| Advisory history | many, well disclosed on the npm package, so `npm audit` sees them (section 4.A) | none listed; but the engine is many minor versions behind upstream | none listed at Snyk | none listed at Snyk | `jpeg-js` DoS in 2020 |
| Already in our lockfile | **yes, 0.35.5, as Next.js's optional dependency** | no | no | no | `pngjs` 5.0.0 yes |
| Install scripts | none (removed in 0.35.0) | none | none | none | none |
| Licence | Apache-2.0 plus **LGPL-3.0-or-later** for bundled libvips | **MPL-2.0** wrapper (resvg itself Apache-2.0 or MIT) | MIT | MIT (libvips inside is LGPL upstream; the package metadata says MIT) | MIT, BSD-3, Apache-2.0 |
| Native bytes (linux x64 glibc, unpacked) | about 19.3 MB *(arithmetic: 0.43 + 18.9)* | about 4.4 MB | about 35.9 MB | about 12.1 MB | small |
| Biggest risk | several critical or high libvips-family advisories in 2026; text path unproven | stale fork; no ICC; SVG assembly of large inputs | young 1.x line, monthly behaviour changes; CPU-architecture sensitivity | pre-1.0, one maintainer, text support unknown | writing a rasteriser |

**Recommendation (a recommendation only; the founder decides).**
1. **Primary: A, `sharp`**, behind a short determinism spike (section 7) that must pass before the dependency PR. Reasons: it is the only candidate whose maintainers publish advisories against the npm package itself, so our `security:audit` gate would actually see a libvips flaw; it is already in the lockfile at 0.35.5 through Next.js, so the dependency PR is a version bump plus a workspace declaration, not a new supply-chain actor; it has the only documented, built-in input caps (`limitInputPixels`, `limitInputChannels`, `failOn`, `sharp.block`) that map directly onto D6's decode caps; and it is the only candidate with a maintained colour-profile and orientation story. Its weak point is **text**, which goes through Pango and fontconfig and is not proven deterministic here.
2. **Fallback: C, `@napi-rs/canvas`**, if the spike shows that `sharp` cannot render the bundled fonts byte-identically. It has the strongest documented text determinism of the five, and its 2D-canvas model maps closely onto the editor's layer semantics.
3. **Do not choose B** while its stable release bundles resvg 0.34.0 through a git fork (upstream resvg is at 0.50.0), and **do not choose E** unless every native option fails the spike. **Keep D on a watch list**: it is the only option with real containment of codec bugs, but it is pre-1.0 with one maintainer.
4. **Whatever is chosen, do not rely on the library for isolation.** Decode and compose in a child process that holds no service token and no network, behind the existing header checks (section 5.3). Native codecs have had memory-corruption advisories in every candidate family that was researched.

## 3. What any option must do

Taken from `docs/technical/08` (Production rendering), `M5-Plan.md` D6 and S4, and the repository as it is on `main`.

| # | Requirement | Source |
|---|---|---|
| R1 | Same request, same engine version gives the same output SHA-256, checked twice in-process and inside the built container. Output must not depend on system fonts, locale, time or thread count. | plan D6, S4; doc 08 "Operational behavior" |
| R2 | Inputs are PNG, JPEG and WebP only; SVG, animated and anything else are rejected before or at decode. The renderer never fetches a URL and resolves assets by id and expected hash through a trusted port. | doc 08; plan D6; `image-inspect.ts`; F8 |
| R3 | Decode under typed caps (bytes, pixels, side) that fail closed when unset. | plan D6 |
| R4 | Layers are exactly what the editor contract allows today: **image** layers and **text** layers, each with `xMm`, `yMm`, `widthMm`, `heightMm`, `rotationDeg`, `zIndex`, `visible`; text carries `fontFileSha256`, `fontSizePt`, `color`. No blend modes, crops, masks or opacity exist in `EditorLayerV1`. | `packages/contracts/src/editor.ts` |
| R5 | Physical-mm to pixel transform, rotation, z-order, deterministic clipping and alpha, transparent print artifact plus a **separate** proof overlay. | doc 08 |
| R6 | Fonts: only bundled, licensed font files, hash-checked, no system fonts, controlled text layout. | docs 07, 08; plan D6 |
| R7 | Normalise orientation and colour profile; record ICC information, effective PPI per raster layer, alpha and edge checks, coverage, engine version, output SHA-256. What profile is accepted is a supplier value and is **unset**. | doc 08; plan D5, D6 |
| R8 | Output format PNG in v1; any other format is a typed error until an approved profile lists it. | plan D6 |
| R9 | No new advisory may fail `npm run security:audit` (ADR-0020 and its successors). The waiver policy is dated and fixed, so a new advisory on a new dependency cannot be waived without a founder decision. | ADR-0020; plan F3 |
| R10 | No install-time download or compile step; `npm ci` must be enough. | `AGENTS.md`; CVE-2022-29256 class (section 4.A) |
| R11 | Runs in the existing runtime image: Node 22.23.3 on `gcr.io/distroless/cc-debian13:nonroot`, no shell, no npm, `ingress: internal`, service-to-service bearer. | `services/image-processing/Dockerfile`, `cloud-run.yaml` |
| R12 | Licence must be acceptable to the founder; copyleft terms need an explicit yes. | this paper |

Two facts about the current repository shape the options:
- The current `Dockerfile` copies only `package.json` and `src`. **Any** library with dependencies means the S4 Dockerfile must also carry a production `node_modules`, which is a change to a reviewed, minimal image (section 5.4).
- `cloud-run.yaml` is a template with placeholders (`memory: 256Mi`, `cpu: '1'`, `timeoutSeconds: 15`, `containerConcurrency: 4`) and says "replace all REQUIRED values after scope/cost approval". Those are not decisions about the renderer. Decoded RGBA costs 4 bytes per pixel *(arithmetic)*, so 10 megapixels is 40 MB for one layer before output, which is a reason the caps and the Cloud Run size are founder-owned values (plan section 5.1) rather than something this paper fixes.

## 4. Options

### A. `sharp` (libvips)

*What it is.* Node binding to libvips with prebuilt platform packages: `@img/sharp-linux-x64` (Apache-2.0, 0.43 MB) plus `@img/sharp-libvips-linux-x64` (**LGPL-3.0-or-later**, 18.9 MB). Version 0.35.6, released 2026-11-28; 196 versions; no `install` script (removed in 0.35.0, 2026-06-10); Node >= 20.9.0. Linux x64 prebuilt needs glibc >= 2.28 and a CPU with SSE4.2. Debian 13 (the runtime image's base) is newer, but I did not check its glibc version; the `container` job must prove it.

*Fit to the workload.*
- Decode caps are built in: `limitInputPixels` (default 268,402,689), `limitInputChannels` (default 5 since 0.35.0), `failOn` (default `warning`), `unlimited: false`. `sharp.block({ operation: [...] })` disables named loaders at runtime; the sharp advisory itself recommends it as a workaround. This lets us allow PNG, JPEG and WebP and block every other loader, which matters because most of the libvips CVEs below are in loaders we do not need.
- Resize, rotate, composite with `blend` and `premultiplied`, and PNG output are documented. Overlays are placed by `top`/`left`. Rotation and scaling of an image layer is a separate step from placement, so one image layer is two or three pipeline stages and, done naively, two resampling steps. The spike must show quality and speed are acceptable. I did not test this.
- Colour: sharp exposes ICC and colour-space handling. Changelog 0.35.6 contains "Prevent possible corruption when retaining ICC profile", so this area has had a recent bug. What target profile to convert to is a supplier value and is unset.
- **Text is the weak point.** `text` input renders through Pango with `font`, `fontfile` (absolute path), `dpi`, `width`, `align`, `spacing`, and **accepts Pango markup**, so any customer string must be escaped. Pango and fontconfig behaviour (hinting, fallback, locale) is controlled by environment and a fontconfig file; sharp's install page tells serverless users to set `FONTCONFIG_PATH`. A physical size can be reached by choosing a dpi, so `fontSizePt` maps to pixels only through `dpi`, and rotation is then a raster rotate. Whether this gives byte-identical glyphs from only the bundled font in our distroless image **is unproven**. The `@img/sharp-wasm32` fallback does not support native text rendering (install page).
- **Determinism.** I found no upstream guarantee of bit-identical output across CPUs, platforms or versions. The two libvips threads I was pointed at (discussion 3982, issue 571) say nothing about it. A prebuilt binary is fixed, so repeated runs on one machine class should repeat, but whether libvips selects different SIMD code paths on different x64 CPUs, and whether those paths give identical bytes, is **unknown** and is exactly what the spike must test on at least two CPU families. Thread count can also differ on glibc without jemalloc (sharp limits concurrency itself; install page).

*Security and advisory history (for `security:audit`).*
- sharp is the one candidate where libvips flaws are published as GitHub advisories **on the npm package**, so `npm audit` reports them and our gate would fail until a fixed version is installed. Read: GHSA-f88m-g3jw-g9cj, "Vulnerabilities in libvips", High, CVSS v4 8.4, published 2026-07-17, affects sharp < 0.35.0, patched in 0.35.0 (libvips 8.18.3), which was released 2026-06-10, before the advisory. GHSA-wq5f-xc86-pv6w, "Vulnerability in librsvg dependency", rated Critical 9.3 in GitLab's listing, possible RCE on glibc Linux under certain runtime conditions. GHSA-rgj7-g3m4-5g8c, libheif flaws, Critical 9.3 in the same listing. GHSA-54xq-cgqr-rpm3, libwebp CVE-2023-4863, High 7.8, fixed in 0.32.6. CVE-2022-29256, an install-time risk, fixed in 0.30.5. *(summarised reads, verify)*
- librsvg and libheif are in the bundle whether or not we use them. That is a point against sharp (attack surface we never exercise) and a point for `sharp.block`.
- libvips itself (aggregator listing, 12 CVEs: 9 in 2026, 2 in 2025, 1 in 2023): most 2026 entries are loaders or savers for formats we will not accept (TIFF tile decode, GIF, PPM, Radiance, CSV, EXIF decode). One, CVE-2026-69242, is rated 8.4 High, an integer overflow to heap overflow with an attacker-controlled mmap write, and I could not read which loader it is in. Debian's tracker lists CVE-2026-2913, -3283 and -3281 in core I/O or conversion code (my inference from file paths) and CVE-2026-3147 in the CSV loader, all fixed in Debian 13 package updates. The libvips project's own policy says upstream supports only the latest stable series and that loaders tagged `untrusted` are out of scope for reports. *(aggregator and tracker pages; verify against upstream advisories before the dependency PR)*
- Snyk shows 10 total vulnerabilities across sharp's history and none on 0.35.6; its version table shows High counts on 0.35.3, 0.35.4 and 0.35.5-rc releases that I could not map to an advisory ID, and shows 0 for 0.35.5. The root dependency PR must run `npm audit --omit=dev` itself rather than rely on this.
- Maintenance: Snyk shows one maintainer, 82/100 health, last release one day before reading. Release cadence is high (0.35.4 on 2026-08-26, 0.35.5 on 2026-09-27, 0.35.6 on 2026-11-28), so expect a bump PR about monthly.
- **Already in the tree.** `package-lock.json` has `node_modules/sharp` 0.35.5 and the whole `@img/*` family as optional production nodes, required by `node_modules/next` (`optionalDependencies: sharp ^0.35.5`). Declaring `sharp` in `services/image-processing` adds no new package name, but it **does** make the renderer's exposure a first-class, tested dependency rather than an optional one.

*Licence.* sharp is Apache-2.0. The libvips bundle is LGPL-3.0-or-later. It ships as a separate shared-library package, which is the usual way LGPL is satisfied, but obligations on distributing the container image (notice, ability to replace the library) are **a legal question I have not answered**. The lockfile already contains these packages, so the licence is already in the tree, but the image-processing service would be the first thing we distribute with it as a runtime dependency.

*Size and speed.* About 19.3 MB unpacked native code on linux x64 *(arithmetic)*. Cold start and per-render time are **not measured**. sharp's docs say libvips uses a thread pool; I have no number for this workload.

### B. `@resvg/resvg-js` (resvg, Rust)

*What it is.* Rust binding (napi-rs) to resvg: an SVG renderer with its own text shaping, rendering by tiny-skia, no system libraries. The renderer would build an SVG document from the scene (images as data URIs, text with a bundled font file, `transform="rotate(...)"`) and render it.

*Findings.*
- **The stable release is old.** `@resvg/resvg-js` 2.6.2 was published 2024-03-26 and is the `latest` tag. Its `Cargo.toml` pins **resvg 0.34.0**, patched to a **git fork** (`zimond/resvg`, a fixed revision), plus a git fork of `woff2`. Upstream resvg is at **0.50.0 (2026-11-11)**. The upstream changelog since 0.34 records many fixed panics and hangs, including recursion and `xlink:href` loop detection in the 0.50 line. A `2.7.0-alpha.2` pre-release exists (2026-01-28) and `main`'s `Cargo.toml` still showed 0.34.0 when read, so I cannot say what any newer build bundles. The wrapper's repository page shows 53 open issues and an empty releases list.
- **Determinism is claimed upstream.** resvg's README says it relies on no system libraries and so renders identical pixels on every supported platform, "each pixel would have the same value" (vendor claim about upstream resvg, not demonstrated for the 0.34 fork).
- **Fonts and text.** `fontFiles` or `fontBuffers` with `loadSystemFonts: false` removes system-font dependence. This is the cleanest answer to R6. Upstream lists "no native text rendering" as a stated limit.
- **Colour.** resvg lists `color-profile` (element and attribute) and `color-rendering` as unsupported SVG 1.1 features. I found no statement that embedded ICC profiles or EXIF orientation in PNG and JPEG inputs are applied, so R7 would need our own pre-processing.
- **Safety.** Pure Rust except dependencies; the README says there is almost no `unsafe` and that there are checks against endless loops and recursion. The wrapper builds with `panic = "unwind"` and converts panics into errors. Snyk lists no vulnerabilities for any version. The blind spot: Rust crate advisories (RustSec) are not part of `npm audit`. A stale fork can hold known crate flaws that our gate never sees. RustSec lists `ttf-parser` as unmaintained (RUSTSEC-2026-0192, 2026-06-28; informational); I did not verify whether resvg 0.34 depends on it, and the 0.50 changelog says text moved to `harfrust` and `skrifa`.
- **Layering model.** SVG assembly would hold a base64 copy of every image in memory, about 1.33x the file size *(arithmetic: 4 output bytes per 3 input bytes)*, and resvg decodes raster images itself, so the caps (R3) would have to be enforced by our own header parse before building the SVG. The resampling quality of tiny-skia for strong downscales was not researched.
- Licence: wrapper MPL-2.0 (file-level copyleft; unmodified use is simple), resvg Apache-2.0 or MIT. Size 4.4 MB for linux x64 glibc. `@resvg/resvg-wasm` 2.6.2 is the same engine as WebAssembly (2.5 MB).

*Verdict.* The best determinism story on paper and a good memory-safety story, but the stable release is almost three years behind upstream resvg on a forked engine and cannot do R7. It would only be reconsidered if a maintained release on a current resvg appears, or if the founder accepts maintaining a build from upstream (section 4.F).

### C. `@napi-rs/canvas` (Skia)

*What it is.* Skia (Chrome m158 per the README badge) as a Node-API addon with a Canvas 2D API, "0 System dependencies", MIT. Version 1.2.1 (2026-11-25); 128 versions, five releases in the last five weeks (1.0.13 on 2026-10-21, 1.1.0, 1.1.1, 1.2.0, 1.2.1). `@napi-rs/canvas-linux-x64-gnu` is 35.9 MB unpacked, no install script, glibc >= 2.18 per the README.

*Findings.*
- **Text determinism is documented in detail.** "By default text is drawn the same way on every OS": FreeType, Skia's default gamma, no LCD text, one font table. The README lists five conditions for identical pixels and `measureText` results: only registered fonts, registered fonts cover every glyph drawn, `ctx.lang` set explicitly, the default `portable` renderer, and no `FREETYPE_PROPERTIES`. It also states that **x64 and arm64 builds can differ by one colour level on some edge pixels**, and that missing glyphs are taken from installed fonts (our distroless image has none, and `DISABLE_SYSTEM_FONTS_LOAD=1` exists). That is the most concrete determinism statement of the five.
- **Behaviour changes between versions.** The README carries several "Behavior change" notes (text pixels differ from 1.0.12/1.0.13 after #1402; `lang` default; SVG text fallback; font family matching). So goldens must be re-baselined on every bump. The plan already expects this: engine version is in the idempotency key and manifest (D6), so a bump gives new hashes by design and existing approvals are untouched. It still means every dependency bump is a visual review.
- **Fit.** The editor is a canvas-style layer editor; `drawImage` with rotate/scale and `fillText` map directly. The doc 08 test "print artifact differs from UI screenshot" still applies and is unaffected.
- **Decoders.** Skia's PNG, JPEG and WebP codecs are C/C++ inside the addon, so the memory-safety exposure is of the same class as A. Skia's own CVE history was **not researched**. Snyk lists no vulnerabilities for `@napi-rs/canvas`, but its page lags (it showed 1.0.8), and a wrapper project that does not publish GHSAs for Skia codec flaws would also show nothing, so absence of advisories is weaker evidence here than for sharp.
- **Colour and EXIF.** The README documents no ICC, colour-space or orientation handling that I could find. R7 would need our own pre-processing or a second library, which defeats the single-library goal.
- **Image resampling quality.** Not researched.
- Licence MIT, no LGPL. Largest native payload (35.9 MB).

### D. `wasm-vips` (libvips compiled to WebAssembly)

*What it is.* libvips via Emscripten; npm package `wasm-vips` 0.0.20 (published 2026-12-03, the day of this paper), MIT, 12.1 MB, Node >= 17 (needs WebAssembly SIMD and exception handling), pre-1.0 and described by its README as "still under early development". Snyk: no vulnerabilities, health 69/100, one maintainer, 70.0k weekly downloads, 875 stars, "community: limited".

*Why it is interesting.* Decoders run inside the WebAssembly linear memory, so a codec memory-corruption bug cannot directly reach host memory or make syscalls. That is **my reasoning about how WebAssembly works, not a sourced statement**, and it only holds if the host exposes nothing sensitive to the module. WebAssembly also has no runtime CPU-feature dispatch of the kind native SIMD libraries use, which would remove one of the two unknowns of A and C. That, too, is my reasoning.

*Why it is not the primary.* Pre-1.0 API and one maintainer; I could not establish whether the build includes Pango text rendering or how to load a custom font (sharp's own wasm32 build does not support native text rendering, install page); performance and peak memory are unmeasured; threads require `SharedArrayBuffer`. The same engine inside Node therefore inherits A's text uncertainty with less documentation.

### E. Pure JavaScript compositor with WebAssembly codecs

*What it is.* Decoders: `pngjs` (MIT, 650 KB, no dependencies; 5.0.0 is already in the lockfile as a production node), `jpeg-js` (BSD-3-Clause, 0.4.4, 76 KB), and a WebAssembly WebP decoder such as `@jsquash/webp` (Apache-2.0, 1.5.0). Text: a font parser (`fontkit` 3.0.0, `opentype.js` 2.0.0) for outlines and shaping. Compositor, resampler, rotation, anti-aliased glyph and path rasteriser, alpha blending and PNG encoder: **our own code**.

*Findings.*
- Determinism is the best of all options because every operation is ours and uses JavaScript arithmetic, so there is no CPU dispatch and no vendor behaviour change.
- Safety: memory-safe by construction for our code and the pure-JS decoders. `jpeg-js` had CVE-2020-8175 (denial of service by memory exhaustion in versions before 0.4.0; I could only read the advisory title, not its body), which is the type of flaw the caps in R3 are meant to contain. The WASM WebP decoder is contained by WebAssembly.
- Cost: writing and maintaining a rasteriser with correct anti-aliasing, kerning, rotation and resampling is real engineering with its own golden suite, and speed on large pixel counts in JavaScript is unmeasured. `jimp` (2.2.2, MIT, Node >= 22) exists as a pure-JS library with resize, rotate and print plugins; I did not verify whether its text support accepts vector TrueType fonts, so I do not score it.
- This option is the fallback if both native options fail the spike on determinism.

### F. Considered and not scored

| Approach | Why not scored |
|---|---|
| `canvas` (node-canvas) 3.2.3, MIT | Its `install` script is `prebuild-install -r napi \|\| node-gyp rebuild`, which breaks R10 (install-time download or compile). Snyk shows 1 historic vulnerability, none on the latest. |
| `@imagemagick/magick-wasm` 0.0.46, Apache-2.0, 32.5 MB | Large; ImageMagick's coder breadth is the opposite of "only PNG, JPEG, WebP". Not researched further. |
| `skia-canvas` 4.0.2, MIT | Its dependencies (`detect-libc`, `follow-redirects`, `https-proxy-agent`) suggest a download at install or run time; not read. |
| A separate Rust program on current upstream resvg, tiny-skia and image crates | Memory-safe and current, but adds a second language and toolchain to the monorepo, and `npm run security:audit` would not cover it, so a new audit policy would be needed (security lane). Worth raising only if B's maintenance does not improve. |
| ImageMagick or `vips` as a subprocess | Needs a shell-less sandbox design and a binary in a distroless image; no advantage over A. |

## 5. Cross-cutting findings

### 5.1 What `security:audit` will do

- `npm run security:audit` runs `npm audit --omit=dev --json` through `scripts/security/run-audit.mjs` and fails on any advisory that is not on the dated waiver list (ADR-0020, refreshed by ADR-0023 and ADR-0024). A new advisory against a renderer dependency therefore blocks every PR until the dependency is bumped. That is a feature for A, whose maintainers file advisories against `sharp`, and a blind spot for B and C, whose upstream Rust and C++ flaws would reach `npm audit` only if the wrapper maintainer files an advisory on the npm package.
- `npm audit` does not read the C libraries inside a prebuilt binary. Reading the libvips changelog, the GHSA list and an aggregator for CVEs in any decoder we ship is a **manual review item** for the dependency PR.
- No candidate has an install script on the platform package. Optional platform packages are all recorded in `package-lock.json`, so the lockfile grows by every platform variant, as it already does for sharp.

### 5.2 Determinism is a CI and container property

The plan requires identical SHA-256 twice, in-process and inside the built container (`container` job). What this paper adds:
- Determinism is only meaningful **per engine version, per architecture, per CPU feature class.** The candidates' own notes support that: Skia says x64 and arm64 can differ; libvips and Skia both ship SIMD code. The Dockerfile pins the image digest, so pinning one architecture for production and CI is necessary. A developer on an Apple-silicon laptop will not reproduce production bytes and must not be expected to.
- The two checks in the plan do not detect CPU-dependent output (CI runners and Cloud Run may differ). The spike in section 7 asks for a run on two CPU families. **That cannot be done in the cloud sandbox** that threads use (no Docker, no second CPU class) and will need CI or the founder's machine.
- Hash the **raw RGBA pixels** as well as the encoded PNG in the manifest, if the chosen library allows reading them. A PNG-encoder or zlib change then shows as "same pixels, different file", which is much easier to diagnose than a changed hash.

### 5.3 Isolation design (suggestion for S4, independent of the choice)

The current worker holds `M2_PROCESSING_TOKEN` in its environment and would decode in the same process that serves HTTP. With a native decoder, a memory-corruption bug becomes code execution in that process. Suggested shape, for the S4 brief to confirm: the HTTP front process validates the request, resolves asset bytes through the trusted port, runs `inspectImage` and the caps, then passes bytes to a **child process** (`process.execPath` with a fixed script, empty environment, no network, tight time limit, one render per child) and receives only the result bytes and a manifest. Worker threads share memory and are not a substitute. This costs a process spawn per render and must be measured.

### 5.4 Container and Cloud Run changes any native option needs

- `services/image-processing/Dockerfile` must gain a production dependency layer built with `npm ci --omit=dev` for the workspace, copying only the matching platform package. Today's image deliberately contains no npm, shell or package-manager files. A multi-stage build keeps that true for the final stage.
- The final image stays on `distroless/cc-debian13`, which provides glibc and the C++ runtime that sharp and Skia need (the sharp prebuilt requires glibc >= 2.28; I did not verify the image's glibc version). The `container` job is where that is proved.
- `cloud-run.yaml` stays placeholders. Memory, CPU, timeout and concurrency need founder cost approval and depend on the pixel caps (unset).
- No deployment is part of any of this: the staging service is deleted and cloud work is the founder's.

### 5.5 Licence summary

| Candidate | Licences found | Note |
|---|---|---|
| A | sharp Apache-2.0; libvips bundle LGPL-3.0-or-later | LGPL conditions for image distribution need a founder or counsel yes. Already present in the lockfile. |
| B | wrapper MPL-2.0; resvg Apache-2.0 or MIT | MPL is file-level copyleft; fine unmodified. |
| C | MIT | No copyleft. Skia's third-party components were not enumerated. |
| D | package MIT; libvips inside is LGPL upstream | sharp's own wasm package lists "Apache-2.0 AND LGPL-3.0-or-later AND MIT". |
| E | MIT, BSD-3-Clause, Apache-2.0 | |

## 6. Scoring against the requirements

Y = documented or sourced yes; P = plausible but unverified here; N = documented no; ? = unknown.

| Requirement | A sharp | B resvg-js | C canvas | D wasm-vips | E pure JS |
|---|---|---|---|---|---|
| R1 byte-identical repeat | ? (spike) | P (upstream claim; stale fork) | P (documented for text; arm64 caveat) | P (reasoning) | Y by construction |
| R2 PNG/JPEG/WebP only, no URL | Y (`sharp.block`) | P (own pre-check) | P (own pre-check) | P | Y |
| R3 decode caps | Y (built in) | own code | own code | own code | own code |
| R4/R5 layers, mm, rotate, z-order | P (multi-step) | P (SVG transforms) | Y (canvas model) | P | own code |
| R6 bundled fonts only | ? (Pango, fontconfig) | Y | Y | ? | own code |
| R7 ICC and EXIF orientation | Y (API exists) | N (`color-profile` unsupported) | ? (none documented) | P | own code |
| R9 audit gate sees advisories | Y | weak | weak | weak | n/a |
| R10 no install scripts | Y | Y | Y | Y | Y |
| R11 runs in distroless/cc | P (prove in `container`) | P | P | P | Y |
| R12 licence | LGPL question | MPL (ok) | Y | LGPL question | Y |
| Maintained, current | Y | **N (2024 stable, forked engine)** | Y, fast-moving | P (pre-1.0) | Y (ours) |

## 7. Proposed next step: a bounded determinism spike (not started, needs a founder go)

I recommend the founder decide in two steps rather than one: choose a **provisional** library, then require a spike to confirm it before the root dependency PR. The spike would be its own step, on its own branch, **never merged** (it adds a dependency, which is a root-lane change), and its output would be a docs-only result file.

The spike must show, for A first and C only if A fails, with **synthetic art and synthetic fonts only** and no print dimensions (any number in a test is a `SYNTHETIC_*` constant):
1. The same synthetic scene renders to the same SHA-256 twice in-process and inside a built container image, and the raw-pixel hash matches the encoded-file result.
2. The same scene renders identically on two different CPU families (for example a CI runner and the founder's machine), or the difference is characterised.
3. Text from a bundled font only, with fontconfig pointing at a directory that contains nothing else, gives identical bytes with a system font installed on the host and with none (locale and `LANG` varied).
4. A decompression bomb, a truncated PNG, a JPEG with trailing bytes, an animated WebP, a huge declared size and an SVG are all rejected by the caps and loader allow-list, and a render of a cap-sized input stays within the memory the founder is willing to pay for.
5. `npm audit --omit=dev` is clean and `npm run security:audit` still passes with the dependency declared in `services/image-processing`.
6. Wall time per render, peak resident memory and cold start of the built image, recorded as measurements (not targets).

A pass lets the root dependency PR proceed with the library and its ADR. A fail on items 1 to 3 moves to the fallback. **Parts of items 1, 2 and 6 cannot run in a thread's cloud sandbox** (no Docker, no second CPU class) and would be reported `NOT_RUN` until CI or the founder runs them.

## 8. What would change the recommendation

| If | Then |
|---|---|
| The spike shows Pango text is not byte-stable with only the bundled font | Move to C (canvas) for text and layout; keep sharp out of the service, or keep it only for ICC/orientation pre-processing if the founder accepts two native libraries. |
| LGPL on the container image is not acceptable | Prefer C (MIT). |
| A maintained `@resvg/resvg-js` release on resvg 0.50 or later appears, with an ICC/orientation pre-step designed | B becomes a strong contender because of memory safety and its determinism claim. |
| Both native options fail determinism across CPU families | E (pure JS plus WASM codecs), accepting the cost of owning a rasteriser, or D if its text path is verified. |
| The founder wants decoder containment above all | D, accepting pre-1.0 status, or the separate-process design in 5.3 with any native option. |
| A new critical libvips advisory lands while the dependency PR is open | Do not merge until `sharp` ships the fixed libvips; the audit gate enforces this. |

## 9. Questions for the founder

| # | Question | Default taken here | Why |
|---|---|---|---|
| P1-Q1 | Choose A (`sharp`) as the provisional renderer library, subject to the spike? | **Yes** (recommended); C as fallback | Section 2 |
| P1-Q2 | Authorise the spike (section 7) as a separate, never-merged step when W2 opens? | Yes; it needs your explicit go and does not start otherwise | Determinism is the plan's hardest requirement |
| P1-Q3 | Is LGPL-3.0-or-later on the libvips bundle acceptable for a container image we distribute? | Unanswered; yours or counsel's | R12; the lockfile already contains the packages, the service would be the first to ship them |
| P1-Q4 | Decode and compose in a child process without the service token? | Yes, in the S4 brief | Section 5.3 |
| P1-Q5 | Pixel, byte, dimension and memory caps, Cloud Run memory and timeout | None proposed; they stay unset and the renderer stays closed | Plan section 5.1 (operational limits) |

None of these changes a flag, a lane or an acceptance row.

## 10. Sources

All read 2026-12-03 unless noted. "Summarised" means read through a summarising fetch tool.

**10.1 npm registry (version, date, licence, size, scripts, optional dependencies; read directly).**
`https://registry.npmjs.org/<package>/latest` and `https://registry.npmjs.org/<package>` (publish times) for `sharp`, `@img/sharp-linux-x64`, `@img/sharp-libvips-linux-x64`, `@img/sharp-wasm32`, `@resvg/resvg-js`, `@resvg/resvg-js-linux-x64-gnu`, `@resvg/resvg-wasm`, `@napi-rs/canvas`, `@napi-rs/canvas-linux-x64-gnu`, `wasm-vips`, `canvas`, `pngjs`, `jpeg-js`, `fast-png`, `@jsquash/webp`, `opentype.js`, `fontkit`, `@imagemagick/magick-wasm`, `jimp`, `skia-canvas`.

**10.2 Upstream documentation and source (raw files, read directly).**
- sharp 0.35.0 changelog: https://raw.githubusercontent.com/lovell/sharp/main/docs/src/content/docs/changelog/v0.35.0.md
- sharp constructor options: https://raw.githubusercontent.com/lovell/sharp/main/docs/src/content/docs/api-constructor.md
- sharp composite: https://raw.githubusercontent.com/lovell/sharp/main/docs/src/content/docs/api-composite.md
- sharp performance: https://raw.githubusercontent.com/lovell/sharp/main/docs/src/content/docs/performance.md
- libvips security policy: https://raw.githubusercontent.com/libvips/libvips/master/SECURITY.md
- resvg README: https://raw.githubusercontent.com/linebender/resvg/main/README.md
- resvg changelog: https://raw.githubusercontent.com/linebender/resvg/main/CHANGELOG.md
- resvg unsupported SVG 1.1 features: https://raw.githubusercontent.com/linebender/resvg/main/docs/unsupported.md
- resvg-js README: https://raw.githubusercontent.com/thx/resvg-js/main/README.md
- resvg-js Cargo manifests (`main` and tag `v2.6.2`): https://raw.githubusercontent.com/thx/resvg-js/main/Cargo.toml , https://raw.githubusercontent.com/thx/resvg-js/v2.6.2/Cargo.toml
- `@napi-rs/canvas` README: https://raw.githubusercontent.com/Brooooooklyn/canvas/main/README.md
- wasm-vips README: https://raw.githubusercontent.com/kleisauke/wasm-vips/master/README.md

**10.3 Advisory and install pages (summarised reads).**
- sharp advisories list: https://advisories.gitlab.com/pkg/npm/sharp
- https://github.com/lovell/sharp/security/advisories/GHSA-f88m-g3jw-g9cj
- https://github.com/lovell/sharp/security/advisories/GHSA-54xq-cgqr-rpm3
- sharp changelog 0.35.3 to 0.35.6: https://sharp.pixelplumbing.com/changelog
- sharp install page: https://sharp.pixelplumbing.com/install
- libvips CVE aggregator: https://cve.imfht.com/vendor/libvips?lang=en
- Debian tracker: https://security-tracker.debian.org/CVE-2026-3147 , https://security-tracker.debian.org/tracker/CVE-2026-2913 , https://security-tracker.debian.org/CVE-2026-3283 , https://security-tracker.debian.org/CVE-2026-3281
- Ubuntu: https://ubuntu.com/security/CVE-2025-29769
- Snyk package pages: https://security.snyk.io/package/npm/sharp , https://security.snyk.io/package/npm/%40napi-rs%2Fcanvas , https://security.snyk.io/package/npm/%40resvg%2Fresvg-js , https://security.snyk.io/package/npm/wasm-vips , https://security.snyk.io/package/npm/canvas
- RustSec/OSV: https://osv.dev/vulnerability/RUSTSEC-2026-0192
- resvg-js repository page: https://github.com/thx/resvg-js
- jpeg-js CVE-2020-8175: only the title was readable (https://snyk.io/vuln/SNYK-JS-JPEGJS-570039, from a search result; the GitLab page returned a stub).

**10.4 Repository files read.** `docs/technical/07`, `08`; `docs/implementation/M5-Plan.md` (PR #83 branch); `docs/implementation/ADR-0020-Dated-Dependency-Advisory-Waiver.md`; `services/image-processing/Dockerfile`, `cloud-run.yaml`, `package.json`, `src/server.mjs`; `packages/commerce/src/image-inspect.ts`; `packages/contracts/src/editor.ts`, `composition-scene.ts`; `package-lock.json`; `scripts/security/run-audit.mjs`.

## 11. What I could not establish

- Any measured determinism, speed, memory or quality result for any candidate (nothing was installed or run).
- Whether `sharp`'s Pango text path is byte-stable with only a bundled font on distroless; whether libvips output varies across x64 CPU families.
- Skia's own advisory history and the third-party components inside `@napi-rs/canvas`.
- Which libvips loader CVE-2026-69242 is in; the IDs behind Snyk's High counts for sharp 0.35.3 to 0.35.5-rc.
- What resvg version `@resvg/resvg-js` 2.7.0 alpha builds bundle; whether resvg 0.34 depends on `ttf-parser`.
- Whether `wasm-vips` supports Pango text and custom fonts.
- Glibc version of `gcr.io/distroless/cc-debian13`; LGPL obligations for the image.
- Anything about Cloud Run sandboxing, cost or cold start (no cloud access; founder-owned).
