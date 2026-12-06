import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

// M6a SM8 (coordinator ruling C, 2026-12-06): the mock Studio is served over TLS in the browser jobs because WebKit does not store Secure `__Host-` cookies
// over http://localhost. These checks read the two harness scripts as text: the certificate is a throwaway made at run time outside the checkout, never a
// file in the repository, trust is scoped to the harness, and the mock switch is set on the spawned process only. Nothing here starts a server or a browser.
const root = resolve(import.meta.dirname, "../../..");
const server = readFileSync(resolve(root, "scripts/browser-studio-https-server.mjs"), "utf8");
const scenarios = readFileSync(resolve(root, "scripts/browser-studio-scenarios.mjs"), "utf8");
const stripComments = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "").split("\n").filter(line => !line.trim().startsWith("//")).join("\n");

test("no private key or certificate is committed anywhere in the repository", () => {
  const tracked = execFileSync("git", ["ls-files"], { cwd: root, encoding: "utf8" }).split("\n").filter(Boolean);
  assert.deepEqual(tracked.filter(file => /\.(pem|key|crt|cer|p12|pfx)$/i.test(file)), []);
  for (const file of ["scripts/browser-studio-https-server.mjs", "scripts/browser-studio-scenarios.mjs"]) {
    assert.ok(!/-----BEGIN [A-Z ]*(PRIVATE KEY|CERTIFICATE)-----/.test(readFileSync(resolve(root, file), "utf8")), file);
  }
  assert.ok(existsSync(resolve(root, "scripts/browser-studio-https-server.mjs")));
});

test("the https server refuses to run without the mock switch, a port and a throwaway certificate outside the checkout, and listens on loopback only", () => {
  const code = stripComments(server);
  assert.match(code, /M6A_STUDIO_MOCK !== "true"/);
  assert.match(code, /startsWith\(root \+ path\.sep\)/, "a certificate inside the checkout is refused");
  assert.match(code, /listen\(port, "127\.0\.0\.1"/);
  assert.ok(!/0\.0\.0\.0|rejectUnauthorized\s*:\s*false|NODE_TLS_REJECT_UNAUTHORIZED/.test(code), "no wildcard bind and no global TLS verification switch-off");
  assert.ok(!/M6A_STUDIO_MOCK\s*=\s*["']true["']/.test(code), "it never sets the mock switch itself");
});

test("the scenarios make the certificate at run time, remove it, trust it only for this harness, and set the mock switch on the spawned process only", () => {
  const code = stripComments(scenarios);
  assert.match(code, /mkdtempSync\(path\.join\(os\.tmpdir\(\)/);
  assert.match(code, /fs\.rmSync\(directory/);
  assert.match(code, /ignoreHTTPSErrors: true/, "only the contexts of the mock scenarios");
  assert.equal([...code.matchAll(/M6A_STUDIO_MOCK: "true"/g)].length, 1, "the mock switch is set once, in the spawned server's environment");
  assert.ok(!/NODE_TLS_REJECT_UNAUTHORIZED|rejectUnauthorized\s*:\s*false/.test(code), "Node's own requests verify against this run's certificate");
  assert.match(code, /https\.get\(url, \{ ca \}/);
});
