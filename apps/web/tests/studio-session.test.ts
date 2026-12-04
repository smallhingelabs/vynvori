import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { BRANDS } from "../src/brands";
import { createStudioMockRuntime, STUDIO_MOCK_OPERATIONS, studioMockRuntime, type StudioMockRuntime } from "../src/server/studio-mock-runtime";
import { CAPABILITY_PATTERN, createMockSessionRegistry, newCapability, STUDIO_MOCK_COOKIES, STUDIO_MOCK_CSRF_HEADER } from "../src/studio/server/session";

// M6a SM3a: the mock session capability and the closure switch at the HTTP edge (ADR-0026 D0 and D2, constraint 8 of M6a-Plan).
const ORIGIN = "https://studio.mock.test";
const OPEN = Object.freeze({ M6A_STUDIO_MOCK: "true" });
const SRC = resolve(import.meta.dirname, "../src");
const REPO = resolve(import.meta.dirname, "../../..");

// biome-ignore lint/suspicious/noExplicitAny: reply bodies are read by path in assertions
type Reply = Readonly<{ status: number; text: string; json: Record<string, any>; setCookies: string[] }>;

async function call(runtime: StudioMockRuntime, operation: (typeof STUDIO_MOCK_OPERATIONS)[number], method: string, path: string,
  init: Readonly<{ cookie?: string; csrf?: string; body?: unknown; headers?: Record<string, string>; params?: Record<string, string> }> = {}): Promise<Reply> {
  const headers = new Headers({ origin: ORIGIN, "sec-fetch-site": "same-origin", ...(init.headers ?? {}) });
  if (init.cookie) headers.set("cookie", init.cookie);
  if (init.csrf) headers.set(STUDIO_MOCK_CSRF_HEADER, init.csrf);
  if (init.body !== undefined) headers.set("content-type", "application/json");
  if (method !== "GET") headers.set("idempotency-key", `session-test-${newCapability().slice(0, 12)}`);
  const response = await runtime.handle(operation, new Request(`${ORIGIN}${path}`, { method, headers, ...(method === "GET" ? {} : { body: JSON.stringify(init.body ?? {}) }) }), init.params ?? {});
  const text = await response.text();
  return { status: response.status, text, json: text ? JSON.parse(text) : {}, setCookies: response.headers.getSetCookie() };
}
const valueOf = (setCookies: readonly string[], name: string): string | null => {
  const line = setCookies.find(item => item.startsWith(`${name}=`));
  return line ? line.slice(name.length + 1, line.indexOf(";")) : null;
};
const requestWith = (cookie: string) => new Request(ORIGIN, { headers: { cookie } });

/** Config, then a session action. Returns the cookie header a browser would now send. */
async function sessionFor(runtime: StudioMockRuntime, action: Record<string, unknown> = { action: "sign_in" }) {
  const config = await call(runtime, "config", "GET", "/api/v1/studio/config");
  const csrf = valueOf(config.setCookies, STUDIO_MOCK_COOKIES.csrf)!;
  const started = await call(runtime, "session", "POST", "/api/v1/studio/config/session", { cookie: `${STUDIO_MOCK_COOKIES.csrf}=${csrf}`, csrf, body: action });
  assert.equal(started.status, 200, started.text);
  const capability = valueOf(started.setCookies, STUDIO_MOCK_COOKIES.session)!;
  return { csrf, capability, cookie: `${STUDIO_MOCK_COOKIES.csrf}=${csrf}; ${STUDIO_MOCK_COOKIES.session}=${capability}`, reply: started };
}

// ---------- closed by default ----------

test("session: a closed switch answers every operation with the same 404, sets no cookie and builds no engine", async () => {
  const launched = { ...BRANDS.vynvori!, seo: { ...BRANDS.vynvori!.seo, launchApproved: true } };
  const closedCases: [string, Record<string, string | undefined>, typeof launched][] = [
    ["unset", {}, BRANDS.vynvori!], ["TRUE", { M6A_STUDIO_MOCK: "TRUE" }, BRANDS.vynvori!], ["1", { M6A_STUDIO_MOCK: "1" }, BRANDS.vynvori!],
    ["production", { ...OPEN, VERCEL_ENV: "production" }, BRANDS.vynvori!], ["preview", { ...OPEN, VERCEL_ENV: "preview" }, BRANDS.vynvori!],
    ["launch-approved brand", OPEN, launched], ["invalid brand", OPEN, { ...BRANDS.vynvori!, id: "Not A Brand" }],
  ];
  let reference: string | null = null;
  for (const [name, env, brand] of closedCases) {
    const runtime = createStudioMockRuntime(env, brand);
    assert.equal(runtime.open, false, name);
    assert.throws(() => runtime.engineFor(null), /closed/, `${name}: no engine`);
    assert.equal(runtime.actorOf(requestWith(`${STUDIO_MOCK_COOKIES.session}=${newCapability()}`)), null, name);
    for (const operation of STUDIO_MOCK_OPERATIONS) {
      const method = ["config", "status", "offers"].includes(operation) ? "GET" : "POST";
      const reply = await call(runtime, operation, method, "/api/v1/studio/x", { cookie: `${STUDIO_MOCK_COOKIES.csrf}=${newCapability()}`, csrf: newCapability(), body: { action: "sign_in" }, params: { id: "mp-0" } });
      assert.equal(reply.status, 404, `${name} ${operation}`);
      assert.deepEqual(reply.setCookies, [], `${name} ${operation}: no cookie`);
      reference ??= reply.text;
      assert.equal(reply.text, reference, `${name} ${operation}: the uniform body`);
    }
  }
});

test("session: the process runtime is closed when the switch is not set", async () => {
  assert.notEqual(process.env.M6A_STUDIO_MOCK, "true", "the unit job runs with the switch unset");
  const runtime = studioMockRuntime();
  assert.equal(runtime.open, false);
  assert.equal((await call(runtime, "config", "GET", "/api/v1/studio/config")).status, 404);
});

// ---------- config and the CSRF token ----------

test("session: config returns the entry screen and a CSRF token in the mock's own cookie, re-uses a valid token and starts no session", async () => {
  const runtime = createStudioMockRuntime(OPEN, BRANDS.vynvori!);
  const first = await call(runtime, "config", "GET", "/api/v1/studio/config");
  assert.equal(first.status, 200);
  assert.equal(first.json.simulation, true);
  assert.equal(first.json.screen.screenId, "ST-00");
  assert.deepEqual(first.json.session, { present: false, signedIn: false, scenarioId: null });
  assert.match(first.json.csrfToken, CAPABILITY_PATTERN);
  assert.equal(first.setCookies.length, 1, "only the CSRF cookie");
  assert.equal(valueOf(first.setCookies, STUDIO_MOCK_COOKIES.csrf), first.json.csrfToken);
  const again = await call(runtime, "config", "GET", "/api/v1/studio/config", { cookie: `${STUDIO_MOCK_COOKIES.csrf}=${first.json.csrfToken}` });
  assert.equal(again.json.csrfToken, first.json.csrfToken, "a second tab keeps the same token");
  assert.deepEqual(again.setCookies, []);
  assert.equal((await call(runtime, "config", "GET", "/api/v1/studio/config", { headers: { "sec-fetch-site": "cross-site" } })).status, 403);
  assert.equal((await call(runtime, "config", "GET", "/api/v1/studio/config?debug=1")).status, 400);
});

test("session: cookies are host-only __Host- cookies: Path=/, HttpOnly, Secure, SameSite=Strict, no Domain and no invented lifetime", async () => {
  const runtime = createStudioMockRuntime(OPEN, BRANDS.vynvori!), { reply } = await sessionFor(runtime);
  const config = await call(runtime, "config", "GET", "/api/v1/studio/config");
  for (const line of [...reply.setCookies, ...config.setCookies]) {
    const [pair = "", ...attributes] = line.split(";").map(part => part.trim());
    assert.ok(pair.startsWith("__Host-vynvori_studio_mock"), line);
    assert.deepEqual(attributes, ["Path=/", "HttpOnly", "Secure", "SameSite=Strict"], line);
  }
});

// ---------- the session capability ----------

test("session: Sign in (simulation) keeps the owner and rotates the capability; the old value is dead", async () => {
  const runtime = createStudioMockRuntime(OPEN, BRANDS.vynvori!);
  const guest = await sessionFor(runtime, { action: "start", scenarioId: "promo-two-devices" });
  assert.deepEqual(guest.reply.json.session, { present: true, signedIn: false, scenarioId: "promo-two-devices" });
  const guestActor = runtime.actorOf(requestWith(guest.cookie));
  assert.ok(guestActor && !guestActor.signedIn);
  const signedIn = await call(runtime, "session", "POST", "/api/v1/studio/config/session", { cookie: guest.cookie, csrf: guest.csrf, body: { action: "sign_in" } });
  assert.equal(signedIn.status, 200);
  assert.deepEqual(signedIn.json.session, { present: true, signedIn: true, scenarioId: "promo-two-devices" }, "the scenario stays fixed");
  const rotated = valueOf(signedIn.setCookies, STUDIO_MOCK_COOKIES.session)!;
  assert.notEqual(rotated, guest.capability);
  const actor = runtime.actorOf(requestWith(`${STUDIO_MOCK_COOKIES.session}=${rotated}`));
  assert.ok(actor && actor.signedIn);
  assert.equal(actor.scope.ownerKey, guestActor.scope.ownerKey, "the same simulated owner");
  assert.equal(actor.scope.storefrontId, "vynvori");
  assert.equal(runtime.actorOf(requestWith(guest.cookie)), null, "the pre-sign-in capability no longer works");
  assert.ok(!actor.scope.ownerKey.includes(rotated) && !rotated.includes(actor.scope.ownerKey), "the owner key is not the capability");
});

test("session: start begins a new owner, rejects an unknown scenario, and sign_out ends the session", async () => {
  const runtime = createStudioMockRuntime(OPEN, BRANDS.vynvori!), first = await sessionFor(runtime);
  const owner = runtime.actorOf(requestWith(first.cookie))!.scope.ownerKey;
  const restarted = await call(runtime, "session", "POST", "/api/v1/studio/config/session", { cookie: first.cookie, csrf: first.csrf, body: { action: "start", scenarioId: null } });
  assert.equal(restarted.status, 200);
  const fresh = valueOf(restarted.setCookies, STUDIO_MOCK_COOKIES.session)!;
  assert.notEqual(runtime.actorOf(requestWith(`${STUDIO_MOCK_COOKIES.session}=${fresh}`))!.scope.ownerKey, owner, "a new owner");
  assert.equal(runtime.actorOf(requestWith(first.cookie)), null, "the previous session is revoked");
  for (const body of [{ action: "start", scenarioId: "no-such-scenario" }, { action: "start" }, { action: "sign_in", scenarioId: null }, { action: "sign_in", ownerKey: "owner-bbbbbbbb" }, { action: "become_staff" }]) {
    const reply = await call(runtime, "session", "POST", "/api/v1/studio/config/session", { cookie: first.cookie, csrf: first.csrf, body });
    assert.equal(reply.status, 400, JSON.stringify(body));
    assert.deepEqual(reply.setCookies, []);
  }
  const cookie = `${STUDIO_MOCK_COOKIES.csrf}=${first.csrf}; ${STUDIO_MOCK_COOKIES.session}=${fresh}`;
  const out = await call(runtime, "session", "POST", "/api/v1/studio/config/session", { cookie, csrf: first.csrf, body: { action: "sign_out" } });
  assert.equal(out.status, 200);
  assert.deepEqual(out.json.session, { present: false, signedIn: false, scenarioId: null });
  assert.ok(out.setCookies.some(line => line.startsWith(`${STUDIO_MOCK_COOKIES.session}=;`) && /Max-Age=0/.test(line)));
  assert.equal(runtime.actorOf(requestWith(cookie)), null);
});

test("session: the session route needs the same origin and the mock's CSRF pair", async () => {
  const runtime = createStudioMockRuntime(OPEN, BRANDS.vynvori!), { cookie, csrf } = await sessionFor(runtime);
  const attempts: [string, Parameters<typeof call>[4]][] = [
    ["cross-site", { cookie, csrf, body: { action: "sign_in" }, headers: { "sec-fetch-site": "cross-site" } }],
    ["foreign origin", { cookie, csrf, body: { action: "sign_in" }, headers: { origin: "https://evil.test" } }],
    ["no CSRF", { cookie, body: { action: "sign_in" } }],
    ["no CSRF cookie", { cookie: cookie.split("; ")[1]!, csrf, body: { action: "sign_in" } }],
  ];
  for (const [name, init] of attempts) {
    const reply = await call(runtime, "session", "POST", "/api/v1/studio/config/session", init);
    assert.equal(reply.status, 403, name);
    assert.deepEqual(reply.setCookies, [], name);
  }
});

test("session: a forged, malformed, repeated or other-brand capability is not a session", async () => {
  const vynvori = createStudioMockRuntime(OPEN, BRANDS.vynvori!), memeskins = createStudioMockRuntime(OPEN, BRANDS.memeskins!);
  const { cookie, capability } = await sessionFor(vynvori);
  assert.ok(vynvori.actorOf(requestWith(cookie)));
  assert.equal(vynvori.actorOf(requestWith(`${STUDIO_MOCK_COOKIES.session}=${newCapability()}`)), null, "well-formed but never minted");
  assert.equal(vynvori.actorOf(requestWith(`${STUDIO_MOCK_COOKIES.session}=short`)), null, "malformed");
  assert.equal(vynvori.actorOf(requestWith(`${STUDIO_MOCK_COOKIES.session}=${capability}; ${STUDIO_MOCK_COOKIES.session}=${capability}`)), null, "repeated");
  assert.equal(memeskins.actorOf(requestWith(cookie)), null, "a cookie from one brand deploy is not accepted by the other");
  assert.ok(vynvori.actorOf(requestWith(`${STUDIO_MOCK_COOKIES.session}X; ${cookie}`)), "a valueless lookalike part names no cookie and is not a duplicate");
  assert.ok(vynvori.actorOf(requestWith(`${STUDIO_MOCK_COOKIES.session}_other=${capability}; ${cookie}`)), "a longer name is another cookie");
  const repeated = await call(vynvori, "status", "GET", "/api/v1/studio/projects/mp-0/status", { cookie: `${cookie}; ${STUDIO_MOCK_COOKIES.session}=${capability}`, params: { id: "mp-0" } });
  assert.equal(repeated.status, 400, "a repeated cookie name is a malformed request");
  // The registry itself refuses another storefront's session and an invented scenario.
  const registry = createMockSessionRegistry("vynvori");
  assert.throws(() => registry.mint({ signedIn: false, scenarioId: "invented" }));
  assert.throws(() => createMockSessionRegistry("Bad Brand"));
  const minted = new Set(Array.from({ length: 200 }, () => registry.mint({ signedIn: false, scenarioId: null }).capability));
  assert.equal(minted.size, 200, "capabilities do not repeat");
  for (const value of minted) assert.match(value, CAPABILITY_PATTERN);
});

test("session: the real session, the real CSRF pair and the editor's guest capability are never accepted by the mock", async () => {
  const runtime = createStudioMockRuntime(OPEN, BRANDS.vynvori!), secret = newCapability();
  const real = `__Host-vynvori_session=${secret}; __Host-vynvori_csrf=${secret}; __Host-vynvori_guest=00000000-0000-4000-8000-000000000000.${secret}`;
  assert.equal(runtime.actorOf(requestWith(real)), null);
  const read = await call(runtime, "status", "GET", "/api/v1/studio/projects/mp-0/status", { cookie: real, params: { id: "mp-0" } });
  assert.equal(read.status, 404, "no mock session: the uniform 404");
  const write = await call(runtime, "createDraft", "POST", "/api/v1/studio/drafts", { cookie: real, headers: { "x-vynvori-csrf": secret }, body: { expectedRevision: 0 } });
  assert.equal(write.status, 403, "the real CSRF pair does not satisfy the mock's guard");
  assert.deepEqual(write.setCookies, []);
});

// ---------- static: names never cross, nothing logs ----------

const walk = (dir: string, out: string[] = []): string[] => {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) { if (name !== "node_modules") walk(full, out); } else if (/\.(ts|tsx|mjs|js)$/.test(name)) out.push(full);
  }
  return out;
};
const posix = (from: string, file: string) => relative(from, file).split(sep).join("/");

test("session: no non-mock code reads the mock's cookie or header names, and the mock's names never equal the real ones", () => {
  const mockOwned = (rel: string) => rel.startsWith("studio/") || rel.startsWith("app/api/v1/studio/") || rel.startsWith("server/studio-mock-");
  const outside = [
    ...walk(SRC).filter(file => !mockOwned(posix(SRC, file))),
    ...walk(join(REPO, "packages")).filter(file => posix(REPO, file).includes("/src/")),
  ];
  assert.ok(outside.length > 20, "the scan sees the app and the packages");
  for (const file of outside) {
    const source = readFileSync(file, "utf8");
    assert.ok(!source.includes("studio_mock") && !source.includes(STUDIO_MOCK_CSRF_HEADER), `${posix(REPO, file)} must not read the mock session`);
  }
  const realNames = new Set<string>();
  for (const file of ["packages/commerce/src/auth-http.ts", "packages/commerce/src/composition-http.ts"]) {
    for (const match of readFileSync(join(REPO, file), "utf8").matchAll(/"(__Host-[A-Za-z0-9_-]+)"/g)) realNames.add(match[1]!);
  }
  assert.ok(realNames.has("__Host-vynvori_session") && realNames.has("__Host-vynvori_csrf") && realNames.has("__Host-vynvori_guest"), [...realNames].join(", "));
  for (const name of Object.values(STUDIO_MOCK_COOKIES)) assert.ok(!realNames.has(name), name);
  assert.notEqual(STUDIO_MOCK_CSRF_HEADER, "x-vynvori-csrf");
});

test("session: the mock's server code, runtime and routes never log", () => {
  const files = [...walk(join(SRC, "studio/server")), ...walk(join(SRC, "app/api/v1/studio")), join(SRC, "server/studio-mock-runtime.ts")];
  assert.ok(files.length >= 14, `${files.length} files`);
  for (const file of files) assert.doesNotMatch(readFileSync(file, "utf8"), /\bconsole\s*\.|\bprocess\.stdout|\bprocess\.stderr/, posix(SRC, file));
});
