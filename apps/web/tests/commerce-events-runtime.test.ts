import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { invokeCommerceEventsRoute, parseEventKeyRing, parseReceiverConfig, parseServiceProofKeys } from "../src/server/commerce-events-runtime";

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
