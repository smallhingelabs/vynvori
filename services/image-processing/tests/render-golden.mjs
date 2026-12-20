// Golden artifact hashes of the SYNTHETIC renderer scenes (sharp 0.35.5, libvips 8.18.7, pinned fontconfig). Shared by the in-process tests
// and scripts/test-worker-container.mjs (container CI job), so in-process and in-image output are compared against one value. A change
// means the renderer is not deterministic across hosts, or the engine changed and RENDERER_REVISION in src/render/service.mjs must move.
export const SYNTHETIC_SELFTEST_SHA256 = "e302181a20d616973e969daa74f4553d8c655002f50b4df4b50800aa29315440";
export const GOLDEN_TEXT_SCENE_SHA256 = "21f857f2c06539faddb51f3eddc93b9904b05da72a8a120e1a314915d9925d2f";
