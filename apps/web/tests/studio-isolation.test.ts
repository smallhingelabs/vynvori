import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";

// M6a SM0, constraint 3 of M6a-Plan (the M7 D13 static-test pattern). The mock Studio imports no database, commerce, identity, Medusa, provider,
// storage or network code, directly or through any chain of re-exports, and makes no network call except its own same-origin /api/v1/studio/*
// requests (scripts/security-smoke.mjs already bans unsafe HTML injection and dynamic code in every source file, mock files included). It also keeps engine and fixture code deterministic, and keeps the synthetic amounts inside the fixtures folder. These are
// source-level checks: they run in the unit job with no browser, no database and no cloud.
const SRC = resolve(import.meta.dirname, "../src");

/** The mock's own code, relative to src. The server and API roots match by prefix so SM3a and SM3b files are covered the day they land. */
const MOCK_ROOTS = ["studio", "app/api/v1/studio", "app/studio/fixtures", "app/studio/projects", "app/studio/guide", "app/studio/free", "app/studio/brief"] as const;
const MOCK_FILE_PREFIXES = ["server/studio-mock-"] as const;

const BANNED_PACKAGES = ["@vynvori/db", "@vynvori/commerce", "@vynvori/shared/server", "@medusajs/", "@neondatabase/", "drizzle-orm", "pg", "postgres", "openai", "@anthropic-ai/", "@fal-ai/",
  "replicate", "@google/", "@google-cloud/", "@aws-sdk/", "@vercel/blob", "@vercel/kv", "@upstash/", "undici", "node-fetch", "axios", "ws", "got"] as const;
const BANNED_NODE = ["http", "https", "http2", "net", "tls", "dns", "dgram", "child_process", "worker_threads", "cluster", "fs", "fs/promises", "inspector"] as const;
/** Local modules the mock must never reach: the identity runtime, the Medusa settings, the composition runtime (which pulls db and commerce) and the auth UI. */
const BANNED_LOCAL = [/^server\/(auth-runtime|identity-settings|medusa-|composition-runtime)/, /^components\/auth-panel/, /^components\/account-/] as const;
/** Mock code that must be deterministic: no clock, no randomness, no timers. studio/server (SM3a) may mint a random session id and is the only exception. */
const DETERMINISTIC = [/^studio\/(scope|settings|types|frame)\./, /^studio\/fixtures\//, /^studio\/engine\//, /^studio\/screens\//];
const NONDETERMINISM = /\bMath\.random\b|\bDate\.now\b|\bnew Date\s*\(|\bperformance\.now\b|\bsetTimeout\b|\bsetInterval\b|\bsetImmediate\b|\brequestAnimationFrame\b|\brandomUUID\b|\brandomBytes\b|\bgetRandomValues\b|\bcrypto\.random/;

const stripComments = (source: string) => source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
const isSource = (name: string) => /\.(ts|tsx)$/.test(name) && !name.endsWith(".d.ts");
function walk(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out); else if (isSource(name)) out.push(full);
  }
  return out;
}

/** Every module specifier a source file loads: static, re-export, side-effect, dynamic import and require. Comments are ignored. */
export function specifiersOf(source: string): string[] {
  const code = stripComments(source), found = new Set<string>();
  for (const pattern of [/\b(?:import|export)\s+(?:type\s+)?(?:[^'"();]*?\s+from\s+)?["']([^"']+)["']/g, /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g, /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g]) {
    for (const match of code.matchAll(pattern)) found.add(match[1]!);
  }
  return [...found];
}

function resolveLocal(from: string, specifier: string, root: string): string | null {
  const base = specifier.startsWith("@/") ? join(root, specifier.slice(2)) : specifier.startsWith(".") ? resolve(dirname(from), specifier) : null;
  if (!base) return null;
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, join(base, "index.ts"), join(base, "index.tsx")]) {
    if (existsSync(candidate) && statSync(candidate).isFile() && isSource(candidate)) return candidate;
  }
  return null;
}

const bannedPackage = (specifier: string) => BANNED_PACKAGES.some(name => specifier === name || specifier.startsWith(name.endsWith("/") ? name : `${name}/`));
const bannedNode = (specifier: string) => { const bare = specifier.startsWith("node:") ? specifier.slice(5) : specifier; return BANNED_NODE.some(name => bare === name); };

/** The files the mock owns under `root`. */
export function mockFiles(root: string): string[] {
  const owned = MOCK_ROOTS.flatMap(entry => walk(join(root, entry)));
  const serverDir = join(root, "server"), prefixed = existsSync(serverDir) ? walk(serverDir).filter(file => MOCK_FILE_PREFIXES.some(prefix => relative(root, file).split(sep).join("/").startsWith(prefix))) : [];
  return [...owned, ...prefixed];
}

/** Walk the import closure of the mock's own files and report every banned module reached, with the chain that reached it. */
export function violations(root: string): string[] {
  const problems: string[] = [], seen = new Map<string, string>(), queue = mockFiles(root).map(file => ({ file, via: relative(root, file).split(sep).join("/") }));
  while (queue.length) {
    const { file, via } = queue.shift()!;
    if (seen.has(file)) continue;
    seen.set(file, via);
    const rel = relative(root, file).split(sep).join("/");
    if (BANNED_LOCAL.some(pattern => pattern.test(rel))) problems.push(`${via}: reaches banned local module ${rel}`);
    for (const specifier of specifiersOf(readFileSync(file, "utf8"))) {
      if (bannedPackage(specifier)) problems.push(`${via}: imports ${specifier}`);
      else if (bannedNode(specifier)) problems.push(`${via}: imports node:${specifier.replace(/^node:/, "")}`);
      const next = resolveLocal(file, specifier, root);
      if (next && !seen.has(next)) queue.push({ file: next, via: `${via} -> ${relative(root, next).split(sep).join("/")}` });
    }
  }
  return problems;
}

/** Network and dynamic-code use inside the mock's own files. A fetch is allowed only to a literal same-origin /api/v1/studio/ path. */
export function networkUse(root: string): string[] {
  const problems: string[] = [];
  for (const file of mockFiles(root)) {
    const code = stripComments(readFileSync(file, "utf8")), rel = relative(root, file).split(sep).join("/");
    for (const match of code.matchAll(/\bfetch\s*\(\s*([`"'])([^`"']*)/g)) if (!match[2]!.startsWith("/api/v1/studio/")) problems.push(`${rel}: fetch to ${match[2]}`);
    for (const match of code.matchAll(/\bfetch\s*\(\s*(?![`"'])/g)) problems.push(`${rel}: fetch with a non-literal target at ${match.index}`);
    for (const token of ["XMLHttpRequest", "WebSocket", "EventSource", "sendBeacon", "innerHTML"]) if (code.includes(token)) problems.push(`${rel}: ${token}`);
  }
  return problems;
}

export function nondeterminism(root: string): string[] {
  return mockFiles(root).filter(file => DETERMINISTIC.some(pattern => pattern.test(relative(root, file).split(sep).join("/"))))
    .filter(file => NONDETERMINISM.test(stripComments(readFileSync(file, "utf8")))).map(file => relative(root, file).split(sep).join("/"));
}

// ---------- the real tree ----------

test("isolation: the mock Studio files exist and the scan covers them", () => {
  const files = mockFiles(SRC).map(file => relative(SRC, file).split(sep).join("/"));
  for (const expected of ["studio/settings.ts", "studio/scope.ts", "studio/types.ts", "studio/frame.tsx", "studio/fixtures/screens.ts", "studio/fixtures/scenarios.ts", "studio/fixtures/amounts.ts",
    "studio/screens/registry.ts", "app/studio/fixtures/[screenId]/page.tsx"]) assert.ok(files.includes(expected), `${expected} is scanned`);
});

test("isolation: no mock file reaches the database, commerce, identity, Medusa, a provider, storage or the network, directly or through a re-export", () => {
  assert.deepEqual(violations(SRC), []);
  assert.deepEqual(networkUse(SRC), []);
});

test("isolation: engine, fixture, scope, settings and screen code is deterministic (no clock, randomness or timers)", () => {
  assert.deepEqual(nondeterminism(SRC), []);
});

test("isolation: the synthetic amounts are read only by files inside studio/fixtures and are not re-exported", () => {
  const exported = [...readFileSync(join(SRC, "studio/fixtures/amounts.ts"), "utf8").matchAll(/export const (SYNTHETIC_\w+)/g)].map(match => match[1]!);
  assert.ok(exported.length >= 7, "the amounts module exports its constants");
  const fixturesDir = join(SRC, "studio/fixtures") + sep;
  for (const file of walk(SRC)) {
    const inFixtures = file.startsWith(fixturesDir), code = stripComments(readFileSync(file, "utf8"));
    if (inFixtures && file.endsWith(`${sep}amounts.ts`)) continue;
    if (inFixtures && file.endsWith(`${sep}index.ts`)) { assert.ok(!/amounts/.test(code), "the fixture barrel does not re-export the amounts"); continue; }
    if (inFixtures) continue;
    assert.ok(!specifiersOf(code).some(specifier => /studio\/fixtures\/amounts|\/amounts$/.test(specifier) && resolveLocal(file, specifier, SRC)?.endsWith(`${sep}fixtures${sep}amounts.ts`)), `${relative(SRC, file)} does not import the amounts`);
    for (const name of exported) assert.ok(!new RegExp(`\\b${name}\\b`).test(code), `${relative(SRC, file)} does not use ${name}`);
  }
});

test("isolation: no mock page or route is reachable from a non-mock file except the pages that gate on the switch", () => {
  // The only non-mock importers of the mock are the app pages and, later, the route handlers, and each must test the closure switch first.
  const allowed = /^app\/(studio\/(fixtures|projects|guide|free|brief)|api\/v1\/studio)\//;
  for (const file of walk(SRC)) {
    const rel = relative(SRC, file).split(sep).join("/");
    if (rel.startsWith("studio/") || allowed.test(rel) || rel.startsWith("server/studio-mock-")) continue;
    for (const specifier of specifiersOf(readFileSync(file, "utf8"))) {
      const target = resolveLocal(file, specifier, SRC);
      if (!target) continue;
      const targetRel = relative(SRC, target).split(sep).join("/");
      // /studio itself (app/studio/page.tsx) may import the mock entry in SM4; it is a mock-importing page and must gate on the switch (checked in SM4's test).
      if (targetRel.startsWith("studio/") && rel !== "app/studio/page.tsx") assert.fail(`${rel} imports mock code ${targetRel}`);
    }
  }
});

test("isolation: every mock page gates on the closure switch before reading params or rendering", () => {
  for (const file of mockFiles(SRC).filter(item => /\/page\.tsx$/.test(item))) {
    const source = readFileSync(file, "utf8"), rel = relative(SRC, file);
    assert.match(source, /studioMockSettings\(process\.env, activeBrand\(\)\)\.open/, `${rel} reads the switch`);
    assert.ok(source.indexOf("studioMockSettings") < source.indexOf("await params"), `${rel} checks the switch before params`);
    assert.match(source, /notFound\(\)/, `${rel} answers the uniform 404 when closed`);
    assert.match(source, /export const dynamic = "force-dynamic"/, `${rel} reads the switch per request`);
    assert.match(source, /privatePageMetadata\(/, `${rel} is noindex`);
  }
});

// ---------- the scanner itself (so a bypass cannot slip past unnoticed) ----------

function fixtureTree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "studio-isolation-"));
  for (const [name, body] of Object.entries(files)) { const path = join(root, name); mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, body); }
  return root;
}

test("scanner: it finds static, re-exported, side-effect, dynamic, require and multi-line specifiers and ignores comments", () => {
  const source = `// import x from "@vynvori/db";\n/* import y from "@vynvori/commerce" */\nimport a from "./a";\nimport type { T } from "./t";\nimport "./side";\nexport * from "./re";\nexport { b } from "./b";\n` +
    `import {\n  c,\n  d,\n} from "@vynvori/db";\nconst e = await import("@vynvori/commerce");\nconst f = require("node:fs");\nexport const notAnImport = "fs";\n`;
  assert.deepEqual(specifiersOf(source).sort(), ["./a", "./b", "./re", "./side", "./t", "@vynvori/commerce", "@vynvori/db", "node:fs"]);
});

test("scanner: it catches a banned package reached through a chain of re-exports and local aliases", () => {
  const root = fixtureTree({
    "studio/ok.ts": `export const ok = 1;\n`,
    "studio/leaky.ts": `export * from "@/lib/innocent";\n`,
    "lib/innocent.ts": `export { thing } from "./deeper";\n`,
    "lib/deeper.ts": `import { sql } from "@vynvori/db/composition";\nexport const thing = sql;\n`,
  });
  assert.deepEqual(violations(root), ["studio/leaky.ts -> lib/innocent.ts -> lib/deeper.ts: imports @vynvori/db/composition"]);
});

test("scanner: it catches the identity runtime, a node network module and a provider SDK, and passes allowed imports", () => {
  const root = fixtureTree({
    "studio/a.ts": `import { getIdentityRuntime } from "../server/auth-runtime";\nexport const a = getIdentityRuntime;\n`,
    "server/auth-runtime.ts": `import net from "node:net";\nexport const getIdentityRuntime = net;\n`,
    "studio/b.ts": `import OpenAI from "openai";\nexport const b = OpenAI;\n`,
    "studio/c.ts": `import { z } from "zod";\nimport { StudioScreenV1Schema } from "@vynvori/contracts";\nimport { createHash } from "node:crypto";\nexport const c = [z, StudioScreenV1Schema, createHash];\n`,
  });
  const found = violations(root);
  assert.ok(found.some(item => item.includes("reaches banned local module server/auth-runtime.ts")), found.join("\n"));
  assert.ok(found.some(item => item.includes("imports node:net")) && found.some(item => item.endsWith("imports openai")), found.join("\n"));
  assert.ok(!found.some(item => item.includes("studio/c.ts")), "zod, contracts and node:crypto are allowed");
});

test("scanner: a fetch is allowed only to a literal same-origin studio path, and other network or dynamic-code use is flagged", () => {
  const root = fixtureTree({
    "studio/server/net.ts": [`fetch("/api/v1/studio/projects");`, "fetch(`/api/v1/studio/projects/${id}/status`);", `fetch("https://example.com/x");`, `fetch(url);`, `new WebSocket("wss://x");`, `el.innerHTML = x;`].join("\n"),
  });
  const found = networkUse(root).map(item => item.replace(/ at \d+$/, "")).sort();
  assert.deepEqual(found, ["studio/server/net.ts: WebSocket", "studio/server/net.ts: fetch to https://example.com/x", "studio/server/net.ts: fetch with a non-literal target", "studio/server/net.ts: innerHTML"].sort());
});

test("scanner: it flags a clock, randomness or a timer in deterministic code and leaves the session server code alone", () => {
  const root = fixtureTree({
    "studio/engine/clock.ts": `export const t = Date.now();\n`,
    "studio/fixtures/rand.ts": `export const r = Math.random();\n`,
    "studio/screens/timer.ts": `setTimeout(() => {}, 1);\n`,
    "studio/server/session.ts": `import { randomBytes } from "node:crypto";\nexport const id = randomBytes(16);\n`,
    "studio/scope.ts": `// uses Date.now() only in a comment\nexport const s = 1;\n`,
  });
  assert.deepEqual(nondeterminism(root).sort(), ["studio/engine/clock.ts", "studio/fixtures/rand.ts", "studio/screens/timer.ts"]);
});
