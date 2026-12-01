import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
const require = createRequire(import.meta.url);

test("Rushstack consumes patched AJV and still validates its JSON schemas", () => {
  const consumer = createRequire(require.resolve("@rushstack/node-core-library"));
  assert.equal(consumer("ajv/package.json").version, "8.20.0");
  const { JsonSchema } = require("@rushstack/node-core-library");
  const schema = JsonSchema.fromLoadedObject({
    $schema: "http://json-schema.org/draft-07/schema#",
    type: "object", properties: { fixture: { const: "m2-synthetic-v1" } }, required: ["fixture"], additionalProperties: false,
  });
  assert.doesNotThrow(() => schema.validateObject({ fixture: "m2-synthetic-v1" }, "synthetic.json"));
  assert.throws(() => schema.validateObject({ fixture: "invalid" }, "synthetic.json"));
});

// ADR-0024: Medusa 2.23.1 moves to BullMQ 6, which dropped the uuid package and calls node:crypto randomUUID.
// The old keyed override (bullmq@5.13.0 > uuid 11.1.1, GHSA-w5hq-g745-h8pq) no longer matches anything and was
// removed. These checks keep the original guarantee: no uuid copy below 11.1.1 is reachable from BullMQ or anywhere.
test("BullMQ 6 needs no uuid package and its job-id API still yields v4 UUIDs", () => {
  const manifest = require("bullmq/package.json");
  assert.equal(manifest.version, "6.7.6");
  for (const kind of ["dependencies", "optionalDependencies", "peerDependencies"]) assert.equal(manifest[kind]?.uuid, undefined, kind);
  const dist = path.join(path.dirname(require.resolve("bullmq/package.json")), "dist");
  const sources = fs.readdirSync(dist, { recursive: true }).filter(file => /\.(?:c?js|mjs)$/.test(file));
  assert.ok(sources.length > 50);
  for (const file of sources) assert.doesNotMatch(fs.readFileSync(path.join(dist, file), "utf8"), /(?:require\(|from |import\()\s*["']uuid["']/, file);
  const { randomUUID } = require("bullmq/dist/cjs/utils");
  assert.equal(randomUUID, crypto.randomUUID);
  const id = randomUUID();
  assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

test("no installed uuid copy is below the patched 11.1.1", () => {
  const lock = JSON.parse(fs.readFileSync(new URL("../../package-lock.json", import.meta.url), "utf8"));
  for (const [location, entry] of Object.entries(lock.packages)) {
    if (!/(?:^|\/)node_modules\/uuid$/.test(location)) continue;
    const [major, minor, patch] = entry.version.split(".").map(Number);
    assert.ok(major > 11 || (major === 11 && (minor > 1 || (minor === 1 && patch >= 1))), `${location}@${entry.version}`);
  }
});

// GHSA-qxr8-q827-836c (glob >=13.0.5 <=14.0.5, moderate): `ignore` patterns skipped the braceExpandMax cap that
// `pattern` already had, so one ignore entry with many brace groups expands exponentially. Medusa 2.23.1 pins glob
// 14.0.2 exactly in @medusajs/cli, @medusajs/framework and @medusajs/admin-bundler, and no Medusa release moves it.
// The keyed root override `glob@14.0.2 -> 14.0.6` (first patched release, same major) replaces only that copy.
const globVulnerable = version => {
  const [major, minor, patch] = version.split(".").map(Number);
  const atLeast = (a, b, c) => major > a || (major === a && (minor > b || (minor === b && patch >= c)));
  return atLeast(13, 0, 5) && !atLeast(14, 0, 6);
};

test("no installed glob copy is in the GHSA-qxr8-q827-836c range", () => {
  const lock = JSON.parse(fs.readFileSync(new URL("../../package-lock.json", import.meta.url), "utf8"));
  let seen = 0;
  for (const [location, entry] of Object.entries(lock.packages)) {
    if (!/(?:^|\/)node_modules\/glob$/.test(location)) continue;
    seen += 1;
    assert.equal(globVulnerable(entry.version), false, `${location}@${entry.version}`);
  }
  assert.ok(seen > 0);
  for (const [version, vulnerable] of [["13.0.4", false], ["13.0.5", true], ["14.0.2", true], ["14.0.5", true], ["14.0.6", false], ["15.0.0", false]]) {
    assert.equal(globVulnerable(version), vulnerable, version);
  }
});

test("Medusa's glob consumers still pin 14.0.2 and resolve the overridden, patched 14.0.6", () => {
  // If Medusa moves its pin, the keyed override stops matching: re-check the advisory and drop the override.
  for (const consumer of ["@medusajs/cli", "@medusajs/framework", "@medusajs/admin-bundler"]) {
    const manifest = path.join(path.dirname(require.resolve("glob/package.json")), "..", ...consumer.split("/"), "package.json");
    assert.equal(JSON.parse(fs.readFileSync(manifest, "utf8")).dependencies.glob, "14.0.2", consumer);
    assert.equal(createRequire(manifest)("glob/package.json").version, "14.0.6", consumer);
  }
});

test("glob caps brace expansion in ignore patterns and Medusa's migration-file selection is unchanged", () => {
  const { Ignore, globSync } = require("glob");
  // 2^14 = 16384 expansions: above the 10,000 default cap that 14.0.6 now applies to ignore patterns too.
  const flood = new Ignore(["{a,b}".repeat(14)], {});
  assert.equal(flood.relative.length + flood.absolute.length, 10_000);
  const capped = new Ignore(["{a,b}".repeat(14)], { braceExpandMax: 8 });
  assert.equal(capped.relative.length + capped.absolute.length, 8);

  // The same call @medusajs/framework's Migrator.loadMigrationFiles makes (dist/migrations/migrator.js).
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "vynvori-glob-"));
  try {
    for (const file of ["Migration0002.ts", "Migration0001.js", "index.ts", "index.js", "types.d.ts", "notes.md"]) fs.writeFileSync(path.join(dir, file), "");
    const selected = globSync("*.{js,ts}", { cwd: dir, ignore: ["**/index.{js,ts}", "**/*.d.ts"] }).sort((a, b) => a.localeCompare(b));
    assert.deepEqual(selected, ["Migration0001.js", "Migration0002.ts"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
