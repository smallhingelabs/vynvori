import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { buildEffectiveSnapshot } from "../src/flags/evaluate";
import { FLAG_KEYS } from "../src/flags/registry";
import { DEPLOYMENT_CLASSES, STOREFRONT_IDS } from "../src/flags/types";

const FILE = new URL("../src/flags/effective.snapshot.json", import.meta.url);
const render = () => `${JSON.stringify(buildEffectiveSnapshot(), null, 2)}\n`;

// Regenerate with: UPDATE_FLAGS_SNAPSHOT=1 npm run test:m0   (ignored when CI=true, so CI can only compare)
if (process.env.UPDATE_FLAGS_SNAPSHOT === "1" && process.env.CI !== "true") writeFileSync(FILE, render());

test("the committed effective-state snapshot matches a fresh generation", () => {
  assert.equal(readFileSync(FILE, "utf8"), render(), "effective.snapshot.json is stale: a flag, scope, activation or expiry changed. Regenerate it and review the diff.");
});

test("the snapshot covers every brand x deployment x flag and no flag is open", () => {
  const snapshot = JSON.parse(readFileSync(FILE, "utf8"));
  assert.equal(snapshot.schema, 1);
  assert.deepEqual(Object.keys(snapshot.brands), [...STOREFRONT_IDS]);
  for (const brand of STOREFRONT_IDS) {
    assert.deepEqual(Object.keys(snapshot.brands[brand]), [...DEPLOYMENT_CLASSES]);
    for (const deployment of DEPLOYMENT_CLASSES) {
      assert.deepEqual(Object.keys(snapshot.brands[brand][deployment]), [...FLAG_KEYS]);
      for (const [flag, state] of Object.entries(snapshot.brands[brand][deployment])) assert.notEqual(state, "open", `${flag} ${brand} ${deployment}`);
    }
  }
  assert.equal(snapshot.brands.vynvori.preview["identity.central_sso"], "not_activated");
  assert.equal(snapshot.brands.vynvori.production["identity.central_sso"], "out_of_scope");
  assert.equal(snapshot.brands.memeskins.preview["identity.central_sso"], "out_of_scope");
  assert.equal(snapshot.brands.vynvori.preview["payments.live"], "out_of_scope");
});

test("the snapshot holds no environment value, date or secret", () => {
  const text = readFileSync(FILE, "utf8");
  assert.doesNotMatch(text, /https?:|prj_|@|\d{4}-\d{2}-\d{2}/);
});
