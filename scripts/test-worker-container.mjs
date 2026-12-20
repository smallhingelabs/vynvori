import assert from "node:assert/strict";
const origin = "http://127.0.0.1:18080";
for (let attempt = 0; attempt < 20; attempt++) {
  try { if ((await fetch(`${origin}/health`)).status === 200) break; } catch {}
  await new Promise(resolve => setTimeout(resolve, 500));
}
assert.equal((await fetch(`${origin}/ready`)).status, 401);
const response = await fetch(`${origin}/v1/dry-run`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer synthetic-ci-worker-token-000000000000" }, body: JSON.stringify({ version: 1, fixture: "m2-synthetic-v1", requestId: "12345678-1234-4123-8123-123456789abc" }) });
assert.equal(response.status, 200);
assert.equal((await response.json()).printed, false);
console.log("PASS actual container HTTP dry-run; unauthenticated access rejected");
// M5 S4 (ADR-0031 D6; Root grant 2026-12-20, append-only): the renderer self-test inside the BUILT image, twice, compared with the
// in-process golden. This is the plan's "byte-identical output in the container" proof. The self-test serves nothing and uses only
// synthetic constants; the render route itself stays closed in the image (caps unset, no ports).
const { execFileSync } = await import("node:child_process");
const { SYNTHETIC_SELFTEST_SHA256 } = await import("../services/image-processing/tests/render-golden.mjs");
const selftestRuns = [0, 1].map(() => JSON.parse(execFileSync("docker", ["exec", "vynvori-worker", "/usr/local/bin/node", "src/render/selftest.mjs"], { encoding: "utf8" }).trim()));
for (const run of selftestRuns) {
  assert.equal(run.repeatIdentical, true, "repeat inside one process in the image");
  assert.equal(run.sha256, SYNTHETIC_SELFTEST_SHA256, `in-image render differs from the in-process golden (sharp ${run.sharp}, vips ${run.vips})`);
}
console.log(`PASS renderer self-test in the image: ${selftestRuns[0].sha256} twice, equal to the in-process golden`);
