import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { fulfilmentReceiver, fulfilmentStore, fulfilmentSyncDeps, invokeFulfilmentUpdateRoute } from "../src/server/fulfilment-runtime";

// M5 S12 (ADR-0031 S12 addendum): the fulfilment composition root. Keys are SYNTHETIC random bytes.
const keys = () => JSON.stringify({ signingKeyId: "k1", keys: { k1: randomBytes(32).toString("base64url") } });

test("the update route is a bare 404 while closed (no flag activation and no key in the repository)", async () => {
  const response = await invokeFulfilmentUpdateRoute(new Request("https://web.example.test/api/internal/vynvori/fulfillment-update", { method: "POST", body: "{}" }));
  assert.equal(response.status, 404); assert.equal(await response.text(), '{"code":"NOT_FOUND"}');
  assert.equal(response.headers.get("cache-control"), "no-store");
});

test("keys alone never open it: the commerce gate stays closed without an activation row", () => {
  const env = { M5_FULFILMENT_COMMAND_KEYS_JSON: keys(), M5_FULFILMENT_UPDATE_KEYS_JSON: keys(), M5_FULFILMENT_SIGNATURE_SKEW_SECONDS: "60" };
  assert.equal(fulfilmentSyncDeps({}), null); assert.equal(fulfilmentReceiver({}), null);
  assert.equal(fulfilmentSyncDeps(env), null); assert.equal(fulfilmentReceiver(env), null);
  assert.equal(fulfilmentReceiver({ ...env, VERCEL_ENV: "production" }), null);
});

test("the store returns its connection on success and on failure, and asks only for this storefront", async () => {
  let open = 0; const asked: unknown[][] = [];
  const pool = (fail: boolean) => ({ async connect() { open++; return { async query(_text: string, values: unknown[]) { asked.push(values); if (fail) throw new Error("connection terminated"); return { rows: [] }; }, release() { open--; } }; } });
  const id = "00000000-0000-4000-8000-000000000001";
  assert.equal(await fulfilmentStore(pool(false) as never, "vynvori").release(id), null);
  await assert.rejects(fulfilmentStore(pool(true) as never, "vynvori").release(id), /connection terminated/);
  assert.equal(open, 0); assert.deepEqual(asked, [[id, "vynvori"], [id, "vynvori"]]);
});

test("the route file is server only, uncached and holds no logic", () => {
  const source = readFileSync(new URL("../src/app/api/internal/vynvori/fulfillment-update/route.ts", import.meta.url), "utf8");
  assert.match(source, /runtime = "nodejs"/); assert.match(source, /dynamic = "force-dynamic"/); assert.doesNotMatch(source, /export (async )?function (GET|PUT|PATCH|DELETE)/);
});
