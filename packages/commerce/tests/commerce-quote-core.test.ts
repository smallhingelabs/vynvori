import test from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  assertKeyRing, canonicalQuoteEncoding, majorToMinor, minorToMajor, personalizationKey, QuoteCoreError, signQuote, signedFieldsOf, verifyQuote,
  type QuoteKeyRing, type QuoteSignedFields,
} from "../src/commerce-quote-core";

// SYNTHETIC values only: no id, key, price or currency choice here is a product value.
const KEY_A = randomBytes(32), KEY_B = randomBytes(32);
const ring = (signing = "k-a", keys: [string, Uint8Array][] = [["k-a", KEY_A]]): QuoteKeyRing => ({ signingKeyId: signing, keys: new Map(keys) });
const ISSUED = "2026-12-05T10:00:00.000Z", EXPIRES = "2026-12-05T10:15:00.000Z";
const fields = (over: Partial<QuoteSignedFields> = {}): QuoteSignedFields => ({
  schemaVersion: "commerce-quote.v1", quoteId: "11111111-1111-4111-8111-111111111111", ownerUserId: "22222222-2222-4222-8222-222222222222",
  storefrontId: "vynvori", medusaSalesChannelId: "sc_SYN", compositionId: "33333333-3333-4333-8333-333333333333",
  compositionVersionId: "44444444-4444-4444-8444-444444444444", sceneSha256: "a".repeat(64), printProfileId: "synthetic-tee", printProfileVersion: "1",
  profileStatus: "sandbox_quote_only", medusaVariantId: "variant_SYN", zones: ["back", "front"], medusaRegionId: "reg_SYN", currency: "usd",
  components: [{ kind: "print_option", policyLineId: "SYN-two", zoneId: null, amountMinor: 2222 }], unitPriceMinor: 2222, quantity: 1,
  pricePolicyVersion: "SYN-1", taxPolicyVersion: "SYN-tax-1", issuedAt: ISSUED, expiresAt: EXPIRES, keyId: "k-a", ...over,
});
const signed = (over: Partial<QuoteSignedFields> = {}, r = ring()) => { const f = fields(over); return { ...f, ...signQuote(f, r) }; };
const at = (iso: string) => new Date(iso);
const MID = at("2026-12-05T10:05:00.000Z");

test("the Medusa copy is byte-identical to the BFF core (ADR-0030 D17)", () => {
  const sha = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
  const root = join(import.meta.dirname, "../../..");
  assert.equal(sha(join(root, "apps/medusa/src/commerce/commerce-quote-core.ts")), sha(join(root, "packages/commerce/src/commerce-quote-core.ts")),
    "edit both files together: apps/medusa/src/commerce/commerce-quote-core.ts must equal packages/commerce/src/commerce-quote-core.ts");
});

test("the core has no I/O and imports only node:crypto (so Medusa can compile the copy)", () => {
  const source = readFileSync(join(import.meta.dirname, "../src/commerce-quote-core.ts"), "utf8");
  assert.deepEqual([...source.matchAll(/^import .* from "([^"]+)";$/gm)].map(m => m[1]), ["node:crypto"]);
  assert.doesNotMatch(source, /process\.env|fetch\(|readFile|require\(/);
});

test("a correctly signed quote verifies inside its window", () => {
  assert.deepEqual(verifyQuote(signed(), ring(), MID), { ok: true });
  assert.deepEqual(verifyQuote(signed(), ring(), at(ISSUED)), { ok: true }, "valid from the issue instant");
});

test("expiry uses the injected clock: exactly at expiresAt and after are expired; before issuedAt is refused", () => {
  assert.deepEqual(verifyQuote(signed(), ring(), at(EXPIRES)), { ok: false, reason: "EXPIRED" });
  assert.deepEqual(verifyQuote(signed(), ring(), at("2026-12-05T10:14:59.999Z")), { ok: true });
  assert.deepEqual(verifyQuote(signed(), ring(), at("2027-01-01T00:00:00.000Z")), { ok: false, reason: "EXPIRED" });
  assert.deepEqual(verifyQuote(signed(), ring(), at("2026-12-05T09:59:59.999Z")), { ok: false, reason: "NOT_YET_VALID" });
});

test("tampering with ANY signed field is rejected", () => {
  const base = signed();
  const tampered: Record<string, unknown> = {
    schemaVersion: "commerce-quote.v2", quoteId: "55555555-5555-4555-8555-555555555555", ownerUserId: "66666666-6666-4666-8666-666666666666",
    storefrontId: "memeskins", medusaSalesChannelId: "sc_OTHER", compositionId: "77777777-7777-4777-8777-777777777777",
    compositionVersionId: "88888888-8888-4888-8888-888888888888", sceneSha256: "b".repeat(64), printProfileId: "other", printProfileVersion: "2",
    profileStatus: "approved", medusaVariantId: "variant_OTHER", zones: ["front"], medusaRegionId: "reg_OTHER", currency: "aud",
    components: [{ kind: "print_option", policyLineId: "SYN-two", zoneId: null, amountMinor: 1 }], unitPriceMinor: 1, quantity: 2,
    pricePolicyVersion: "SYN-2", taxPolicyVersion: "SYN-tax-2", issuedAt: "2026-12-05T09:00:00.000Z", expiresAt: "2026-12-06T10:15:00.000Z",
    keyId: "k-b",
  };
  const twoKeys = ring("k-a", [["k-a", KEY_A], ["k-b", KEY_B]]);
  for (const [name, value] of Object.entries(tampered)) {
    const result = verifyQuote({ ...base, [name]: value } as typeof base, twoKeys, MID);
    assert.equal(result.ok, false, name);
    if (name !== "schemaVersion") assert.ok(!result.ok && ["HASH_MISMATCH", "BAD_SIGNATURE", "MALFORMED"].includes(result.reason), `${name}: ${JSON.stringify(result)}`);
  }
  assert.equal(Object.keys(tampered).length, Object.keys(signedFieldsOf(fields())).length, "every signed field is covered");
  // A recomputed content hash without the key still fails on the signature.
  const forged = { ...base, unitPriceMinor: 1, components: [{ ...base.components[0]!, amountMinor: 1 }] }; // consistent, so only the key stops it
  const rehashed = { ...forged, contentSha256: createHash("sha256").update(canonicalQuoteEncoding(forged)).digest("hex") };
  assert.deepEqual(verifyQuote(rehashed, ring(), MID), { ok: false, reason: "BAD_SIGNATURE" });
  assert.deepEqual(verifyQuote({ ...base, signature: "0".repeat(64) }, ring(), MID), { ok: false, reason: "BAD_SIGNATURE" });
  assert.deepEqual(verifyQuote({ ...base, signature: "XYZ" }, ring(), MID), { ok: false, reason: "MALFORMED" });
  assert.deepEqual(verifyQuote({ ...base, contentSha256: "0".repeat(64) }, ring(), MID), { ok: false, reason: "HASH_MISMATCH" });
});

test("a signed record that breaks a structural invariant or uses a non-canonical timestamp is MALFORMED, even with a valid signature", () => {
  for (const over of [
    { quantity: 2 }, { unitPriceMinor: 2223 }, { components: [{ kind: "print_option", policyLineId: "SYN", zoneId: null, amountMinor: -1 }], unitPriceMinor: -1 },
    { zones: ["front", "back"] }, { zones: ["front", "front"] }, { issuedAt: "2026-12-05T10:00:00Z" }, { expiresAt: "Sat, 05 Dec 2026 10:15:00 GMT" },
  ] as Partial<QuoteSignedFields>[]) assert.deepEqual(verifyQuote(signed(over), ring(), MID), { ok: false, reason: "MALFORMED" }, JSON.stringify(over));
});

test("the HMAC is domain-separated: a bare HMAC over the encoding with the same key does not verify", () => {
  const f = fields(), encoding = canonicalQuoteEncoding(f);
  const bare = createHmac("sha256", KEY_A).update(encoding).digest("hex");
  assert.deepEqual(verifyQuote({ ...f, contentSha256: createHash("sha256").update(encoding).digest("hex"), signature: bare }, ring(), MID), { ok: false, reason: "BAD_SIGNATURE" });
});

test("the encoding is independent of key order (jsonb) but not of array order, and refuses non-integers and missing fields", () => {
  const f = fields();
  const reordered = { ...f, components: [{ zoneId: null, amountMinor: 2222, policyLineId: "SYN-two", kind: "print_option" }] };
  assert.equal(canonicalQuoteEncoding(reordered), canonicalQuoteEncoding(f));
  assert.notEqual(canonicalQuoteEncoding({ ...f, zones: ["front", "back"] }), canonicalQuoteEncoding(f));
  for (const bad of [{ unitPriceMinor: 22.22 }, { unitPriceMinor: -0 }, { quantity: Number.NaN }, { zones: [] }, { components: [] }, { quoteId: null as unknown as string }])
    assert.throws(() => canonicalQuoteEncoding({ ...f, ...bad } as QuoteSignedFields), (e: unknown) => e instanceof QuoteCoreError && e.code === "ENCODING_INVALID", JSON.stringify(bad));
  const { keyId: _drop, ...missing } = f;
  assert.throws(() => canonicalQuoteEncoding(missing as QuoteSignedFields), QuoteCoreError);
  assert.throws(() => canonicalQuoteEncoding({ ...f, components: [{ ...f.components[0]!, extra: 1 } as never] }), QuoteCoreError, "extra component key");
  // Extra top-level fields (contentSha256, signature, idempotencyKey) are not signed and do not change the encoding.
  assert.equal(canonicalQuoteEncoding(signedFieldsOf({ ...f, idempotencyKey: "x" } as QuoteSignedFields)), canonicalQuoteEncoding(f));
});

test("rotation: a quote signed by the previous key verifies while that key is in the ring, and fails once it is dropped", () => {
  const old = signed({ keyId: "k-a" }, ring("k-a"));
  const rotated = ring("k-b", [["k-b", KEY_B], ["k-a", KEY_A]]);
  assert.deepEqual(verifyQuote(old, rotated, MID), { ok: true });
  assert.deepEqual(verifyQuote(old, ring("k-b", [["k-b", KEY_B]]), MID), { ok: false, reason: "UNKNOWN_KEY" });
  const fresh = signed({ keyId: "k-b" }, rotated);
  assert.deepEqual(verifyQuote(fresh, rotated, MID), { ok: true });
  assert.deepEqual(verifyQuote({ ...fresh, keyId: "k-a" }, rotated, MID).ok, false, "relabelling the key id fails");
});

test("key rings are validated: 1..2 keys, at least 32 bytes, signing key present, and signing under another key id is refused", () => {
  const bad = (r: unknown) => assert.throws(() => assertKeyRing(r as QuoteKeyRing), (e: unknown) => e instanceof QuoteCoreError && e.code === "KEY_RING_INVALID");
  bad(undefined); bad({ signingKeyId: "k-a", keys: new Map() }); bad(ring("k-z")); bad(ring("k-a", [["k-a", randomBytes(31)]]));
  bad(ring("k-a", [["k-a", KEY_A], ["k-b", KEY_B], ["k-c", randomBytes(32)]])); bad(ring("bad id!", [["bad id!", KEY_A]]));
  bad({ signingKeyId: "k-a", keys: { "k-a": KEY_A } });
  bad(ring("k-a", [["k-a", KEY_A], ["k-b", Buffer.from(KEY_A)]])); // the same bytes under two ids
  bad(ring("k-a", [["k-a", Buffer.alloc(32)]])); bad(ring("k-a", [["k-a", Buffer.alloc(64, 7)]])); // constant bytes
  assert.throws(() => signQuote(fields({ keyId: "k-b" }), ring("k-a", [["k-a", KEY_A], ["k-b", KEY_B]])), QuoteCoreError);
});

test("personalization key is a stable per-quote hash", () => {
  assert.match(personalizationKey("q-1"), /^[a-f0-9]{64}$/);
  assert.equal(personalizationKey("q-1"), personalizationKey("q-1"));
  assert.notEqual(personalizationKey("q-1"), personalizationKey("q-2"));
  assert.throws(() => personalizationKey(""), QuoteCoreError);
});

test("minor-to-major conversion is exact integer arithmetic and round-trips; line total equals quote total", () => {
  const cases: [number, string, string][] = [[2999, "usd", "29.99"], [5, "usd", "0.05"], [0, "usd", "0.00"], [100, "usd", "1.00"], [1234, "jpy", "1234"], [Number.MAX_SAFE_INTEGER, "usd", "90071992547409.91"]];
  for (const [minor, currency, major] of cases) {
    assert.equal(minorToMajor(minor, currency), major);
    assert.equal(majorToMinor(major, currency), minor);
  }
  for (let minor = 0; minor < 20_000; minor += 7) assert.equal(majorToMinor(minorToMajor(minor, "usd"), "usd"), minor);
  assert.equal(majorToMinor(29.99, "usd"), 2999, "Medusa's numeric echo parses back exactly");
  assert.equal(majorToMinor("29.990", "usd"), 2999);
  for (const bad of ["29.999", "-1", "1e3", "", "abc", "29."]) assert.throws(() => majorToMinor(bad, "usd"), QuoteCoreError, bad);
  for (const bad of [-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) assert.throws(() => minorToMajor(bad, "usd"), QuoteCoreError, String(bad));
  for (const currency of ["xyz", "USD", "toString", "__proto__"]) assert.throws(() => minorToMajor(1, currency), (e: unknown) => e instanceof QuoteCoreError && e.code === "CURRENCY_UNSUPPORTED", currency);
  const quote = signed();
  assert.equal(majorToMinor(minorToMajor(quote.unitPriceMinor, quote.currency), quote.currency) * quote.quantity, quote.components.reduce((s, c) => s + c.amountMinor, 0));
});
