import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { CommerceQuoteRecordV1 } from "@vynvori/contracts/commerce-internal";
import type { CompositionRecord, VersionRecord } from "@vynvori/contracts/composition-port";
import type { CatalogPricePolicy } from "../src/commerce-catalog";
import {
  CommerceQuoteError, issueQuote, parseIssueQuoteRequest, verifyQuoteFor, type QuoteConfig, type QuoteDeps, type QuoteStorePort,
} from "../src/commerce-quote";
import { verifyQuote } from "../src/commerce-quote-core";

// SYNTHETIC values only: no price, key, id or lifetime here is a product value.
const OWNER = "11111111-1111-4111-8111-111111111111", OTHER = "22222222-2222-4222-8222-222222222222";
const COMP = "33333333-3333-4333-8333-333333333333", VERSION = "44444444-4444-4444-8444-444444444444", OLD_VERSION = "55555555-5555-4555-8555-555555555555";
const SCENE = "a".repeat(64);
const NOW = new Date("2026-12-05T10:00:00.000Z");
const KEY = randomBytes(32);
const POLICY: CatalogPricePolicy = { pricePolicyVersion: "SYN-policy-1", currency: "usd", printOptions: [
  { printOptionId: "SYN-front", zones: ["front"], priceMinor: 1111 },
  { printOptionId: "SYN-front-back", zones: ["front", "back"], priceMinor: 2222 },
] };
const CONFIG: QuoteConfig = Object.freeze({
  storefrontId: "vynvori", medusaSalesChannelId: "sc_SYN", medusaRegionId: "reg_SYN", taxPolicyVersion: "SYN-tax-1", lifetimeSeconds: 900,
  keyRing: { signingKeyId: "k-syn", keys: new Map([["k-syn", KEY]]) }, sandboxDeployment: true,
});

const page = (zoneId: string, layers: number) => ({ zoneId, layers: Array.from({ length: layers }, (_, i) => ({ layerId: `${zoneId}-${i}` })) });
function version(over: Partial<VersionRecord> & { pages?: ReturnType<typeof page>[] } = {}): VersionRecord {
  const { pages = [page("front", 1), page("back", 2), page("left_sleeve", 0)], ...rest } = over;
  return { id: VERSION, compositionId: COMP, versionNo: 2, scene: { pages } as unknown as VersionRecord["scene"], sceneSha256: SCENE, printProfileId: "synthetic-tee",
    printProfileVersion: "1", preflightState: "preview_only", preflightIssues: [], frozenAt: NOW, ...rest };
}
function composition(over: Partial<CompositionRecord> = {}): CompositionRecord {
  return { id: COMP, ownerUserId: OWNER, lifecycleState: "frozen_version", scene: {} as CompositionRecord["scene"], sceneSha256: SCENE, draftRevision: 3,
    currentVersionId: VERSION, currentVersionSceneSha256: SCENE, printProfileId: "synthetic-tee", printProfileVersion: "1", createdAt: NOW, updatedAt: NOW,
    guestExpiresAt: null, storefrontId: "vynvori", ...over };
}

/** In-memory twin of S3's insertQuote: idempotent on (owner, key) + request hash. */
function memoryStore() {
  const rows = new Map<string, { record: CommerceQuoteRecordV1; requestSha256: string }>();
  const store: QuoteStorePort & { rows: typeof rows; inserts: number } = {
    rows, inserts: 0,
    async insert(record, requestSha256) {
      store.inserts += 1;
      const key = record.ownerUserId + "|" + record.idempotencyKey, existing = rows.get(key);
      if (existing) {
        if (existing.requestSha256 !== requestSha256) throw Object.assign(new Error("IDEMPOTENCY_CONFLICT"), { code: "IDEMPOTENCY_CONFLICT" });
        return { quote: existing.record, replayed: true };
      }
      rows.set(key, { record, requestSha256 });
      return { quote: record, replayed: false };
    },
  };
  return store;
}

function deps(over: Partial<QuoteDeps> & { comp?: CompositionRecord; versions?: VersionRecord[] } = {}) {
  const { comp = composition(), versions = [version()], ...rest } = over;
  const quotes = memoryStore();
  const base: QuoteDeps = {
    compositions: {
      async get(id, access) { return id === comp.id && access.userId === comp.ownerUserId ? comp : null; }, // the store scopes by owner
      async getVersion(compositionId, versionId, access) { return access.userId === comp.ownerUserId ? versions.find(v => v.compositionId === compositionId && v.id === versionId) ?? null : null; },
    },
    quotes, pricePolicy: { async read(storefrontId) { return storefrontId === "vynvori" ? POLICY : null; } },
    profiles: { statusFor: (id, v) => (id === "synthetic-tee" && v === "1" ? "sandbox_quote_only" : null) },
    variants: { async isOffered(storefrontId, variantId) { return storefrontId === "vynvori" && variantId === "variant_SYN_M"; } },
    config: CONFIG, now: () => NOW, newQuoteId: () => randomUUID(),
  };
  return { deps: { ...base, ...rest } as QuoteDeps, quotes };
}
const request = (over: Record<string, unknown> = {}) => ({ compositionId: COMP, compositionVersionId: VERSION, medusaVariantId: "variant_SYN_M", idempotencyKey: "idem-SYN-0001", ...over });
const signal = new AbortController().signal;
const refuses = async (codeName: string, run: () => Promise<unknown>, store?: { inserts: number }) => {
  await assert.rejects(run(), (e: unknown) => e instanceof CommerceQuoteError && e.code === codeName, codeName);
  if (store) assert.equal(store.inserts, 0, `${codeName} refuses before any insert`);
};

test("issues a signed quote priced only from the policy option matching the printed zones", async () => {
  const { deps: d, quotes } = deps();
  const issued = await issueQuote(d, OWNER, request(), signal);
  assert.equal(issued.replayed, false);
  const { record, view } = issued;
  assert.deepEqual(record.zones, ["back", "front"], "printed zones only (an empty page is not printed), sorted");
  assert.deepEqual(record.components, [{ kind: "print_option", policyLineId: "SYN-front-back", zoneId: null, amountMinor: 2222 }]);
  assert.equal(record.unitPriceMinor, 2222); assert.equal(record.currency, "usd"); assert.equal(record.pricePolicyVersion, "SYN-policy-1");
  assert.equal(record.profileStatus, "sandbox_quote_only"); assert.equal(record.storefrontId, "vynvori"); assert.equal(record.ownerUserId, OWNER);
  assert.equal(record.issuedAt, NOW.toISOString()); assert.equal(record.expiresAt, "2026-12-05T10:15:00.000Z");
  assert.deepEqual(verifyQuote(record, CONFIG.keyRing, NOW), { ok: true });
  assert.equal(quotes.rows.size, 1);
  for (const internal of ["ownerUserId", "signature", "keyId", "contentSha256", "idempotencyKey", "compositionId", "medusaSalesChannelId"]) assert.ok(!(internal in view), internal);
});

test("the same request twice returns the same quote; the same key with another request conflicts", async () => {
  const { deps: d, quotes } = deps();
  const first = await issueQuote(d, OWNER, request(), signal), second = await issueQuote(d, OWNER, request(), signal);
  assert.equal(second.replayed, true); assert.equal(second.record.quoteId, first.record.quoteId); assert.equal(quotes.rows.size, 1);
  const { deps: d2 } = deps({ variants: { async isOffered() { return true; } } });
  (d2 as { quotes: QuoteStorePort }).quotes = quotes;
  await refuses("IDEMPOTENCY_CONFLICT", () => issueQuote(d2, OWNER, request({ medusaVariantId: "variant_SYN_L" }), signal));
});

test("a replay never revives an expired quote or one priced under an older policy: a new key is required", async () => {
  const { deps: d, quotes } = deps();
  const first = await issueQuote(d, OWNER, request(), signal);
  const later = deps({ now: () => new Date(first.record.expiresAt) });
  (later.deps as { quotes: QuoteStorePort }).quotes = quotes;
  await refuses("QUOTE_REPLAY_STALE", () => issueQuote(later.deps, OWNER, request(), signal));
  const repriced = deps({ pricePolicy: { async read() { return { ...POLICY, pricePolicyVersion: "SYN-policy-2" }; } } });
  (repriced.deps as { quotes: QuoteStorePort }).quotes = quotes;
  await refuses("QUOTE_REPLAY_STALE", () => issueQuote(repriced.deps, OWNER, request(), signal));
  const fresh = await issueQuote(later.deps, OWNER, request({ idempotencyKey: "idem-SYN-0002" }), signal);
  assert.equal(fresh.replayed, false); assert.notEqual(fresh.record.quoteId, first.record.quoteId);
});

test("another owner's composition is NOT_FOUND, read through the owner-scoped store before anything else", async () => {
  const { deps: d, quotes } = deps();
  await refuses("NOT_FOUND", () => issueQuote(d, OTHER, request(), signal), quotes);
  await refuses("NOT_FOUND", () => issueQuote(d, "not-a-uuid", request(), signal), quotes);
  await refuses("NOT_FOUND", () => issueQuote(d, OWNER, request({ compositionId: OTHER }), signal), quotes);
  await refuses("NOT_FOUND", () => issueQuote(d, OWNER, request({ compositionVersionId: OTHER }), signal), quotes);
});

test("brand: an untagged composition is refused; another brand's composition is NOT_FOUND (C-08)", async () => {
  const untagged = deps({ comp: composition({ storefrontId: null }) });
  await refuses("COMPOSITION_UNTAGGED", () => issueQuote(untagged.deps, OWNER, request(), signal), untagged.quotes);
  const { storefrontId: _tag, ...untaggedLegacy } = composition();
  const legacy = deps({ comp: untaggedLegacy as CompositionRecord });
  await refuses("COMPOSITION_UNTAGGED", () => issueQuote(legacy.deps, OWNER, request(), signal), legacy.quotes);
  const other = deps({ comp: composition({ storefrontId: "memeskins" }) });
  await refuses("NOT_FOUND", () => issueQuote(other.deps, OWNER, request(), signal), other.quotes);
});

test("only the current frozen version quotes, and a draft edit after the freeze makes it stale (even on replay)", async () => {
  const older = deps({ versions: [version(), version({ id: OLD_VERSION, sceneSha256: "b".repeat(64) })] });
  await refuses("VERSION_STALE", () => issueQuote(older.deps, OWNER, request({ compositionVersionId: OLD_VERSION }), signal), older.quotes);
  const { deps: d, quotes } = deps();
  await issueQuote(d, OWNER, request(), signal);
  const edited = deps({ comp: composition({ sceneSha256: "c".repeat(64), lifecycleState: "editable_scene" }) });
  (edited.deps as { quotes: QuoteStorePort }).quotes = quotes;
  await refuses("VERSION_STALE", () => issueQuote(edited.deps, OWNER, request(), signal));
  const notFrozen = deps({ comp: composition({ currentVersionId: null, currentVersionSceneSha256: null }) });
  await refuses("VERSION_STALE", () => issueQuote(notFrozen.deps, OWNER, request(), signal), notFrozen.quotes);
});

test("a blocked version, a non-quotable profile, a sandbox profile outside a sandbox and an approved profile on a preview version are refused", async () => {
  const blocked = deps({ versions: [version({ preflightState: "blocked" })] });
  await refuses("VERSION_BLOCKED", () => issueQuote(blocked.deps, OWNER, request(), signal), blocked.quotes);
  const noPort = deps({ profiles: null });
  await refuses("PROFILE_NOT_QUOTABLE", () => issueQuote(noPort.deps, OWNER, request(), signal), noPort.quotes);
  const unknown = deps({ profiles: { statusFor: () => null } });
  await refuses("PROFILE_NOT_QUOTABLE", () => issueQuote(unknown.deps, OWNER, request(), signal), unknown.quotes);
  const live = deps({ config: { ...CONFIG, sandboxDeployment: false } });
  await refuses("PROFILE_NOT_QUOTABLE", () => issueQuote(live.deps, OWNER, request(), signal), live.quotes);
  const approved = deps({ profiles: { statusFor: () => "approved" } });
  await refuses("PROFILE_NOT_QUOTABLE", () => issueQuote(approved.deps, OWNER, request(), signal), approved.quotes);
});

test("prices: no policy is closed; zones no option offers, or that two options offer, are refused; nothing printed is refused", async () => {
  const noPort = deps({ pricePolicy: null });
  await refuses("PRICE_POLICY_NOT_CONFIGURED", () => issueQuote(noPort.deps, OWNER, request(), signal), noPort.quotes);
  const noPolicy = deps({ pricePolicy: { async read() { return null; } } });
  await refuses("PRICE_POLICY_NOT_CONFIGURED", () => issueQuote(noPolicy.deps, OWNER, request(), signal), noPolicy.quotes);
  const sleeve = deps({ versions: [version({ pages: [page("front", 1), page("left_sleeve", 1)] })] });
  await refuses("ZONES_NOT_OFFERED", () => issueQuote(sleeve.deps, OWNER, request(), signal), sleeve.quotes);
  const ambiguous = deps({ pricePolicy: { async read() { return { ...POLICY, printOptions: [...POLICY.printOptions, { printOptionId: "SYN-dup", zones: ["back", "front"], priceMinor: 1 }] }; } } });
  await refuses("ZONES_NOT_OFFERED", () => issueQuote(ambiguous.deps, OWNER, request(), signal), ambiguous.quotes);
  const empty = deps({ versions: [version({ pages: [page("front", 0)] })] });
  await refuses("NOTHING_TO_PRINT", () => issueQuote(empty.deps, OWNER, request(), signal), empty.quotes);
  const front = deps({ versions: [version({ pages: [page("front", 3)] })] });
  assert.equal((await issueQuote(front.deps, OWNER, request(), signal)).record.unitPriceMinor, 1111);
  const outOfContract = deps({ pricePolicy: { async read() { return { ...POLICY, currency: "USD" }; } } });
  await refuses("PRICE_POLICY_NOT_CONFIGURED", () => issueQuote(outOfContract.deps, OWNER, request(), signal), outOfContract.quotes);
});

test("a variant outside the brand catalogue, or no catalogue port, is refused", async () => {
  const noPort = deps({ variants: null });
  await refuses("VARIANT_NOT_OFFERED", () => issueQuote(noPort.deps, OWNER, request(), signal), noPort.quotes);
  const { deps: d, quotes } = deps();
  await refuses("VARIANT_NOT_OFFERED", () => issueQuote(d, OWNER, request({ medusaVariantId: "variant_OTHER_BRAND" }), signal), quotes);
});

test("missing or invalid deployment config is QUOTE_NOT_CONFIGURED (nothing is defaulted)", async () => {
  for (const config of [null, { ...CONFIG, lifetimeSeconds: 0 }, { ...CONFIG, lifetimeSeconds: 86_401 }, { ...CONFIG, lifetimeSeconds: 1.5 },
    { ...CONFIG, storefrontId: "Bad Brand" }, { ...CONFIG, medusaRegionId: "" }, { ...CONFIG, taxPolicyVersion: "" },
    { ...CONFIG, keyRing: { signingKeyId: "k", keys: new Map([["k", randomBytes(16)]]) } }, { ...CONFIG, sandboxDeployment: "yes" as unknown as boolean }]) {
    const { deps: d, quotes } = deps({ config: config as QuoteConfig | null });
    await refuses("QUOTE_NOT_CONFIGURED", () => issueQuote(d, OWNER, request(), signal), quotes);
  }
});

test("the request is ids only: a price, owner, brand, zone, currency or any extra field is INVALID_REQUEST", async () => {
  for (const extra of [{ unitPriceMinor: 1 }, { price: 1 }, { components: [] }, { discount: 1 }, { ownerUserId: OTHER }, { storefrontId: "memeskins" },
    { zones: ["front"] }, { currency: "usd" }, { quantity: 2 }, { pricePolicyVersion: "x" }]) {
    const { deps: d, quotes } = deps();
    await refuses("INVALID_REQUEST", () => issueQuote(d, OWNER, request(extra), signal), quotes);
  }
  for (const bad of [null, [], "x", { ...request(), idempotencyKey: "short" }, { ...request(), compositionId: "x" }, { ...request(), medusaVariantId: "bad id" }])
    assert.throws(() => parseIssueQuoteRequest(bad), (e: unknown) => e instanceof CommerceQuoteError && e.code === "INVALID_REQUEST");
  const { idempotencyKey: _k, ...missing } = request();
  assert.throws(() => parseIssueQuoteRequest(missing), CommerceQuoteError);
});

test("static: the service reads no price, owner or brand from the client request", () => {
  const source = readFileSync(join(import.meta.dirname, "../src/commerce-quote.ts"), "utf8");
  const reads = new Set([...source.matchAll(/\brequest\.(\w+)/g)].map(m => m[1]));
  assert.deepEqual([...reads].sort(), ["compositionId", "compositionVersionId", "idempotencyKey", "medusaVariantId"]);
  assert.doesNotMatch(source, /\bbody\.\w+|body\[/, "the raw body is only ever passed to the strict parser");
  assert.match(source, /amountMinor: option\.priceMinor/, "the only price source is the policy option");
});

test("verifyQuoteFor binds a quote to owner, brand, channel and sandbox, on top of signature and expiry", async () => {
  const { deps: d } = deps();
  const { record } = await issueQuote(d, OWNER, request(), signal);
  const context = { ownerUserId: OWNER, storefrontId: "vynvori", medusaSalesChannelId: "sc_SYN", sandboxDeployment: true };
  assert.deepEqual(verifyQuoteFor(record, context, CONFIG.keyRing, NOW), { ok: true });
  assert.deepEqual(verifyQuoteFor(record, { ...context, ownerUserId: OTHER }, CONFIG.keyRing, NOW), { ok: false, reason: "OWNER_MISMATCH" });
  assert.deepEqual(verifyQuoteFor(record, { ...context, storefrontId: "memeskins" }, CONFIG.keyRing, NOW), { ok: false, reason: "STOREFRONT_MISMATCH" });
  assert.deepEqual(verifyQuoteFor(record, { ...context, medusaSalesChannelId: "sc_OTHER" }, CONFIG.keyRing, NOW), { ok: false, reason: "CHANNEL_MISMATCH" });
  assert.deepEqual(verifyQuoteFor(record, { ...context, sandboxDeployment: false }, CONFIG.keyRing, NOW), { ok: false, reason: "SANDBOX_ONLY" });
  assert.deepEqual(verifyQuoteFor(record, context, CONFIG.keyRing, new Date(record.expiresAt)), { ok: false, reason: "EXPIRED" });
  assert.deepEqual(verifyQuoteFor({ ...record, ownerUserId: OTHER }, { ...context, ownerUserId: OTHER }, CONFIG.keyRing, NOW).ok, false, "rewriting the owner breaks the signature");
});
