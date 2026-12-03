/**
 * M3-F3b conformance: garbage collection of the private objects of expired guest drafts. ONE scenario list, run against the in-memory
 * port (composition.test.ts) and the PostgreSQL store (composition-pg.test.ts, `db-integration`, same single 4-client pool). Storage is
 * the SYNTHETIC in-memory double plus a delete-only remover; no cloud, no R2. Every number is a SYNTHETIC_* fixture, none is policy.
 */
import test from "node:test";
import assert from "node:assert/strict";
import type { CompositionAccess, CompositionStore } from "@vynvori/contracts/composition-port";
import { compositionService, secretHash } from "../src/composition";
import { collectExpiredGuestObjects, resolveGuestObjectGcGraceMs, type GuestObjectGcInput } from "../src/composition-gc";
import { memoryRemover, memoryStorage, png } from "./composition-fixtures";
import type { StoreHarness } from "./composition-store-suite";
import { SYNTHETIC_COMPOSITION_CONFIG } from "./composition-synthetic";

/** SYNTHETIC grace period for the collector (production reads it from M3_GC_GUEST_OBJECT_GRACE_SECONDS; no default exists). */
const SYNTHETIC_GC_GRACE_MS = 3_600_000;
const SYNTHETIC_GC_BATCH = 50;
const ago = (ms: number) => new Date(Date.now() - ms);

export function gcConformance(label: string, factory: () => Promise<StoreHarness>, options: { skip?: boolean } = {}) {
  const t = (name: string, fn: () => Promise<void>) => test(`${label}: ${name}`, { skip: options.skip ?? false }, fn);

  async function setup() {
    const h = await factory(), storage = memoryStorage(), remover = memoryRemover(storage);
    const service = compositionService(h.store, storage, { ...SYNTHETIC_COMPOSITION_CONFIG, uploadsEnabled: true });
    /** A guest draft with one stored original (`salt` picks the bytes; the same salt is the same bytes in another draft). */
    const upload = async (salt = 1) => {
      const created = await service.createGuest(), id = created.record.id;
      const access = { kind: "guest", capabilityHash: secretHash(created.capability) } as CompositionAccess;
      const asset = await service.uploadAsset(id, access, png(64, 64, salt), "image/png");
      return { id, access, capability: created.capability, asset, key: `private/composition/v1/${id}/${asset.sha256}` };
    };
    const run = (over: Partial<GuestObjectGcInput> = {}, store: Pick<CompositionStore, "listExpiredGuestAssets" | "recordObjectRemoval"> = h.store) =>
      collectExpiredGuestObjects({ store, storage: remover }, { graceMs: SYNTHETIC_GC_GRACE_MS, maxObjects: SYNTHETIC_GC_BATCH, ...over });
    return { h, storage, remover, service, upload, run };
  }
  type Ran = Extract<Awaited<ReturnType<typeof collectExpiredGuestObjects>>, { status: "ran" }>;
  const ran = (report: Awaited<ReturnType<typeof collectExpiredGuestObjects>>): Ran => { assert.equal(report.status, "ran"); return report as Ran; };

  t("OFF while the grace is unset: nothing is listed, nothing is called, nothing is deleted", async () => {
    const { h, storage, remover, upload, run } = await setup();
    const a = await upload(); await h.setGuestExpiry(a.id, ago(10 * SYNTHETIC_GC_GRACE_MS));
    let listed = 0;
    const spy = { ...h.store, async listExpiredGuestAssets(input: Parameters<CompositionStore["listExpiredGuestAssets"]>[0]) { listed += 1; return h.store.listExpiredGuestAssets(input); } };
    assert.deepEqual(await run({ graceMs: undefined }, spy), { status: "disabled" });
    assert.equal(listed, 0); assert.deepEqual(remover.calls, []); assert.equal(storage.objects.has(a.key), true);
  });

  t("the grace key: only a canonical positive integer within the structural ceiling turns the collector on, and nothing defaults", async () => {
    assert.equal(resolveGuestObjectGcGraceMs({}), undefined);
    for (const bad of ["", "0", "-1", "+1", "1.5", "05", " 5", "5 ", "1e3", "abc", "0x10", "8000000000001", "9007199254740993", "１２"])
      assert.equal(resolveGuestObjectGcGraceMs({ M3_GC_GUEST_OBJECT_GRACE_SECONDS: bad }), undefined, JSON.stringify(bad));
    assert.equal(resolveGuestObjectGcGraceMs({ M3_GC_GUEST_OBJECT_GRACE_SECONDS: "1" }), 1000);
    assert.equal(resolveGuestObjectGcGraceMs({ M3_GC_GUEST_OBJECT_GRACE_SECONDS: "3600" }), 3_600_000);
    assert.equal(resolveGuestObjectGcGraceMs({ M3_GC_GUEST_OBJECT_GRACE_SECONDS: "8000000000000" }), 8_000_000_000_000_000);
  });

  t("an unsafe grace or batch size throws and is never treated as unlimited or as off", async () => {
    const { run } = await setup();
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) await assert.rejects(run({ graceMs: bad }), RangeError, `grace ${bad}`);
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, undefined as never]) await assert.rejects(run({ maxObjects: bad }), RangeError, `batch ${bad}`);
  });

  t("only the objects of expired, unowned, unclaimed guest drafts past the grace period are removed; every other object stays", async () => {
    const { h, storage, remover, service, upload, run } = await setup();
    const expiredOld = await upload(7), live = await upload(7), inGrace = await upload(8), claimed = await upload(9), owned = await upload(10);
    await h.setGuestExpiry(expiredOld.id, ago(2 * SYNTHETIC_GC_GRACE_MS));
    await h.setGuestExpiry(inGrace.id, ago(SYNTHETIC_GC_GRACE_MS / 2));
    await h.setGuestExpiry(claimed.id, ago(2 * SYNTHETIC_GC_GRACE_MS)); await h.m1bClaim(claimed.id, await h.newUser());
    const user = await h.newUser(); await h.m1bClaim(owned.id, user); await service.claim(owned.id, user, owned.capability);
    await h.setGuestExpiry(owned.id, ago(2 * SYNTHETIC_GC_GRACE_MS));
    assert.equal(expiredOld.asset.sha256, live.asset.sha256, "the live draft holds the same bytes under its own key");

    const report = ran(await run());
    assert.deepEqual([report.listed, report.deleted, report.absent, report.refused.length, report.failed.length, report.drained], [1, 1, 0, 0, 0, true]);
    assert.equal(storage.objects.has(expiredOld.key), false, "the expired draft's original is gone");
    for (const kept of [live, inGrace, claimed, owned]) assert.equal(storage.objects.has(kept.key), true, "every other original stays");
    assert.deepEqual(remover.calls, [expiredOld.key]);
    // The row is never touched: the asset is still on the books.
    assert.equal((await h.store.listAssets(owned.id, { kind: "owner", userId: user }, new Date()))!.length, 1);
  });

  t("a marker stops a second run: nothing is listed again, the remover is not called, and the end of the work is reported", async () => {
    const { h, storage, remover, upload, run } = await setup();
    const a = await upload(); await h.setGuestExpiry(a.id, ago(2 * SYNTHETIC_GC_GRACE_MS));
    assert.equal(ran(await run()).deleted, 1);
    const calls = remover.calls.length;
    const second = ran(await run());
    assert.deepEqual([second.listed, second.deleted, second.drained], [0, 0, true]);
    assert.equal(remover.calls.length, calls, "no second removal call for a marked asset");
    assert.equal(storage.objects.has(a.key), false);
  });

  t("small batches still make progress: every run takes the next unmarked assets, so nothing is starved and nothing is repeated", async () => {
    const { h, storage, remover, upload, run } = await setup();
    const drafts = []; for (let i = 0; i < 3; i += 1) { const d = await upload(20 + i); await h.setGuestExpiry(d.id, ago((10 + i) * SYNTHETIC_GC_GRACE_MS)); drafts.push(d); }
    const first = ran(await run({ maxObjects: 1 }));
    assert.deepEqual([first.listed, first.deleted, first.drained], [1, 1, false], "a full batch is not 'drained'");
    assert.equal(ran(await run({ maxObjects: 1 })).deleted, 1);
    assert.equal(ran(await run({ maxObjects: 1 })).deleted, 1);
    const last = ran(await run({ maxObjects: 1 }));
    assert.deepEqual([last.listed, last.drained], [0, true]);
    for (const d of drafts) assert.equal(storage.objects.has(d.key), false);
    assert.equal(remover.calls.length, 3, "each object was removed exactly once");
    assert.deepEqual([...new Set(remover.calls)].length, 3);
  });

  t("a transient storage failure is not marked and is retried by the next run; the other assets in the same run still finish", async () => {
    const { h, storage, remover, upload, run } = await setup();
    const a = await upload(31), b = await upload(32);
    await h.setGuestExpiry(a.id, ago(3 * SYNTHETIC_GC_GRACE_MS)); await h.setGuestExpiry(b.id, ago(2 * SYNTHETIC_GC_GRACE_MS));
    remover.failNext = true; // the oldest asset (a) fails once
    const first = ran(await run());
    assert.deepEqual([first.listed, first.deleted, first.failed.length, first.drained], [2, 1, 1, false]);
    assert.equal(first.failed[0], a.asset.id);
    assert.equal(storage.objects.has(a.key), true, "the failed object is untouched"); assert.equal(storage.objects.has(b.key), false);
    const second = ran(await run());
    assert.deepEqual([second.listed, second.deleted, second.failed.length, second.drained], [1, 1, 0, true]);
    assert.equal(storage.objects.has(a.key), false);
  });

  t("a refusal is marked and left for a human: the object stays, it is never retried and it does not block the next assets", async () => {
    const { h, storage, remover, upload, run } = await setup();
    const a = await upload(41), b = await upload(42);
    await h.setGuestExpiry(a.id, ago(3 * SYNTHETIC_GC_GRACE_MS)); await h.setGuestExpiry(b.id, ago(2 * SYNTHETIC_GC_GRACE_MS));
    remover.refuseNext = true;
    const first = ran(await run({ maxObjects: 1 }));
    assert.deepEqual([first.refused, first.deleted, first.failed.length], [[a.asset.id], 0, 0]);
    assert.equal(storage.objects.has(a.key), true, "a refused object is never deleted");
    const second = ran(await run({ maxObjects: 1 }));
    assert.deepEqual([second.listed, second.deleted, second.refused.length], [1, 1, 0], "the refusal was marked: the next run moves on to b");
    const third = ran(await run());
    assert.deepEqual([third.listed, third.drained], [0, true]);
    assert.equal(remover.calls.filter(key => key === a.key).length, 1, "the refused object was asked about exactly once");
  });

  t("a stored key that is not the key derived from the asset's own ids and hash is refused before storage is called", async () => {
    const { h, storage, remover, upload, run } = await setup();
    const a = await upload(51); await h.setGuestExpiry(a.id, ago(2 * SYNTHETIC_GC_GRACE_MS));
    const victim = await upload(52); // a live draft's object a corrupted row could point at
    const hostile = {
      ...h.store,
      async listExpiredGuestAssets(input: Parameters<CompositionStore["listExpiredGuestAssets"]>[0]) { return (await h.store.listExpiredGuestAssets(input)).map(row => ({ ...row, objectKey: victim.key })); },
    };
    const report = ran(await run({}, hostile));
    assert.deepEqual([report.refused, report.deleted, report.absent], [[a.asset.id], 0, 0]);
    assert.deepEqual(remover.calls, [], "storage was never asked");
    assert.equal(storage.objects.has(victim.key), true); assert.equal(storage.objects.has(a.key), true);
  });

  t("a marker that fails after the object is gone is retried: the next run finds the asset, the removal is 'absent', and it is marked", async () => {
    const { h, storage, upload, run } = await setup();
    const a = await upload(61); await h.setGuestExpiry(a.id, ago(2 * SYNTHETIC_GC_GRACE_MS));
    let fail = true;
    const flaky = { ...h.store, async recordObjectRemoval(input: Parameters<CompositionStore["recordObjectRemoval"]>[0]) { if (fail) { fail = false; throw new Error("database unavailable"); } return h.store.recordObjectRemoval(input); } };
    const first = ran(await run({}, flaky));
    assert.deepEqual([first.deleted, first.failed, first.drained], [0, [a.asset.id], false]);
    assert.equal(storage.objects.has(a.key), false, "the object was already removed");
    const second = ran(await run({}, flaky));
    assert.deepEqual([second.absent, second.deleted, second.failed.length, second.drained], [1, 0, 0, true]);
    assert.deepEqual(ran(await run()).listed, 0);
  });

  t("the marker is written only while the asset is still in the expired-guest population: a draft claimed in between is reported, never marked", async () => {
    const { h, upload, run } = await setup();
    const a = await upload(71); await h.setGuestExpiry(a.id, ago(2 * SYNTHETIC_GC_GRACE_MS));
    const user = await h.newUser();
    const racing = { ...h.store, async recordObjectRemoval(input: Parameters<CompositionStore["recordObjectRemoval"]>[0]) { await h.m1bClaim(a.id, user); return h.store.recordObjectRemoval(input); } };
    const report = ran(await run({}, racing));
    assert.deepEqual([report.ineligibleAfterRemoval, report.deleted, report.drained], [[a.asset.id], 0, false]);
  });

  t("an aborted run stops between assets and reports it; the remaining assets are untouched", async () => {
    const { h, storage, remover, upload, run } = await setup();
    const a = await upload(81), b = await upload(82);
    await h.setGuestExpiry(a.id, ago(3 * SYNTHETIC_GC_GRACE_MS)); await h.setGuestExpiry(b.id, ago(2 * SYNTHETIC_GC_GRACE_MS));
    const controller = new AbortController();
    const original = remover.remove.bind(remover);
    remover.remove = async (...args) => { const outcome = await original(...args); controller.abort(); return outcome; };
    const report = ran(await run({ signal: controller.signal }));
    assert.deepEqual([report.aborted, report.deleted, report.drained], [true, 1, false]);
    assert.equal(storage.objects.has(a.key), false); assert.equal(storage.objects.has(b.key), true);
  });

  t("a bucket that does not answer stops the run before anything is removed or marked, and a later run with storage back does the work", async () => {
    const { h, storage, remover, upload, run } = await setup();
    const a = await upload(111); await h.setGuestExpiry(a.id, ago(2 * SYNTHETIC_GC_GRACE_MS));
    remover.notReady = true;
    await assert.rejects(run(), /injected bucket failure/);
    assert.deepEqual(remover.calls, []); assert.equal(storage.objects.has(a.key), true);
    remover.notReady = false;
    assert.equal(ran(await run()).deleted, 1, "nothing had been marked, so the asset is still listed");
  });

  t("the report names asset ids only: no object key, no capability and no composition id", async () => {
    const { h, upload, run } = await setup();
    const a = await upload(91); await h.setGuestExpiry(a.id, ago(2 * SYNTHETIC_GC_GRACE_MS));
    const text = JSON.stringify(await run());
    assert.doesNotMatch(text, /private\/composition/); assert.equal(text.includes(a.capability), false); assert.equal(text.includes(a.id), false);
  });

  t("store: the listing refuses a cut-off that could reach a live draft, and the marker refuses an unknown outcome", async () => {
    const { h, upload } = await setup();
    const a = await upload(101), now = new Date();
    for (const expiredBefore of [now, new Date(now.getTime() + 1), new Date(Number.NaN)])
      await assert.rejects(h.store.listExpiredGuestAssets({ now, expiredBefore, limit: 5 }), RangeError);
    for (const limit of [0, -1, 1.5, Number.NaN]) await assert.rejects(h.store.listExpiredGuestAssets({ now, expiredBefore: ago(1000), limit }), RangeError);
    await assert.rejects(h.store.recordObjectRemoval({ assetId: a.asset.id, compositionId: a.id, outcome: "gone" as never, now, expiredBefore: ago(1000) }), RangeError);
    assert.deepEqual(await h.store.listExpiredGuestAssets({ now, expiredBefore: ago(1000), limit: 5 }), [], "a live draft is never listed");
    assert.equal(await h.store.recordObjectRemoval({ assetId: a.asset.id, compositionId: a.id, outcome: "deleted", now, expiredBefore: ago(1000) }), "not_eligible");
  });
}
