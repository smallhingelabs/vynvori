import assert from "node:assert/strict";
import { test } from "node:test";
import { foldSheet, peelPath } from "../src/lib/peel-geometry";

test("peel: an untouched sheet keeps its full rectangle and lifts nothing", () => {
  const fold = foldSheet(200, 300, [200, 300]);
  assert.equal(fold.lifted, 0); assert.deepEqual(fold.flap, []); assert.equal(fold.keep.length, 4);
});

test("peel: the flap is the lifted part reflected across the fold, so its corner lands on the pulled point", () => {
  const q = [150, 240] as const, fold = foldSheet(200, 300, q);
  assert.equal(fold.cut.length, 2);
  assert(fold.flap.some(p => Math.abs(p[0] - q[0]) < 1e-9 && Math.abs(p[1] - q[1]) < 1e-9), "the corner C reflects onto Q");
  for (const p of fold.cut) assert(Math.abs((p[0] - fold.mid[0]) * fold.normal[0] + (p[1] - fold.mid[1]) * fold.normal[1]) < 1e-9, "cut points sit on the fold line");
  assert(fold.lifted > 0 && fold.lifted < 0.1);
});

test("peel: lifted share grows along the default path and the path ends clear of the sheet", () => {
  let last = -1;
  for (const t of [0, 0.1, 0.25, 0.4, 0.55]) { const { lifted } = foldSheet(320, 400, peelPath(t, 320, 400)); assert(lifted >= last, `monotonic at t=${t}`); last = lifted; }
  assert.equal(foldSheet(320, 400, peelPath(1, 320, 400)).keep.length, 0, "nothing is left on the sheet at t=1");
  assert.deepEqual(peelPath(-3, 320, 400), peelPath(0, 320, 400)); assert.deepEqual(peelPath(9, 320, 400), peelPath(1, 320, 400));
});
