import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { signEvent } from "@vynvori/commerce/commerce-event-signature";
import { commandAudience, signFulfilment, updateAudience, verifyFulfilment } from "@vynvori/commerce/fulfilment-signature";
import { defaultFlagDeps, type ActivationRow, type FlagDeps } from "@vynvori/shared/flags";
import { flagRegistry } from "../../../packages/shared/src/flags/registry";
import { commerceEventsHandler, invokeCommerceEventsRoute, parseEventKeyRing, parseReceiverConfig, parseServiceProofKeys } from "../src/server/commerce-events-runtime";

// M4 S9 (ADR-0030 S9 addendum): the receiver and reconciler composition root. Every key here is SYNTHETIC random bytes.
const service = randomBytes(32), bridge = randomBytes(32), event = randomBytes(32);
const env = (over: Record<string, string | undefined> = {}) => ({
  M4_MEDUSA_SERVICE_PROOF_KEY_ID: "svc", M4_MEDUSA_SERVICE_PROOF_KEYS_JSON: JSON.stringify({ svc: service.toString("base64") }),
  M1B_BRIDGE_PROOF_KEYS_JSON: JSON.stringify({ br: bridge.toString("base64") }),
  M4_EVENT_SIGNING_KEYS_JSON: JSON.stringify({ signingKeyId: "e1", keys: { e1: event.toString("base64url") } }), ...over,
});

test("service proof keys: exact shape, and never the same bytes as a bridge or event key in any encoding (review MEDIUM-3)", () => {
  const ok = parseServiceProofKeys(env());
  assert.equal(ok?.proofKeyId, "svc");
  assert.deepEqual(Buffer.from(ok!.proofKeys.svc!), service);
  for (const [label, over] of [
    ["unset", { M4_MEDUSA_SERVICE_PROOF_KEYS_JSON: undefined }],
    ["unknown key id", { M4_MEDUSA_SERVICE_PROOF_KEY_ID: "other" }],
    ["short key", { M4_MEDUSA_SERVICE_PROOF_KEYS_JSON: JSON.stringify({ svc: randomBytes(16).toString("base64") }) }],
    ["three keys", { M4_MEDUSA_SERVICE_PROOF_KEYS_JSON: JSON.stringify({ a: service.toString("base64"), b: bridge.toString("base64"), svc: event.toString("base64") }) }],
    ["same bytes as a bridge key", { M1B_BRIDGE_PROOF_KEYS_JSON: JSON.stringify({ br: service.toString("base64") }) }],
    ["same bytes as a bridge key, base64url spelling", { M1B_BRIDGE_PROOF_KEYS_JSON: JSON.stringify({ br: service.toString("base64url") }) }],
    ["same bytes as an event key", { M4_EVENT_SIGNING_KEYS_JSON: JSON.stringify({ signingKeyId: "e1", keys: { e1: service.toString("base64url") } }) }],
    ["bridge ring set but unreadable", { M1B_BRIDGE_PROOF_KEYS_JSON: "{" }],
    ["event ring set but unreadable", { M4_EVENT_SIGNING_KEYS_JSON: JSON.stringify({ signingKeyId: "e1" }) }],
  ] as const) assert.equal(parseServiceProofKeys(env(over)), undefined, label);
});

test("receiver config: every value set and within its ceiling, otherwise closed", () => {
  assert.ok(parseEventKeyRing(env()));
  assert.ok(parseReceiverConfig(env({ M4_EVENT_TIMESTAMP_SKEW_SECONDS: "60", M4_EVENT_MAX_BYTES: "4096" })));
  for (const over of [{}, { M4_EVENT_TIMESTAMP_SKEW_SECONDS: "60" }, { M4_EVENT_TIMESTAMP_SKEW_SECONDS: "3601", M4_EVENT_MAX_BYTES: "4096" },
    { M4_EVENT_TIMESTAMP_SKEW_SECONDS: "60", M4_EVENT_MAX_BYTES: "65537" }, { M4_EVENT_TIMESTAMP_SKEW_SECONDS: "0", M4_EVENT_MAX_BYTES: "4096" }])
    assert.equal(parseReceiverConfig(env(over)), undefined, JSON.stringify(over));
  assert.equal(parseEventKeyRing(env({ M4_EVENT_SIGNING_KEYS_JSON: JSON.stringify({ signingKeyId: "e1", keys: { e1: randomBytes(16).toString("base64url") } }) })), undefined, "short event key");
});

test("the events route is a bare 404 while closed (no flag activation in the repository)", async () => {
  const response = await invokeCommerceEventsRoute(new Request("https://web.example.test/api/internal/commerce/events", { method: "POST", body: "{}" }));
  assert.equal(response.status, 404);
  assert.equal(response.headers.get("cache-control"), "no-store");
});

// ---- M5 S12 (ADR-0031 S12 addendum): the same receiver takes fulfilment updates, on their own key ring -----------------------------
const RELEASE = "00000000-0000-4000-8000-000000000012", ORIGIN = "http://127.0.0.1:9000", PROJECT = "proj_synthetic", NONE = Buffer.alloc(0);
const raw = { update: randomBytes(32), command: randomBytes(32), quote: randomBytes(32) };
const ringJson = (id: string, key: Uint8Array) => JSON.stringify({ signingKeyId: id, keys: { [id]: Buffer.from(key).toString("base64url") } });
const ringOf = (id: string, key: Uint8Array) => ({ signingKeyId: id, keys: new Map([[id, new Uint8Array(key)]]) });
const full = (over: Record<string, string | undefined> = {}) => env({
  VERCEL: "1", VERCEL_ENV: "preview", BRAND: "vynvori", M1B_MEDUSA_ORIGIN: ORIGIN, M1B_MEDUSA_PROJECT_ID: PROJECT, M4_MEDUSA_SALES_CHANNEL_ID: "sc_synthetic", M4_QUOTE_SIGNING_KEYS_JSON: ringJson("q1", raw.quote),
  M4_EVENT_TIMESTAMP_SKEW_SECONDS: "60", M4_EVENT_MAX_BYTES: "4096",
  M5_FULFILMENT_UPDATE_KEYS_JSON: ringJson("u1", raw.update), M5_FULFILMENT_COMMAND_KEYS_JSON: ringJson("c1", raw.command), M5_FULFILMENT_SIGNATURE_SKEW_SECONDS: "60", ...over });
const updateBody = Buffer.from(JSON.stringify({ schemaVersion: "commerce.fulfillment_updated.v1", source: "carrier", eventId: "carrier-1", releaseId: RELEASE, status: "handed_over", trackingRef: "TRK-1", occurredAt: "2026-01-04T00:00:00.000Z" }));
const hintBody = Buffer.from(JSON.stringify({ schemaVersion: "medusa-hint.v1", producer: "vynvori-medusa", eventName: "order.canceled", eventId: "evt-1", nonce: "nonce-0123456789abcdef", orderId: "order_S12", captureId: null, occurredAt: "2026-01-04T00:00:00.000Z" }));
const updateHeader = (body: Uint8Array, key: Uint8Array = raw.update, id = "u1") => ({ "x-vynvori-fulfilment-signature": signFulfilment("update", updateAudience("vynvori"), body, ringOf(id, key), Date.now()) });
const eventHeader = (body: Uint8Array, key: Uint8Array = event, id = "e1") => ({ "x-vynvori-event-signature": signEvent(body, ringOf(id, key), Date.now()) });

/** A synthetic Medusa behind `fetch` and a pool that answers the two fulfilment statements; everything else fails. */
async function receiver(over: Record<string, string | undefined>, flags: FlagDeps, work: (handle: (request: Request) => Promise<Response>, seen: { commands: string[]; sql: string[] }) => Promise<void>) {
  const seen = { commands: [] as string[], sql: [] as string[] }, real = globalThis.fetch;
  globalThis.fetch = (async (url: URL, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { command?: string };
    if (url.pathname === "/vynvori/internal/orders/read") return Response.json({ kind: "found", order: null, payment: {
      medusaOrderId: "order_S12", currency: "usd", orderTotalMinor: 4200, authorizedMinor: 4200, capturedMinor: 4200, refundedMinor: 0, refunds: [], orderCanceled: false, disputeStatus: "none", fetchedAt: "2026-01-05T00:00:00.000Z",
      captures: [{ amountMinor: 4200, createdAt: "2026-01-01T00:00:00.000Z", medusaPaymentId: "pay_1", medusaCaptureId: "cap_1" }] } });
    const signature = new Headers(init.headers).get("x-vynvori-fulfilment-signature");
    assert.equal(verifyFulfilment("command", commandAudience(ORIGIN, PROJECT), signature, Buffer.from(String(init.body)), ringOf("c1", raw.command), Date.now(), 60), true, "commands are signed with the command ring");
    seen.commands.push(body.command!);
    return body.command === "read" ? Response.json({ kind: "ok", fulfilment: null }) : Response.json({ kind: "refused", code: "NOT_PAYABLE" }, { status: 409 });
  }) as typeof fetch;
  const release = { release_id: RELEASE, job_id: RELEASE, storefront_id: "vynvori", medusa_order_id: "order_S12", medusa_line_item_id: "ordli_S12", state: "released_to_partner", on_hold: false, qa_decision_id: RELEASE, released_at: new Date(0), shipped_refs: ["TRK-1"], delivered_refs: [] };
  const pool = { async connect() { return { async query(text: string) {
    if (/record_shipment_evidence/.test(text)) { seen.sql.push("evidence"); return { rows: [{ created: true, job_state: "released_to_partner" }] }; }
    if (/partner_releases r JOIN/.test(text)) { seen.sql.push("release"); return { rows: [release] }; }
    seen.sql.push("other"); throw new Error("connection terminated");
  }, release() {} }; } };
  try { await work(commerceEventsHandler(full(over), { pool: pool as never, serviceIdentity: async () => "synthetic-iam", deployment: "local" }, flags), seen); }
  finally { globalThis.fetch = real; }
}
const post = (body: Uint8Array, headers: Record<string, string>) => new Request("https://web.example.test/api/internal/commerce/events", { method: "POST", body: new Uint8Array(body), headers: { "content-type": "application/json", ...headers } });

test("one receiver, two key rings: the header chooses the ring and nothing falls back to the other", async () => {
  await receiver({}, defaultFlagDeps, async (handle, seen) => {
    const status = async (body: Uint8Array, headers: Record<string, string>) => (await handle(post(body, headers))).status;
    assert.equal(await status(updateBody, updateHeader(updateBody)), 202); assert.deepEqual(seen.sql.slice(0, 2), ["evidence", "release"]);
    seen.sql.length = 0; seen.commands.length = 0;
    // Right content under the other producer's key or header: refused before anything is read or stored.
    assert.equal(await status(updateBody, updateHeader(updateBody, event, "e1")), 401, "an event key never signs an update");
    assert.equal(await status(updateBody, eventHeader(updateBody, raw.update, "u1")), 401, "an update key never signs an event");
    assert.equal(await status(hintBody, updateHeader(hintBody)), 400, "a hint is not an update");
    assert.equal(await status(updateBody, eventHeader(updateBody)), 400, "an update is not a hint");
    assert.equal(await status(updateBody, { ...updateHeader(updateBody), ...eventHeader(updateBody) }), 404, "both signatures: refused");
    assert.equal(await status(hintBody, { ...eventHeader(hintBody), "x-vynvori-fulfilment-signature": "" }), 404, "an empty second header is still a second header");
    assert.equal(await status(NONE, {}), 401, "no signature at all is M4's own refusal");
    assert.deepEqual(seen, { commands: [], sql: [] });
    assert.equal(await status(hintBody, eventHeader(hintBody)), 503, "a valid hint reaches M4's handler, which cannot record it here"); assert.deepEqual([...new Set<string>(seen.sql)], ["other"]);
  });
});

test("each half closes alone: a missing or shared key closes the fulfilment half and leaves M4's as it was, and the reverse", async () => {
  for (const over of [{ M5_FULFILMENT_UPDATE_KEYS_JSON: undefined }, { M5_FULFILMENT_COMMAND_KEYS_JSON: undefined }, { M5_FULFILMENT_SIGNATURE_SKEW_SECONDS: undefined }, { M5_FULFILMENT_UPDATE_KEYS_JSON: ringJson("u1", event) }])
    await receiver(over, defaultFlagDeps, async handle => {
      assert.equal((await handle(post(updateBody, updateHeader(updateBody)))).status, 404, JSON.stringify(Object.keys(over)));
      assert.equal((await handle(post(hintBody, eventHeader(hintBody)))).status, 503, "M4's half still answers");
    });
  await receiver({ M4_EVENT_MAX_BYTES: undefined }, defaultFlagDeps, async handle => {
    assert.equal((await handle(post(hintBody, eventHeader(hintBody)))).status, 404);
    assert.equal((await handle(post(updateBody, updateHeader(updateBody)))).status, 202);
  });
  const closed = commerceEventsHandler(full()); // no injection: the commerce gate decides, and no activation row exists
  for (const headers of [updateHeader(updateBody), eventHeader(updateBody)]) assert.equal((await closed(post(updateBody, headers))).status, 404);
});

test("a fulfilment is only created while production.print_release is open (SYNTHETIC scope and row), and never on a killed flag", async () => {
  const row: ActivationRow = { flag: "production.print_release", brand: "vynvori", deployment: "preview", decision: "cmsg_SyntheticFounderDecision0000000000000000001", evidence: ["synthetic"], note: "synthetic" };
  const open: FlagDeps = { ...defaultFlagDeps, activations: [row], registry: { ...flagRegistry, "production.print_release": { ...flagRegistry["production.print_release"], brands: ["vynvori"], deployments: ["preview"], requires: { flags: [], config: [] } } } };
  for (const [flags, over, commands] of [[defaultFlagDeps, {}, ["read"]], [open, {}, ["read", "release"]], [open, { FLAGS_KILL: "production.print_release" }, ["read"]], [open, { VERCEL_ENV: "production" }, ["read"]]] as const)
    await receiver(over, flags, async (handle, seen) => {
      assert.equal((await handle(post(updateBody, updateHeader(updateBody)))).status, 202);
      assert.deepEqual(seen.commands, commands);
    });
});
