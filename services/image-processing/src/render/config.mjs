// M5 S4 (ADR-0031 D6): the renderer's typed operational caps. Every value is a founder decision (ADR-0031 "values not supplied"), so
// this file contains NONE: each cap is read from the environment, and if any is unset or malformed the renderer is CLOSED and
// POST /v1/render/print answers 503 RENDERER_CLOSED. There is no default and no fallback. The key names are listed (commented, no
// values) in the root .env.example.
export const RENDER_CAP_KEYS = Object.freeze({
  maxInputBytes: "M5_RENDER_MAX_INPUT_BYTES", // largest source file accepted, in bytes
  maxInputPixels: "M5_RENDER_MAX_INPUT_PIXELS", // sharp limitInputPixels and our own header pre-check (width x height)
  maxInputDimensionPx: "M5_RENDER_MAX_INPUT_DIMENSION_PX", // largest width or height of a source, checked from the header before decode
  maxOutputPixels: "M5_RENDER_MAX_OUTPUT_PIXELS", // largest artifact (width x height) the renderer will allocate
  outputPpi: "M5_RENDER_OUTPUT_PPI", // artifact resolution: pixels per inch of the physical print area
  timeoutMs: "M5_RENDER_TIMEOUT_MS", // wall-clock limit of one isolated render process; on expiry the process is killed
  childHeapMb: "M5_RENDER_CHILD_HEAP_MB", // --max-old-space-size of the isolated render process
});

/**
 * @returns {{ state: "open", caps: Record<keyof typeof RENDER_CAP_KEYS, number> } | { state: "closed", missing: string[], invalid: string[] }}
 * Caps are positive safe integers written in plain decimal digits. Anything else closes the renderer; nothing is guessed.
 */
export function renderConfig(env) {
  const caps = {}, missing = [], invalid = [];
  for (const [field, key] of Object.entries(RENDER_CAP_KEYS)) {
    const raw = env[key];
    if (raw === undefined || raw === "") { missing.push(key); continue; }
    const value = /^[1-9][0-9]{0,15}$/.test(raw) ? Number(raw) : Number.NaN;
    if (!Number.isSafeInteger(value)) { invalid.push(key); continue; }
    caps[field] = value;
  }
  if (missing.length || invalid.length) return Object.freeze({ state: "closed", missing, invalid });
  return Object.freeze({ state: "open", caps: Object.freeze(caps) });
}
