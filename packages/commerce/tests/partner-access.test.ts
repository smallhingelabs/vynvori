import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { PartnerReleaseV1Schema, type PartnerTransportOutcome } from "@vynvori/contracts/production-internal";
import {
  PARTNER_LABEL_FIELDS, PartnerManifestError, buildPartnerPrintPackage, parsePartnerShippingLabel, toPartnerReleaseV1, type PartnerLabelPort,
  type StoredReleaseForPartner,
} from "../src/partner-manifest";
import {
  PARTNER_GRANT_HEADER, PartnerAccessError, createPartnerAccessService, createScriptedPartnerTransport, dispatchPartnerRelease, normalisePartnerOutcome,
  type PartnerAccessRepository, type PartnerDispatchRepository,
} from "../src/partner-access";

// M5 S11 (ADR-0031 S11 addendum): the partner package allow-list, grant redemption order and the no-blind-resend transport rule. Everything
// here is SYNTHETIC: fake repositories, fake storage, a scripted transport and a made-up label. The PostgreSQL half (scope, single use,
// expiry, holds, reconciliation in the database) is in packages/db/tests/partner-release.test.ts.
const sha = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const MASTER = Buffer.from("synthetic master bytes"), MASTER_SHA = sha(MASTER);
const JOB = "0b7f4a52-8d1f-4c8e-9e15-0a3f2f5b7c11", RELEASE = "3e0c7d85-b042-4fb0-8b48-3d6c5c8e0f44", DECISION = "4f1d8e96-c153-4ac1-9c59-4e7d6d9f1055";
const OPERATOR = { userId: "5a2e9fa7-d264-4bd2-8d6a-5f8e7e0a2166", role: "fulfilment_operator" };
const stored: StoredReleaseForPartner = {
  releaseId: RELEASE, jobId: JOB, storefrontId: "vynvori", qaDecisionIds: [DECISION], printMasterSha256: MASTER_SHA, proofSha256: sha("synthetic proof"),
  partnerRef: "partner-synthetic", idempotencyKey: "release-synthetic-1", releasedAt: "2026-01-01T00:00:00.000Z", printProfileId: "synthetic-s11", printProfileVersion: "1",
  master: { artifactBytes: MASTER.length, pxWidth: 8, pxHeight: 8, widthMm: 99.5, heightMm: 120.25, hasAlpha: true, colourProfile: "srgb" },
};
const label = {
  schemaVersion: "partner-shipping-label.v1", recipientName: "Synthetic Recipient", addressLines: ["1 Example Street"], locality: "Exampletown",
  region: null, postalCode: "00000", countryCode: "AU",
};

test("the transport record is the contract shape and carries no order, owner, customer or address", () => {
  const release = toPartnerReleaseV1(stored);
  assert.equal(PartnerReleaseV1Schema.safeParse(release).success, true);
  assert.deepEqual(Object.keys(release).sort(), ["idempotencyKey", "partnerRef", "printMasterSha256", "productionJobId", "proofSha256", "qaDecisionId", "releaseId", "releasedAt", "schemaVersion", "storefrontId"]);
  assert.equal(release.qaDecisionId, DECISION);
  assert.throws(() => toPartnerReleaseV1({ ...stored, qaDecisionIds: [] }), (e: unknown) => e instanceof PartnerManifestError && e.code === "RELEASE_INVALID");
  assert.throws(() => toPartnerReleaseV1({ ...stored, printMasterSha256: "nope" }), (e: unknown) => e instanceof PartnerManifestError);
});

test("the label allow-list: exactly the reviewed fields, no phone, email or extra key, no control characters", () => {
  assert.deepEqual([...PARTNER_LABEL_FIELDS].sort(), Object.keys(label).sort());
  assert.deepEqual(parsePartnerShippingLabel(label), label);
  for (const extra of [{ phone: "000" }, { email: "x@example.invalid" }, { customerId: "cus_1" }, { medusaOrderId: "order_1" }]) {
    assert.equal(parsePartnerShippingLabel({ ...label, ...extra }), null, Object.keys(extra)[0]);
  }
  assert.equal(parsePartnerShippingLabel({ ...label, recipientName: "Line\nBreak" }), null);
  for (const hidden of ["\u0085", "\u00ad", "\u200b", "\u200e", "\u2028", "\u202e", "\u2066", "\ufeff"]) {
    assert.equal(parsePartnerShippingLabel({ ...label, locality: `Sy${hidden}dney` }), null, `U+${hidden.codePointAt(0)!.toString(16)}`);
  }
  assert.equal(parsePartnerShippingLabel({ ...label, addressLines: [] }), null);
  assert.equal(parsePartnerShippingLabel({ ...label, addressLines: ["a", "b", "c", "d"] }), null);
  assert.equal(parsePartnerShippingLabel({ ...label, countryCode: "au" }), null);
  assert.equal(parsePartnerShippingLabel({ ...label, schemaVersion: "partner-shipping-label.v2" }), null);
  assert.equal(parsePartnerShippingLabel(Object.assign(Object.create({ phone: "000" }), label)), null, "no prototype tricks");
  const { region: _r, ...missing } = label;
  assert.equal(parsePartnerShippingLabel(missing), null);
});

test("the package holds the released master's facts, the profile reference and the label, never the proof or customer data", () => {
  const pkg = buildPartnerPrintPackage(stored, label);
  assert.deepEqual(Object.keys(pkg).sort(), ["artifact", "printProfile", "release", "schemaVersion", "shippingLabel"]);
  assert.equal(pkg.artifact.sha256, MASTER_SHA);
  assert.equal(pkg.artifact.format, "png");
  const text = JSON.stringify(pkg);
  assert.doesNotMatch(text, /owner|customer|medusa|order_|email|phone/i);
  assert.ok(Object.isFrozen(pkg) && Object.isFrozen(pkg.artifact) && Object.isFrozen(pkg.shippingLabel));
  assert.throws(() => buildPartnerPrintPackage(stored, { ...label, phone: "000" }), (e: unknown) => e instanceof PartnerManifestError && e.code === "LABEL_INVALID");
  assert.throws(() => buildPartnerPrintPackage({ ...stored, master: { ...stored.master, colourProfile: "cmyk" } }, label), (e: unknown) => e instanceof PartnerManifestError && e.code === "RELEASE_INVALID");
  assert.throws(() => buildPartnerPrintPackage({ ...stored, master: { ...stored.master, widthMm: Number.NaN } }, label), (e: unknown) => e instanceof PartnerManifestError);
});

// ---- grants ---------------------------------------------------------------------------------------------------------------------------
type Calls = { consumed: number; validated: number };
const fakeAccess = (over: Partial<PartnerAccessRepository> = {}, calls: Calls = { consumed: 0, validated: 0 }): PartnerAccessRepository => ({
  async issueGrant(input) { return { grantId: input.grantId, expiresAt: new Date(Date.now() + input.ttlSeconds * 1000) }; },
  async validateGrant(_hash, jobId, purpose) { calls.validated++; return jobId === JOB && purpose === "artifact" ? { releaseId: RELEASE, masterSha256: MASTER_SHA, masterBytes: MASTER.length } : null; },
  async consumeArtifactGrant() { calls.consumed++; return { masterSha256: MASTER_SHA, masterBytes: MASTER.length }; },
  async getRelease(jobId) { return jobId === JOB ? stored : null; },
  async recordEvidenceWithGrant(input) { return { evidenceId: input.evidenceId, created: true }; },
  ...over,
});
const storage = { async get() { return Uint8Array.from(MASTER); } };
const labels: PartnerLabelPort = { async fetchLabel() { return { kind: "found", value: label }; } };
const TOKEN = "A".repeat(43);
const accessRejects = (promise: Promise<unknown>, code: string) => assert.rejects(promise, (e: unknown) => e instanceof PartnerAccessError && e.code === code, code);

test("mint: an unset lifetime closes minting; the token is returned once and only its hash reaches the repository", async () => {
  await accessRejects(createPartnerAccessService({ repository: fakeAccess(), storage, labels }).mint(JOB, "artifact", OPERATOR), "CLOSED");
  await accessRejects(createPartnerAccessService({ repository: fakeAccess(), storage, labels, ttlSeconds: 0 }).mint(JOB, "artifact", OPERATOR), "CLOSED");
  let seen = "";
  const service = createPartnerAccessService({ repository: fakeAccess({ async issueGrant(input) { seen = JSON.stringify(input); return { grantId: input.grantId, expiresAt: new Date() }; } }), storage, labels, ttlSeconds: 60, randomToken: () => TOKEN });
  const minted = await service.mint(JOB, "artifact", OPERATOR);
  assert.equal(minted.token, TOKEN);
  assert.ok(!seen.includes(TOKEN), "the raw token never reaches the repository");
  assert.ok(seen.includes(sha(TOKEN)));
  await accessRejects(service.mint("not-a-uuid", "artifact", OPERATOR), "NOT_FOUND");
  await accessRejects(service.mint(JOB, "everything" as never, OPERATOR), "INPUT_INVALID");
  assert.equal(PARTNER_GRANT_HEADER, "x-vynvori-partner-grant");
});

test("redeem: C6 order; a label, storage or hash failure never spends the grant; refusals are NOT_FOUND", async () => {
  const calls = { consumed: 0, validated: 0 };
  const ok = await createPartnerAccessService({ repository: fakeAccess({}, calls), storage, labels }).redeemArtifact(JOB, TOKEN);
  assert.equal(ok.sha256, MASTER_SHA);
  assert.equal(ok.package.release.releaseId, RELEASE);
  assert.equal(calls.consumed, 1);
  for (const [name, deps] of [
    ["no label port", { labels: undefined }],
    ["label not found", { labels: { async fetchLabel() { return { kind: "not_found" as const }; } } }],
    ["label throws", { labels: { async fetchLabel(): Promise<never> { throw new Error("down"); } } }],
    ["label with a phone", { labels: { async fetchLabel() { return { kind: "found" as const, value: { ...label, phone: "000" } }; } } }],
    ["storage throws", { storage: { async get(): Promise<never> { throw new Error("down"); } } }],
    ["storage returns other bytes", { storage: { async get() { return Uint8Array.from(Buffer.from("other bytes!!!!!!!!!!!")); } } }],
  ] as const) {
    const c = { consumed: 0, validated: 0 };
    await assert.rejects(createPartnerAccessService(Object.assign({ repository: fakeAccess({}, c), storage, labels }, deps)).redeemArtifact(JOB, TOKEN), PartnerAccessError, name);
    assert.equal(c.consumed, 0, `${name}: the grant is not spent`);
  }
  const service = createPartnerAccessService({ repository: fakeAccess(), storage, labels });
  await accessRejects(service.redeemArtifact("0b7f4a52-8d1f-4c8e-9e15-000000000000", TOKEN), "NOT_FOUND");
  await accessRejects(service.redeemArtifact(JOB, "short"), "NOT_FOUND");
  await accessRejects(createPartnerAccessService({ repository: fakeAccess({ async consumeArtifactGrant() { return null; } }), storage, labels }).redeemArtifact(JOB, TOKEN), "NOT_FOUND");
  await accessRejects(createPartnerAccessService({ repository: fakeAccess({ async getRelease() { return { ...stored, releaseId: DECISION }; } }), storage, labels }).redeemArtifact(JOB, TOKEN), "NOT_FOUND");
});

test("evidence submission maps every grant refusal to NOT_FOUND", async () => {
  const failing = (code: string) => createPartnerAccessService({ repository: fakeAccess({ async recordEvidenceWithGrant() { throw Object.assign(new Error(code), { code }); } }), storage, labels });
  const evidence = { evidenceId: DECISION, kind: "packing", evidenceRef: "pack-1", evidenceSha256: null };
  await accessRejects(failing("NOT_FOUND").submitEvidence(JOB, TOKEN, evidence), "NOT_FOUND");
  await accessRejects(failing("STATE_CONFLICT").submitEvidence(JOB, TOKEN, evidence), "NOT_FOUND");
  await accessRejects(failing("INPUT_INVALID").submitEvidence(JOB, TOKEN, evidence), "INPUT_INVALID");
  assert.deepEqual(await createPartnerAccessService({ repository: fakeAccess(), storage, labels }).submitEvidence(JOB, TOKEN, evidence), { evidenceId: DECISION, created: true });
});

// ---- transport ------------------------------------------------------------------------------------------------------------------------
const fakeDispatch = (over: Partial<PartnerDispatchRepository> = {}) => {
  const outcomes: unknown[] = [];
  const repo: PartnerDispatchRepository = {
    async begin(input) { return { dispatchId: input.dispatchId, releaseId: RELEASE, attempt: 1, created: true }; },
    async recordOutcome(_id, outcome) { outcomes.push(outcome); return true; },
    async getRelease(jobId) { return jobId === JOB ? stored : null; },
    async sendable() { return true; },
    ...over,
  };
  return { repo, outcomes };
};
const DISPATCH = "6b3fa0b8-e375-4ce3-9e7b-6a9f8f1b3277";
const signal = new AbortController().signal;

test("transport: no port is TRANSPORT_UNCONFIGURED before anything is claimed", async () => {
  let claimed = 0;
  const { repo } = fakeDispatch({ async begin(input) { claimed++; return { dispatchId: input.dispatchId, releaseId: RELEASE, attempt: 1, created: true }; } });
  await accessRejects(dispatchPartnerRelease({ repository: repo, signal }, { dispatchId: DISPATCH, jobId: JOB }), "TRANSPORT_UNCONFIGURED");
  assert.equal(claimed, 0);
});

test("transport: one send per attempt; throws, timeouts and malformed answers are unknown and are never retried", async () => {
  const crash = () => { throw new Error("socket hang up"); };
  for (const [name, step, expected] of [
    ["accepted", { kind: "accepted", partnerAckRef: "ack-1" }, { outcome: "accepted", partnerAckRef: "ack-1" }],
    ["rejected", { kind: "rejected", code: "PARTNER_REJECTED" }, { outcome: "rejected", rejectionCode: "PARTNER_REJECTED" }],
    ["unknown", { kind: "unknown" }, { outcome: "unknown" }],
    ["throws", crash, { outcome: "unknown" }],
    ["ack with a newline", { kind: "accepted", partnerAckRef: "ack\n1" }, { outcome: "unknown" }],
    ["invented rejection", { kind: "rejected", code: "TRY_AGAIN" }, { outcome: "unknown" }],
  ] as const) {
    const transport = createScriptedPartnerTransport([step as PartnerTransportOutcome | (() => never), { kind: "accepted", partnerAckRef: "never-used" }]);
    const { repo, outcomes } = fakeDispatch();
    const result = await dispatchPartnerRelease({ repository: repo, transport, signal }, { dispatchId: DISPATCH, jobId: JOB });
    assert.equal(result.kind, "sent", name);
    assert.equal(transport.sent.length, 1, `${name}: exactly one send, no retry`);
    assert.deepEqual(outcomes, [expected], name);
    assert.equal(PartnerReleaseV1Schema.safeParse(transport.sent[0]).success, true);
    assert.deepEqual(Object.keys(transport.sent[0]!).sort(), Object.keys(toPartnerReleaseV1(stored)).sort(), "only the contract record crosses the transport");
  }
});

test("transport: a replayed claim is never sent again; a refused claim sends nothing; a failed record is reported, not retried", async () => {
  const transport = createScriptedPartnerTransport([{ kind: "accepted", partnerAckRef: "ack-1" }]);
  const replay = fakeDispatch({ async begin(input) { return { dispatchId: input.dispatchId, releaseId: RELEASE, attempt: 1, created: false }; } });
  assert.deepEqual(await dispatchPartnerRelease({ repository: replay.repo, transport, signal }, { dispatchId: DISPATCH, jobId: JOB }), { kind: "replayed", attempt: 1 });
  assert.equal(transport.sent.length, 0);
  const refused = fakeDispatch({ async begin() { throw Object.assign(new Error("RECONCILIATION_REQUIRED"), { code: "RECONCILIATION_REQUIRED" }); } });
  await assert.rejects(dispatchPartnerRelease({ repository: refused.repo, transport, signal }, { dispatchId: DISPATCH, jobId: JOB }), /RECONCILIATION_REQUIRED/);
  assert.equal(transport.sent.length, 0);
  const lost = fakeDispatch({ async recordOutcome() { throw new Error("db down"); } });
  const result = await dispatchPartnerRelease({ repository: lost.repo, transport, signal }, { dispatchId: DISPATCH, jobId: JOB });
  assert.deepEqual(result, { kind: "sent", attempt: 1, outcome: { kind: "accepted", partnerAckRef: "ack-1" }, recorded: false });
  assert.equal(transport.sent.length, 1);
  await accessRejects(dispatchPartnerRelease({ repository: fakeDispatch().repo, transport, signal }, { dispatchId: DISPATCH, jobId: "0b7f4a52-8d1f-4c8e-9e15-000000000000" }), "NOT_FOUND");
});

test("transport: the pre-send re-check withholds the send when a hold or acknowledgement arrived after the claim, and fails closed", async () => {
  for (const [name, sendable] of [
    ["not sendable", async () => false],
    ["re-check throws", async (): Promise<boolean> => { throw new Error("db down"); }],
  ] as const) {
    const transport = createScriptedPartnerTransport([{ kind: "accepted", partnerAckRef: "ack-1" }]);
    const { repo, outcomes } = fakeDispatch({ sendable });
    assert.deepEqual(await dispatchPartnerRelease({ repository: repo, transport, signal }, { dispatchId: DISPATCH, jobId: JOB }), { kind: "withheld", attempt: 1 }, name);
    assert.equal(transport.sent.length, 0, `${name}: nothing sent`);
    assert.deepEqual(outcomes, [], `${name}: no invented outcome`);
  }
});

test("normalisePartnerOutcome: only well-formed accepted or rejected answers survive", () => {
  assert.deepEqual(normalisePartnerOutcome(null), { kind: "unknown" });
  assert.deepEqual(normalisePartnerOutcome({ kind: "accepted" }), { kind: "unknown" });
  assert.deepEqual(normalisePartnerOutcome({ kind: "accepted", partnerAckRef: "a", extra: 1 }), { kind: "accepted", partnerAckRef: "a" });
});

test("static: the partner modules read no environment, invent no value and never log or put a token in a URL", () => {
  for (const file of ["partner-access.ts", "partner-manifest.ts"]) {
    const code = readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    assert.doesNotMatch(code, /process\.env/, file);
    assert.doesNotMatch(code, /console\.|logger\./, file);
    assert.doesNotMatch(code, /[?&]token=|searchParams/, file);
    assert.doesNotMatch(code, /ttlSeconds\s*\?\?\s*\d|ttlSeconds\s*=\s*\d/, `${file}: no default lifetime`);
  }
});
